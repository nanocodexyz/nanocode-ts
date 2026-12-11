//
import * as Bash from './Bash.ts'
import type { FileSystem, SyncFileSystem } from './FileSystem.ts'
import * as Fs from './internal/Fs.ts'
import * as MemoryFileSystem from './MemoryFileSystem.ts'
import * as Node from './Node.ts'
import type { Data, Sci, SciRequest, SciResult, Spawn, SpawnRequest, Subprocess } from './Python.ts'

type Fetcher = { fetch(input: string, init?: RequestInit): Promise<Response> }

const safeGlobalFetch: typeof fetch = (input, init) => globalThis.fetch(input, init)

export function pack(
  header: object,
  files: readonly (readonly [string, Uint8Array])[],
  stdin?: Uint8Array,
): Uint8Array {
  const payloadHeader =
    stdin === undefined
      ? { ...header, files: files.map(([path, bytes]) => [path, bytes.length]) }
      : {
          ...header,
          files: files.map(([path, bytes]) => [path, bytes.length]),
          stdinBytes: stdin.length,
        }
  const json = Fs.encode(JSON.stringify(payloadHeader))
  const stdinLength = stdin?.length ?? 0
  let total = 4 + json.length + stdinLength
  for (const [, bytes] of files) total += bytes.length
  const out = new Uint8Array(total)
  new DataView(out.buffer).setUint32(0, json.length, true)
  out.set(json, 4)
  let at = 4 + json.length
  if (stdin && stdinLength > 0) {
    out.set(stdin, at)
    at += stdinLength
  }
  for (const [, bytes] of files) {
    out.set(bytes, at)
    at += bytes.length
  }
  return out
}

export function unpack<Header>(raw: Uint8Array): {
  files: [string, Uint8Array][]
  header: Header
  stdin?: Uint8Array | undefined
} {
  if (raw.length < 4) throw new Error('python-sci: the body is too short')
  const length = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true)
  const header = JSON.parse(Fs.decode(raw.subarray(4, 4 + length))) as Header & {
    files: [string, number][]
    stdinBytes?: number | undefined
  }
  let at = 4 + length
  let stdin: Uint8Array | undefined
  if (typeof header.stdinBytes === 'number' && header.stdinBytes >= 0) {
    stdin = raw.subarray(at, at + header.stdinBytes)
    at += header.stdinBytes
  }
  const files: [string, Uint8Array][] = []
  for (const [path, size] of header.files) {
    files.push([path, raw.subarray(at, at + size)])
    at += size
  }
  return stdin === undefined ? { files, header } : { files, header, stdin }
}

function unbase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
}

export function remote(target: Fetcher, options: { url?: string } = {}): Sci {
  return {
    async run(request, signal) {
      const { files, stdin, ...rest } = request
      const response = await target.fetch(options.url ?? 'https://python-sci/run', {
        method: 'POST',
        body: pack(rest, files, stdin) as BodyInit,
        headers: { 'content-type': 'application/octet-stream' },
        signal,
      })
      if (!response.ok)
        throw new Error(
          'python-sci answered ' + response.status + ': ' + (await response.text()).slice(0, 200),
        )
      const { header, files: written } = unpack<Omit<SciResult, 'files'>>(
        new Uint8Array(await response.arrayBuffer()),
      )
      return { ...header, files: written }
    },
  }
}

// A runner behind a Workers RPC binding (a WorkerEntrypoint whose run calls PythonSci.run with spawn):
// the run can call spawn back, so subprocess and os.system run their commands in the calling shell.
export type Service = { run(request: SciRequest, spawn?: Spawn): Promise<SciResult> }

export function rpc(target: Service): Sci {
  return {
    run(request, signal, spawn) {
      const ran = target.run(request, spawn)
      if (!signal) return ran
      return new Promise<SciResult>((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new Error('python-sci: cancelled'))
        if (signal.aborted) return abort()
        signal.addEventListener('abort', abort, { once: true })
        ran.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      })
    },
  }
}

function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'"
}

function cleanPath(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

function mkdirpSync(fs: SyncFileSystem, dir: string, created?: Set<string>) {
  const parts = dir.split('/').filter(Boolean)
  for (let i = 1; i <= parts.length; i++) {
    const cur = '/' + parts.slice(0, i).join('/')
    if (!fs.stat(cur)) {
      fs.mkdir(cur)
      created?.add(cur)
    }
  }
}

function parentDir(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash <= 0 ? '/' : path.slice(0, slash)
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  let i = 0
  if ((a.byteOffset & 7) === 0 && (b.byteOffset & 7) === 0 && a.length >= 8) {
    const words = a.length >>> 3
    const aw = new BigUint64Array(a.buffer, a.byteOffset, words)
    const bw = new BigUint64Array(b.buffer, b.byteOffset, words)
    for (let w = 0; w < words; w++) if (aw[w] !== bw[w]) return false
    i = words << 3
  }
  for (; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

type Snapshot = {
  dirs: Set<string>
  files: Map<string, Uint8Array>
  links: Map<string, string>
  modes: Map<string, number>
}

type DirtyLog = {
  readonly paths: Set<string>
  readonly trees: Set<string>
}

type MuteState = { active: boolean }

function markPath(logs: readonly DirtyLog[], mute: MuteState, path: string) {
  if (mute.active) return
  const clean = cleanPath(path)
  if (!clean || clean === '/') return
  for (const log of logs) log.paths.add(clean)
}

function markTree(logs: readonly DirtyLog[], mute: MuteState, path: string) {
  if (mute.active) return
  const clean = cleanPath(path)
  if (!clean || clean === '/') return
  for (const log of logs) log.trees.add(clean)
}

function trackFileSystem(
  memory: FileSystem,
  logs: readonly DirtyLog[],
  mute: MuteState,
): FileSystem {
  const base = memory.sync!
  const sync: SyncFileSystem = {
    list: (path) => base.list(path),
    mkdir: (path) => {
      base.mkdir(path)
      markPath(logs, mute, path)
    },
    read: (path) => base.read(path),
    remove: (path) => {
      const stat = base.lstat ? base.lstat(path) : base.stat(path)
      base.remove(path)
      if (stat?.kind === 'directory') markTree(logs, mute, path)
      else markPath(logs, mute, path)
    },
    rename: (from, to) => {
      base.rename(from, to)
      markTree(logs, mute, from)
      markTree(logs, mute, to)
    },
    stat: (path) => base.stat(path),
    write: (path, data, append) => {
      base.write(path, data, append)
      markPath(logs, mute, path)
    },
  }
  if (base.chmod)
    sync.chmod = (path, mode) => {
      base.chmod!(path, mode)
      markPath(logs, mute, path)
    }
  if (base.utimes) sync.utimes = (path, mtime) => base.utimes!(path, mtime)
  if (base.lstat) sync.lstat = (path) => base.lstat!(path)
  if (base.symlink)
    sync.symlink = (target, path) => {
      base.symlink!(target, path)
      markPath(logs, mute, path)
    }
  if (base.readlink) sync.readlink = (path) => base.readlink!(path)
  if (base.link)
    sync.link = (existing, path) => {
      base.link!(existing, path)
      markPath(logs, mute, path)
    }
  if (base.hasLinks) sync.hasLinks = () => base.hasLinks!()
  if (base.links) sync.links = (path, follow) => base.links!(path, follow)
  const wrapped: FileSystem = {
    list: (path) => memory.list(path),
    mkdir: async (path) => {
      await memory.mkdir(path)
      markPath(logs, mute, path)
    },
    read: (path) => memory.read(path),
    remove: async (path) => {
      const stat = memory.lstat ? await memory.lstat(path) : await memory.stat(path)
      await memory.remove(path)
      if (stat?.kind === 'directory') markTree(logs, mute, path)
      else markPath(logs, mute, path)
    },
    rename: async (from, to) => {
      await memory.rename(from, to)
      markTree(logs, mute, from)
      markTree(logs, mute, to)
    },
    stat: (path) => memory.stat(path),
    sync,
    write: async (path, data, append) => {
      await memory.write(path, data, append)
      markPath(logs, mute, path)
    },
  }
  if (memory.chmod)
    wrapped.chmod = async (path, mode) => {
      await memory.chmod!(path, mode)
      markPath(logs, mute, path)
    }
  if (memory.utimes) wrapped.utimes = (path, mtime) => memory.utimes!(path, mtime)
  if (memory.lstat) wrapped.lstat = (path) => memory.lstat!(path)
  if (memory.symlink)
    wrapped.symlink = async (target, path) => {
      await memory.symlink!(target, path)
      markPath(logs, mute, path)
    }
  if (memory.readlink) wrapped.readlink = (path) => memory.readlink!(path)
  if (memory.link)
    wrapped.link = async (existing, path) => {
      await memory.link!(existing, path)
      markPath(logs, mute, path)
    }
  if (memory.links) wrapped.links = (path, follow) => memory.links!(path, follow)
  if (memory.listMany) wrapped.listMany = (paths) => memory.listMany!(paths)
  if (memory.readMany) wrapped.readMany = (paths) => memory.readMany!(paths)
  if (memory.statMany) wrapped.statMany = (paths) => memory.statMany!(paths)
  if (memory.writeMany)
    wrapped.writeMany = async (dirs, files) => {
      const refused = await memory.writeMany!(dirs, files)
      for (const dir of dirs) markPath(logs, mute, dir)
      for (const file of files) markPath(logs, mute, file.path)
      return refused
    }
  return wrapped
}

function collectTree(fs: SyncFileSystem, root: string, into: Set<string>) {
  const stat = fs.lstat ? fs.lstat(root) : fs.stat(root)
  if (!stat) return
  into.add(root)
  if (stat.kind !== 'directory') return
  for (const name of fs.list(root)) collectTree(fs, (root === '/' ? '' : root) + '/' + name, into)
}

function diffDirty(
  fs: SyncFileSystem,
  baseline: Snapshot,
  dirty: DirtyLog,
  mutateBaseline: boolean,
): Omit<SpawnRequest, 'cwd' | 'env' | 'script' | 'stdin'> & { deleted: string[] } {
  const candidates = new Set<string>()
  const trees = new Set(dirty.trees)
  for (const path of dirty.paths) {
    candidates.add(path)
    if (baseline.dirs.has(path)) {
      const stat = fs.lstat ? fs.lstat(path) : fs.stat(path)
      if (stat?.kind !== 'directory') trees.add(path)
    }
  }
  for (const tree of trees) {
    candidates.add(tree)
    collectTree(fs, tree, candidates)
    const prefix = tree === '/' ? '/' : tree + '/'
    for (const path of baseline.files.keys())
      if (path === tree || path.startsWith(prefix)) candidates.add(path)
    for (const path of baseline.links.keys())
      if (path === tree || path.startsWith(prefix)) candidates.add(path)
    for (const dir of baseline.dirs) if (dir === tree || dir.startsWith(prefix)) candidates.add(dir)
  }
  const files: [string, Uint8Array][] = []
  const dirs: string[] = []
  const links: [string, string][] = []
  const modes: Record<string, number> = {}
  const deleted: string[] = []
  for (const path of candidates) {
    const stat = fs.lstat ? fs.lstat(path) : fs.stat(path)
    if (!stat) {
      if (baseline.files.has(path) || baseline.links.has(path) || baseline.dirs.has(path)) {
        deleted.push(path)
        if (mutateBaseline) {
          baseline.files.delete(path)
          baseline.links.delete(path)
          baseline.dirs.delete(path)
          baseline.modes.delete(path)
        }
      }
      continue
    }
    if (stat.kind === 'directory') {
      if (baseline.files.has(path) || baseline.links.has(path)) deleted.push(path)
      if (!baseline.dirs.has(path)) dirs.push(path)
      if (mutateBaseline) {
        baseline.dirs.add(path)
        baseline.files.delete(path)
        baseline.links.delete(path)
        baseline.modes.delete(path)
      }
      continue
    }
    if (stat.kind === 'symlink') {
      if (baseline.dirs.has(path)) deleted.push(path)
      const target = stat.target ?? fs.readlink?.(path)
      if (target && baseline.links.get(path) !== target) links.push([path, target])
      if (mutateBaseline) {
        if (target) baseline.links.set(path, target)
        baseline.files.delete(path)
        baseline.dirs.delete(path)
        baseline.modes.delete(path)
      }
      continue
    }
    if (baseline.dirs.has(path)) deleted.push(path)
    const bytes = fs.read(path)
    const was = baseline.files.get(path)
    const changed = !was || !same(was, bytes)
    if (changed) files.push([path, bytes])
    const mode = stat.mode !== undefined ? stat.mode & 0o777 : undefined
    if (mode !== undefined && (changed || baseline.modes.get(path) !== mode)) modes[path] = mode
    if (mutateBaseline) {
      baseline.files.set(path, bytes)
      baseline.dirs.delete(path)
      baseline.links.delete(path)
      if (mode !== undefined) baseline.modes.set(path, mode)
    }
  }
  dirs.sort()
  return {
    ...(dirs.length ? { dirs } : {}),
    files,
    ...(links.length ? { links } : {}),
    ...(Object.keys(modes).length ? { modes } : {}),
    deleted,
  }
}

function eraseSync(fs: SyncFileSystem, path: string) {
  const stat = fs.lstat ? fs.lstat(path) : fs.stat(path)
  if (!stat) return
  if (stat.kind === 'directory')
    for (const name of fs.list(path)) eraseSync(fs, (path === '/' ? '' : path) + '/' + name)
  fs.remove(path)
}

function dropBaselineTree(baseline: Snapshot, root: string) {
  const prefix = root === '/' ? '/' : root + '/'
  for (const path of baseline.files.keys())
    if (path === root || path.startsWith(prefix)) {
      baseline.files.delete(path)
      baseline.modes.delete(path)
    }
  for (const path of baseline.links.keys())
    if (path === root || path.startsWith(prefix)) baseline.links.delete(path)
  for (const dir of baseline.dirs)
    if (dir === root || dir.startsWith(prefix)) baseline.dirs.delete(dir)
}

function applySyncTracked(
  fs: SyncFileSystem,
  changes: Omit<SpawnRequest, 'cwd' | 'env' | 'script' | 'stdin'>,
  baseline: Snapshot,
  runLog: DirtyLog,
) {
  for (const raw of [...(changes.deleted ?? [])].sort((a, b) => b.length - a.length)) {
    const path = cleanPath(raw)
    eraseSync(fs, path)
    dropBaselineTree(baseline, path)
    runLog.trees.add(path)
  }
  const createdDirs = new Set<string>()
  for (const dir of changes.dirs ?? []) mkdirpSync(fs, dir, createdDirs)
  for (const [raw, bytes] of changes.files) {
    const path = cleanPath(raw)
    mkdirpSync(fs, parentDir(path), createdDirs)
    const was = fs.lstat?.(path)
    if (was?.kind === 'symlink') fs.remove(path)
    fs.write(path, bytes)
    const stat = fs.stat(path)
    baseline.files.set(path, bytes)
    baseline.dirs.delete(path)
    baseline.links.delete(path)
    if (stat?.mode !== undefined) baseline.modes.set(path, stat.mode & 0o777)
    runLog.paths.add(path)
  }
  for (const [raw, target] of changes.links ?? []) {
    const path = cleanPath(raw)
    mkdirpSync(fs, parentDir(path), createdDirs)
    try {
      if (fs.lstat?.(path)) fs.remove(path)
    } catch {}
    fs.symlink?.(target, path)
    baseline.links.set(path, target)
    baseline.files.delete(path)
    baseline.dirs.delete(path)
    baseline.modes.delete(path)
    runLog.paths.add(path)
  }
  for (const [raw, mode] of Object.entries(changes.modes ?? {})) {
    const path = cleanPath(raw)
    const masked = mode & 0o777
    fs.chmod?.(path, masked)
    baseline.modes.set(path, masked)
    runLog.paths.add(path)
  }
  for (const dir of createdDirs) {
    baseline.dirs.add(dir)
    runLog.paths.add(dir)
  }
}

function forward(
  spawn: Spawn,
  mute: MuteState,
  seen: Snapshot,
  subLog: DirtyLog,
  runLog: DirtyLog,
): Subprocess {
  return async (request) => {
    const fs = request.fs.sync
    if (!fs) throw new Error("python-sci: a subprocess needs the run's synchronous file system")
    const delta = diffDirty(fs, seen, subLog, true)
    subLog.paths.clear()
    subLog.trees.clear()
    const result = await spawn({
      cwd: request.cwd,
      env: request.env,
      script: request.script,
      stdin: request.stdin,
      ...delta,
    })
    const mutated =
      result.files.length > 0 ||
      (result.dirs?.length ?? 0) > 0 ||
      (result.links?.length ?? 0) > 0 ||
      (result.deleted?.length ?? 0) > 0 ||
      Object.keys(result.modes ?? {}).length > 0
    if (mutated) {
      mute.active = true
      try {
        applySyncTracked(fs, result, seen, runLog)
      } finally {
        mute.active = false
      }
    }
    return { status: result.status, stderr: result.stderr, stdout: result.stdout }
  }
}

export async function run(
  request: SciRequest,
  options: {
    data: Data
    maxConcurrency?: number | undefined
    maxMemoryBytes?: number | undefined
    maxRetainBytes?: number | undefined
    module: WebAssembly.Module | (() => Promise<WebAssembly.Module>)
    spawn?: Spawn | undefined
  },
  signal?: AbortSignal,
): Promise<SciResult> {
  const memoryLimit =
    options.maxMemoryBytes === undefined
      ? request.memory
      : Math.min(request.memory, options.maxMemoryBytes)
  const memory = MemoryFileSystem.create({
    maxFileBytes: Math.max(memoryLimit || 0, 64 * 1024 * 1024),
  })
  const fs = memory.sync!
  const createdDirs = new Set<string>()
  if (request.cwd && request.cwd !== '/') mkdirpSync(fs, request.cwd, createdDirs)
  for (const dir of request.dirs ?? []) {
    if (dir && dir !== '/') mkdirpSync(fs, dir, createdDirs)
  }
  const initialModes = new Map<string, number>()
  for (const [path, mode] of Object.entries(request.modes ?? {}))
    initialModes.set(cleanPath(path), mode & 0o777)
  const initialFiles = new Map<string, Uint8Array>()
  for (const [raw, bytes] of request.files) {
    const path = cleanPath(raw)
    mkdirpSync(fs, parentDir(path), createdDirs)
    fs.write(path, bytes)
    const explicitMode = request.modes?.[raw]
    if (explicitMode !== undefined) fs.chmod?.(path, explicitMode & 0o777)
    const stat = fs.stat(path)
    initialFiles.set(path, bytes)
    if (!initialModes.has(path) && stat?.mode !== undefined)
      initialModes.set(path, stat.mode & 0o777)
  }
  const initialLinks = new Map<string, string>()
  for (const [raw, target] of request.links ?? []) {
    const path = cleanPath(raw)
    mkdirpSync(fs, parentDir(path), createdDirs)
    try {
      if (fs.lstat?.(path)) fs.remove(path)
    } catch {}
    fs.symlink?.(target, path)
    initialLinks.set(path, target)
  }
  const requestDirs = new Set((request.dirs ?? []).map(cleanPath))
  const given: Snapshot = {
    dirs: requestDirs,
    files: initialFiles,
    links: initialLinks,
    modes: initialModes,
  }
  const runLog: DirtyLog = {
    paths: new Set([...createdDirs].filter((dir) => !requestDirs.has(dir))),
    trees: new Set(),
  }
  const subLog: DirtyLog | undefined = options.spawn
    ? { paths: new Set(), trees: new Set() }
    : undefined
  const seen: Snapshot | undefined = options.spawn
    ? {
        dirs: new Set([...requestDirs, ...createdDirs]),
        files: new Map(initialFiles),
        links: new Map(initialLinks),
        modes: new Map(initialModes),
      }
    : undefined
  const mute: MuteState = { active: false }
  const tracked = trackFileSystem(memory, subLog ? [subLog, runLog] : [runLog], mute)
  const shell = await Bash.create({
    commands: Node.commands({ fetch: safeGlobalFetch }),
    fs: tracked,
    cwd: request.cwd,
    env: request.env,
    fetch: safeGlobalFetch,
    limits: { timeoutMs: request.timeMs, maxMemoryBytes: memoryLimit },
    python: {
      ...(request.cpuMs === undefined ? {} : { cpuMs: request.cpuMs }),
      data: options.data,
      maxConcurrency: options.maxConcurrency ?? 1,
      maxRetainBytes: options.maxRetainBytes ?? 40 * 1024 * 1024,
      module: options.module,
      ...(request.stepsPerMs === undefined ? {} : { stepsPerMs: request.stepsPerMs }),
      ...(options.spawn && seen && subLog
        ? { subprocess: forward(options.spawn, mute, seen, subLog, runLog) }
        : {}),
    },
  })
  const result = await shell.exec(['python3', ...request.argv].map(quote).join(' '), {
    cwd: request.cwd,
    env: request.env,
    stdin: Fs.decode(request.stdin),
    timeoutMs: request.timeMs,
    ...(signal ? { signal } : {}),
  })
  const { deleted, ...changed } = diffDirty(fs, given, runLog, false)
  return {
    kind: 'exited',
    status: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: result.truncated,
    ...changed,
    deleted,
  }
}

export async function serve(
  request: Request,
  options: {
    data: Data
    maxConcurrency?: number | undefined
    maxMemoryBytes?: number | undefined
    maxRetainBytes?: number | undefined
    module: WebAssembly.Module | (() => Promise<WebAssembly.Module>)
  },
): Promise<Response> {
  if (request.method !== 'POST') return new Response('POST a python-sci request', { status: 405 })
  const { files, header, stdin } = unpack<Omit<SciRequest, 'files' | 'stdin'> & { stdin?: string }>(
    new Uint8Array(await request.arrayBuffer()),
  )
  const ran = await run(
    { ...header, files, stdin: stdin ?? unbase64(header.stdin ?? '') },
    options,
    request.signal,
  )
  const { files: written, ...rest } = ran
  return new Response(pack(rest, written) as BodyInit, {
    headers: { 'content-type': 'application/octet-stream' },
  })
}

export function assets(
  binding: Fetcher,
  names: readonly string[] = ['python.data.0', 'python.data.1'],
): () => Promise<Uint8Array> {
  let pending: Promise<Uint8Array> | undefined
  return () =>
    (pending ??= Promise.all(
      names.map(async (name) => {
        const response = await binding.fetch('https://assets.invalid/' + name)
        if (!response.ok) throw new Error('ASSETS answered ' + response.status + ' for ' + name)
        return new Uint8Array(await response.arrayBuffer())
      }),
    )
      .then((parts) => {
        if (parts.length === 1) return parts[0]!
        let total = 0
        for (const part of parts) total += part.length
        const joined = new Uint8Array(total)
        let at = 0
        for (const part of parts) {
          joined.set(part, at)
          at += part.length
        }
        return joined
      })
      .catch((error: unknown) => {
        pending = undefined
        throw error
      }))
}

export function local(paths: { module?: string | URL; data?: string | URL } = {}): {
  module: () => Promise<WebAssembly.Module>
  data: () => Promise<Uint8Array>
} {
  const node = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process
  const fs = node?.getBuiltinModule?.('node:fs') as
    | { promises: { readFile(path: string | URL): Promise<Uint8Array> } }
    | undefined
  const meta = import.meta as { resolve?: (specifier: string) => string; url?: string }
  const packaged = (name: string): URL =>
    meta.resolve
      ? new URL(meta.resolve('nanocode-ts-polars/' + name))
      : new URL('../polars/' + name, meta.url ?? 'file:///')
  const read = (path: string | URL) => {
    if (!fs)
      throw new Error('PythonSci.local needs node:fs; pass Python sci module and data instead')
    return fs.promises.readFile(path)
  }
  let module: Promise<WebAssembly.Module> | undefined
  let data: Promise<Uint8Array> | undefined
  return {
    data: () =>
      (data ??= read(paths.data ?? packaged('python.data')).catch((error: unknown) => {
        data = undefined
        throw error
      })),
    module: () =>
      (module ??= read(paths.module ?? packaged('python.wasm'))
        .then((bytes) =>
          (
            WebAssembly as unknown as { compile(bytes: Uint8Array): Promise<WebAssembly.Module> }
          ).compile(bytes),
        )
        .catch((error: unknown) => {
          module = undefined
          throw error
        })),
  }
}
