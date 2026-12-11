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

const sized = `CASE WHEN f.data IS NULL AND f.kind = 'file' THEN COALESCE((SELECT s.size FROM ${sourcesTable} s WHERE s.scope = f.scope AND s.path = f.path), (SELECT COALESCE(SUM(length(c.data)), 0) FROM ${chunksTable} c WHERE c.scope = f.scope AND c.path = f.path)) ELSE length(f.data) END`

const defaultChunkBytes = 1 << 20

const defaultMaxFileBytes = 32 * 1024 * 1024

const stagedBytes = 4 * 1024 * 1024

const stagingPrefix = '//staging'

const breathOperations = 64

const listedMs = 1000

const casPrefix = 'cas:'

const defaultExternalThresholdBytes = 32 * 1024

const contentCacheMaxBytes = 32 * 1024 * 1024

const contentCacheEntryMaxBytes = 4 * 1024 * 1024

const multiRowMaxDirs = 18

const multiRowMaxFiles = 14

const multiRowMaxInlineBytes = 512 * 1024

type SchemaState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'running'; readonly promise: Promise<void> }

type LinkState =
  | { readonly kind: 'loading'; readonly promise: Promise<Map<string, string>> }
  | { readonly kind: 'ready'; readonly links: Map<string, string> }
  | { readonly kind: 'unknown' }

type Tree = {
  children: Map<string, Set<string>>
  nodes: Map<string, Meta>
}

type TreeState =
  | { readonly kind: 'loading'; readonly promise: Promise<Tree> }
  | { readonly kind: 'ready'; readonly tree: Tree }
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
  'tree',
])

const batchParams = 90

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

async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy =
    data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? (data.buffer as ArrayBuffer)
      : data.slice().buffer
  const hash = await crypto.subtle.digest('SHA-256', copy)
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function expandVirtualDirs(dirs: readonly string[] | undefined): string[] {
  if (!dirs?.length) return []
  const set = new Set<string>()
  for (const raw of dirs) {
    const clean = normalize(raw)
    if (clean === '/') continue
    const parts = clean.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur += '/' + part
      set.add(cur)
    }
  }
  return [...set].sort((a, b) => a.length - b.length || a.localeCompare(b))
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

export type BlobStore = {
  get(digest: string): Promise<Uint8Array | null>
  put(digest: string, data: Uint8Array): Promise<void>
}

export type SqlFileSystem = FileSystem & {
  cacheBytes(): number
  evictCache(targetBytes?: number): void
} & Required<
    Pick<
      FileSystem,
      | 'chmod'
      | 'listMany'
      | 'lstat'
      | 'readMany'
      | 'readlink'
      | 'removeTree'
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
  const cached = options.cache === true
  const maxCacheBytes = options.cacheMaxBytes ?? contentCacheMaxBytes
  const blobs = options.blobs
  const externalThreshold = options.externalThresholdBytes ?? defaultExternalThresholdBytes
  let knownEmpty = options.empty === true
  const virtualList = knownEmpty ? expandVirtualDirs(options.virtualDirs) : []
  const virtualSet = new Set<string>(virtualList)
  let virtualPending = virtualList.length > 0
  let linkState: LinkState = knownEmpty ? { kind: 'ready', links: new Map() } : { kind: 'unknown' }
  const initialTree = (): Tree => {
    const tree: Tree = { children: new Map([['/', new Set()]]), nodes: new Map() }
    for (const dir of virtualList) {
      tree.nodes.set(dir, { chunked: false, kind: 'directory', mode: 0o755, mtime: 0, size: 4096 })
      const parent = parentOf(dir)
      let siblings = tree.children.get(parent)
      if (!siblings) {
        siblings = new Set()
        tree.children.set(parent, siblings)
      }
      siblings.add(dir)
      if (!tree.children.has(dir)) tree.children.set(dir, new Set())
    }
    return tree
  }
  let treeState: TreeState =
    cached && knownEmpty ? { kind: 'ready', tree: initialTree() } : { kind: 'unknown' }
  const contentCache = new Map<string, Uint8Array>()
  let contentCacheBytes = 0
  const listed = new Map<string, Meta>()
  let listedAt = 0
  let version = 0
  let operations = 0
  let moved = 0

  function contentGet(path: string): Uint8Array | undefined {
    if (!cached) return undefined
    const hit = contentCache.get(path)
    if (!hit) return undefined
    contentCache.delete(path)
    contentCache.set(path, hit)
    return hit
  }

  function contentDelete(path: string): void {
    const prev = contentCache.get(path)
    if (!prev) return
    contentCache.delete(path)
    contentCacheBytes -= prev.length
  }

  function contentDeleteSubtree(prefix: string): void {
    contentDelete(prefix)
    const slash = prefix + '/'
    for (const [key, value] of contentCache) {
      if (!key.startsWith(slash)) continue
      contentCache.delete(key)
      contentCacheBytes -= value.length
    }
  }

  function contentPut(path: string, data: Uint8Array): void {
    if (!cached) return
    contentDelete(path)
    if (data.length > contentCacheEntryMaxBytes) return
    while (contentCacheBytes + data.length > maxCacheBytes && contentCache.size > 0) {
      const oldest = contentCache.keys().next().value
      if (oldest === undefined) break
      contentDelete(oldest)
    }
    if (contentCacheBytes + data.length <= maxCacheBytes) {
      contentCache.set(path, data)
      contentCacheBytes += data.length
    }
  }

  function clearCaches(): void {
    if (!cached) return
    treeState = { kind: 'unknown' }
    contentCache.clear()
    contentCacheBytes = 0
  }

  function treePut(tree: Tree, path: string, meta: Meta): void {
    tree.nodes.set(path, meta)
    const parent = parentOf(path)
    let siblings = tree.children.get(parent)
    if (!siblings) {
      siblings = new Set()
      tree.children.set(parent, siblings)
    }
    siblings.add(path)
    if (meta.kind === 'directory' && !tree.children.has(path)) tree.children.set(path, new Set())
  }

  function treeDelete(tree: Tree, path: string): void {
    tree.nodes.delete(path)
    tree.children.get(parentOf(path))?.delete(path)
    tree.children.delete(path)
  }

  function treeDeleteSubtree(tree: Tree, prefix: string): void {
    treeDelete(tree, prefix)
    const slash = prefix + '/'
    for (const key of tree.nodes.keys()) {
      if (key.startsWith(slash)) tree.nodes.delete(key)
    }
    for (const key of tree.children.keys()) {
      if (key.startsWith(slash)) tree.children.delete(key)
    }
  }

  async function loadTree(): Promise<Tree> {
    if (treeState.kind === 'ready') return treeState.tree
    if (treeState.kind === 'loading') return treeState.promise
    const promise = run('tree', [
      [
        `SELECT f.path, f.parent, f.kind, ${sized}, f.data IS NULL, f.mtime, f.mode, s.source FROM ${filesTable} f LEFT JOIN ${sourcesTable} s ON s.scope = f.scope AND s.path = f.path WHERE f.scope = ?`,
        scope,
      ],
    ]).then(
      ([rows]) => {
        const nodes = new Map<string, Meta>()
        const children = new Map<string, Set<string>>([['/', new Set()]])
        let hasLinks = false
        for (const row of rows ?? []) {
          const path = String(row[0])
          const parent = String(row[1])
          const kind = kindOf(row[2] ?? null)
          if (kind === 'link') hasLinks = true
          const chunked = kind === 'file' && Number(row[4]) === 1
          const meta: Meta = {
            chunked,
            kind,
            mode: Number(row[6]),
            mtime: Number(row[5]),
            size: Number(row[3] ?? 0),
            ...(typeof row[7] === 'string' ? { source: row[7] } : {}),
          }
          nodes.set(path, meta)
          let siblings = children.get(parent)
          if (!siblings) {
            siblings = new Set()
            children.set(parent, siblings)
          }
          siblings.add(path)
          if (kind === 'directory' && !children.has(path)) children.set(path, new Set())
        }
        if (!hasLinks && linkState.kind === 'unknown')
          linkState = { kind: 'ready', links: new Map() }
        const tree: Tree = { children, nodes }
        treeState = { kind: 'ready', tree }
        return tree
      },
      (error: unknown) => {
        if (treeState.kind === 'loading' && treeState.promise === promise)
          treeState = { kind: 'unknown' }
        throw error
      },
    )
    treeState = { kind: 'loading', promise }
    return promise
  }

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
    let toRun = statements
    let prepended = 0
    if (!read && virtualPending) {
      const now = Date.now()
      const creates: Contracts.Statement[] = virtualList.map((dir) => [
        'INSERT OR IGNORE INTO ' +
          filesTable +
          ' (scope, path, parent, kind, data, mtime, mode) VALUES (?, ?, ?, ?, ?, ?, ?)',
        scope,
        dir,
        parentOf(dir),
        'directory',
        null,
        now,
        0o755,
      ])
      prepended = creates.length
      toRun = [...creates, ...statements]
      virtualPending = false
      virtualSet.clear()
    }
    if (!read) {
      version++
      listed.clear()
    }
    try {
      const results = await sql.transaction(
        'store',
        'files.' + operation,
        toRun,
        read ? 'read' : 'write',
      )
      await breathe(toRun, results)
      return prepended > 0 ? results.slice(prepended) : results
    } catch (error) {
      if (prepended > 0) {
        virtualPending = true
        for (const dir of virtualList) virtualSet.add(dir)
      }
      if (!read && !(error instanceof FsError)) clearCaches()
      throw error
    }
  }

  async function metaOf(path: string, inline = false): Promise<Meta | undefined> {
    if (path === '/')
      return { kind: 'directory', size: 4096, chunked: false, mtime: 0, mode: 0o755 }
    if (knownEmpty) {
      if (virtualSet.has(path))
        return { kind: 'directory', size: 4096, chunked: false, mtime: 0, mode: 0o755 }
      return undefined
    }
    if (cached && !inline) {
      const tree = await loadTree()
      return tree.nodes.get(path)
    }
    if (cached && inline) {
      const tree = await loadTree()
      const meta = tree.nodes.get(path)
      if (!meta) return undefined
      if (meta.kind === 'file' && !meta.chunked && !meta.source) {
        const hit = contentGet(path)
        if (hit) return { ...meta, inline: hit }
      } else {
        return meta
      }
    }
    if (!inline && listed.size) {
      if (Date.now() - listedAt > listedMs) listed.clear()
      const cachedMeta = listed.get(path)
      if (cachedMeta) return cachedMeta
    }
    const [rows] = await run('stat', [
      [
        `SELECT f.kind, ${sized}, f.data IS NULL, f.mtime, f.mode, CASE WHEN ? THEN f.data END, s.source FROM ${filesTable} f LEFT JOIN ${sourcesTable} s ON s.scope = f.scope AND s.path = f.path WHERE f.scope = ? AND f.path = ?`,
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

  async function metasOf(
    paths: readonly string[],
    inlinePath?: string,
  ): Promise<Map<string, Meta>> {
    const out = new Map<string, Meta>()
    if (cached) {
      const tree = await loadTree()
      let needInline: string | undefined
      for (const path of paths) {
        if (path === '/') {
          out.set('/', { kind: 'directory', size: 4096, chunked: false, mtime: 0, mode: 0o755 })
          continue
        }
        const meta = tree.nodes.get(path)
        if (!meta) continue
        if (path === inlinePath && meta.kind === 'file' && !meta.chunked && !meta.source) {
          const hit = contentGet(path)
          if (hit) out.set(path, { ...meta, inline: hit })
          else needInline = path
        } else {
          out.set(path, meta)
        }
      }
      if (needInline !== undefined) {
        const fetchedMeta = await metaOf(needInline, true)
        if (fetchedMeta) out.set(needInline, fetchedMeta)
      }
      return out
    }
    if (listed.size && Date.now() - listedAt > listedMs) listed.clear()
    const missing: string[] = []
    const seen = new Set<string>()
    for (const path of paths) {
      if (path === '/') {
        out.set('/', { kind: 'directory', size: 4096, chunked: false, mtime: 0, mode: 0o755 })
        continue
      }
      if (knownEmpty) {
        if (virtualSet.has(path))
          out.set(path, { kind: 'directory', size: 4096, chunked: false, mtime: 0, mode: 0o755 })
        continue
      }
      if (path !== inlinePath) {
        const cachedMeta = listed.get(path)
        if (cachedMeta) {
          out.set(path, cachedMeta)
          continue
        }
      }
      if (seen.has(path)) continue
      seen.add(path)
      missing.push(path)
    }
    if (!missing.length) return out
    const wantInline = inlinePath !== undefined && seen.has(inlinePath)
    const [rows] = await run('stat', [
      [
        `SELECT f.path, f.kind, ${sized}, f.data IS NULL, f.mtime, f.mode, CASE WHEN ? AND f.path = ? THEN f.data END, s.source FROM ${filesTable} f LEFT JOIN ${sourcesTable} s ON s.scope = f.scope AND s.path = f.path WHERE f.scope = ? AND f.path IN (${placeholders(missing.length)})`,
        wantInline ? 1 : 0,
        inlinePath ?? '',
        scope,
        ...missing,
      ],
    ])
    for (const row of rows ?? []) {
      const path = String(row[0])
      const kind = kindOf(row[1] ?? null)
      const chunked = kind === 'file' && Number(row[3]) === 1
      out.set(path, {
        kind,
        size: Number(row[2] ?? 0),
        chunked,
        mtime: Number(row[4]),
        mode: Number(row[5]),
        ...(wantInline && path === inlinePath && !chunked ? { inline: bytes(row[6] ?? null) } : {}),
        ...(typeof row[7] === 'string' ? { source: row[7] } : {}),
      })
    }
    return out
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
    if (knownEmpty) {
      if (virtualSet.has(path))
        return {
          kind: 'directory',
          size: 4096,
          chunked: false,
          data: new Uint8Array(),
          mtime: 0,
          mode: 0o755,
        }
      return undefined
    }
    let cachedMeta: Meta | undefined
    if (cached) {
      const tree = await loadTree()
      const meta = tree.nodes.get(path)
      if (!meta) return undefined
      cachedMeta = meta
      if (meta.kind === 'directory') return { ...meta, data: new Uint8Array() }
      if (meta.kind === 'file') {
        const hit = contentGet(path)
        if (hit) return { ...meta, data: hit }
        if (meta.source) {
          const data = await fetched(path, meta.source, meta.size)
          return { ...meta, chunked: false, data, size: data.length }
        }
      }
    }
    const knownChunked =
      cachedMeta?.chunked === true ||
      (listed.size > 0 && Date.now() - listedAt <= listedMs && listed.get(path)?.chunked === true)
    const statements: Contracts.Statement[] = [
      [
        `SELECT f.kind, f.data, f.mtime, f.mode, s.source, s.size FROM ${filesTable} f LEFT JOIN ${sourcesTable} s ON s.scope = f.scope AND s.path = f.path WHERE f.scope = ? AND f.path = ?`,
        scope,
        path,
      ],
    ]
    if (knownChunked)
      statements.push([
        `SELECT data FROM ${chunksTable} WHERE scope = ? AND path = ? ORDER BY seq`,
        scope,
        path,
      ])
    const [rows, prefetchedChunks] = await run('get', statements)
    const row = rows?.[0]
    if (!row) return undefined
    const kind = kindOf(row[0] ?? null)
    if (kind === 'file' && typeof row[4] === 'string') {
      const data = await fetched(path, row[4], Number(row[5] ?? 0))
      return {
        kind,
        size: data.length,
        chunked: false,
        data,
        mtime: Number(row[2]),
        mode: Number(row[3]),
      }
    }
    if (kind === 'file' && row[1] === null) {
      const chunks =
        prefetchedChunks ??
        (
          await run('get', [
            [
              `SELECT data FROM ${chunksTable} WHERE scope = ? AND path = ? ORDER BY seq`,
              scope,
              path,
            ],
          ])
        )[0]
      const chunked = Boolean(chunks?.length)
      const parts = chunked ? chunks!.map((chunk) => bytes(chunk[0] ?? null)) : [new Uint8Array()]
      const size = parts.reduce((total, part) => total + part.length, 0)
      const data = joined(parts, size)
      contentPut(path, data)
      return {
        kind,
        size,
        chunked,
        data,
        mtime: Number(row[2]),
        mode: Number(row[3]),
      }
    }
    const data = bytes(row[1] ?? null)
    if (kind === 'file') contentPut(path, data)
    return {
      kind,
      size: data.length,
      chunked: false,
      data,
      mtime: Number(row[2]),
      mode: Number(row[3]),
    }
  }

  async function loadLinks(): Promise<Map<string, string>> {
    if (linkState.kind === 'ready') return linkState.links
    if (linkState.kind === 'loading') return linkState.promise
    if (cached && treeState.kind === 'unknown') {
      await loadTree()
      const updated = linkState as LinkState
      if (updated.kind === 'ready') return updated.links
    }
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

  async function casStore(data: Uint8Array): Promise<string> {
    const digest = await sha256Hex(data)
    await blobs!.put(digest, data)
    return casPrefix + digest
  }

  async function fetched(path: string, source: string, size: number): Promise<Uint8Array> {
    if (source.startsWith(casPrefix)) {
      if (!blobs)
        throw new Error(
          path + ': its contents are in external blob storage, which this filesystem cannot read',
        )
      const data = await blobs.get(source.slice(casPrefix.length))
      if (!data) throw new FsError('ENOENT', path)
      contentPut(path, data)
      return data
    }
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

  async function staged(
    target: string,
    data: Uint8Array,
    mode: number,
    mtime = Date.now(),
  ): Promise<void> {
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
        insert(target, 'file', null, mode, mtime),
        [`UPDATE ${chunksTable} SET path = ? WHERE scope = ? AND path = ?`, target, scope, staging],
      ])
      if (treeState.kind === 'ready')
        treePut(treeState.tree, target, {
          chunked: true,
          kind: 'file',
          mode,
          mtime,
          size: data.length,
        })
      contentDelete(target)
    } catch (error) {
      await run('write.unstage', drop(staging)).catch(() => {})
      throw error
    }
  }

  const fs: SqlFileSystem = {
    cacheBytes(): number {
      return contentCacheBytes
    },
    evictCache(targetBytes = 0): void {
      while (contentCacheBytes > targetBytes && contentCache.size > 0) {
        const oldest = contentCache.keys().next().value
        if (oldest === undefined) break
        contentDelete(oldest)
      }
    },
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
          target === '/' || (target !== null && virtualSet.has(target))
            ? { kind: 'directory', mode: 0o755, mtime: 0, size: 4096 }
            : null,
        )
      if (cached) {
        const tree = await loadTree()
        return targets.map((target) => {
          if (target === null) return null
          if (target === '/') return { kind: 'directory', mode: 0o755, mtime: 0, size: 4096 }
          const row = tree.nodes.get(target)
          if (!row || row.kind === 'link') return null
          return {
            kind: row.kind,
            mode: row.mode,
            mtime: row.mtime,
            size: row.kind === 'file' ? row.size : 4096,
          }
        })
      }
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
          `SELECT f.path, f.kind, ${sized}, f.data IS NULL, f.mtime, f.mode FROM ${filesTable} f WHERE f.scope = ? AND f.path IN (${placeholders(chunk.length)})`,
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
      const dataByPath = new Map<string, Uint8Array>()
      const unique: string[] = []
      const seen = new Set<string>()
      const remotes: Promise<void>[] = []
      if (cached) {
        const tree = await loadTree()
        for (const target of targets) {
          if (target === null || target === '/' || seen.has(target)) continue
          seen.add(target)
          const meta = tree.nodes.get(target)
          if (!meta || meta.kind !== 'file') continue
          const hit = contentGet(target)
          if (hit) {
            dataByPath.set(target, hit)
            continue
          }
          if (meta.source) {
            remotes.push(
              fetched(target, meta.source, meta.size).then((data) => {
                dataByPath.set(target, data)
              }),
            )
            continue
          }
          unique.push(target)
        }
      } else {
        for (const target of targets) {
          if (target === null || target === '/' || seen.has(target)) continue
          seen.add(target)
          unique.push(target)
        }
      }
      if (unique.length) {
        const groups = chunksOf(unique, batchParams)
        const statements: Contracts.Statement[] = groups.map((group) => [
          `SELECT f.path, f.kind, f.data, s.source, s.size FROM ${filesTable} f LEFT JOIN ${sourcesTable} s ON s.scope = f.scope AND s.path = f.path WHERE f.scope = ? AND f.path IN (${placeholders(group.length)})`,
          scope,
          ...group,
        ])
        const results = await run('read.many', statements)
        const chunkedPaths: string[] = []
        for (const rows of results) {
          for (const row of rows ?? []) {
            const path = String(row[0])
            const kind = kindOf(row[1] ?? null)
            if (kind !== 'file') continue
            if (typeof row[3] === 'string') {
              remotes.push(
                fetched(path, row[3], Number(row[4] ?? 0)).then((data) => {
                  dataByPath.set(path, data)
                }),
              )
              continue
            }
            if (row[2] === null) {
              chunkedPaths.push(path)
              continue
            }
            const data = bytes(row[2])
            dataByPath.set(path, data)
            contentPut(path, data)
          }
        }
        if (chunkedPaths.length) {
          const chunkGroups = chunksOf(chunkedPaths, batchParams)
          const chunkResults = await run(
            'read.many',
            chunkGroups.map((group) => [
              `SELECT path, data FROM ${chunksTable} WHERE scope = ? AND path IN (${placeholders(group.length)}) ORDER BY path, seq`,
              scope,
              ...group,
            ]),
          )
          const chunksMap = new Map<string, Uint8Array[]>()
          for (const rows of chunkResults) {
            for (const row of rows ?? []) {
              const key = String(row[0])
              let parts = chunksMap.get(key)
              if (!parts) {
                parts = []
                chunksMap.set(key, parts)
              }
              parts.push(bytes(row[1] ?? null))
            }
          }
          for (const path of chunkedPaths) {
            const chunkParts = chunksMap.get(path)
            if (chunkParts?.length) {
              const size = chunkParts.reduce((total, part) => total + part.length, 0)
              const data = joined(chunkParts, size)
              dataByPath.set(path, data)
              contentPut(path, data)
            } else {
              const empty = new Uint8Array()
              dataByPath.set(path, empty)
              contentPut(path, empty)
            }
          }
        }
      }
      if (remotes.length) await Promise.all(remotes)
      return targets.map((target) => (target === null ? null : (dataByPath.get(target) ?? null)))
    },

    async write(path: string, data: Uint8Array, append = false): Promise<void> {
      const target = await real(path)
      if (target === '/') throw new FsError('EISDIR', path)
      const parent = parentOf(target)
      const metas = await metasOf([parent, target], append ? target : undefined)
      const parentRow = metas.get(parent)
      if (!parentRow) throw new FsError('ENOENT', parent)
      if (parentRow.kind !== 'directory') throw new FsError('ENOTDIR', parent)
      const existing = metas.get(target)
      if (existing?.kind === 'directory') throw new FsError('EISDIR', path)
      if (existing?.kind === 'link') throw new FsError('ENOENT', path)
      const mode = existing?.mode ?? 0o644
      const mtime = Date.now()
      const needsDrop = Boolean(existing && (existing.chunked || existing.source))
      if (!append || !existing) {
        if (data.length > maxFileBytes) throw new FsError('EFBIG', path)
        if (blobs && data.length > externalThreshold) {
          const source = await casStore(data)
          await run('write', [
            ...(needsDrop ? drop(target) : []),
            insert(target, 'file', null, mode, mtime),
            [
              'INSERT OR REPLACE INTO ' +
                sourcesTable +
                ' (scope, path, source, size) VALUES (?, ?, ?, ?)',
              scope,
              target,
              source,
              data.length,
            ],
          ])
          if (treeState.kind === 'ready')
            treePut(treeState.tree, target, {
              chunked: false,
              kind: 'file',
              mode,
              mtime,
              size: data.length,
              source,
            })
          contentPut(target, data)
        } else if (data.length <= chunkBytes) {
          await run('write', [
            ...(needsDrop ? drop(target) : []),
            insert(target, 'file', data, mode, mtime),
          ])
          if (treeState.kind === 'ready')
            treePut(treeState.tree, target, {
              chunked: false,
              kind: 'file',
              mode,
              mtime,
              size: data.length,
            })
          contentPut(target, data)
        } else if (data.length <= stagedBytes) {
          await run('write', [
            ...(needsDrop ? drop(target) : []),
            insert(target, 'file', null, mode, mtime),
            ...chunkStatements(target, data, 0),
          ])
          if (treeState.kind === 'ready')
            treePut(treeState.tree, target, {
              chunked: true,
              kind: 'file',
              mode,
              mtime,
              size: data.length,
            })
          contentPut(target, data)
        } else {
          await staged(target, data, mode, mtime)
        }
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
        if (content.length <= chunkBytes) {
          await run('write', [insert(target, 'file', content, mode, mtime)])
          if (treeState.kind === 'ready')
            treePut(treeState.tree, target, {
              chunked: false,
              kind: 'file',
              mode,
              mtime,
              size: content.length,
            })
          contentPut(target, content)
        } else if (content.length <= stagedBytes) {
          await run('append', [
            insert(target, 'file', null, mode, mtime),
            ...chunkStatements(target, content, 0),
          ])
          if (treeState.kind === 'ready')
            treePut(treeState.tree, target, {
              chunked: true,
              kind: 'file',
              mode,
              mtime,
              size: content.length,
            })
          contentPut(target, content)
        } else {
          await staged(target, content, mode, mtime)
        }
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
        [`UPDATE ${filesTable} SET mtime = ? WHERE scope = ? AND path = ?`, mtime, scope, target],
        ...chunkStatements(
          target,
          fill ? joined([tail, data], tail.length + data.length) : data,
          fill ? seq : seq + 1,
        ),
      ])
      if (treeState.kind === 'ready')
        treePut(treeState.tree, target, {
          chunked: true,
          kind: 'file',
          mode,
          mtime,
          size: existing.size + data.length,
        })
      contentDelete(target)
      if (InstructionsCache.isInstructionFile(target)) InstructionsCache.invalidate(anchor, target)
    },

    async writeMany(dirs: string[], files: NewFile[]): Promise<string[]> {
      if ((await loadLinks()).size) return writeEach(fs, dirs, files)
      const knownTree = treeState.kind === 'ready' ? treeState.tree : undefined
      const refused: string[] = []
      const now = Date.now()
      let wasEmpty = knownEmpty
      let batch: Contracts.Statement[] = []
      let batchPaths: string[] = []
      const seenInBatch = new Set<string>()
      let pendingDirs: string[] = []
      let pendingFiles: { meta: Meta; path: string; data?: Uint8Array }[] = []
      const filteredDirs = dirs.filter((dir) => dir !== '/' && !knownTree?.nodes.has(dir))
      for (const chunk of chunksOf(filteredDirs, multiRowMaxDirs)) {
        const tuple = "(?, ?, ?, 'directory', NULL, ?, ?)"
        const sqlText = `INSERT OR IGNORE INTO ${filesTable} (scope, path, parent, kind, data, mtime, mode) VALUES ${chunk.map(() => tuple).join(', ')}`
        const params: Contracts.SqlValue[] = []
        for (const dir of chunk) params.push(scope, dir, parentOf(dir), now, 0o755)
        batch.push([sqlText, ...params])
      }
      pendingDirs.push(...filteredDirs)
      let batchBytes = 0
      let sourcedQueue: { file: NewFile; mode: number; source: string }[] = []
      let inlineQueue: { file: NewFile; mode: number }[] = []
      let inlineBytes = 0

      const trackPath = (path: string) => {
        if (seenInBatch.has(path)) {
          batch.push(...drop(path))
          return
        }
        seenInBatch.add(path)
        if (!wasEmpty && (!knownTree || knownTree.nodes.has(path))) batchPaths.push(path)
      }

      const flushSourcedQueue = () => {
        if (!sourcedQueue.length) return
        for (const chunk of chunksOf(sourcedQueue, multiRowMaxFiles)) {
          const filesTuple = "(?, ?, ?, 'file', NULL, ?, ?)"
          const filesSql = `INSERT OR REPLACE INTO ${filesTable} (scope, path, parent, kind, data, mtime, mode) VALUES ${chunk.map(() => filesTuple).join(', ')}`
          const filesParams: Contracts.SqlValue[] = []
          const sourcesTuple = '(?, ?, ?, ?)'
          const sourcesSql = `INSERT OR REPLACE INTO ${sourcesTable} (scope, path, source, size) VALUES ${chunk.map(() => sourcesTuple).join(', ')}`
          const sourcesParams: Contracts.SqlValue[] = []
          for (const item of chunk) {
            trackPath(item.file.path)
            filesParams.push(
              scope,
              item.file.path,
              parentOf(item.file.path),
              item.file.mtime,
              item.mode,
            )
            sourcesParams.push(scope, item.file.path, item.source, item.file.data.length)
            pendingFiles.push({
              meta: {
                chunked: true,
                kind: 'file',
                mode: item.mode,
                mtime: item.file.mtime,
                size: item.file.data.length,
                source: item.source,
              },
              path: item.file.path,
            })
          }
          batch.push([filesSql, ...filesParams], [sourcesSql, ...sourcesParams])
        }
        sourcedQueue = []
      }

      const flushInlineQueue = () => {
        if (!inlineQueue.length) return
        const tuple = "(?, ?, ?, 'file', ?, ?, ?)"
        const sqlText = `INSERT OR REPLACE INTO ${filesTable} (scope, path, parent, kind, data, mtime, mode) VALUES ${inlineQueue.map(() => tuple).join(', ')}`
        const params: Contracts.SqlValue[] = []
        for (const item of inlineQueue) {
          trackPath(item.file.path)
          params.push(
            scope,
            item.file.path,
            parentOf(item.file.path),
            blob(item.file.data),
            item.file.mtime,
            item.mode,
          )
          pendingFiles.push({
            data: item.file.data,
            meta: {
              chunked: false,
              kind: 'file',
              mode: item.mode,
              mtime: item.file.mtime,
              size: item.file.data.length,
            },
            path: item.file.path,
          })
        }
        batch.push([sqlText, ...params])
        inlineQueue = []
        inlineBytes = 0
      }

      const commitCache = () => {
        if (treeState.kind === 'ready') {
          for (const dir of pendingDirs) {
            if (!treeState.tree.nodes.has(dir))
              treePut(treeState.tree, dir, {
                chunked: false,
                kind: 'directory',
                mode: 0o755,
                mtime: now,
                size: 4096,
              })
          }
          for (const item of pendingFiles) treePut(treeState.tree, item.path, item.meta)
        }
        for (const item of pendingFiles) {
          if (item.data) contentPut(item.path, item.data)
          else contentDelete(item.path)
        }
        pendingDirs = []
        pendingFiles = []
      }

      const flush = async () => {
        flushSourcedQueue()
        flushInlineQueue()
        if (batch.length) {
          const drops: Contracts.Statement[] = []
          if (!wasEmpty && batchPaths.length) {
            for (const group of chunksOf(batchPaths, batchParams)) {
              const marks = placeholders(group.length)
              drops.push(
                [
                  `DELETE FROM ${chunksTable} WHERE scope = ? AND path IN (${marks})`,
                  scope,
                  ...group,
                ],
                [
                  `DELETE FROM ${sourcesTable} WHERE scope = ? AND path IN (${marks})`,
                  scope,
                  ...group,
                ],
              )
            }
          }
          await run('write.many', drops.length ? [...drops, ...batch] : batch)
          wasEmpty = false
        }
        commitCache()
        batch = []
        batchPaths = []
        seenInBatch.clear()
        batchBytes = 0
      }

      for (const file of files) {
        if (file.data.length > maxFileBytes) {
          refused.push(file.path)
          continue
        }
        const mode = file.mode !== undefined ? file.mode & 0o7777 : 0o644
        if (options.sources && file.source) {
          options.sources.prime(file.source, file.data)
          sourcedQueue.push({ file, mode, source: file.source })
          continue
        }
        if (blobs && file.data.length > externalThreshold) {
          const source = await casStore(file.data)
          sourcedQueue.push({ file, mode, source })
          continue
        }
        if (file.data.length > stagedBytes) {
          await flush()
          await staged(file.path, file.data, mode, file.mtime)
          wasEmpty = false
          continue
        }
        if (batchBytes + file.data.length > stagedBytes) await flush()
        if (file.data.length <= chunkBytes) {
          if (
            inlineQueue.length >= multiRowMaxFiles ||
            inlineBytes + file.data.length > multiRowMaxInlineBytes
          )
            flushInlineQueue()
          inlineQueue.push({ file, mode })
          inlineBytes += file.data.length
        } else {
          flushInlineQueue()
          trackPath(file.path)
          batch.push(
            insert(file.path, 'file', null, mode, file.mtime),
            ...chunkStatements(file.path, file.data, 0),
          )
          pendingFiles.push({
            data: file.data,
            meta: {
              chunked: true,
              kind: 'file',
              mode,
              mtime: file.mtime,
              size: file.data.length,
            },
            path: file.path,
          })
        }
        batchBytes += file.data.length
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
        if (target !== '/' && !virtualSet.has(target)) throw new FsError('ENOENT', path)
        const names: string[] = []
        for (const dir of virtualList) {
          if (parentOf(dir) === target) {
            const name = baseOf(dir)
            if (name) names.push(name)
          }
        }
        return names.sort()
      }
      if (cached) {
        const tree = await loadTree()
        if (target !== '/') {
          const meta = tree.nodes.get(target)
          if (!meta) throw new FsError('ENOENT', path)
          if (meta.kind !== 'directory') throw new FsError('ENOTDIR', path)
        }
        const entries = tree.children.get(target)
        if (!entries) return []
        const names: string[] = []
        for (const child of entries) {
          const name = baseOf(child)
          if (name) names.push(name)
        }
        return names.sort()
      }
      const generation = version
      const listQuery: Contracts.Statement = [
        `SELECT f.path, f.kind, ${sized}, f.data IS NULL, f.mtime, f.mode FROM ${filesTable} f WHERE f.scope = ? AND f.parent = ?`,
        scope,
        target,
      ]
      let rows: Contracts.SqlValue[][] | undefined
      if (target === '/') {
        const [children] = await run('list', [listQuery])
        rows = children
      } else {
        const cachedMeta = Date.now() - listedAt <= listedMs ? listed.get(target) : undefined
        if (cachedMeta) {
          if (cachedMeta.kind !== 'directory') throw new FsError('ENOTDIR', path)
          const [children] = await run('list', [listQuery])
          rows = children
        } else {
          const [metaRows, children] = await run('list', [
            [
              `SELECT kind, mtime, mode FROM ${filesTable} WHERE scope = ? AND path = ?`,
              scope,
              target,
            ],
            listQuery,
          ])
          const row = metaRows?.[0]
          if (!row) throw new FsError('ENOENT', path)
          if (kindOf(row[0] ?? null) !== 'directory') throw new FsError('ENOTDIR', path)
          if (Date.now() - listedAt > listedMs) listed.clear()
          listedAt = Date.now()
          if (generation === version)
            listed.set(target, {
              kind: 'directory',
              size: 4096,
              chunked: false,
              mtime: Number(row[1]),
              mode: Number(row[2]),
            })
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
      if (knownEmpty)
        return targets.map((target) => {
          if (target === null || (target !== '/' && !virtualSet.has(target))) return null
          const names: string[] = []
          for (const dir of virtualList) {
            if (parentOf(dir) === target) {
              const name = baseOf(dir)
              if (name) names.push(name)
            }
          }
          return names.sort()
        })
      if (cached) {
        const tree = await loadTree()
        return targets.map((target) => {
          if (target === null) return null
          if (target !== '/' && tree.nodes.get(target)?.kind !== 'directory') return null
          const entries = tree.children.get(target)
          if (!entries) return []
          const names: string[] = []
          for (const child of entries) {
            const name = baseOf(child)
            if (name) names.push(name)
          }
          return names.sort()
        })
      }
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
        const cachedMeta = listed.get(target)
        if (cachedMeta) {
          if (cachedMeta.kind === 'directory') {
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
            `SELECT path, kind, mtime, mode FROM ${filesTable} WHERE scope = ? AND path IN (${placeholders(chunk.length)})`,
            scope,
            ...chunk,
          ],
        ),
        ...childChunks.map(
          (chunk): Contracts.Statement => [
            `SELECT f.parent, f.path, f.kind, ${sized}, f.data IS NULL, f.mtime, f.mode FROM ${filesTable} f WHERE f.scope = ? AND f.parent IN (${placeholders(chunk.length)})`,
            scope,
            ...chunk,
          ],
        ),
      ]
      const byParent = new Map<string, string[]>()
      if (statements.length) {
        const results = await run('list.many', statements)
        if (Date.now() - listedAt > listedMs) listed.clear()
        if (metaChunks.length || childChunks.length) listedAt = Date.now()
        for (let i = 0; i < metaChunks.length; i++)
          for (const row of results[i] ?? []) {
            if (kindOf(row[1] ?? null) === 'directory') {
              const dirPath = String(row[0])
              validDirs.add(dirPath)
              if (generation === version)
                listed.set(dirPath, {
                  chunked: false,
                  kind: 'directory',
                  mode: Number(row[3]),
                  mtime: Number(row[2]),
                  size: 4096,
                })
            }
          }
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
      if (target === '/') throw new FsError('EEXIST', path)
      const parent = parentOf(target)
      const metas = await metasOf([parent, target])
      const parentRow = metas.get(parent)
      if (!parentRow) throw new FsError('ENOENT', parent)
      if (parentRow.kind !== 'directory') throw new FsError('ENOTDIR', parent)
      if (metas.has(target)) throw new FsError('EEXIST', path)
      const mtime = Date.now()
      await run('mkdir', [insert(target, 'directory', null, 0o755, mtime)])
      if (treeState.kind === 'ready')
        treePut(treeState.tree, target, {
          chunked: false,
          kind: 'directory',
          mode: 0o755,
          mtime,
          size: 4096,
        })
    },

    async remove(path: string): Promise<void> {
      const target = await real(path, false)
      if (target === '/') throw new FsError('EINVAL', path)
      let row: Meta | undefined
      let hasChild = false
      if (!knownEmpty) {
        if (cached) {
          const tree = await loadTree()
          row = tree.nodes.get(target)
          hasChild = (tree.children.get(target)?.size ?? 0) > 0
        } else {
          if (listed.size && Date.now() - listedAt > listedMs) listed.clear()
          const cachedMeta = listed.get(target)
          if (cachedMeta && cachedMeta.kind !== 'directory') {
            row = cachedMeta
          } else {
            const [rows] = await run('stat', [
              [
                `SELECT f.kind, f.data IS NULL, EXISTS(SELECT 1 FROM ${filesTable} c WHERE c.scope = f.scope AND c.parent = f.path) FROM ${filesTable} f WHERE f.scope = ? AND f.path = ?`,
                scope,
                target,
              ],
            ])
            const found = rows?.[0]
            if (found) {
              const kind = kindOf(found[0] ?? null)
              row = {
                kind,
                size: 0,
                chunked: kind === 'file' && Number(found[1]) === 1,
                mtime: 0,
                mode: 0,
              }
              hasChild = Number(found[2]) === 1
            }
          }
        }
      }
      if (!row) throw new FsError('ENOENT', path)
      if (row.kind === 'directory' && hasChild) throw new FsError('ENOTEMPTY', path)
      await run('remove', [
        [`DELETE FROM ${filesTable} WHERE scope = ? AND path = ?`, scope, target],
        ...(row.chunked || row.source ? drop(target) : []),
      ])
      if (treeState.kind === 'ready') treeDelete(treeState.tree, target)
      contentDelete(target)
      if (row.kind === 'link' && linkState.kind === 'ready') linkState.links.delete(target)
      if (row.kind === 'directory' || InstructionsCache.isInstructionFile(target))
        InstructionsCache.invalidate(anchor, target)
    },

    async removeTree(path: string): Promise<void> {
      const target = await real(path, false)
      if (target === '/') throw new FsError('EINVAL', path)
      if (knownEmpty) return
      if (treeState.kind === 'ready' && !treeState.tree.nodes.has(target)) return
      const within = '(path = ? OR substr(path, 1, ?) = ?)'
      const subtree = [target, target.length + 1, target + '/']
      await run('remove.tree', [
        [`DELETE FROM ${filesTable} WHERE scope = ? AND ${within}`, scope, ...subtree],
        [`DELETE FROM ${chunksTable} WHERE scope = ? AND ${within}`, scope, ...subtree],
        [`DELETE FROM ${sourcesTable} WHERE scope = ? AND ${within}`, scope, ...subtree],
      ])
      if (treeState.kind === 'ready') treeDeleteSubtree(treeState.tree, target)
      contentDeleteSubtree(target)
      if (linkState.kind === 'ready') {
        linkState.links.delete(target)
        const slash = target + '/'
        for (const key of linkState.links.keys())
          if (key.startsWith(slash)) linkState.links.delete(key)
      }
      InstructionsCache.invalidate(anchor, target)
    },

    async chmod(path: string, mode: number): Promise<void> {
      const target = await real(path)
      const row = await metaOf(target)
      if (!row || row.kind === 'link') throw new FsError('ENOENT', path)
      const masked = mode & 0o7777
      await run('chmod', [
        [`UPDATE ${filesTable} SET mode = ? WHERE scope = ? AND path = ?`, masked, scope, target],
      ])
      if (treeState.kind === 'ready') {
        const entry = treeState.tree.nodes.get(target)
        if (entry) entry.mode = masked
      }
    },

    async utimes(path: string, mtime: number): Promise<void> {
      const target = await real(path)
      const row = await metaOf(target)
      if (!row || row.kind === 'link') throw new FsError('ENOENT', path)
      const floored = Math.floor(mtime)
      await run('utimes', [
        [`UPDATE ${filesTable} SET mtime = ? WHERE scope = ? AND path = ?`, floored, scope, target],
      ])
      if (treeState.kind === 'ready') {
        const entry = treeState.tree.nodes.get(target)
        if (entry) entry.mtime = floored
      }
    },

    async symlink(target: string, path: string): Promise<void> {
      const link = await real(path, false)
      if (link === '/') throw new FsError('EEXIST', path)
      const parent = parentOf(link)
      const metas = await metasOf([parent, link])
      const parentRow = metas.get(parent)
      if (!parentRow) throw new FsError('ENOENT', parent)
      if (parentRow.kind !== 'directory') throw new FsError('ENOTDIR', parent)
      if (metas.has(link)) throw new FsError('EEXIST', path)
      const encoded = encode(target)
      const mtime = Date.now()
      await run('symlink', [insert(link, 'link', encoded, 0o777, mtime)])
      if (treeState.kind === 'ready')
        treePut(treeState.tree, link, {
          chunked: false,
          kind: 'link',
          mode: 0o777,
          mtime,
          size: encoded.length,
        })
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
      const parent = parentOf(target)
      const metas = await metasOf([source, parent, target])
      const node = metas.get(source)
      if (!node) throw new FsError('ENOENT', from)
      const parentRow = metas.get(parent)
      if (!parentRow) throw new FsError('ENOENT', parent)
      if (parentRow.kind !== 'directory') throw new FsError('ENOTDIR', parent)
      const existing = metas.get(target)
      if (existing?.kind === 'directory') throw new FsError('EISDIR', to)
      if (node.kind === 'directory' && existing) throw new FsError('ENOTDIR', to)
      const within = '(path = ? OR substr(path, 1, ?) = ?)'
      const subtree = [source, source.length + 1, source + '/']
      const tail = source.length + 1
      const statements: Contracts.Statement[] = []
      if (existing) {
        statements.push([`DELETE FROM ${filesTable} WHERE scope = ? AND path = ?`, scope, target])
        if (existing.chunked || existing.source) statements.push(...drop(target))
      }
      statements.push([
        `UPDATE ${filesTable} SET parent = CASE WHEN path = ? THEN ? ELSE ? || substr(parent, ?) END, path = ? || substr(path, ?) WHERE scope = ? AND ${within}`,
        source,
        parent,
        target,
        tail,
        target,
        tail,
        scope,
        ...subtree,
      ])
      if (node.kind === 'directory' || node.chunked || node.source) {
        statements.push(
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
        )
      }
      await run('rename', statements)
      if (treeState.kind === 'ready') {
        const tree = treeState.tree
        treeDelete(tree, target)
        const slash = source + '/'
        const movedNodes: [string, Meta][] = []
        for (const [key, meta] of tree.nodes) {
          if (key === source || key.startsWith(slash)) {
            treeDelete(tree, key)
            movedNodes.push([key === source ? target : target + key.slice(source.length), meta])
          }
        }
        for (const [nextPath, meta] of movedNodes) treePut(tree, nextPath, meta)
      }
      if (cached) {
        contentDelete(target)
        const slash = source + '/'
        const movedContent: [string, Uint8Array][] = []
        for (const [key, data] of contentCache) {
          if (key === source || key.startsWith(slash)) {
            contentDelete(key)
            movedContent.push([key === source ? target : target + key.slice(source.length), data])
          }
        }
        for (const [nextPath, data] of movedContent) contentPut(nextPath, data)
      }
      if (
        node.kind === 'link' ||
        existing?.kind === 'link' ||
        (node.kind === 'directory' && (linkState.kind !== 'ready' || linkState.links.size > 0))
      )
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
    blobs?: BlobStore | undefined
    cache?: boolean | undefined
    cacheMaxBytes?: number | undefined
    empty?: boolean | undefined
    externalThresholdBytes?: number | undefined
    maxFileBytes?: number | undefined
    scope?: string | undefined
    sources?: Sources.Sources | undefined
    virtualDirs?: readonly string[] | undefined
  }
}
