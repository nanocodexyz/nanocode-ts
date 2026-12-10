//
import * as Bash from './Bash.ts'
import type { SyncFileSystem } from './FileSystem.ts'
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

function mkdirpSync(fs: SyncFileSystem, dir: string) {
  const parts = dir.split('/').filter(Boolean)
  for (let i = 1; i <= parts.length; i++) {
    const cur = '/' + parts.slice(0, i).join('/')
    if (!fs.stat(cur)) fs.mkdir(cur)
  }
}

function parentDir(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash <= 0 ? '/' : path.slice(0, slash)
}

function walk(
  fs: SyncFileSystem,
  dir: string,
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  modes: Map<string, number>,
  links: Map<string, string>,
) {
  for (const name of fs.list(dir)) {
    const path = (dir === '/' ? '' : dir) + '/' + name
    const stat = fs.lstat ? fs.lstat(path) : fs.stat(path)
    if (!stat) continue
    if (stat.kind === 'directory') {
      dirs.add(path)
      walk(fs, path, files, dirs, modes, links)
    } else if (stat.kind === 'symlink') {
      const target = stat.target ?? fs.readlink?.(path)
      if (target) links.set(path, target)
    } else {
      files.set(path, fs.read(path))
      if (stat.mode !== undefined) modes.set(path, stat.mode & 0o777)
    }
  }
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

function snapshot(fs: SyncFileSystem): Snapshot {
  const now: Snapshot = { dirs: new Set(), files: new Map(), links: new Map(), modes: new Map() }
  walk(fs, '/', now.files, now.dirs, now.modes, now.links)
  return now
}

function diff(
  before: Snapshot,
  after: Snapshot,
): Omit<SpawnRequest, 'cwd' | 'env' | 'script' | 'stdin'> & { deleted: string[] } {
  const files: [string, Uint8Array][] = []
  const modes: Record<string, number> = {}
  for (const [path, bytes] of after.files) {
    const was = before.files.get(path)
    const changed = !was || !same(was, bytes)
    if (changed) files.push([path, bytes])
    const mode = after.modes.get(path)
    if (mode !== undefined && (changed || before.modes.get(path) !== mode)) modes[path] = mode
  }
  const dirs = [...after.dirs].filter((dir) => !before.dirs.has(dir)).sort()
  const links: [string, string][] = []
  for (const [path, target] of after.links) {
    if (before.links.get(path) !== target) links.push([path, target])
  }
  const deleted = [
    ...[...before.files.keys()].filter((path) => !after.files.has(path) && !after.links.has(path)),
    ...[...before.links.keys()].filter((path) => !after.links.has(path) && !after.files.has(path)),
    ...[...before.dirs].filter(
      (dir) => !after.dirs.has(dir) && !after.files.has(dir) && !after.links.has(dir),
    ),
  ]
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

function applySync(
  fs: SyncFileSystem,
  changes: Omit<SpawnRequest, 'cwd' | 'env' | 'script' | 'stdin'>,
) {
  for (const path of [...(changes.deleted ?? [])].sort((a, b) => b.length - a.length))
    eraseSync(fs, path)
  for (const dir of changes.dirs ?? []) mkdirpSync(fs, dir)
  for (const [path, bytes] of changes.files) {
    mkdirpSync(fs, parentDir(path))
    const was = fs.lstat?.(path)
    if (was?.kind === 'symlink') fs.remove(path)
    fs.write(path, bytes)
  }
  for (const [path, target] of changes.links ?? []) {
    mkdirpSync(fs, parentDir(path))
    try {
      if (fs.lstat?.(path)) fs.remove(path)
    } catch {}
    fs.symlink?.(target, path)
  }
  for (const [path, mode] of Object.entries(changes.modes ?? {})) fs.chmod?.(path, mode & 0o777)
}

// Sends a command python3 starts back to the calling shell with the files the script changed since the
// shell last saw them, then applies the files the command changed to this run's copy.
function forward(spawn: Spawn, seen: { now: Snapshot }): Subprocess {
  return async (request) => {
    const fs = request.fs.sync
    if (!fs) throw new Error("python-sci: a subprocess needs the run's synchronous file system")
    const before = snapshot(fs)
    const result = await spawn({
      cwd: request.cwd,
      env: request.env,
      script: request.script,
      stdin: request.stdin,
      ...diff(seen.now, before),
    })
    const mutated =
      result.files.length > 0 ||
      (result.dirs?.length ?? 0) > 0 ||
      (result.links?.length ?? 0) > 0 ||
      (result.deleted?.length ?? 0) > 0 ||
      Object.keys(result.modes ?? {}).length > 0
    if (mutated) {
      applySync(fs, result)
      seen.now = snapshot(fs)
    } else {
      seen.now = before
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
    // The calling shell, for the commands the script starts (PythonSci.rpc passes it over the binding).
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
  if (request.cwd && request.cwd !== '/') mkdirpSync(fs, request.cwd)
  for (const dir of request.dirs ?? []) {
    if (dir && dir !== '/') mkdirpSync(fs, dir)
  }
  for (const [path, bytes] of request.files) {
    mkdirpSync(fs, parentDir(path))
    fs.write(path, bytes)
    const mode = request.modes?.[path]
    if (mode !== undefined) fs.chmod?.(path, mode & 0o777)
  }
  for (const [path, target] of request.links ?? []) {
    mkdirpSync(fs, parentDir(path))
    try {
      if (fs.lstat?.(path)) fs.remove(path)
    } catch {}
    fs.symlink?.(target, path)
  }
  const given: Snapshot = {
    dirs: new Set(request.dirs ?? []),
    files: new Map(request.files),
    links: new Map(request.links ?? []),
    modes: new Map(Object.entries(request.modes ?? {})),
  }
  const seen = options.spawn ? { now: snapshot(fs) } : undefined
  const shell = await Bash.create({
    commands: Node.commands({ fetch: safeGlobalFetch }),
    fs: memory,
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
      ...(options.spawn && seen ? { subprocess: forward(options.spawn, seen) } : {}),
    },
  })
  const result = await shell.exec(['python3', ...request.argv].map(quote).join(' '), {
    cwd: request.cwd,
    env: request.env,
    stdin: Fs.decode(request.stdin),
    timeoutMs: request.timeMs,
    ...(signal ? { signal } : {}),
  })
  const after = snapshot(fs)
  const { deleted, ...changed } = diff(given, after)
  // The directories the request sent stay out of deleted unless the script removed them.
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
