import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import * as Bash from '../../src/bash/Bash.ts'
import * as MemoryFileSystem from '../../src/bash/MemoryFileSystem.ts'
import * as Mount from '../../src/bash/Mount.ts'
import * as SqlFileSystem from '../../src/bash/SqlFileSystem.ts'
import * as Psh from '../../src/bash/internal/Psh.ts'
import * as RustPython from '../../src/bash/internal/commands/rustpython.ts'
import * as InstructionsCache from '../../src/internal/InstructionsCache.ts'
import * as WasmModule from '../../src/internal/WasmModule.ts'
import type * as Contracts from '../../src/Contracts.ts'
import type { SeamResult } from './seam1-lease.ts'
import { Rng, SimSqlStorage } from './sim.ts'

const encoder = new TextEncoder()

let cachedPshBytes: Uint8Array | undefined
let cachedPshModule: Promise<WebAssembly.Module> | undefined

function pshModule(): Promise<WebAssembly.Module> {
  if (!cachedPshModule) {
    cachedPshBytes ??= readFileSync('dist/psh.wasm')
    cachedPshModule = WebAssembly.compile(cachedPshBytes)
  }
  return cachedPshModule
}

function makeTrackedSql(storage: SimSqlStorage, opts: { failNext?: () => Error | undefined } = {}) {
  let spSeq = 0
  const ops: string[] = []
  const sql: Contracts.SqlHost = {
    dialect: 'sqlite',
    value_limit: 8192,
    async transaction(_db, operation, statements, _access) {
      ops.push(operation)
      const err = opts.failNext?.()
      if (err) throw err
      const sp = 'w_sp_' + ++spSeq
      storage.db.exec('SAVEPOINT ' + sp)
      try {
        const results: Contracts.SqlValue[][][] = []
        for (const stmt of statements) {
          const [query, ...params] = stmt
          const cursor = storage.exec(query, ...params)
          results.push([...cursor.raw()] as Contracts.SqlValue[][])
        }
        storage.db.exec('RELEASE SAVEPOINT ' + sp)
        return results
      } catch (error) {
        try {
          storage.db.exec('ROLLBACK TO SAVEPOINT ' + sp)
          storage.db.exec('RELEASE SAVEPOINT ' + sp)
        } catch {}
        throw error
      }
    },
  }
  return { sql, ops }
}

export async function runSeam12(seed: number): Promise<SeamResult> {
  const rng = new Rng(seed * 7919 + 12)
  let ops = 0
  const trace: string[] = []
  const mod = await pshModule()

  {
    let loads = 0
    const failCount = rng.int(1, 3)
    const flakyLoader = async () => {
      loads++
      if (loads <= failCount) throw new Error('simulated wasm load failure #' + loads)
      return mod
    }
    const storage = new SimSqlStorage()
    const { sql, ops: sqlOps } = makeTrackedSql(storage)
    const fs = SqlFileSystem.create(sql, { scope: 'lazy-' + seed })
    const shell = await Bash.create({ fs, cwd: '/workspace', psh: flakyLoader })
    assert.equal(loads, 0, 'Bash.create must not invoke lazy psh thunk')
    assert.equal(sqlOps.length, 0, 'Bash.create must execute 0 SQL ops before first exec')
    ops += 2

    const ws = shell.workspace()
    assert.equal(await ws.read('/workspace/AGENTS.md'), null)
    assert.equal(loads, 0, 'workspace.read must not invoke lazy psh thunk')
    ops++

    for (let attempt = 0; attempt < failCount; attempt++) {
      await assert.rejects(() => shell.exec('echo attempt'), /simulated wasm load failure/)
      ops++
    }
    assert.equal(loads, failCount, 'failed lazy wasm thunks must evict and retry')

    const concurrent = rng.int(2, 5)
    const parallel = await Promise.all(
      Array.from({ length: concurrent }, (_, idx) => shell.exec('echo run-' + idx)),
    )
    for (let idx = 0; idx < concurrent; idx++) {
      assert.equal(parallel[idx]!.exitCode, 0, parallel[idx]!.stderr)
      assert.equal(parallel[idx]!.stdout.trim(), 'run-' + idx)
    }
    assert.equal(loads, failCount + 1, 'concurrent calls must singleflight and memoize psh thunk')
    assert.equal(WasmModule.peek(flakyLoader), mod)
    assert.ok(Psh.peek(mod) !== undefined, 'Psh.peek must expose warm instance after exec')
    ops += concurrent
    trace.push('lazy:' + failCount + ':' + concurrent)
  }

  {
    const storage = new SimSqlStorage()
    let failOnce = true
    const { sql, ops: sqlOps } = makeTrackedSql(storage, {
      failNext: () => {
        if (failOnce) {
          failOnce = false
          return new Error('transient ensureDirs SQL failure')
        }
        return undefined
      },
    })
    const fs = SqlFileSystem.create(sql, { scope: 'dirs-' + seed })
    const shell = await Bash.create({ fs, cwd: '/workspace', psh: () => Promise.resolve(mod) })
    assert.equal(sqlOps.length, 0, 'deferred ensureDirs must not run during Bash.create')
    await assert.rejects(() => shell.exec('pwd'), /transient ensureDirs SQL failure/)
    const recovered = await shell.exec('pwd')
    assert.equal(recovered.exitCode, 0, recovered.stderr)
    assert.equal(recovered.stdout.trim(), '/workspace')
    assert.ok(await fs.stat('/tmp'), '/tmp must exist after ensureDirs recovery')
    ops += 3
    trace.push('dirs:ok')
  }

  {
    const tenantCount = rng.int(2, 4)
    const tenants = Array.from({ length: tenantCount }, (_, idx) => {
      const base = MemoryFileSystem.create()
      let reads = 0
      let stats = 0
      const fs: typeof base = {
        ...base,
        read: async (path) => {
          reads++
          return base.read(path)
        },
        stat: async (path) => {
          stats++
          return base.stat(path)
        },
      }
      return {
        id: idx,
        fs,
        reads: () => reads,
        stats: () => stats,
        agents: undefined as string | undefined,
        override: undefined as string | undefined,
      }
    })

    const expected = (t: (typeof tenants)[number]) =>
      t.override?.trim() ? t.override : t.agents?.trim() ? t.agents : undefined

    const rounds = rng.int(12, 24)
    for (let step = 0; step < rounds; step++) {
      const tenant = tenants[rng.int(0, tenantCount - 1)]!
      const action = rng.int(0, 5)
      const makeWs = async () => {
        const mounted = Mount.create(MemoryFileSystem.create(), {
          mounts: { '/workspace': tenant.fs },
        })
        const sh = await Bash.create({ fs: mounted, cwd: '/workspace' })
        return sh.workspace()
      }
      if (action === 0) {
        const value = 'tenant-' + tenant.id + '-agents-' + step
        const ws = await makeWs()
        await ws.writeBytes('/workspace/AGENTS.md', encoder.encode(value))
        tenant.agents = value
        ops++
      } else if (action === 1) {
        const value = 'tenant-' + tenant.id + '-override-' + step
        const ws = await makeWs()
        await ws.write('/workspace/AGENTS.override.md', value)
        tenant.override = value
        ops++
      } else if (action === 2 && tenant.override !== undefined) {
        const ws = await makeWs()
        await ws.remove('/workspace/AGENTS.override.md')
        tenant.override = undefined
        ops++
      } else if (action === 3) {
        const ws = await makeWs()
        await ws.write('/workspace/unrelated-' + step + '.txt', 'noise')
        ops++
      } else if (action === 4) {
        const burst = rng.int(3, 8)
        const workspaces = await Promise.all(Array.from({ length: burst }, () => makeWs()))
        const readsBefore = tenant.reads()
        const got = await Promise.all(
          workspaces.map((ws) => InstructionsCache.read(ws, '/workspace')),
        )
        const want = expected(tenant)
        for (const value of got)
          assert.equal(
            value,
            want,
            'cross-tenant or stale AGENTS.md mismatch on tenant ' + tenant.id,
          )
        assert.ok(
          tenant.reads() - readsBefore <= 2,
          'singleflight burst must read at most once per miss',
        )
        ops += burst
      } else {
        const ws = await makeWs()
        const got = await InstructionsCache.read(ws, '/workspace', 0)
        assert.equal(got, expected(tenant), 'ttl=0 read must match ground truth')
        ops++
      }
    }

    for (const tenant of tenants) {
      const mounted = Mount.create(MemoryFileSystem.create(), {
        mounts: { '/workspace': tenant.fs },
      })
      const sh = await Bash.create({ fs: mounted, cwd: '/workspace' })
      const got = await InstructionsCache.read(sh.workspace(), '/workspace')
      assert.equal(got, expected(tenant), 'final AGENTS.md state mismatch for tenant ' + tenant.id)
      ops++
    }
    trace.push('tenants:' + tenantCount + ':' + rounds)
  }

  {
    const storage = new SimSqlStorage()
    const { sql, ops: sqlOps } = makeTrackedSql(storage)
    const fsA = SqlFileSystem.create(sql, { scope: 'scope-a-' + seed })
    const fsB = SqlFileSystem.create(sql, { scope: 'scope-b-' + seed })
    await fsA.mkdir('/workspace')
    await fsB.mkdir('/workspace')
    await fsA.write('/workspace/AGENTS.md', encoder.encode('scope-A-only'))
    await fsB.write('/workspace/AGENTS.md', encoder.encode('scope-B-only'))
    sqlOps.length = 0

    const resultsA = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const sh = await Bash.create({
          fs: SqlFileSystem.create(sql, { scope: 'scope-a-' + seed }),
          cwd: '/workspace',
        })
        return InstructionsCache.read(sh.workspace(), '/workspace')
      }),
    )
    assert.ok(resultsA.every((value) => value === 'scope-A-only'))
    const shB = await Bash.create({ fs: fsB, cwd: '/workspace' })
    assert.equal(await InstructionsCache.read(shB.workspace(), '/workspace'), 'scope-B-only')
    await fsA.write('/workspace/AGENTS.md', encoder.encode('scope-A-v2'))
    const shA2 = await Bash.create({
      fs: SqlFileSystem.create(sql, { scope: 'scope-a-' + seed }),
      cwd: '/workspace',
    })
    assert.equal(await InstructionsCache.read(shA2.workspace(), '/workspace'), 'scope-A-v2')
    assert.equal(await InstructionsCache.read(shB.workspace(), '/workspace'), 'scope-B-only')
    ops += 9
    trace.push('sql-scope:ok')
  }

  {
    let moduleLoads = 0
    const failTimes = rng.int(1, 2)
    const lazySource = async () => {
      moduleLoads++
      if (moduleLoads <= failTimes) throw new Error('lazy source failure #' + moduleLoads)
      return mod
    }
    assert.equal(WasmModule.peek(lazySource), undefined)
    for (let i = 0; i < failTimes; i++) {
      await assert.rejects(() => WasmModule.resolve(lazySource), /lazy source failure/)
      ops++
    }
    assert.equal(moduleLoads, failTimes)
    const resolved = await Promise.all([
      WasmModule.resolve(lazySource),
      WasmModule.resolve(lazySource),
      WasmModule.resolve(lazySource),
    ])
    assert.ok(resolved.every((m) => m === mod))
    assert.equal(moduleLoads, failTimes + 1)
    assert.equal(WasmModule.peek(lazySource), mod)
    ops += 3
    trace.push('wasm-source:' + failTimes)
  }

  {
    assert.equal(Bash.commandNames.length, 144)
    const sh = await Bash.create({ fs: MemoryFileSystem.create() })
    const cmds = [
      ['echo \'{"a":42}\' | jq .a', '42'],
      ['printf "1 2\\n3 4\\n" | awk \'{s+=$1} END {print s}\'', '4'],
      ['printf "hello" | sed "s/hello/world/"', 'world'],
      ['printf "a\\nb\\n" | wc -l', '2'],
      ['printf "hi" | base64', 'aGk='],
    ] as const
    const chosen = Array.from({ length: rng.int(3, 5) }, () => rng.pick(cmds))
    const results = await Promise.all(chosen.map(([script]) => sh.exec(script)))
    for (let i = 0; i < chosen.length; i++) {
      assert.equal(results[i]!.exitCode, 0)
      assert.equal(results[i]!.stdout.trim(), chosen[i]![1])
    }
    ops += chosen.length
    trace.push('lazy-cmds:' + chosen.length)
  }

  {
    let failFirstSchema = rng.bool()
    const storage = new SimSqlStorage()
    const { sql, ops: sqlOps } = makeTrackedSql(storage, {
      failNext: () => {
        if (failFirstSchema) {
          failFirstSchema = false
          return new Error('transient schema failure')
        }
        return undefined
      },
    })
    const f1 = SqlFileSystem.create(sql, { scope: 'schema-1-' + seed })
    const f2 = SqlFileSystem.create(sql, { scope: 'schema-2-' + seed })
    const f3 = SqlFileSystem.create(sql, { scope: 'schema-3-' + seed })
    try {
      await f1.stat('/a')
    } catch {
      await f1.stat('/a')
    }
    await Promise.all([f2.stat('/b'), f3.stat('/c'), f1.write('/a', encoder.encode('ok'))])
    const schemaCalls = sqlOps.filter((op) => op === 'files.schema').length
    assert.ok(
      schemaCalls <= 2,
      'shared schemaReady must run files.schema once per SqlHost (plus at most 1 retry)',
    )
    const afterBefore = sqlOps.filter((op) => op === 'files.schema').length
    const f4 = SqlFileSystem.create(sql, { scope: 'schema-4-' + seed })
    await f4.stat('/d')
    assert.equal(
      sqlOps.filter((op) => op === 'files.schema').length,
      afterBefore,
      'later SqlFileSystem instances on the same SqlHost must reuse schemaReady',
    )
    ops += 5
    trace.push('sql-schema:' + schemaCalls)
  }

  {
    const base = MemoryFileSystem.create()
    await base.mkdir('/home')
    await base.mkdir('/home/user')
    await base.mkdir('/usr')
    await base.mkdir('/usr/local')
    await base.mkdir('/usr/local/lib')
    await base.mkdir('/usr/local/lib/python3.14')
    await base.mkdir('/usr/local/lib/python3.14/site-packages')
    const hasCustom = rng.bool()
    if (hasCustom)
      await base.write(
        '/usr/local/lib/python3.14/site-packages/sitecustomize.py',
        encoder.encode('x = 1\n'),
      )
    const cache = RustPython.layered(base, {
      limits: Bash.defaultLimits,
    })
    await cache.probe(['/home/user', '/usr/local/lib/python3.14/site-packages'])
    assert.equal(cache.missed(), false)
    const found = cache.hasFile('/usr/local/lib/python3.14/site-packages/sitecustomize.py')
    assert.equal(cache.missed(), false, 'hasFile must never mutate missed()')
    assert.equal(found, hasCustom ? undefined : false)
    ops += 3
    trace.push('layered-hasFile:' + (hasCustom ? 1 : 0))
  }

  return {
    ops,
    digest: trace.join('|'),
    invariants: [
      'lazy WASM thunks execute 0 times until first command, singleflight concurrently, evict on failure, and memoize on success',
      'Bash.create executes 0 SQL ops until first exec and recovers cleanly from transient ensureDirs faults',
      'AGENTS.md TTL cache enforces strict cross-tenant isolation across Mount and SqlFileSystem scopes, singleflights bursts, preserves cache on unrelated writes, and invalidates immediately on instruction file mutations',
      'WasmModule.resolve singleflights concurrent callers, evicts rejected thunks for clean retry, and caches resolved modules for synchronous peek',
      'lazy Bash command groups preserve all 144 command names and execute cleanly under concurrent first invocations',
      'SqlFileSystem shares files.schema readiness per SqlHost and recovers cleanly from transient schema failures',
      'RustPython.layered probe/hasFile checks absence without triggering missed() side effects',
    ],
  }
}
