import { FsError, type FileStat, type FileSystem, type SyncFileSystem } from '../../FileSystem.ts'
import { decode, encode, parentOf } from '../Fs.ts'
import { CommandError, budget, type CommandContext, type Limits } from '../Shell.ts'

type Exports = {
  memory: WebAssembly.Memory
  python_input(len: number): number
  python_output(): number
  python_reply(len: number): number
  python_run(): number
  python_held?(): number
}

type Instance = {
  call: (() => Promise<unknown>) | undefined
  data: ImageData
  exports: Exports
  files: SyncFileSystem | undefined
  held: number
  initial: number
  lastYield: number
  panic: string | undefined
  retry: (() => Promise<boolean>) | undefined
  session: object | undefined
  spare: boolean
  spawn: Spawn | Suspended | undefined
  stopped: () => boolean
  tape: Tape | undefined
}

type Jspi = {
  Suspending: new (body: (...args: never[]) => unknown) => unknown
  promising: (body: unknown) => (...args: unknown[]) => Promise<unknown>
}

const jspi = WebAssembly as unknown as Partial<Jspi>

export const suspends =
  typeof jspi.Suspending === 'function' && typeof jspi.promising === 'function'

export type Changes = { deleted: string[]; dirs: string[]; files: Map<string, Uint8Array> }

export type Child = {
  argv: string[]
  cwd: string
  env: Record<string, string>
  merged: boolean
  stdin: Uint8Array
}

export type Exited = { status: number; stderr: Uint8Array; stdout: Uint8Array }

export type Tape = {
  clock: number[]
  clockAt: number
  random: Uint8Array[]
  randomAt: number
  time: number[]
  timeAt: number
}

export type Spawn = (child: Child) => Exited | FsError['code']

export type Suspended = (
  child: Child,
) => Exited | FsError['code'] | Promise<Exited | FsError['code']>

export type Missing = { module: string; package: boolean; text: string }

export type Order = readonly number[]

export type Ran =
  | { kind: 'exited'; order?: Order; status: number; stderr: Uint8Array; stdout: Uint8Array }
  | { kind: 'needs'; missing: readonly Missing[] }
  | {
      kind: 'refused'
      limit: number
      order?: Order
      stderr: Uint8Array
      stdout: Uint8Array
      steps: bigint
      held: bigint
      asked: bigint
    }
  | { kind: 'cancelled'; order?: Order; stderr: Uint8Array; stdout: Uint8Array }

export type Budget = {
  cpuMs: number
  stepsPerMs: number | undefined
}

export type Request = {
  argv: readonly string[]
  cwd: string
  depth: number
  env: Record<string, string>
  file: number
  memory: number
  output: number
  stdin: Uint8Array
  steps: number
  timeMs: number
}

const errno: Record<string, number> = {
  EACCES: 13,
  EAGAIN: 11,
  EEXIST: 17,
  EFBIG: 27,
  EINVAL: 22,
  EINTR: 4,
  EIO: 5,
  EISDIR: 21,
  ENOENT: 2,
  ENOTDIR: 20,
  ENOTEMPTY: 39,
  ENOTSUP: 95,
  EPERM: 1,
  EROFS: 30,
}

const instances = new WeakMap<WebAssembly.Module, Instance>()

const trackedModules = new Set<WeakRef<WebAssembly.Module>>()

const moduleRefs = new WeakMap<WebAssembly.Module, WeakRef<WebAssembly.Module>>()

function trackModule(module: WebAssembly.Module): void {
  if (moduleRefs.has(module)) return
  const ref = new WeakRef(module)
  moduleRefs.set(module, ref)
  trackedModules.add(ref)
}

export type DataSource = {
  readonly byteLength: number
  read(offset: number, length: number): Uint8Array | Promise<Uint8Array>
  retainedBytes?(): number
}

export type ImageData = Uint8Array | DataSource

type ImageBase = {
  readonly base: number
  readonly bytes: Uint8Array
  readonly data: ImageData
  readonly length: number
}

export type Image =
  | (ImageBase & { readonly kind: 'idle' })
  | (ImageBase & { readonly kind: 'inflating'; readonly promise: Promise<Uint8Array> })
  | (ImageBase & {
      readonly expiresAt: number
      readonly kind: 'ready'
      readonly memory: Uint8Array
    })

export type PreparedImage = {
  readonly base: number
  readonly blob: ImageData
  readonly bytes: Uint8Array
  readonly digest: Uint8Array
  readonly length: number
  readonly memory: Promise<Uint8Array>
}

const memoryRetainMs = 15_000

const yieldIntervalMs = 16

const defaultMaxRetainGrowthBytes = 64 * 1024 * 1024

const imageSection = 'nanocode.python.image'

const dataSection = 'nanocode.python.data'

const imageMagic = 'NCPYDAT2'

const images = new WeakMap<WebAssembly.Module, Image>()

const imageTimers = new WeakMap<WebAssembly.Module, ReturnType<typeof setTimeout>>()

const isNode =
  typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node ===
  'string'

const sectionData = new WeakMap<WebAssembly.Module, Uint8Array>()

function descriptor(module: WebAssembly.Module): Uint8Array | undefined {
  const [section] = WebAssembly.Module.customSections(module, imageSection)
  return section && new Uint8Array(section)
}

function blob(module: WebAssembly.Module): ImageData {
  const image = images.get(module)
  if (image) return image.data
  let data = sectionData.get(module)
  if (!data) {
    const [section] = WebAssembly.Module.customSections(module, dataSection)
    data = section ? new Uint8Array(section) : new Uint8Array(0)
    sectionData.set(module, data)
  }
  return data
}

export function needsImage(module: WebAssembly.Module): boolean {
  return descriptor(module) !== undefined && !images.has(module)
}

type NodeZlib = {
  gunzip(buffer: Uint8Array, callback: (error: Error | null, result: Uint8Array) => void): void
}

let nodeZlib: NodeZlib | null | undefined

function getNodeZlib(): NodeZlib | null {
  if (nodeZlib !== undefined) return nodeZlib
  try {
    const process = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
      .process
    const mod = process?.getBuiltinModule?.('node:zlib') as Partial<NodeZlib> | undefined
    nodeZlib = typeof mod?.gunzip === 'function' ? (mod as NodeZlib) : null
  } catch {
    nodeZlib = null
  }
  return nodeZlib
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const zlib = getNodeZlib()
  if (zlib) {
    return new Promise<Uint8Array>((resolve, reject) => {
      zlib.gunzip(bytes, (error, result) => {
        if (error) reject(error)
        else resolve(result)
      })
    })
  }
  const stream = new Response(bytes as unknown as ArrayBuffer).body!.pipeThrough(
    new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>,
  )
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

function clearImageTimer(module: WebAssembly.Module): void {
  const timer = imageTimers.get(module)
  if (timer !== undefined) {
    clearTimeout(timer)
    imageTimers.delete(module)
  }
}

function liveImageMemory(module: WebAssembly.Module, image: Image): Uint8Array | undefined {
  if (image.kind !== 'ready') return undefined
  if (Date.now() < image.expiresAt) return image.memory
  clearImageTimer(module)
  images.set(module, {
    base: image.base,
    bytes: image.bytes,
    data: image.data,
    kind: 'idle',
    length: image.length,
  })
  return undefined
}

function retainImageMemory(module: WebAssembly.Module, image: Image, memory: Uint8Array): Image {
  clearImageTimer(module)
  const ready: Image = {
    base: image.base,
    bytes: image.bytes,
    data: image.data,
    expiresAt: Date.now() + memoryRetainMs,
    kind: 'ready',
    length: image.length,
    memory,
  }
  images.set(module, ready)
  if (isNode) {
    const ref = new WeakRef(module)
    const timer = setTimeout(() => {
      const target = ref.deref()
      if (!target) return
      imageTimers.delete(target)
      const current = images.get(target)
      if (current?.kind === 'ready' && Date.now() >= current.expiresAt) releaseImageMemory(target)
    }, memoryRetainMs)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer)
      (timer as { unref?: () => void }).unref?.()
    imageTimers.set(module, timer)
  }
  return ready
}

function releaseImageMemory(module: WebAssembly.Module): void {
  clearImageTimer(module)
  const current = images.get(module)
  if (!current || current.kind !== 'ready') return
  images.set(module, {
    base: current.base,
    bytes: current.bytes,
    data: current.data,
    kind: 'idle',
    length: current.length,
  })
}

async function inflateImage(module: WebAssembly.Module, image: Image): Promise<Uint8Array> {
  const cached = liveImageMemory(module, image)
  if (cached) {
    retainImageMemory(module, image, cached)
    return cached
  }
  const current = images.get(module) ?? image
  if (current.kind === 'inflating') return current.promise
  const promise = gunzip(current.bytes).then(
    (bytes) => {
      if (bytes.length !== current.length) throw new Error('its memory image is corrupt')
      retainImageMemory(module, current, bytes)
      return bytes
    },
    (error: unknown) => {
      const latest = images.get(module)
      if (latest?.kind === 'inflating' && latest.promise === promise)
        images.set(module, {
          base: current.base,
          bytes: current.bytes,
          data: current.data,
          kind: 'idle',
          length: current.length,
        })
      throw error
    },
  )
  images.set(module, {
    base: current.base,
    bytes: current.bytes,
    data: current.data,
    kind: 'inflating',
    length: current.length,
    promise,
  })
  return promise
}

export function retainedBytes(): number {
  let total = 0
  for (const ref of trackedModules) {
    const module = ref.deref()
    if (!module) {
      trackedModules.delete(ref)
      continue
    }
    const image = images.get(module)
    if (image) {
      const dataBytes =
        image.data instanceof Uint8Array
          ? image.data.byteLength
          : (image.data.retainedBytes?.() ?? 0)
      total += image.bytes.byteLength + dataBytes
      const mem = liveImageMemory(module, image)
      if (mem) total += mem.byteLength
    }
    const idle = instances.get(module)
    if (idle) total += idle.exports.memory.buffer.byteLength
    for (const active of busy.get(module) ?? []) total += active.exports.memory.buffer.byteLength
  }
  return total
}

export function isPrepared(
  value: Uint8Array | ArrayBuffer | PreparedImage,
): value is PreparedImage {
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Uint8Array) &&
    !(value instanceof ArrayBuffer) &&
    'memory' in value &&
    'digest' in value
  )
}

export function prepareImage(data: Uint8Array | ArrayBuffer): PreparedImage {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (bytes.length < 56 || text.decode(bytes.subarray(0, 8)) !== imageMagic)
    throw new Error('it is not a python.data image of this format')
  const view = new DataView(bytes.buffer, bytes.byteOffset, 56)
  const base = view.getUint32(40, true)
  const length = view.getUint32(44, true)
  const packed = view.getUint32(48, true)
  const blobLength = view.getUint32(52, true)
  if (bytes.length !== 56 + packed + blobLength) throw new Error('it is truncated')
  const packedSlice = bytes.subarray(56, 56 + packed)
  const memory = gunzip(packedSlice)
  memory.catch(() => {})
  return {
    base,
    blob: bytes.subarray(56 + packed, 56 + packed + blobLength),
    bytes: packedSlice,
    digest: bytes.subarray(8, 56),
    length,
    memory,
  }
}

const defaultRangePageBytes = 128 * 1024
const defaultRangeCacheBytes = 4 * 1024 * 1024

function createRangeDataSource(
  fetchRange: (start: number, endInclusive: number) => Promise<Uint8Array>,
  baseOffset: number,
  byteLength: number,
  options?: { maxCacheBytes?: number | undefined; pageBytes?: number | undefined },
): DataSource {
  const pageBytes = Math.max(4096, options?.pageBytes ?? defaultRangePageBytes)
  const maxCacheBytes = Math.max(pageBytes * 2, options?.maxCacheBytes ?? defaultRangeCacheBytes)
  const cache = new Map<number, Uint8Array>()
  const inflight = new Map<number, Promise<Uint8Array>>()
  let cacheBytes = 0

  const touch = (page: number, bytes: Uint8Array): Uint8Array => {
    cache.delete(page)
    cache.set(page, bytes)
    return bytes
  }

  const store = (page: number, bytes: Uint8Array): Uint8Array => {
    const existing = cache.get(page)
    if (existing) {
      cacheBytes -= existing.byteLength
      cache.delete(page)
    }
    cache.set(page, bytes)
    cacheBytes += bytes.byteLength
    while (cacheBytes > maxCacheBytes && cache.size > 1) {
      const oldest = cache.keys().next().value as number | undefined
      if (oldest === undefined) break
      const dropped = cache.get(oldest)
      cache.delete(oldest)
      if (dropped) cacheBytes -= dropped.byteLength
    }
    return bytes
  }

  const loadPage = (page: number): Promise<Uint8Array> => {
    const cached = cache.get(page)
    if (cached) return Promise.resolve(touch(page, cached))
    const pending = inflight.get(page)
    if (pending) return pending
    const start = page * pageBytes
    const end = Math.min(byteLength, start + pageBytes) - 1
    const promise = fetchRange(baseOffset + start, baseOffset + end)
      .then((raw) => {
        const expected = end - start + 1
        const slice =
          raw.byteLength === expected
            ? raw
            : raw.byteLength >= baseOffset + end + 1
              ? raw.subarray(baseOffset + start, baseOffset + end + 1)
              : raw.subarray(0, expected)
        return store(page, slice)
      })
      .finally(() => {
        if (inflight.get(page) === promise) inflight.delete(page)
      })
    inflight.set(page, promise)
    return promise
  }

  return {
    byteLength,
    read(offset, length) {
      if (length === 0) return new Uint8Array(0)
      const firstPage = Math.floor(offset / pageBytes)
      const lastPage = Math.floor((offset + length - 1) / pageBytes)
      if (firstPage === lastPage) {
        const hit = cache.get(firstPage)
        if (hit) {
          touch(firstPage, hit)
          const local = offset - firstPage * pageBytes
          return hit.subarray(local, local + length)
        }
        return loadPage(firstPage).then((page) => {
          const local = offset - firstPage * pageBytes
          return page.subarray(local, local + length)
        })
      }
      let allCached = true
      for (let p = firstPage; p <= lastPage; p++) {
        if (!cache.has(p)) {
          allCached = false
          break
        }
      }
      const assemble = (pages: Uint8Array[]): Uint8Array => {
        const out = new Uint8Array(length)
        let written = 0
        for (let i = 0; i < pages.length; i++) {
          const page = pages[i]!
          const startInPage = i === 0 ? offset - firstPage * pageBytes : 0
          const take = Math.min(page.length - startInPage, length - written)
          out.set(page.subarray(startInPage, startInPage + take), written)
          written += take
        }
        return out
      }
      if (allCached) {
        const pages: Uint8Array[] = []
        for (let p = firstPage; p <= lastPage; p++) pages.push(touch(p, cache.get(p)!))
        return assemble(pages)
      }
      const promises: Promise<Uint8Array>[] = []
      for (let p = firstPage; p <= lastPage; p++) promises.push(loadPage(p))
      return Promise.all(promises).then(assemble)
    },
    retainedBytes() {
      return cacheBytes
    },
  }
}

export async function prepareRangeImage(
  fetchRange: (start: number, endInclusive: number) => Promise<Uint8Array>,
  options?: { maxCacheBytes?: number | undefined; pageBytes?: number | undefined },
): Promise<PreparedImage> {
  const head = await fetchRange(0, 55)
  if (head.length > 56) return prepareImage(head)
  if (head.length < 56 || text.decode(head.subarray(0, 8)) !== imageMagic)
    throw new Error('it is not a python.data image of this format')
  const view = new DataView(head.buffer, head.byteOffset, 56)
  const base = view.getUint32(40, true)
  const length = view.getUint32(44, true)
  const packed = view.getUint32(48, true)
  const blobLength = view.getUint32(52, true)
  const packedRaw = await fetchRange(56, 56 + packed - 1)
  if (packedRaw.length === 56 + packed + blobLength) return prepareImage(packedRaw)
  const packedSlice = packedRaw.length === packed ? packedRaw : packedRaw.subarray(0, packed)
  if (packedSlice.length !== packed) throw new Error('it is truncated')
  const memory = gunzip(packedSlice)
  memory.catch(() => {})
  return {
    base,
    blob: createRangeDataSource(fetchRange, 56 + packed, blobLength, options),
    bytes: packedSlice,
    digest: head.subarray(8, 56),
    length,
    memory,
  }
}

export async function provide(
  module: WebAssembly.Module,
  data: Uint8Array | ArrayBuffer | PreparedImage,
): Promise<void> {
  const wanted = descriptor(module)
  if (!wanted || images.has(module)) return
  const prepared = isPrepared(data) ? data : prepareImage(data)
  if (
    prepared.digest.length !== wanted.length ||
    !prepared.digest.every((byte, index) => byte === wanted[index])
  )
    throw new Error('it belongs to another build of python.wasm')
  const memory = await prepared.memory
  if (memory.length !== prepared.length) throw new Error('its memory image is corrupt')
  trackModule(module)
  const image = retainImageMemory(
    module,
    {
      base: prepared.base,
      bytes: prepared.bytes,
      data: prepared.blob,
      kind: 'idle',
      length: prepared.length,
    },
    memory,
  )
  const instance = await instantiate(module, { image, memory })
  instances.set(module, instance)
}

const randomBytes = 65536

const text = new TextDecoder()

const limits = ['output', 'sleep', 'steps', 'time', 'memory'] as const

type InstantiateOptions = {
  image?: Image
  memory?: Uint8Array
  running?: Set<Instance>
}

async function instantiate(
  module: WebAssembly.Module,
  options: InstantiateOptions = {},
): Promise<Instance> {
  const image = options.image ?? images.get(module)
  if (!image && descriptor(module))
    throw new Error('python.wasm runs only with its python.data image')
  trackModule(module)
  const dataBlob = image ? image.data : blob(module)
  const linksBuf = new Uint8Array(16)
  const linksView = new DataView(linksBuf.buffer)
  const state: Instance = {
    call: undefined,
    data: dataBlob,
    exports: undefined as unknown as Exports,
    files: undefined,
    held: 0,
    initial: 0,
    lastYield: 0,
    panic: undefined,
    retry: undefined,
    session: undefined,
    spare: false,
    spawn: undefined,
    stopped: () => false,
    tape: undefined,
  }
  const view = (ptr: number, len: number) =>
    new Uint8Array(state.exports.memory.buffer, ptr >>> 0, len >>> 0)
  const reply = (data: Uint8Array) => {
    view(state.exports.python_reply(data.length), data.length).set(data)
    return BigInt(data.length)
  }
  const stat = new Uint8Array(24)
  const stats = new DataView(stat.buffer)
  // Milliseconds, kept to the microsecond, as the nanoseconds since the epoch python reads.
  const nanos = (mtime: number) => BigInt(Math.round(mtime * 1000)) * 1000n
  const put = (entry: { kind: string; mode: number; size: number; mtime: number }) => {
    stats.setUint32(0, entry.kind === 'directory' ? 1 : entry.kind === 'symlink' ? 2 : 0, true)
    stats.setUint32(4, entry.mode, true)
    stats.setBigUint64(8, BigInt(entry.size), true)
    stats.setBigInt64(16, nanos(entry.mtime), true)
    return reply(stat)
  }
  const exists = (files: SyncFileSystem, path: string) =>
    (files.lstat ? files.lstat(path) : files.stat(path)) !== null
  const found = (files: SyncFileSystem, path: string): FileStat => {
    const entry = files.stat(path)
    if (!entry) throw new FsError('ENOENT', path)
    return entry
  }
  const ops: ((files: SyncFileSystem, path: string, data: Uint8Array, arg: bigint) => bigint)[] = [
    (files, path) => put(found(files, path)),
    (files, path) => reply(files.read(path)),
    (files, path, data, how) => {
      if (how === 2n && files.stat(path)) throw new FsError('EEXIST', path)
      files.write(path, data.slice(), how === 1n)
      return 0n
    },
    (files, path) =>
      reply(
        encode(
          files
            .list(path)
            .map((name) => name + '\0')
            .join(''),
        ),
      ),
    (files, path) => {
      if (exists(files, path)) throw new FsError('EEXIST', path)
      files.mkdir(path)
      return 0n
    },
    (files, path, _data, what) => {
      const entry = files.lstat?.(path) ?? found(files, path)
      if (what === 0n && entry.kind === 'directory') throw new FsError('EISDIR', path)
      if (what === 1n && entry.kind !== 'directory') throw new FsError('ENOTDIR', path)
      if (what === 1n && files.list(path).length) throw new FsError('ENOTEMPTY', path)
      files.remove(path)
      return 0n
    },
    (files, path, data) => {
      files.rename(path, decode(data))
      return 0n
    },
    (files, path, data, len) => {
      const all = files.read(path)
      const offset = new DataView(data.buffer, data.byteOffset, 8).getBigUint64(0, true)
      const start = Math.min(all.length, Number(offset))
      return reply(all.subarray(start, Math.min(all.length, start + Number(len))))
    },
    (files, path, _data, mode) => {
      if (!files.chmod) throw new FsError('ENOTSUP', path)
      found(files, path)
      files.chmod(path, Number(mode))
      return 0n
    },
    (files, path, _data, mtimeNs) => {
      if (!files.utimes) throw new FsError('ENOTSUP', path)
      found(files, path)
      files.utimes(path, Number(BigInt.asIntN(64, mtimeNs) / 1000n) / 1000)
      return 0n
    },
    (files, path) => {
      const entry = files.lstat ? files.lstat(path) : files.stat(path)
      if (!entry) throw new FsError('ENOENT', path)
      return put(entry)
    },
    (files, path, data) => {
      if (!files.symlink) throw new FsError('ENOTSUP', path)
      if (exists(files, path)) throw new FsError('EEXIST', path)
      files.symlink(decode(data), path)
      return 0n
    },
    (files, path) => {
      const target = files.readlink?.(path)
      if (target != null) return reply(encode(target))
      throw new FsError(exists(files, path) ? 'EINVAL' : 'ENOENT', path)
    },
    (files, path, data) => {
      if (!files.link) throw new FsError('ENOTSUP', path)
      files.link(path, decode(data))
      return 0n
    },
    (files, path, _data, follow) => {
      if (!files.links) return 0n
      const links = files.links(path, follow !== 0n)
      if (!links) return 0n
      linksView.setBigUint64(0, BigInt(links[0]), true)
      linksView.setBigUint64(8, BigInt(links[1]), true)
      return reply(linksBuf)
    },
  ]
  const imports = {
    python: {
      host_fs(
        op: number,
        path: number,
        pathLen: number,
        data: number,
        dataLen: number,
        arg: bigint,
      ) {
        const handler = ops[op]
        if (!state.files || !handler) return -BigInt(errno['ENOTSUP'] ?? 0)
        const attempt = (): bigint | Promise<bigint> => {
          try {
            return handler(state.files!, decode(view(path, pathLen)), view(data, dataLen), arg)
          } catch (error) {
            const code = error instanceof FsError ? errno[error.code] : undefined
            if (code === undefined) throw error
            const retry = state.retry
            if (!retry) return -BigInt(code)
            return retry().then((again) => (again ? attempt() : -BigInt(code)))
          }
        }
        return attempt()
      },
      host_now() {
        const tape = state.tape
        if (!tape) return performance.now()
        const taped = tape.clock[tape.clockAt]
        if (taped !== undefined) {
          tape.clockAt++
          return taped
        }
        const now = performance.now()
        tape.clock.length = tape.clockAt++
        tape.clock.push(now)
        return now
      },
      host_panic(ptr: number, len: number) {
        state.panic = decode(view(ptr, len))
      },
      host_random(ptr: number, len: number) {
        const tape = state.tape
        const taped = tape?.random[tape.randomAt]
        if (tape && taped?.length === len) {
          tape.randomAt++
          view(ptr, len).set(taped)
          return
        }
        for (let at = 0; at < len; at += randomBytes)
          crypto.getRandomValues(view(ptr + at, Math.min(randomBytes, len - at)))
        if (!tape) return
        tape.random.length = tape.randomAt++
        tape.random.push(view(ptr, len).slice())
      },
      host_spawn(ptr: number, len: number) {
        const spawn = state.spawn
        if (!spawn) return -BigInt(errno['ENOTSUP'] ?? 0)
        const bytes = view(ptr, len).slice()
        const data = new DataView(bytes.buffer)
        let at = 0
        const u32 = () => {
          const value = data.getUint32(at, true)
          at += 4
          return value
        }
        const field = () => {
          const size = u32()
          const value = bytes.subarray(at, at + size)
          at += size
          return value
        }
        const argv = Array.from({ length: u32() }, () => decode(field()))
        const env: Record<string, string> = {}
        for (let count = u32(); count > 0; count--) env[decode(field())] = decode(field())
        const cwd = decode(field())
        const stdin = field()
        const merged = u32() !== 0
        const answer = (exited: Exited | FsError['code']) => {
          if (typeof exited === 'string') return -BigInt(errno[exited] ?? errno['EIO'] ?? 0)
          const out = new Uint8Array(12 + exited.stdout.length + exited.stderr.length)
          const fields = new DataView(out.buffer)
          fields.setInt32(0, exited.status, true)
          fields.setUint32(4, exited.stdout.length, true)
          out.set(exited.stdout, 8)
          fields.setUint32(8 + exited.stdout.length, exited.stderr.length, true)
          out.set(exited.stderr, 12 + exited.stdout.length)
          return reply(out)
        }
        const exited = spawn({ argv, cwd, env, merged, stdin })
        return exited instanceof Promise
          ? exited.then((result) => {
              state.lastYield = performance.now()
              return answer(result)
            })
          : answer(exited)
      },
      host_data(offset: number, ptr: number, len: number): number | Promise<number> {
        const data = state.data
        offset >>>= 0
        len >>>= 0
        if (data instanceof Uint8Array) {
          if (offset + len > data.length) return 1
          new Uint8Array(state.exports.memory.buffer, ptr >>> 0, len).set(
            data.subarray(offset, offset + len),
          )
          return 0
        }
        if (offset + len > data.byteLength) return 1
        const chunk = data.read(offset, len)
        if (chunk instanceof Promise) {
          return chunk.then((bytes) => {
            if (bytes.length < len) return 1
            new Uint8Array(state.exports.memory.buffer, ptr >>> 0, len).set(bytes.subarray(0, len))
            return 0
          })
        }
        if (chunk.length < len) return 1
        new Uint8Array(state.exports.memory.buffer, ptr >>> 0, len).set(chunk.subarray(0, len))
        return 0
      },
      host_stopped() {
        if (state.stopped()) return 1
        if (!suspends) return 0
        const now = performance.now()
        if (now - state.lastYield < yieldIntervalMs) return 0
        state.lastYield = now
        return new Promise<number>((resolve) => {
          setTimeout(() => {
            state.lastYield = performance.now()
            resolve(state.stopped() ? 1 : 0)
          }, 0)
        })
      },
      host_time() {
        const tape = state.tape
        if (!tape) return Date.now()
        const taped = tape.time[tape.timeAt]
        if (taped !== undefined) {
          tape.timeAt++
          return taped
        }
        const now = Date.now()
        tape.time.length = tape.timeAt++
        tape.time.push(now)
        return now
      },
    },
  }
  if (suspends) {
    const python = imports.python as Record<string, unknown>
    python['host_data'] = new jspi.Suspending!(imports.python.host_data)
    python['host_fs'] = new jspi.Suspending!(imports.python.host_fs)
    python['host_spawn'] = new jspi.Suspending!(imports.python.host_spawn)
    python['host_stopped'] = new jspi.Suspending!(imports.python.host_stopped)
  }
  state.exports = new WebAssembly.Instance(module, imports).exports as unknown as Exports
  if (suspends) state.call = jspi.promising!(state.exports.python_run) as () => Promise<unknown>
  state.initial = state.exports.memory.buffer.byteLength
  state.spare = (options.running?.size ?? 0) > 0
  options.running?.add(state)
  try {
    if (image) {
      const bytes = options.memory ?? (await inflateImage(module, image))
      if (bytes.length !== image.length) throw new Error('its memory image is corrupt')
      new Uint8Array(state.exports.memory.buffer, image.base, bytes.length).set(bytes)
      if (!isNode) releaseImageMemory(module)
    }
    state.held = state.exports.python_held?.() ?? 0
    return state
  } catch (error) {
    options.running?.delete(state)
    throw error
  }
}

export function layered(
  fs: FileSystem,
  options: { limits: Limits; maxFileBytes?: number | undefined },
): {
  changes(): Changes
  fetch(): Promise<void>
  files: SyncFileSystem
  hasFile(path: string): boolean | undefined
  missed(): boolean
  probe(dirs: readonly string[]): Promise<void>
  reset(): void
  settle(): void
} {
  const stats = new Map<string, FileStat | null>()
  const names = new Map<string, string[]>()
  const nameSets = new Map<string, Set<string>>()
  const bytes = new Map<string, Uint8Array>()
  const trees = new Set<string>()
  const asked = new Set<string>()
  const wanted = {
    list: new Set<string>(),
    read: new Set<string>(),
    stat: new Set<string>(),
    tree: new Set<string>(),
  }
  let held = 0
  let missing = false
  let files = new Map<string, Uint8Array>()
  let chunks = new Map<string, { parts: Uint8Array[]; total: number }>()
  let createdChildren = new Map<string, Set<string>>()
  let dirs = new Set<string>()
  let gone = new Set<string>()
  let touched = new Set<string>()
  let made = new Set<string>()
  const hasOwnFile = (path: string) => files.has(path) || chunks.has(path)
  const ownFileSize = (path: string) => files.get(path)?.length ?? chunks.get(path)?.total ?? 0
  const materialize = (path: string): Uint8Array | undefined => {
    const own = files.get(path)
    if (own) return own
    const pending = chunks.get(path)
    if (!pending) return undefined
    const joined = pending.parts.length === 1 ? pending.parts[0]! : new Uint8Array(pending.total)
    if (pending.parts.length > 1) {
      let offset = 0
      for (const part of pending.parts) {
        joined.set(part, offset)
        offset += part.length
      }
    }
    chunks.delete(path)
    files.set(path, joined)
    return joined
  }
  const trackChild = (path: string) => {
    if (path === '/') return
    const up = parentOf(path)
    let set = createdChildren.get(up)
    if (!set) {
      set = new Set()
      createdChildren.set(up, set)
    }
    set.add(path.slice(up === '/' ? 1 : up.length + 1))
  }
  const untrackChild = (path: string) => {
    if (path === '/') return
    const up = parentOf(path)
    const set = createdChildren.get(up)
    if (!set) return
    set.delete(path.slice(up === '/' ? 1 : up.length + 1))
    if (set.size === 0) createdChildren.delete(up)
  }
  const miss = (set: Set<string>, path: string) => {
    set.add(path)
    missing = true
    return new FsError('EIO', path)
  }
  const hidden = (path: string) => {
    if (hasOwnFile(path) || dirs.has(path)) return false
    for (let at = path; ; at = parentOf(at)) {
      if (gone.has(at)) return true
      if (at === '/') return false
    }
  }
  const kind = (path: string): 'file' | 'directory' | undefined => {
    if (hasOwnFile(path)) return 'file'
    if (dirs.has(path)) return 'directory'
    if (hidden(path)) return undefined
    if (!stats.has(path) && !absent(path)) throw miss(wanted.stat, path)
    return stats.get(path)?.kind
  }
  const batchStat = (paths: readonly string[]) =>
    paths.length === 0
      ? Promise.resolve<readonly (FileStat | null)[]>([])
      : fs.statMany
        ? fs.statMany(paths)
        : Promise.all(paths.map((path) => fs.stat(path)))
  const batchList = (dirs: readonly string[]) =>
    dirs.length === 0
      ? Promise.resolve<readonly (string[] | null)[]>([])
      : fs.listMany
        ? fs.listMany(dirs)
        : Promise.all(dirs.map((dir) => fs.list(dir)))
  const batchRead = (paths: readonly string[]) =>
    paths.length === 0
      ? Promise.resolve<readonly (Uint8Array | null)[]>([])
      : fs.readMany
        ? fs.readMany(paths)
        : Promise.all(paths.map((path) => fs.read(path)))
  const listing = async (dirs: readonly string[]) => {
    const unique = [...new Set(dirs)].sort((a, b) => a.length - b.length)
    if (fs.statMany) {
      const needStat = unique.filter((dir) => !stats.has(dir) && !absent(dir))
      if (needStat.length) {
        const found = await fs.statMany(needStat)
        for (let i = 0; i < needStat.length; i++) keepStat(needStat[i]!, found[i] ?? null)
      }
    } else {
      const levels = new Map<number, string[]>()
      for (const dir of unique) {
        const depth = dir === '/' ? 0 : dir.split('/').length - 1
        let bucket = levels.get(depth)
        if (!bucket) {
          bucket = []
          levels.set(depth, bucket)
        }
        bucket.push(dir)
      }
      for (const depth of [...levels.keys()].sort((a, b) => a - b)) {
        const needStat = levels.get(depth)!.filter((dir) => !stats.has(dir) && !absent(dir))
        if (!needStat.length) continue
        const found = await Promise.all(needStat.map((dir) => fs.stat(dir)))
        for (let i = 0; i < needStat.length; i++) keepStat(needStat[i]!, found[i]!)
      }
    }
    const needList = unique.filter(
      (dir) => !names.has(dir) && !absent(dir) && stats.get(dir)?.kind === 'directory',
    )
    if (needList.length) {
      const lists = await batchList(needList)
      const missing: string[] = []
      for (let i = 0; i < needList.length; i++) {
        const dir = needList[i]!
        const children = lists[i]
        if (children && fits(weight(children))) {
          keepNames(dir, children)
          if (fs.statMany)
            for (const name of children) {
              const child = join(dir, name)
              if (!stats.has(child)) missing.push(child)
            }
        }
      }
      if (missing.length && missing.length <= 512 && fits(weight(missing))) {
        const found = await batchStat(missing)
        for (let i = 0; i < missing.length; i++) keepStat(missing[i]!, found[i] ?? null)
      }
    }
  }
  const absent = (path: string): boolean => {
    if (path === '/') return false
    const up = parentOf(path)
    if (hasOwnFile(up)) return true
    if (dirs.has(up)) return false
    if (stats.has(up) && stats.get(up)?.kind !== 'directory') return true
    const listed = nameSets.get(up)
    if (listed) return !listed.has(path.slice(up === '/' ? 1 : up.length + 1))
    return absent(up)
  }
  const read = (path: string) => {
    const own = materialize(path)
    if (own) return own
    const found = kind(path)
    if (found !== 'file') throw new FsError(found ? 'EISDIR' : 'ENOENT', path)
    const data = bytes.get(path)
    if (!data) throw miss(wanted.read, path)
    return data
  }
  const list = (path: string) => {
    const found = kind(path)
    if (found !== 'directory') throw new FsError(found ? 'ENOTDIR' : 'ENOENT', path)
    const listed = new Set<string>()
    if (!made.has(path) && !hidden(path)) {
      const base = names.get(path)
      if (!base) throw miss(wanted.list, path)
      for (const name of base) if (!hidden(join(path, name))) listed.add(name)
    }
    const own = createdChildren.get(path)
    if (own) for (const name of own) listed.add(name)
    return [...listed].sort()
  }
  const parent = (path: string) => {
    if (kind(parentOf(path)) !== 'directory') throw new FsError('ENOENT', path)
  }
  const remove = (path: string) => {
    files.delete(path)
    chunks.delete(path)
    dirs.delete(path)
    untrackChild(path)
    touched.delete(path)
    made.delete(path)
    gone.add(path)
  }
  const write = (path: string, data: Uint8Array, append?: boolean) => {
    if (kind(path) === 'directory') throw new FsError('EISDIR', path)
    parent(path)
    if (append && kind(path) === 'file') {
      const existing = chunks.get(path)
      const before = existing ? undefined : (files.get(path) ?? read(path))
      const total = (existing ? existing.total : before!.length) + data.length
      if (options.maxFileBytes !== undefined && total > options.maxFileBytes)
        throw new FsError('EFBIG', path)
      if (existing) {
        if (data.length) {
          existing.parts.push(data)
          existing.total = total
        }
      } else {
        files.delete(path)
        const parts = before!.length ? [before!] : []
        if (data.length) parts.push(data)
        chunks.set(path, { parts, total })
      }
    } else {
      if (options.maxFileBytes !== undefined && data.length > options.maxFileBytes)
        throw new FsError('EFBIG', path)
      chunks.delete(path)
      files.set(path, data)
    }
    trackChild(path)
    touched.add(path)
  }
  const copy = (from: string, to: string) => {
    if (kind(from) === 'file') return write(to, read(from))
    dirs.add(to)
    made.add(to)
    trackChild(to)
    for (const name of list(from)) copy(join(from, name), join(to, name))
  }
  const weight = (paths: readonly string[]) =>
    paths.reduce((total, path) => total + encode(path).length, 0)
  const keepStat = (path: string, stat: FileStat | null) => {
    if (!stats.has(path)) held += encode(path).length
    stats.set(path, stat)
  }
  const keepNames = (path: string, children: string[]) => {
    held += weight(children) - weight(names.get(path) ?? [])
    names.set(path, children)
    nameSets.set(path, new Set(children))
  }
  const keepBytes = (path: string, data: Uint8Array) => {
    held += data.length - (bytes.get(path)?.length ?? 0)
    bytes.set(path, data)
  }
  const fits = (more: number) => held + more <= options.limits.maxMemoryBytes
  const linked = async (path: string) =>
    fs.readlink ? (await fs.readlink(path)) !== null : (await fs.lstat?.(path))?.kind === 'symlink'
  const prefetch = async (root: string): Promise<void> => {
    trees.add(root)
    let level = [root]
    while (level.length) {
      const fresh = level.filter((path) => !names.has(path))
      const lists = await batchList(fresh)
      const listed = new Map(fresh.map((path, index) => [path, lists[index] ?? []] as const))
      const children = level.flatMap((path) =>
        (listed.get(path) ?? names.get(path) ?? []).map((name) => join(path, name)),
      )
      const unknown = children.filter((path) => !stats.has(path))
      const found = await batchStat(unknown)
      const flatLists = lists.flatMap((entry) => entry ?? [])
      if (!fits(weight(flatLists) + weight(unknown))) return
      for (const [path, entries] of listed) keepNames(path, entries)
      unknown.forEach((path, index) => keepStat(path, found[index] ?? null))
      const below = children.filter((path) => stats.get(path)?.kind === 'directory')
      const links = await Promise.all(below.map(linked))
      level = below.filter((_path, index) => !links[index])
    }
  }
  const filesIn = (dir: string) =>
    (names.get(dir) ?? [])
      .map((name) => join(dir, name))
      .filter((path) => stats.get(path)?.kind === 'file')
  const filesUnder = (root: string) =>
    [...stats]
      .filter((entry) => entry[1]?.kind === 'file' && within(entry[0], root))
      .map((entry) => entry[0])
  const sizeOf = (files: readonly string[]) =>
    files.reduce((total, file) => total + (stats.get(file)?.size ?? 0), 0)
  const likely = (root: string, path: string) => {
    const like = filesUnder(root)
      .filter((file) => file !== path && !bytes.has(file) && asked.has(suffixOf(file)))
      .sort()
    const after = like.findIndex((file) => file > path)
    const from = after < 0 ? like.length : after
    const taken: string[] = []
    let total = 0
    for (const file of [path, ...like.slice(from), ...like.slice(0, from)]) {
      const size = stats.get(file)?.size ?? 0
      if (!fits(2 * (total + size))) continue
      taken.push(file)
      total += size
    }
    return taken
  }
  const batch = (path: string): string[] => {
    const dir = parentOf(path)
    const tree = [...trees].find((tree) => within(path, tree))
    const root = tree && [...bytes.keys()].some((file) => within(file, tree)) ? tree : undefined
    const pools = [
      root ? likely(root, path) : [],
      filesIn(dir).some((sibling) => bytes.has(sibling)) ? filesIn(dir) : [],
    ].map((pool) => pool.filter((file) => !bytes.has(file)))
    const pool = pools.find((files) => files.includes(path) && fits(sizeOf(files)))
    return pool ?? [path]
  }
  const fetchTree = async (root: string): Promise<void> => {
    const seen = new Set<string>()
    let level = [root]
    while (level.length) {
      level = level.filter((path) => {
        if (seen.has(path)) return false
        seen.add(path)
        return true
      })
      if (!level.length) break
      const needStat = level.filter((path) => !stats.has(path))
      if (needStat.length) {
        const found = await batchStat(needStat)
        for (let i = 0; i < needStat.length; i++) keepStat(needStat[i]!, found[i] ?? null)
      }
      const needRead = level.filter((path) => stats.get(path)?.kind === 'file' && !bytes.has(path))
      if (needRead.length) await fetchAll(needRead)
      const dirsAtLevel = level.filter((path) => stats.get(path)?.kind === 'directory')
      const needList = dirsAtLevel.filter((path) => !names.has(path))
      if (needList.length) {
        const lists = await batchList(needList)
        for (let i = 0; i < needList.length; i++) keepNames(needList[i]!, lists[i] ?? [])
      }
      const next: string[] = []
      for (const dir of dirsAtLevel)
        for (const name of names.get(dir) ?? []) next.push(join(dir, name))
      level = next
    }
  }
  const fetchAll = async (paths: readonly string[]) => {
    if (!paths.length) return
    const data = await batchRead(paths)
    for (let i = 0; i < paths.length; i++) {
      const entry = data[i]
      if (entry !== null && entry !== undefined) keepBytes(paths[i]!, entry)
    }
  }
  const checked = () =>
    budget(
      options.limits,
      held,
      'the ' + stats.size + ' paths and ' + bytes.size + ' files this Python run used',
    )
  return {
    changes: () => ({
      deleted: [...gone].filter((path) => kind(path) === undefined),
      dirs: [...made].filter((path) => dirs.has(path)),
      files: new Map(
        [...touched].flatMap((path) => {
          const data = materialize(path)
          return data ? [[path, data] as const] : []
        }),
      ),
    }),
    async fetch() {
      const statPaths = [...wanted.stat]
      if (statPaths.length) {
        const found = await batchStat(statPaths)
        for (let i = 0; i < statPaths.length; i++) keepStat(statPaths[i]!, found[i] ?? null)
      }
      await listing(statPaths.map(parentOf))
      const uncachedLists: string[] = []
      for (const path of wanted.list) {
        const up = parentOf(path)
        const siblings = path === '/' ? undefined : names.get(up)
        if (siblings?.some((name) => join(up, name) !== path && names.has(join(up, name))))
          await prefetch(up)
        else if (siblings) await prefetch(path)
        if (!names.has(path)) uncachedLists.push(path)
      }
      if (uncachedLists.length) {
        const lists = await batchList(uncachedLists)
        const missing: string[] = []
        for (let i = 0; i < uncachedLists.length; i++) {
          const path = uncachedLists[i]!
          const children = lists[i] ?? []
          keepNames(path, children)
          for (const name of children) {
            const child = join(path, name)
            if (!stats.has(child)) missing.push(child)
          }
        }
        if (missing.length) {
          const childStats = await batchStat(missing)
          for (let i = 0; i < missing.length; i++) keepStat(missing[i]!, childStats[i] ?? null)
        }
      }
      for (const path of wanted.read) asked.add(suffixOf(path))
      await fetchAll([...new Set([...wanted.read].flatMap(batch))])
      for (const path of wanted.tree) {
        trees.add(path)
        await fetchTree(path)
      }
      for (const set of Object.values(wanted)) set.clear()
      checked()
    },
    hasFile(path: string): boolean | undefined {
      if (hasOwnFile(path)) return true
      if (dirs.has(path) || hidden(path)) return false
      if (stats.has(path)) return stats.get(path)?.kind === 'file'
      if (absent(path)) return false
      return undefined
    },
    files: {
      list,
      mkdir: (path) => {
        if (kind(path)) throw new FsError('EEXIST', path)
        parent(path)
        dirs.add(path)
        made.add(path)
        trackChild(path)
      },
      read,
      remove: (path) => {
        if (!kind(path)) throw new FsError('ENOENT', path)
        remove(path)
      },
      rename: (from, to) => {
        const found = kind(from)
        if (!found) throw new FsError('ENOENT', from)
        if (found === 'directory' && !bytes.has(from) && !names.has(from) && !made.has(from))
          throw miss(wanted.tree, from)
        parent(to)
        kind(to)
        remove(to)
        try {
          copy(from, to)
        } catch (error) {
          if (missing) wanted.tree.add(from)
          throw error
        }
        remove(from)
      },
      stat: (path) => {
        const found = kind(path)
        if (!found) return null
        if (hasOwnFile(path))
          return {
            kind: 'file',
            mode: 0o644,
            mtime: Date.now(),
            size: ownFileSize(path),
          }
        if (dirs.has(path)) return { kind: 'directory', mode: 0o755, mtime: Date.now(), size: 0 }
        return stats.get(path) ?? null
      },
      write,
    },
    missed: () => missing,
    probe: listing,
    settle() {
      missing = false
    },
    reset() {
      missing = false
      files = new Map()
      chunks = new Map()
      createdChildren = new Map()
      dirs = new Set()
      gone = new Set()
      touched = new Set()
      made = new Set()
    },
  }
}

function join(base: string, name: string): string {
  return base === '/' ? '/' + name : base + '/' + name
}

function suffixOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir === '/' ? '/' : dir + '/')
}

function encodeRequest(request: Request, spawns: boolean, hasLinks: boolean): Uint8Array {
  const encodedArgv = request.argv.map(encode)
  const encodedCwd = encode(request.cwd)
  const envEntries = Object.entries(request.env)
  const encodedEnv: [Uint8Array, Uint8Array][] = envEntries.map(([name, value]) => [
    encode(name),
    encode(value),
  ])
  let size = 4 + 4 + encodedCwd.length + 4 + 4 + request.stdin.length + 48 + 4
  for (const arg of encodedArgv) size += 4 + arg.length
  for (const [name, value] of encodedEnv) size += 8 + name.length + value.length
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  let at = 0
  const writeU32 = (value: number) => {
    view.setUint32(at, value, true)
    at += 4
  }
  const writeU64 = (value: bigint) => {
    view.setBigUint64(at, value, true)
    at += 8
  }
  const writeBytes = (bytes: Uint8Array) => {
    writeU32(bytes.length)
    out.set(bytes, at)
    at += bytes.length
  }
  writeU32(encodedArgv.length)
  for (const arg of encodedArgv) writeBytes(arg)
  writeBytes(encodedCwd)
  writeU32(encodedEnv.length)
  for (const [name, value] of encodedEnv) {
    writeBytes(name)
    writeBytes(value)
  }
  writeBytes(request.stdin)
  writeU64(BigInt(request.output))
  writeU64(BigInt(request.file))
  writeU64(BigInt(request.steps))
  writeU64(BigInt(Math.max(0, Math.ceil(request.timeMs))))
  writeU64(BigInt(request.depth))
  writeU64(BigInt(request.memory))
  writeU32((spawns ? 1 : 0) | (hasLinks ? 0 : 2))
  return out
}

function decodeRan(bytes: Uint8Array): Ran {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let at = 0
  const u32 = () => {
    const value = data.getUint32(at, true)
    at += 4
    return value
  }
  const field = () => {
    const len = u32()
    const value = bytes.subarray(at, at + len)
    at += len
    return value
  }
  const tag = u32()
  const value = u32()
  const stdout = field()
  const stderr = field()
  const u64 = () => {
    const value = data.getBigUint64(at, true)
    at += 8
    return value
  }
  const steps = u64()
  const held = u64()
  const asked = u64()
  const missing: Missing[] = []
  for (let count = u32(); count > 0; count--) {
    const module = text.decode(field())
    const why = u32()
    missing.push({ module, package: why === 0, text: text.decode(field()) })
  }
  const order: number[] = []
  if (at < bytes.length) for (let count = u32(); count > 0; count--) order.push(u32(), u32())
  if (tag === 0) return { kind: 'exited', order, status: value | 0, stderr, stdout }
  if (tag === 1) return { kind: 'needs', missing }
  if (tag === 2) return { kind: 'refused', limit: value, order, stderr, stdout, steps, held, asked }
  return { kind: 'cancelled', order, stderr, stdout }
}

type RunOptions = {
  files: SyncFileSystem
  fresh?: boolean
  maxConcurrency?: number | undefined
  maxRetainBytes?: number | undefined
  request: Request
  session?: object | undefined
  signal?: AbortSignal | undefined
  stopped: () => boolean
  tape?: Tape
}

type Semaphore = {
  active: number
  sessions: Map<object, number>
  waiters: (() => void)[]
}

const semaphores = new WeakMap<WebAssembly.Module, Semaphore>()

async function acquire(
  module: WebAssembly.Module,
  maxConcurrency: number | undefined,
  options: {
    session?: object | undefined
    signal?: AbortSignal | undefined
    stopped: () => boolean
    timeMs?: number
  },
): Promise<(() => void) | 'cancelled' | undefined> {
  if (maxConcurrency === undefined || maxConcurrency <= 0) return undefined
  const deadline =
    options.timeMs !== undefined && Number.isFinite(options.timeMs)
      ? Date.now() + Math.max(0, options.timeMs)
      : undefined
  const cancelled = () =>
    Boolean(options.signal?.aborted) ||
    options.stopped() ||
    (deadline !== undefined && Date.now() >= deadline)
  if (cancelled()) return 'cancelled'
  let state = semaphores.get(module)
  if (!state) {
    state = { active: 0, sessions: new Map(), waiters: [] }
    semaphores.set(module, state)
  }
  const session = options.session
  if (session !== undefined && (state.sessions.get(session) ?? 0) > 0) {
    state.sessions.set(session, (state.sessions.get(session) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const nextCount = (state!.sessions.get(session) ?? 1) - 1
      if (nextCount <= 0) state!.sessions.delete(session)
      else state!.sessions.set(session, nextCount)
    }
  }
  while (state.active >= maxConcurrency) {
    if (cancelled()) return 'cancelled'
    const remaining = deadline === undefined ? undefined : Math.max(0, deadline - Date.now())
    const woke = await new Promise<'ready' | 'cancelled'>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        options.signal?.removeEventListener('abort', onCancel)
        if (timer !== undefined) clearTimeout(timer)
      }
      const onReady = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve('ready')
      }
      const onCancel = () => {
        if (settled) return
        settled = true
        const idx = state!.waiters.indexOf(onReady)
        if (idx !== -1) state!.waiters.splice(idx, 1)
        cleanup()
        resolve('cancelled')
      }
      state!.waiters.push(onReady)
      options.signal?.addEventListener('abort', onCancel, { once: true })
      if (remaining !== undefined) timer = setTimeout(onCancel, remaining)
      if (cancelled()) onCancel()
    })
    if (woke === 'cancelled' || cancelled()) {
      if (woke === 'ready' && state.active < maxConcurrency) {
        const next = state.waiters.shift()
        if (next) next()
      }
      return 'cancelled'
    }
  }
  state.active++
  if (session !== undefined) state.sessions.set(session, (state.sessions.get(session) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    state.active--
    if (session !== undefined) {
      const nextCount = (state.sessions.get(session) ?? 1) - 1
      if (nextCount <= 0) state.sessions.delete(session)
      else state.sessions.set(session, nextCount)
    }
    const next = state.waiters.shift()
    if (next) next()
  }
}

const busy = new WeakMap<WebAssembly.Module, Set<Instance>>()

export function fits(
  module: WebAssembly.Module,
  memory: number,
  maxConcurrency?: number | undefined,
): boolean {
  if (
    maxConcurrency !== undefined &&
    maxConcurrency > 0 &&
    (semaphores.get(module)?.active ?? 0) >= maxConcurrency
  )
    return false
  let used = 0
  let image = 0
  for (const instance of busy.get(module) ?? []) {
    used += instance.exports.memory.buffer.byteLength
    image = instance.initial
  }
  return instances.has(module) || used + image <= memory
}

async function resetSnapshot(module: WebAssembly.Module, instance: Instance): Promise<boolean> {
  const image = images.get(module)
  if (!image) return false
  const bytes = await inflateImage(module, image)
  const full = new Uint8Array(instance.exports.memory.buffer)
  full.fill(0, 0, image.base)
  full.set(bytes, image.base)
  full.fill(0, image.base + bytes.length)
  if (!isNode) releaseImageMemory(module)
  instance.held = instance.exports.python_held?.() ?? 0
  instance.session = undefined
  return true
}

async function take(
  module: WebAssembly.Module,
  options: {
    fresh?: boolean | undefined
    maxConcurrency?: number | undefined
    maxRetainBytes?: number | undefined
    session?: object | undefined
  },
): Promise<Instance> {
  const idle = instances.get(module)
  instances.delete(module)
  const running = busy.get(module) ?? new Set<Instance>()
  busy.set(module, running)
  let taken: Instance
  if (!idle || options.fresh) {
    taken = await instantiate(module, { running })
  } else if (
    idle.session === undefined ||
    options.session === undefined ||
    idle.session === options.session
  ) {
    taken = idle
  } else {
    const resetCeiling = options.maxRetainBytes ?? idle.initial * 2
    const canReset =
      idle.exports.memory.buffer.byteLength <= resetCeiling && (await resetSnapshot(module, idle))
    taken = canReset ? idle : await instantiate(module, { running })
  }
  taken.session = options.session
  running.add(taken)
  if (options.maxConcurrency === 1 && running.size === 1) releaseImageMemory(module)
  return taken
}

function begin(instance: Instance, options: RunOptions & { spawn?: Spawn | Suspended }) {
  instance.files = options.files
  instance.lastYield = performance.now()
  instance.stopped = options.stopped
  instance.spawn = options.spawn
  instance.tape = options.tape
  const hasLinks = options.files.links !== undefined && (options.files.hasLinks?.() ?? true)
  const input = encodeRequest(options.request, options.spawn !== undefined, hasLinks)
  const ptr = instance.exports.python_input(input.length)
  new Uint8Array(instance.exports.memory.buffer, ptr >>> 0, input.length).set(input)
}

function warmer(instance: Instance, kept: Instance | undefined): boolean {
  if (kept === undefined) return true
  return (instance.exports.python_held?.() ?? 0) > (kept.exports.python_held?.() ?? 0)
}

function keeps(
  instance: Pick<Instance, 'exports' | 'held' | 'initial'>,
  memory: number,
  maxRetainBytes?: number | undefined,
): boolean {
  const bytes = instance.exports.memory.buffer.byteLength
  if (maxRetainBytes !== undefined && bytes > maxRetainBytes) return false
  const grown = bytes - instance.initial
  const retainGrowth = Math.min(memory, defaultMaxRetainGrowthBytes)
  if (grown > retainGrowth) return false
  const held = instance.exports.python_held?.()
  if (held === undefined) return grown <= retainGrowth / 2
  return held - instance.held <= memory
}

function end(
  module: WebAssembly.Module,
  instance: Instance,
  len: number,
  request: Request,
  maxRetainBytes?: number | undefined,
): Ran {
  const ran = decodeRan(
    new Uint8Array(
      instance.exports.memory.buffer,
      instance.exports.python_output() >>> 0,
      len >>> 0,
    ).slice(),
  )
  if (
    !instance.spare &&
    ran.kind !== 'refused' &&
    ran.kind !== 'cancelled' &&
    keeps(instance, request.memory, maxRetainBytes) &&
    warmer(instance, instances.get(module))
  )
    instances.set(module, instance)
  return ran
}

function failed(instance: Instance, error: unknown): CommandError {
  return new CommandError(
    'the Python interpreter failed and restarts on the next run: ' +
      (instance.panic ?? (error instanceof Error ? error.message : String(error))),
    1,
  )
}

function release(module: WebAssembly.Module, instance: Instance) {
  busy.get(module)?.delete(instance)
  instance.files = undefined
  instance.retry = undefined
  instance.spawn = undefined
  instance.tape = undefined
  instance.stopped = () => false
}

export async function run(
  module: WebAssembly.Module,
  options: RunOptions & { spawn?: Spawn },
): Promise<Ran> {
  const done = await acquire(module, options.maxConcurrency, {
    session: options.session,
    signal: options.signal,
    stopped: options.stopped,
    timeMs: options.request.timeMs,
  })
  if (done === 'cancelled')
    return { kind: 'cancelled', stderr: new Uint8Array(), stdout: new Uint8Array() }
  let instance: Instance | undefined
  try {
    instance = await take(module, {
      fresh: options.fresh,
      maxConcurrency: options.maxConcurrency,
      maxRetainBytes: options.maxRetainBytes,
      session: options.session,
    })
    begin(instance, options)
    return end(
      module,
      instance,
      instance.exports.python_run(),
      options.request,
      options.maxRetainBytes,
    )
  } catch (error) {
    if (!instance) throw error
    throw failed(instance, error)
  } finally {
    if (instance) release(module, instance)
    done?.()
  }
}

export async function runAsync(
  module: WebAssembly.Module,
  options: RunOptions & { retry?: () => Promise<boolean>; spawn?: Suspended },
): Promise<Ran> {
  const done = await acquire(module, options.maxConcurrency, {
    session: options.session,
    signal: options.signal,
    stopped: options.stopped,
    timeMs: options.request.timeMs,
  })
  if (done === 'cancelled')
    return { kind: 'cancelled', stderr: new Uint8Array(), stdout: new Uint8Array() }
  let instance: Instance | undefined
  try {
    instance = await take(module, {
      fresh: options.fresh,
      maxConcurrency: options.maxConcurrency,
      maxRetainBytes: options.maxRetainBytes,
      session: options.session,
    })
    begin(instance, options)
    instance.retry = options.retry
    const len = (await instance.call!()) as number
    return end(module, instance, len, options.request, options.maxRetainBytes)
  } catch (error) {
    if (!instance) throw error
    throw failed(instance, error)
  } finally {
    if (instance) release(module, instance)
    done?.()
  }
}

function mib(bytes: bigint | number): string {
  return (Number(bytes) / 1048576).toFixed(1)
}

export function report(
  ctx: CommandContext,
  ran: Exclude<Ran, { kind: 'needs' }>,
  budget: Budget,
): number {
  let atOut = 0
  let atErr = 0
  const order = ran.order ?? []
  for (let i = 0; i + 1 < order.length; i += 2) {
    const len = order[i + 1] ?? 0
    if (order[i] === 2) {
      ctx.stderr.write(decode(ran.stderr.subarray(atErr, atErr + len)))
      atErr += len
    } else {
      ctx.stdout.write(decode(ran.stdout.subarray(atOut, atOut + len)))
      atOut += len
    }
  }
  if (atOut < ran.stdout.length) ctx.stdout.write(decode(ran.stdout.subarray(atOut)))
  if (atErr < ran.stderr.length) ctx.stderr.write(decode(ran.stderr.subarray(atErr)))
  if (ran.kind === 'exited') return ran.status
  if (ran.kind === 'cancelled') throw new CommandError('interrupted', 130)
  const limit = limits[ran.limit]
  if (limit === 'time')
    throw new CommandError('timed out after ' + ctx.limits.timeoutMs + ' ms', 124)
  if (limit === 'output') throw new CommandError('it printed more than this shell keeps', 126)
  if (limit === 'memory')
    throw new CommandError(
      (ran.asked > 0n
        ? 'it asked for ' + mib(ran.asked) + ' MiB at once while holding ' + mib(ran.held) + ' MiB'
        : 'it held ' + mib(ran.held) + ' MiB') +
        ', past the ' +
        mib(ctx.limits.maxMemoryBytes) +
        " MiB this shell gives one Python run (the host's maxMemoryBytes limit); read and process the data in chunks (a file line by line, a batch of rows at a time) and write results out as you go instead of holding it all",
      126,
    )
  if (limit === 'sleep') throw new CommandError('it cannot wait in this shell', 126)
  throw new CommandError(
    'it ran ' +
      ran.steps +
      ' steps, the most one Python run may compute here' +
      (budget.stepsPerMs === undefined
        ? ''
        : ' (' +
          budget.cpuMs +
          ' ms of CPU at ' +
          budget.stepsPerMs +
          " steps per ms; the host raises it with Python's cpuMs option, on Cloudflare with workspace.pythonCpuMs)") +
      '; split the work into shorter runs that save their progress to a file and continue from it',
    124,
  )
}
