import type * as Contracts from '../Contracts.ts'
import * as InstructionsCache from '../internal/InstructionsCache.ts'
import {
  FsError,
  normalize,
  resolvePath,
  type FileStat,
  type FileSystem,
  type LinkStat,
  type NewFile,
} from './FileSystem.ts'
import { baseOf, decode, encode, parentOf, writeEach } from './internal/Fs.ts'
import type * as Sources from './Sources.ts'

const filesTable = 'nanocode_files'

const chunksTable = 'nanocode_file_chunks'

const sourcesTable = 'nanocode_file_sources'

const filesSchema = `CREATE TABLE IF NOT EXISTS ${filesTable} (scope TEXT NOT NULL, path TEXT NOT NULL, parent TEXT NOT NULL, kind TEXT NOT NULL, data BLOB, mtime INTEGER NOT NULL, mode INTEGER NOT NULL, PRIMARY KEY (scope, path))`

const parentIndex = `CREATE INDEX IF NOT EXISTS ${filesTable}_parent ON ${filesTable} (scope, parent)`

const linksIndex = `CREATE INDEX IF NOT EXISTS ${filesTable}_links ON ${filesTable} (scope) WHERE kind = 'link'`

const chunksSchema = `CREATE TABLE IF NOT EXISTS ${chunksTable} (scope TEXT NOT NULL, path TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (scope, path, seq))`

const sourcesSchema = `CREATE TABLE IF NOT EXISTS ${sourcesTable} (scope TEXT NOT NULL, path TEXT NOT NULL, source TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (scope, path))`

const sized = `CASE WHEN data IS NULL AND kind = 'file' THEN COALESCE((SELECT s.size FROM ${sourcesTable} s WHERE s.scope = f.scope AND s.path = f.path), (SELECT COALESCE(SUM(length(c.data)), 0) FROM ${chunksTable} c WHERE c.scope = f.scope AND c.path = f.path)) ELSE length(data) END`

const defaultChunkBytes = 1 << 20

const defaultMaxFileBytes = 32 * 1024 * 1024

const stagedBytes = 4 * 1024 * 1024

const stagingPrefix = '//staging'

const breathOperations = 64

const listedMs = 1000

type SchemaState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'running'; readonly promise: Promise<void> }

type LinkState =
  | { readonly kind: 'loading'; readonly promise: Promise<Map<string, string>> }
  | { readonly kind: 'ready'; readonly links: Map<string, string> }
  | { readonly kind: 'unknown' }

const scopeAnchors = new WeakMap<Contracts.SqlHost, Map<string, object>>()
const schemaStates = new WeakMap<Contracts.SqlHost, SchemaState>()

function anchorFor(sql: Contracts.SqlHost, scope: string): object {
  let map = scopeAnchors.get(sql)
  if (!map) {
    map = new Map()
    scopeAnchors.set(sql, map)
  }
  let anchor = map.get(scope)
  if (!anchor) {
    anchor = {}
    map.set(scope, anchor)
  }
  return anchor
}

const reads = new Set([
  'stat',
  'stat.many',
  'get',
  'links',
  'resolve',
  'list',
  'list.many',
  'read.many',
  'children',
  'tail',
])

const batchParams = 500

function chunksOf<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function placeholders(count: number): string {
  return count <= 1 ? '?' : '?, '.repeat(count - 1) + '?'
}

const breathBytes = 4 * 1024 * 1024

function weight(value: Contracts.SqlValue | undefined): number {
  return value instanceof ArrayBuffer
    ? value.byteLength
    : typeof value === 'string'
      ? value.length
      : 0
}

type Kind = 'file' | 'directory' | 'link'

type Meta = {
  kind: Kind
  size: number
  chunked: boolean
  mtime: number
  mode: number
  inline?: Uint8Array
  source?: string
}

type Row = Meta & { data: Uint8Array }

function kindOf(value: Contracts.SqlValue): Kind {
  return value === 'directory' ? 'directory' : value === 'link' ? 'link' : 'file'
}

function bytes(value: Contracts.SqlValue): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value))
    return new Uint8Array(
      (value as ArrayBufferView).buffer,
      (value as ArrayBufferView).byteOffset,
      (value as ArrayBufferView).byteLength,
    )
  if (typeof value === 'string') return encode(value)
  return new Uint8Array()
}

function blob(data: Uint8Array): ArrayBuffer {
  return data.slice().buffer as ArrayBuffer
}

function joined(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0]!
  const out = new Uint8Array(size)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export type SqlFileSystem = FileSystem &
  Required<
    Pick<
      FileSystem,
      | 'chmod'
      | 'listMany'
      | 'lstat'
      | 'readMany'
      | 'readlink'
      | 'statMany'
      | 'symlink'
      | 'utimes'
      | 'writeMany'
    >
  > & {
    readonly maxFileBytes: number
    readonly scope: string
  }

export function create(sql: Contracts.SqlHost, options: create.Options = {}): SqlFileSystem {
  const scope = options.scope ?? ''
  const anchor = anchorFor(sql, scope)
  const maxFileBytes = options.maxFileBytes ?? defaultMaxFileBytes
  const chunkBytes =
    sql.value_limit === undefined
      ? defaultChunkBytes
      : Math.min(defaultChunkBytes, Math.max(4096, Math.floor(sql.value_limit / 2)))
  let knownEmpty = options.empty === true
  let linkState: LinkState = knownEmpty ? { kind: 'ready', links: new Map() } : { kind: 'unknown' }
  const listed = new Map<string, Meta>()
  let listedAt = 0
  let version = 0
  let operations = 0
  let moved = 0

  async function breathe(
    statements: Contracts.Statement[],
    results: Contracts.SqlValue[][][],
  ): Promise<void> {
    operations++
    for (const statement of statements)
      for (let index = 1; index < statement.length; index++) moved += weight(statement[index])
    for (const rows of results)
      for (const row of rows ?? []) for (const value of row) moved += weight(value)
    if (operations < breathOperations && moved < breathBytes) return
    operations = 0
    moved = 0
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }

  async function ensureSchema(): Promise<void> {
    const current = schemaStates.get(sql) ?? { kind: 'idle' as const }
    if (current.kind === 'ready') return
    if (current.kind === 'running') {
      await current.promise
      return
    }
    const promise = Promise.resolve(
      sql.transaction(
        'store',
        'files.schema',
        [[filesSchema], [parentIndex], [linksIndex], [chunksSchema], [sourcesSchema]],
        'schema',
      ),
    ).then(
      () => {
        schemaStates.set(sql, { kind: 'ready' })
      },
      (error: unknown) => {
        const latest = schemaStates.get(sql)
        if (latest?.kind === 'running' && latest.promise === promise)
          schemaStates.set(sql, { kind: 'idle' })
        throw error
      },
    )
    schemaStates.set(sql, { kind: 'running', promise })
    await promise
  }

  async function run(
    operation: string,
    statements: Contracts.Statement[],
  ): Promise<Contracts.SqlValue[][][]> {
    const read = reads.has(operation)
    if (!read) knownEmpty = false
    await ensureSchema()
    if (!read) {
      version++
      listed.clear()
    }
    const results = await sql.transaction(
      'store',
      `files.${operation}`,
      statements,
      read ? 'read' : 'write',
    )
    await breathe(statements, results)
    return results
  }

  async function metaOf(path: string, inline = false): Promise<Meta | undefined> {
    if (path === '/')
      return { kind: 'directory', size: 4096, chunked: false, mtime: 0, mode: 0o755 }
    if (knownEmpty) return undefined
    if (!inline && listed.size) {
      if (Date.now() - listedAt > listedMs) listed.clear()
      const cached = listed.get(path)
      if (cached) return cached
    }
    const [rows] = await run('stat', [
      [
        `SELECT kind, ${sized}, data IS NULL, mtime, mode, CASE WHEN ? THEN data END, (SELECT s.source FROM ${sourcesTable} s WHERE s.scope = f.scope AND s.path = f.path) FROM ${filesTable} f WHERE scope = ? AND path = ?`,
        inline ? 1 : 0,
        scope,
        path,
      ],
    ])
    const row = rows?.[0]
    if (!row) return undefined
    const kind = kindOf(row[0] ?? null)
    const chunked = kind === 'file' && Number(row[2]) === 1
    return {
      kind,
      size: Number(row[1] ?? 0),
      chunked,
      mtime: Number(row[3]),
      mode: Number(row[4]),
      ...(inline && !chunked ? { inline: bytes(row[5] ?? null) } : {}),
      ...(typeof row[6] === 'string' ? { source: row[6] } : {}),
    }
  }

  async function rowOf(path: string): Promise<Row | undefined> {
    if (path === '/')
      return {
        kind: 'directory',
        size: 4096,
        chunked: false,
        data: new Uint8Array(),
        mtime: 0,
        mode: 0o755,
      }
    if (knownEmpty) return undefined
    const [rows, chunks, remote] = await run('get', [
      [
        `SELECT kind, data, mtime, mode FROM ${filesTable} WHERE scope = ? AND path = ?`,
        scope,
        path,
      ],
      [`SELECT data FROM ${chunksTable} WHERE scope = ? AND path = ? ORDER BY seq`, scope, path],
      [`SELECT source, size FROM ${sourcesTable} WHERE scope = ? AND path = ?`, scope, path],
    ])
    const row = rows?.[0]
    if (!row) return undefined
    const kind = kindOf(row[0] ?? null)
    const source = remote?.[0]
    if (kind === 'file' && source) {
      const data = await fetched(path, String(source[0]), Number(source[1]))
      return {
        kind,
        size: data.length,
        chunked: false,
        data,
        mtime: Number(row[2]),
        mode: Number(row[3]),
      }
    }
    const chunked = kind === 'file' && row[1] === null && Boolean(chunks?.length)
    const parts = chunked
      ? chunks!.map((chunk) => bytes(chunk[0] ?? null))
      : [bytes(row[1] ?? null)]
    const size = parts.reduce((total, part) => total + part.length, 0)
    return {
      kind,
      size,
      chunked,
      data: joined(parts, size),
      mtime: Number(row[2]),
      mode: Number(row[3]),
    }
  }

  async function loadLinks(): Promise<Map<string, string>> {
    if (linkState.kind === 'ready') return linkState.links
    if (linkState.kind === 'loading') return linkState.promise
    const promise = run('links', [
      [`SELECT path, data FROM ${filesTable} WHERE scope = ? AND kind = 'link'`, scope],
    ]).then(
      ([rows]) => {
        const links = new Map<string, string>()
        for (const row of rows ?? []) links.set(String(row[0]), decode(bytes(row[1] ?? null)))
        linkState = { kind: 'ready', links }
        return links
      },
      (error: unknown) => {
        if (linkState.kind === 'loading' && linkState.promise === promise)
          linkState = { kind: 'unknown' }
        throw error
      },
    )
    linkState = { kind: 'loading', promise }
    return promise
  }

  async function real(path: string, follow = true): Promise<string> {
    const normal = normalize(path)
    const links = await loadLinks()
    if (!links.size) return normal
    let parts = normal.split('/').filter(Boolean)
    for (let hops = 0; ; hops++) {
      const limit = parts.length - (follow ? 0 : 1)
      let matchIndex = -1
      let matchTarget: string | undefined
      let prefix = ''
      for (let i = 0; i < limit; i++) {
        prefix += '/' + parts[i]!
        const target = links.get(prefix)
        if (target !== undefined) {
          matchIndex = i
          matchTarget = target
          break
        }
      }
      if (matchTarget === undefined) break
      if (hops >= 40) throw new FsError('ELOOP', path)
      const resolvedTarget = resolvePath('/' + parts.slice(0, matchIndex).join('/'), matchTarget)
      parts = [...resolvedTarget.split('/').filter(Boolean), ...parts.slice(matchIndex + 1)]
    }
    return '/' + parts.join('/')
  }

  async function resolved(path: string, follow = true): Promise<string | null> {
    try {
      return await real(path, follow)
    } catch (error) {
      if (error instanceof FsError && error.code === 'ELOOP') return null
      throw error
    }
  }

  async function directory(path: string): Promise<void> {
    const row = await metaOf(await real(path))
    if (!row) throw new FsError('ENOENT', path)
    if (row.kind !== 'directory') throw new FsError('ENOTDIR', path)
  }

  function insert(
    path: string,
    kind: Kind,
    data: Uint8Array | null,
    mode: number,
    mtime = Date.now(),
  ): Contracts.Statement {
    return [
      `INSERT OR REPLACE INTO ${filesTable} (scope, path, parent, kind, data, mtime, mode) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      scope,
      path,
      parentOf(path),
      kind,
      data ? blob(data) : null,
      mtime,
      mode,
    ]
  }

  function drop(path: string): Contracts.Statement[] {
    return [
      [`DELETE FROM ${chunksTable} WHERE scope = ? AND path = ?`, scope, path],
      [`DELETE FROM ${sourcesTable} WHERE scope = ? AND path = ?`, scope, path],
    ]
  }

  async function fetched(path: string, source: string, size: number): Promise<Uint8Array> {
    if (!options.sources)
      throw new Error(
        path + ': its contents are at ' + source + ', which this filesystem cannot read',
      )
    return options.sources.read(source, size)
  }

  function chunkStatements(path: string, data: Uint8Array, first: number): Contracts.Statement[] {
    const statements: Contracts.Statement[] = []
    for (let offset = 0, seq = first; offset < data.length; offset += chunkBytes, seq++)
      statements.push([
        `INSERT OR REPLACE INTO ${chunksTable} (scope, path, seq, data) VALUES (?, ?, ?, ?)`,
        scope,
        path,
        seq,
        blob(data.subarray(offset, offset + chunkBytes)),
      ])
    return statements
  }

  async function staged(target: string, data: Uint8Array, mode: number): Promise<void> {
    const staging = stagingPrefix + target
    await run('write.stage', drop(staging))
    try {
      const step = Math.max(1, Math.floor(stagedBytes / chunkBytes)) * chunkBytes
      for (let offset = 0; offset < data.length; offset += step)
        await run(
          'write.chunk',
          chunkStatements(staging, data.subarray(offset, offset + step), offset / chunkBytes),
        )
      await run('write', [
        ...drop(target),
        insert(target, 'file', null, mode),
        [`UPDATE ${chunksTable} SET path = ? WHERE scope = ? AND path = ?`, target, scope, staging],
      ])
    } catch (error) {
      await run('write.unstage', drop(staging)).catch(() => {})
      throw error
    }
  }

  const fs: SqlFileSystem = {
    maxFileBytes,
    scope,

    async stat(path: string): Promise<FileStat | null> {
      const target = await resolved(path)
      const row = target === null ? undefined : await metaOf(target)
      if (!row || row.kind === 'link') return null
      return {
        kind: row.kind,
        size: row.kind === 'file' ? row.size : 4096,
        mtime: row.mtime,
        mode: row.mode,
      }
    },

    async statMany(paths: readonly string[]): Promise<(FileStat | null)[]> {
      if (!paths.length) return []
      const targets = await Promise.all(paths.map((path) => resolved(path)))
      if (knownEmpty)
        return targets.map((target) =>
          target === '/' ? { kind: 'directory', mode: 0o755, mtime: 0, size: 4096 } : null,
        )
      if (listed.size && Date.now() - listedAt > listedMs) listed.clear()
      const missing: string[] = []
      const seen = new Set<string>()
      for (const target of targets) {
        if (!target || target === '/' || listed.has(target) || seen.has(target)) continue
        seen.add(target)
        missing.push(target)
      }
      const fetchedMeta = new Map<string, Meta>()
      if (missing.length) {
        const statements: Contracts.Statement[] = chunksOf(missing, batchParams).map((chunk) => [
          `SELECT path, kind, ${sized}, data IS NULL, mtime, mode FROM ${filesTable} f WHERE scope = ? AND path IN (${placeholders(chunk.length)})`,
          scope,
          ...chunk,
        ])
        for (const rows of await run('stat.many', statements))
          for (const row of rows ?? []) {
            const kind = kindOf(row[1] ?? null)
            fetchedMeta.set(String(row[0]), {
              chunked: kind === 'file' && Number(row[3]) === 1,
              kind,
              mode: Number(row[5]),
              mtime: Number(row[4]),
              size: Number(row[2] ?? 0),
            })
          }
      }
      return targets.map((target) => {
        if (target === null) return null
        if (target === '/') return { kind: 'directory', mode: 0o755, mtime: 0, size: 4096 }
        const row = listed.get(target) ?? fetchedMeta.get(target)
        if (!row || row.kind === 'link') return null
        return {
          kind: row.kind,
          mode: row.mode,
          mtime: row.mtime,
          size: row.kind === 'file' ? row.size : 4096,
        }
      })
    },

    async read(path: string): Promise<Uint8Array> {
      const row = await rowOf(await real(path))
      if (!row || row.kind === 'link') throw new FsError('ENOENT', path)
      if (row.kind !== 'file') throw new FsError('EISDIR', path)
      return row.data
    },

    async readMany(paths: readonly string[]): Promise<(Uint8Array | null)[]> {
      if (!paths.length) return []
      const targets = await Promise.all(paths.map((path) => resolved(path)))
      if (knownEmpty) return targets.map(() => null)
      const unique = [...new Set(targets.filter((t): t is string => t !== null && t !== '/'))]
      if (!unique.length) return targets.map(() => null)
      const groups = chunksOf(unique, batchParams)
      const statements: Contracts.Statement[] = []
      for (const group of groups) {
        const marks = placeholders(group.length)
        statements.push(
          [
            `SELECT path, kind, data FROM ${filesTable} WHERE scope = ? AND path IN (${marks})`,
            scope,
            ...group,
          ],
          [
            `SELECT path, data FROM ${chunksTable} WHERE scope = ? AND path IN (${marks}) ORDER BY path, seq`,
            scope,
            ...group,
          ],
          [
            `SELECT path, source, size FROM ${sourcesTable} WHERE scope = ? AND path IN (${marks})`,
            scope,
            ...group,
          ],
        )
      }
      const results = await run('read.many', statements)
      const filesMap = new Map<string, { data: Contracts.SqlValue; kind: Kind }>()
      const chunksMap = new Map<string, Uint8Array[]>()
      const sourcesMap = new Map<string, { size: number; source: string }>()
      for (let i = 0; i < groups.length; i++) {
        for (const row of results[i * 3] ?? [])
          filesMap.set(String(row[0]), { data: row[2] ?? null, kind: kindOf(row[1] ?? null) })
        for (const row of results[i * 3 + 1] ?? []) {
          const key = String(row[0])
          let parts = chunksMap.get(key)
          if (!parts) {
            parts = []
            chunksMap.set(key, parts)
          }
          parts.push(bytes(row[1] ?? null))
        }
        for (const row of results[i * 3 + 2] ?? [])
          sourcesMap.set(String(row[0]), { size: Number(row[2]), source: String(row[1]) })
      }
      const dataByPath = new Map<string, Uint8Array>()
      const remotes: Promise<void>[] = []
      for (const [path, entry] of filesMap) {
        if (entry.kind !== 'file') continue
        const source = sourcesMap.get(path)
        if (source) {
          remotes.push(
            fetched(path, source.source, source.size).then((data) => {
              dataByPath.set(path, data)
            }),
          )
          continue
        }
        const chunkParts = entry.data === null ? chunksMap.get(path) : undefined
        if (chunkParts?.length) {
          const size = chunkParts.reduce((total, part) => total + part.length, 0)
          dataByPath.set(path, joined(chunkParts, size))
        } else {
          dataByPath.set(path, bytes(entry.data))
        }
      }
      if (remotes.length) await Promise.all(remotes)
      return targets.map((target) => (target === null ? null : (dataByPath.get(target) ?? null)))
    },

    async write(path: string, data: Uint8Array, append = false): Promise<void> {
      const target = await real(path)
      if (target === '/') throw new FsError('EISDIR', path)
      await directory(parentOf(target))
      const existing = await metaOf(target, append)
      if (existing?.kind === 'directory') throw new FsError('EISDIR', path)
      if (existing?.kind === 'link') throw new FsError('ENOENT', path)
      const mode = existing?.mode ?? 0o644
      if (!append || !existing) {
        if (data.length > maxFileBytes) throw new FsError('EFBIG', path)
        if (data.length <= chunkBytes)
          await run('write', [...drop(target), insert(target, 'file', data, mode)])
        else if (data.length <= stagedBytes)
          await run('write', [
            ...drop(target),
            insert(target, 'file', null, mode),
            ...chunkStatements(target, data, 0),
          ])
        else await staged(target, data, mode)
        if (InstructionsCache.isInstructionFile(target))
          InstructionsCache.invalidate(anchor, target)
        return
      }
      if (!data.length) return
      if (existing.size + data.length > maxFileBytes) throw new FsError('EFBIG', path)
      if (existing.source) {
        const current = await fetched(target, existing.source, existing.size)
        return fs.write(target, joined([current, data], current.length + data.length))
      }
      if (!existing.chunked) {
        const current = existing.inline ?? new Uint8Array()
        const content = joined([current, data], current.length + data.length)
        if (content.length <= chunkBytes)
          await run('write', [insert(target, 'file', content, mode)])
        else if (content.length <= stagedBytes)
          await run('append', [
            insert(target, 'file', null, mode),
            ...chunkStatements(target, content, 0),
          ])
        else await staged(target, content, mode)
        if (InstructionsCache.isInstructionFile(target))
          InstructionsCache.invalidate(anchor, target)
        return
      }
      const [last] = await run('tail', [
        [
          `SELECT seq, data FROM ${chunksTable} WHERE scope = ? AND path = ? ORDER BY seq DESC LIMIT 1`,
          scope,
          target,
        ],
      ])
      const seq = last?.[0] ? Number(last[0][0]) : 0
      const tail = last?.[0] ? bytes(last[0][1] ?? null) : new Uint8Array()
      const fill = tail.length < chunkBytes
      await run('append', [
        [
          `UPDATE ${filesTable} SET mtime = ? WHERE scope = ? AND path = ?`,
          Date.now(),
          scope,
          target,
        ],
        ...chunkStatements(
          target,
          fill ? joined([tail, data], tail.length + data.length) : data,
          fill ? seq : seq + 1,
        ),
      ])
      if (InstructionsCache.isInstructionFile(target)) InstructionsCache.invalidate(anchor, target)
    },

    async writeMany(dirs: string[], files: NewFile[]): Promise<string[]> {
      if ((await loadLinks()).size) return writeEach(fs, dirs, files)
      const refused: string[] = []
      let batch: Contracts.Statement[] = dirs
        .filter((dir) => dir !== '/')
        .map((dir) => [
          `INSERT OR IGNORE INTO ${filesTable} (scope, path, parent, kind, data, mtime, mode) VALUES (?, ?, ?, 'directory', NULL, ?, ?)`,
          scope,
          dir,
          parentOf(dir),
          Date.now(),
          0o755,
        ])
      let bytes = 0
      const flush = async () => {
        if (batch.length) await run('write.many', batch)
        batch = []
        bytes = 0
      }
      for (const file of files) {
        if (file.data.length > maxFileBytes) {
          refused.push(file.path)
          continue
        }
        if (options.sources && file.source) {
          options.sources.prime(file.source, file.data)
          batch.push(...drop(file.path), insert(file.path, 'file', null, 0o644, file.mtime), [
            `INSERT INTO ${sourcesTable} (scope, path, source, size) VALUES (?, ?, ?, ?)`,
            scope,
            file.path,
            file.source,
            file.data.length,
          ])
          continue
        }
        if (file.data.length > stagedBytes) {
          await flush()
          await staged(file.path, file.data, 0o644)
          await run('utimes', [
            [
              `UPDATE ${filesTable} SET mtime = ? WHERE scope = ? AND path = ?`,
              file.mtime,
              scope,
              file.path,
            ],
          ])
          continue
        }
        if (bytes + file.data.length > stagedBytes) await flush()
        batch.push(...drop(file.path))
        if (file.data.length <= chunkBytes)
          batch.push(insert(file.path, 'file', file.data, 0o644, file.mtime))
        else
          batch.push(
            insert(file.path, 'file', null, 0o644, file.mtime),
            ...chunkStatements(file.path, file.data, 0),
          )
        bytes += file.data.length
      }
      await flush()
      for (const file of files)
        if (InstructionsCache.isInstructionFile(file.path))
          InstructionsCache.invalidate(anchor, file.path)
      return refused
    },

    async list(path: string): Promise<string[]> {
      const target = await real(path)
      if (knownEmpty) {
        if (target !== '/') throw new FsError('ENOENT', path)
        return []
      }
      const generation = version
      const listQuery: Contracts.Statement = [
        `SELECT path, kind, ${sized}, data IS NULL, mtime, mode FROM ${filesTable} f WHERE scope = ? AND parent = ?`,
        scope,
        target,
      ]
      let rows: Contracts.SqlValue[][] | undefined
      if (target === '/') {
        const [children] = await run('list', [listQuery])
        rows = children
      } else {
        const cached = Date.now() - listedAt <= listedMs ? listed.get(target) : undefined
        if (cached) {
          if (cached.kind !== 'directory') throw new FsError('ENOTDIR', path)
          const [children] = await run('list', [listQuery])
          rows = children
        } else {
          const [metaRows, children] = await run('list', [
            [`SELECT kind FROM ${filesTable} WHERE scope = ? AND path = ?`, scope, target],
            listQuery,
          ])
          const row = metaRows?.[0]
          if (!row) throw new FsError('ENOENT', path)
          if (kindOf(row[0] ?? null) !== 'directory') throw new FsError('ENOTDIR', path)
          rows = children
        }
      }
      if (Date.now() - listedAt > listedMs) listed.clear()
      listedAt = Date.now()
      if (generation === version)
        for (const row of rows ?? []) {
          const kind = kindOf(row[1] ?? null)
          listed.set(String(row[0]), {
            kind,
            size: Number(row[2] ?? 0),
            chunked: kind === 'file' && Number(row[3]) === 1,
            mtime: Number(row[4]),
            mode: Number(row[5]),
          })
        }
      return (rows ?? [])
        .map((row) => baseOf(String(row[0])))
        .filter(Boolean)
        .sort()
    },

    async listMany(paths: readonly string[]): Promise<(string[] | null)[]> {
      if (!paths.length) return []
      const targets = await Promise.all(paths.map((path) => resolved(path)))
      if (knownEmpty) return targets.map((target) => (target === '/' ? [] : null))
      const generation = version
      if (listed.size && Date.now() - listedAt > listedMs) listed.clear()
      const unique = [...new Set(targets.filter((t): t is string => t !== null))]
      const needMeta: string[] = []
      const needChildren: string[] = []
      const validDirs = new Set<string>(['/'])
      for (const target of unique) {
        if (target === '/') {
          needChildren.push(target)
          continue
        }
        const cached = listed.get(target)
        if (cached) {
          if (cached.kind === 'directory') {
            validDirs.add(target)
            needChildren.push(target)
          }
        } else {
          needMeta.push(target)
          needChildren.push(target)
        }
      }
      const metaChunks = chunksOf(needMeta, batchParams)
      const childChunks = chunksOf(needChildren, batchParams)
      const statements: Contracts.Statement[] = [
        ...metaChunks.map(
          (chunk): Contracts.Statement => [
            `SELECT path, kind FROM ${filesTable} WHERE scope = ? AND path IN (${placeholders(chunk.length)})`,
            scope,
            ...chunk,
          ],
        ),
        ...childChunks.map(
          (chunk): Contracts.Statement => [
            `SELECT parent, path, kind, ${sized}, data IS NULL, mtime, mode FROM ${filesTable} f WHERE scope = ? AND parent IN (${placeholders(chunk.length)})`,
            scope,
            ...chunk,
          ],
        ),
      ]
      const byParent = new Map<string, string[]>()
      if (statements.length) {
        const results = await run('list.many', statements)
        for (let i = 0; i < metaChunks.length; i++)
          for (const row of results[i] ?? [])
            if (kindOf(row[1] ?? null) === 'directory') validDirs.add(String(row[0]))
        if (Date.now() - listedAt > listedMs) listed.clear()
        if (childChunks.length) listedAt = Date.now()
        for (let i = 0; i < childChunks.length; i++)
          for (const row of results[metaChunks.length + i] ?? []) {
            const parent = String(row[0])
            const childPath = String(row[1])
            const kind = kindOf(row[2] ?? null)
            const name = baseOf(childPath)
            if (name) {
              let names = byParent.get(parent)
              if (!names) {
                names = []
                byParent.set(parent, names)
              }
              names.push(name)
            }
            if (generation === version)
              listed.set(childPath, {
                chunked: kind === 'file' && Number(row[4]) === 1,
                kind,
                mode: Number(row[6]),
                mtime: Number(row[5]),
                size: Number(row[3] ?? 0),
              })
          }
      }
      return targets.map((target) => {
        if (target === null || !validDirs.has(target)) return null
        return (byParent.get(target) ?? []).slice().sort()
      })
    },

    async mkdir(path: string): Promise<void> {
      const target = await real(path, false)
      await directory(parentOf(target))
      if (await metaOf(target)) throw new FsError('EEXIST', path)
      await run('mkdir', [insert(target, 'directory', null, 0o755)])
    },

    async remove(path: string): Promise<void> {
      const target = await real(path, false)
      if (target === '/') throw new FsError('EINVAL', path)
      const row = await metaOf(target)
      if (!row) throw new FsError('ENOENT', path)
      if (row.kind === 'directory') {
        const [children] = await run('children', [
          [`SELECT 1 FROM ${filesTable} WHERE scope = ? AND parent = ? LIMIT 1`, scope, target],
        ])
        if (children?.length) throw new FsError('ENOTEMPTY', path)
      }
      await run('remove', [
        [`DELETE FROM ${filesTable} WHERE scope = ? AND path = ?`, scope, target],
        ...drop(target),
      ])
      if (row.kind === 'link' && linkState.kind === 'ready') linkState.links.delete(target)
      if (row.kind === 'directory' || InstructionsCache.isInstructionFile(target))
        InstructionsCache.invalidate(anchor, target)
    },

    async chmod(path: string, mode: number): Promise<void> {
      const target = await real(path)
      const row = await metaOf(target)
      if (!row || row.kind === 'link') throw new FsError('ENOENT', path)
      await run('chmod', [
        [
          `UPDATE ${filesTable} SET mode = ? WHERE scope = ? AND path = ?`,
          mode & 0o7777,
          scope,
          target,
        ],
      ])
    },

    async utimes(path: string, mtime: number): Promise<void> {
      const target = await real(path)
      const row = await metaOf(target)
      if (!row || row.kind === 'link') throw new FsError('ENOENT', path)
      await run('utimes', [
        [
          `UPDATE ${filesTable} SET mtime = ? WHERE scope = ? AND path = ?`,
          Math.floor(mtime),
          scope,
          target,
        ],
      ])
    },

    async symlink(target: string, path: string): Promise<void> {
      const link = await real(path, false)
      if (link === '/') throw new FsError('EEXIST', path)
      await directory(parentOf(link))
      if (await metaOf(link)) throw new FsError('EEXIST', path)
      await run('symlink', [insert(link, 'link', encode(target), 0o777)])
      if (linkState.kind === 'ready') linkState.links.set(link, target)
      else linkState = { kind: 'unknown' }
    },

    async readlink(path: string): Promise<string | null> {
      const link = await resolved(path, false)
      if (link === null) return null
      return (await loadLinks()).get(link) ?? null
    },

    async lstat(path: string): Promise<LinkStat | null> {
      const link = await resolved(path, false)
      const meta = link === null ? undefined : await metaOf(link)
      if (!meta) return null
      if (meta.kind !== 'link')
        return {
          kind: meta.kind,
          mode: meta.mode,
          mtime: meta.mtime,
          size: meta.kind === 'file' ? meta.size : 4096,
        }
      const target = (await loadLinks()).get(link!)
      if (target === undefined) return null
      return {
        kind: 'symlink',
        mode: 0o777,
        mtime: meta.mtime,
        size: encode(target).length,
        target,
      }
    },

    async rename(from: string, to: string): Promise<void> {
      const source = await real(from, false)
      const target = await real(to, false)
      if (target === source) return
      if (target.startsWith(source + '/') || source === '/') throw new FsError('EINVAL', to)
      const node = await metaOf(source)
      if (!node) throw new FsError('ENOENT', from)
      await directory(parentOf(target))
      const existing = await metaOf(target)
      if (existing?.kind === 'directory') throw new FsError('EISDIR', to)
      if (node.kind === 'directory' && existing) throw new FsError('ENOTDIR', to)
      const within = '(path = ? OR substr(path, 1, ?) = ?)'
      const subtree = [source, source.length + 1, source + '/']
      const tail = source.length + 1
      await run('rename', [
        [`DELETE FROM ${filesTable} WHERE scope = ? AND path = ?`, scope, target],
        ...drop(target),
        [
          `UPDATE ${filesTable} SET parent = CASE WHEN path = ? THEN ? ELSE ? || substr(parent, ?) END, path = ? || substr(path, ?) WHERE scope = ? AND ${within}`,
          source,
          parentOf(target),
          target,
          tail,
          target,
          tail,
          scope,
          ...subtree,
        ],
        [
          `UPDATE ${chunksTable} SET path = ? || substr(path, ?) WHERE scope = ? AND ${within}`,
          target,
          tail,
          scope,
          ...subtree,
        ],
        [
          `UPDATE ${sourcesTable} SET path = ? || substr(path, ?) WHERE scope = ? AND ${within}`,
          target,
          tail,
          scope,
          ...subtree,
        ],
      ])
      if (node.kind === 'link' || node.kind === 'directory' || existing?.kind === 'link')
        linkState = { kind: 'unknown' }
      if (
        node.kind === 'directory' ||
        InstructionsCache.isInstructionFile(source) ||
        InstructionsCache.isInstructionFile(target)
      ) {
        InstructionsCache.invalidate(anchor, source)
        InstructionsCache.invalidate(anchor, target)
      }
    },
  }

  InstructionsCache.attachAnchor(fs, (path) => ({ owner: anchor, path }))
  return fs
}

export declare namespace create {
  type Options = {
    empty?: boolean | undefined
    maxFileBytes?: number | undefined
    scope?: string | undefined
    sources?: Sources.Sources | undefined
  }
}
