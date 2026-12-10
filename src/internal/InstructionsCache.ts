import type * as Contracts from '../Contracts.ts'

export const ANCHOR = Symbol.for('nanocode-ts//workspace-anchor')

export const defaultTtlMs = 15_000

export type Anchor = { owner: object; path: string }

type Anchorable = { [ANCHOR]?: (path: string) => Anchor }

type Entry = { expiresAt: number; value: string | undefined }

type Bucket = {
  entries: Map<string, Entry>
  inflight: Map<string, Promise<string | undefined>>
  version: number
}

const buckets = new WeakMap<object, Bucket>()

function normalizeRoot(root: string): string {
  const trimmed = root.replace(/\/+$/, '')
  return trimmed || '/'
}

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  return slash < 0 ? trimmed : trimmed.slice(slash + 1)
}

function parentDir(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  if (slash <= 0) return '/'
  return trimmed.slice(0, slash)
}

export function isInstructionFile(path: string): boolean {
  const name = baseName(path)
  return name === 'AGENTS.md' || name === 'AGENTS.override.md'
}

export function attachAnchor(target: object, resolve: (path: string) => Anchor): void {
  Object.defineProperty(target, ANCHOR, { value: resolve })
}

export function resolveAnchor(target: object, path: string): Anchor {
  const resolver = (target as Anchorable)[ANCHOR]
  if (resolver) return resolver(path)
  return { owner: target, path: normalizeRoot(path) }
}

function bucketFor(owner: object): Bucket {
  let bucket = buckets.get(owner)
  if (!bucket) {
    bucket = { entries: new Map(), inflight: new Map(), version: 0 }
    buckets.set(owner, bucket)
  }
  return bucket
}

export function invalidate(target: object, path?: string): void {
  const anchor = path === undefined ? { owner: target, path: '' } : resolveAnchor(target, path)
  const bucket = buckets.get(anchor.owner)
  if (!bucket) return
  bucket.version++
  if (path === undefined) {
    bucket.entries.clear()
    bucket.inflight.clear()
    return
  }
  const normalized = normalizeRoot(anchor.path)
  if (isInstructionFile(normalized)) {
    const dir = parentDir(normalized)
    bucket.entries.delete(dir)
    bucket.inflight.delete(dir)
    return
  }
  const prefix = normalized === '/' ? '/' : normalized + '/'
  for (const key of bucket.entries.keys())
    if (key === normalized || key.startsWith(prefix)) bucket.entries.delete(key)
  for (const key of bucket.inflight.keys())
    if (key === normalized || key.startsWith(prefix)) bucket.inflight.delete(key)
}

function ttlFor(ttlMs: number | undefined): number {
  if (ttlMs === undefined) return defaultTtlMs
  return ttlMs > 0 ? ttlMs : 0
}

export function seed(
  target: object,
  root: string,
  value: string | undefined,
  ttlMs?: number,
): void {
  const ttl = ttlFor(ttlMs)
  if (ttl === 0) return
  const anchor = resolveAnchor(target, root)
  const bucket = bucketFor(anchor.owner)
  const key = normalizeRoot(anchor.path)
  bucket.entries.set(key, { expiresAt: Date.now() + ttl, value })
}

export function peek(
  workspace: Contracts.WorkspaceHost,
  root: string,
  ttlMs?: number,
): { hit: true; value: string | undefined } | { hit: false } {
  if (ttlFor(ttlMs) === 0) return { hit: false }
  const anchor = resolveAnchor(workspace, root)
  const bucket = buckets.get(anchor.owner)
  if (!bucket) return { hit: false }
  const key = normalizeRoot(anchor.path)
  const entry = bucket.entries.get(key)
  if (!entry) return { hit: false }
  if (Date.now() < entry.expiresAt) return { hit: true, value: entry.value }
  bucket.entries.delete(key)
  return { hit: false }
}

async function fetchUncached(
  workspace: Contracts.WorkspaceHost,
  root: string,
): Promise<string | undefined> {
  const base = root.replace(/\/+$/, '')
  const [override, agents] = await Promise.all([
    workspace.read(base + '/AGENTS.override.md').catch(() => null),
    workspace.read(base + '/AGENTS.md').catch(() => null),
  ])
  if (override?.trim()) return override
  if (agents?.trim()) return agents
  return undefined
}

export function read(
  workspace: Contracts.WorkspaceHost,
  root: string,
  ttlMs?: number,
): Promise<string | undefined> {
  const ttl = ttlFor(ttlMs)
  if (ttl === 0) return fetchUncached(workspace, root)
  const anchor = resolveAnchor(workspace, root)
  const bucket = bucketFor(anchor.owner)
  const key = normalizeRoot(anchor.path)
  const cached = bucket.entries.get(key)
  if (cached) {
    if (Date.now() < cached.expiresAt) return Promise.resolve(cached.value)
    bucket.entries.delete(key)
  }
  const existing = bucket.inflight.get(key)
  if (existing) return existing
  const startVersion = bucket.version
  const promise = fetchUncached(workspace, root).then(
    (value) => {
      if (bucket.inflight.get(key) === promise) bucket.inflight.delete(key)
      if (bucket.version === startVersion)
        bucket.entries.set(key, { expiresAt: Date.now() + ttl, value })
      return value
    },
    (error) => {
      if (bucket.inflight.get(key) === promise) bucket.inflight.delete(key)
      throw error
    },
  )
  bucket.inflight.set(key, promise)
  return promise
}
