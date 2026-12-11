import assert from 'node:assert/strict'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import test from 'node:test'
import type * as Contracts from '../src/Contracts.ts'
import * as SqlFileSystem from '../src/bash/SqlFileSystem.ts'

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

function memoryHost() {
  const db = new DatabaseSync(':memory:')
  const ops: { mode: string; name: string }[] = []
  const host: Contracts.SqlHost = {
    transaction(_kind, name, statements, mode) {
      ops.push({ mode: mode ?? 'write', name })
      return statements.map(([sqlText, ...params]) => {
        const stmt = db.prepare(sqlText)
        const bound = params.map((value) =>
          value instanceof ArrayBuffer ? new Uint8Array(value) : value,
        ) as SQLInputValue[]
        if (stmt.columns().length > 0) {
          return stmt
            .all(...bound)
            .map((row) =>
              Object.values(row as Record<string, unknown>).map((v) =>
                v instanceof Uint8Array
                  ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)
                  : (v as Contracts.SqlValue),
              ),
            )
        }
        stmt.run(...bound)
        return []
      })
    },
  }
  return { host, ops }
}

test('cached SqlFileSystem answers tree and file reads with zero SQL roundtrips after writeMany', async () => {
  const { host, ops } = memoryHost()
  const fs = SqlFileSystem.create(host, { cache: true, empty: true, scope: 's1' })

  assert.deepEqual(await fs.list('/'), [])
  assert.equal(await fs.stat('/repo'), null)
  assert.equal(ops.length, 0)

  await fs.writeMany(
    ['/repo', '/repo/src', '/repo/src/sub'],
    [
      { data: encode('hello'), mtime: 100, path: '/repo/src/a.ts' },
      { data: encode('world'), mtime: 200, path: '/repo/src/sub/b.ts' },
    ],
  )
  const afterWrite = ops.length

  assert.deepEqual(await fs.list('/'), ['repo'])
  assert.deepEqual(await fs.list('/repo/src'), ['a.ts', 'sub'])
  assert.equal((await fs.stat('/repo/src/a.ts'))?.size, 5)
  assert.equal(decode(await fs.read('/repo/src/a.ts')), 'hello')
  assert.equal(decode(await fs.read('/repo/src/sub/b.ts')), 'world')
  assert.deepEqual(
    (await fs.readMany(['/repo/src/a.ts', '/repo/src/sub/b.ts'])).map((b) =>
      b ? decode(b) : null,
    ),
    ['hello', 'world'],
  )
  assert.equal(ops.length, afterWrite)

  await fs.rename('/repo/src', '/repo/lib')
  const afterRename = ops.length
  assert.equal(await fs.stat('/repo/src'), null)
  assert.equal(decode(await fs.read('/repo/lib/a.ts')), 'hello')
  assert.equal(decode(await fs.read('/repo/lib/sub/b.ts')), 'world')
  assert.equal(ops.length, afterRename)

  await fs.removeTree('/repo')
  const afterRemove = ops.length
  assert.deepEqual(await fs.list('/'), [])
  assert.equal(await fs.stat('/repo/lib/a.ts'), null)
  assert.equal(ops.length, afterRemove)

  const reopened = SqlFileSystem.create(host, { cache: true, scope: 's1' })
  assert.deepEqual(await reopened.list('/'), [])
})
