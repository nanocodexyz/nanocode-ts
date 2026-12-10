import * as Contracts from './Contracts.ts'
import {
  WIRE_HEADER,
  WIRE_ZSTD_STREAM,
  WireDecoder,
  WireEncoder,
  negotiateWire,
  type WireFrameDecoder,
  type WireFrameEncoder,
} from './internal/ZstdStream.ts'

export {
  WIRE_HEADER as wireHeader,
  WIRE_ZSTD_STREAM as wireProtocol,
  WireDecoder,
  WireEncoder,
  negotiateWire,
}
export type { WireFrameDecoder, WireFrameEncoder }

export type WirePair = {
  decoder: WireFrameDecoder
  encoder: WireFrameEncoder
}

export type Policy = {
  max_frame_bytes: number
  resumes?: boolean | undefined
  timeout_ms: number
}

export type Executor<S extends Contracts.MessageSocket = Contracts.MessageSocket> = {
  readonly catalog: string | undefined
  readonly closed: Promise<string>
  readonly failure: string | undefined
  readonly parked: boolean
  readonly socket: S
  readonly wire: WirePair
  cancel(id: number): void
  claim(owner: object): void
  disconnected(reason?: string): void
  dispose(reason?: string, told?: string): Promise<void>
  execute(request: Contracts.RemoteRequest, id: number): Promise<unknown>
  host(): NonNullable<Contracts.RuntimeOptions['remote']>
  owns(owner: object): boolean
  park(reason?: string): void
  ready(): Promise<void>
  rebind(socket: S, catalog: string, wire?: WirePair, extraFrames?: readonly string[]): boolean
  receive(data: unknown, onFrame?: (frame: string) => void): string[]
  refuse(reason: string): void
  reject(reason: string): void
  release(): void
  sendFrame(frame: string): void
}

export const handLeft = 4001

export const brainReplaced = 4002

export const handAccepted = JSON.stringify({ type: 'ack', ids: [] })

export const catalogHeader = 'nanocode-catalog'

const WIRE_REQUIRED_ERROR = 'hand wire requires zstd-stream binary frames'

export type HeldCatalog = {
  catalog_hash: string
  definitions: string
}

export function toolsOnly(catalog: string): boolean {
  return (JSON.parse(catalog) as { tools_only?: unknown }).tools_only === true
}

const encoder = new TextEncoder()

function parseProtocols(request: Request): string[] {
  return (request.headers.get('sec-websocket-protocol') ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
}

function setBinaryType(socket: unknown): void {
  if (socket && typeof socket === 'object' && 'binaryType' in socket) {
    try {
      ;(socket as { binaryType: string }).binaryType = 'arraybuffer'
    } catch {}
  }
}

export function toBytes(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  return new Uint8Array(data)
}

export function accept<S extends Contracts.MessageSocket>(
  socket: S,
  policy: Policy,
  held?: HeldCatalog,
  wire?: WirePair,
): Executor<S> {
  validate(policy)
  setBinaryType(socket)
  return create(socket, { held, listen: false, policy, wire })
}

function hydrate(frame: string, held: HeldCatalog): string {
  let fields: Record<string, unknown> | null
  try {
    fields = JSON.parse(frame)
  } catch {
    return frame
  }
  if (!fields || fields.definitions !== undefined || fields.catalog_hash !== held.catalog_hash)
    return frame
  delete fields.catalog_hash
  const rest = JSON.stringify(fields)
  return '{"definitions":' + held.definitions + (rest === '{}' ? '}' : ',' + rest.slice(1))
}

export function bearerProtocols(token: string): string[] {
  return ['bearer', token]
}

export function wireProtocols(token?: string): string[] {
  return token ? ['bearer', token, WIRE_ZSTD_STREAM] : [WIRE_ZSTD_STREAM]
}

export function bearerToken(request: Request): string | undefined {
  const header = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]
  if (header) return header

  const protocols = parseProtocols(request)
  if (
    protocols.length >= 2 &&
    protocols[0] === 'bearer' &&
    protocols[1] &&
    protocols.slice(2).every((part) => part.toLowerCase() === WIRE_ZSTD_STREAM)
  ) {
    return protocols[1]
  }
  return undefined
}

export function bearerAccepted(request: Request): Record<string, string> {
  return /^\s*bearer\s*,/.test(request.headers.get('sec-websocket-protocol') ?? '')
    ? { 'sec-websocket-protocol': 'bearer' }
    : {}
}

export function negotiateWireRequest(request: Request): typeof WIRE_ZSTD_STREAM | undefined {
  const fromHeader = negotiateWire(request.headers.get(WIRE_HEADER))
  if (fromHeader) return fromHeader
  const protocols = parseProtocols(request)
  if (protocols.some((part) => part.toLowerCase() === WIRE_ZSTD_STREAM)) {
    return WIRE_ZSTD_STREAM
  }
  return undefined
}

export function wireAccepted(request: Request): Record<string, string> {
  const headers: Record<string, string> = {
    ...bearerAccepted(request),
    [WIRE_HEADER]: WIRE_ZSTD_STREAM,
  }
  if (!('sec-websocket-protocol' in headers)) {
    const protocols = parseProtocols(request)
    if (protocols.some((part) => part.toLowerCase() === WIRE_ZSTD_STREAM)) {
      headers['sec-websocket-protocol'] = WIRE_ZSTD_STREAM
    }
  }
  return headers
}

export async function connect<S extends Contracts.MessageSocket>(
  open: (signal: AbortSignal) => Promise<S>,
  policy: Policy,
  wire?: WirePair,
): Promise<Executor<S>> {
  validate(policy)

  const controller = new AbortController()
  let expire!: (error: Error) => void
  const deadline = new Promise<never>((_, reject) => {
    expire = reject
  })
  const timer = setTimeout(() => {
    controller.abort()
    expire(new Error('remote executor connection deadline elapsed'))
  }, policy.timeout_ms)

  let executor: Executor<S> | undefined
  try {
    const socket = await Promise.race([open(controller.signal), deadline])
    setBinaryType(socket)
    executor = create(socket, { listen: true, policy, wire })
    await Promise.race([executor.ready(), deadline])
    return executor
  } catch (error) {
    executor?.disconnected(error instanceof Error ? error.message : String(error))
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export function restore<S extends Contracts.MessageSocket>(
  socket: S,
  options: restore.Options,
): Executor<S> {
  validate(options.policy)
  setBinaryType(socket)
  return create(socket, {
    catalog: options.catalog,
    initialFrames: options.frames,
    listen: false,
    policy: options.policy,
    wire: options.wire,
  })
}

export declare namespace restore {
  type Options = {
    catalog: string
    frames?: readonly string[] | undefined
    policy: Policy
    wire?: WirePair | undefined
  }
}

function create<S extends Contracts.MessageSocket>(
  socket: S,
  options: {
    catalog?: string | undefined
    held?: HeldCatalog | undefined
    initialFrames?: readonly string[] | undefined
    listen: boolean
    policy: Policy
    wire?: WirePair | undefined
  },
): Executor<S> {
  const policy = options.policy
  let wire: WirePair = options.wire ?? {
    decoder: new WireDecoder(policy.max_frame_bytes),
    encoder: new WireEncoder(),
  }
  let catalog = options.catalog
  let catalogWaiter: { resolve(): void; reject(error: Error): void } | undefined
  let failure: string | undefined
  let frames: string[] = options.initialFrames ? [...options.initialFrames] : []
  let owner: object | undefined
  let parked: ReturnType<typeof setTimeout> | undefined
  let queued: string[] = []
  let waiter: { id: number; resolve(value: unknown): void } | undefined

  let close!: (reason: string) => void
  const closed = new Promise<string>((resolve) => {
    close = resolve
  })

  const disposeWire = (pair: WirePair) => {
    try {
      pair.encoder.dispose?.()
    } catch {}
    try {
      pair.decoder.dispose?.()
    } catch {}
  }

  const catalogReady = (): Promise<void> => {
    if (catalog !== undefined) return Promise.resolve()
    if (failure !== undefined) return Promise.reject(new Error(failure))
    return new Promise((resolve, reject) => {
      catalogWaiter = { reject, resolve }
    })
  }

  const fail = (reason: string, code: number, told?: string) => {
    if (failure !== undefined) return
    failure = reason
    if (parked !== undefined) clearTimeout(parked)
    parked = undefined
    queued = []
    disposeWire(wire)
    close(reason)

    try {
      socket.close(code, told)
    } catch {}

    catalogWaiter?.reject(new Error(reason))
    catalogWaiter = undefined
    const pending = waiter
    waiter = undefined
    pending?.resolve({ closed: reason })
  }

  const deliver = (text: string, onFrame?: (frame: string) => void): string | undefined => {
    if (failure !== undefined) return undefined
    if (encoder.encode(text).byteLength > policy.max_frame_bytes) {
      fail('remote code mode frame exceeds caller max_frame_bytes policy', 1009)
      return undefined
    }

    if (catalog === undefined) {
      catalog = options.held ? hydrate(text, options.held) : text
      onFrame?.(catalog)
      catalogWaiter?.resolve()
      catalogWaiter = undefined
      return catalog
    }

    onFrame?.(text)
    frames.push(text)
    const pending = waiter
    if (pending) {
      waiter = undefined
      pending.resolve({ frames: frames.splice(0) })
    }
    return text
  }

  const executor: Executor<S> = {
    get catalog() {
      return catalog
    },
    closed,
    get failure() {
      return failure
    },
    get parked() {
      return parked !== undefined
    },
    get socket() {
      return socket
    },
    get wire() {
      return wire
    },

    cancel(id) {
      if (waiter?.id !== id) return
      waiter.resolve(null)
      waiter = undefined
    },

    claim(next) {
      if (owner === next) return
      owner = next
      const pending = waiter
      waiter = undefined
      pending?.resolve({ closed: 'connection moved to a newer runtime' })
    },

    disconnected(reason = 'runner disconnected') {
      fail(reason, reason === 'runner disconnected' ? 1000 : 1011)
    },

    async dispose(reason = 'remote executor disposed', told?: string) {
      fail(reason, 1000, told)
    },

    async execute(request, id) {
      switch (request.op) {
        case 'remote_catalog':
          return {
            frame: catalog,
            max_frame_bytes: policy.max_frame_bytes,
            timeout_ms: policy.timeout_ms,
            ...(policy.resumes ? { resumes: true } : {}),
          }
        case 'remote_send': {
          if (failure !== undefined) throw new Contracts.RemoteRefusalError(failure)
          const refused = new Set(request.refused)
          const batch: string[] = []
          for (const [index, frame] of (request.frames ?? []).entries()) {
            if (!refused.has(index)) batch.push(frame)
          }

          if (parked !== undefined) {
            queued.push(...batch)
            return refused.size ? { refused: [...refused], reason: request.reason } : null
          }

          if (batch.length > 0) {
            try {
              socket.send(wire.encoder.encodeBatch(batch))
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error)
              executor.park(reason)
              if (parked !== undefined) {
                queued.push(...batch)
                return refused.size ? { refused: [...refused], reason: request.reason } : null
              }
              throw new Contracts.RemoteRefusalError(reason)
            }
          }
          return refused.size ? { refused: [...refused], reason: request.reason } : null
        }
        case 'remote_poll':
          if (frames.length) return { frames: frames.splice(0) }
          if (failure !== undefined) return { closed: failure }
          if (waiter) {
            const stale = waiter
            waiter = undefined
            stale.resolve({ closed: 'superseded by newer remote_poll' })
          }
          return new Promise((resolve) => {
            waiter = { id, resolve }
          })
        case 'remote_close':
          fail(String(request.reason), 1000)
          return null
        case 'remote_record':
          return null
        default:
          throw new Error(`unsupported remote operation ${request.op}`)
      }
    },

    host() {
      const claimed = {}
      executor.claim(claimed)
      return {
        cancel: (id) => executor.cancel(id),
        dispose: async () => {},
        execute: async (request, id) => {
          if (executor.owns(claimed)) return executor.execute(request, id)
          if (request.op === 'remote_send')
            throw new Contracts.RemoteRefusalError('hand connection moved to a newer runtime')
          return request.op === 'remote_poll'
            ? { closed: 'connection moved to a newer runtime' }
            : null
        },
        failed: () => failure !== undefined,
      }
    },

    owns(candidate) {
      return owner === candidate
    },

    park(reason = 'runner disconnected') {
      if (!policy.resumes || catalog === undefined || failure !== undefined)
        return executor.disconnected(reason)
      if (parked !== undefined) return
      parked = setTimeout(() => executor.disconnected(reason), policy.timeout_ms)
      if (typeof parked === 'object' && parked !== null && 'unref' in parked) {
        ;(parked as { unref(): void }).unref()
      }
    },

    async ready() {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          catalogReady(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('hand catalog deadline elapsed')),
              policy.timeout_ms,
            )
          }),
        ])
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), 1011)
        throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },

    rebind(next, frame, nextWire, extraFrames) {
      if (failure !== undefined) return false
      if (parked !== undefined) clearTimeout(parked)
      parked = undefined
      socket = next
      setBinaryType(socket)
      const previousWire = wire
      wire = nextWire ?? {
        decoder: new WireDecoder(policy.max_frame_bytes),
        encoder: new WireEncoder(),
      }
      if (previousWire !== wire) disposeWire(previousWire)
      deliver(frame)
      if (extraFrames) {
        for (const extra of extraFrames) deliver(extra)
      }

      const pending = queued
      queued = []
      for (let i = 0; i < pending.length; i++) {
        try {
          next.send(wire.encoder.encodeOne(pending[i]!))
        } catch {
          queued = [...pending.slice(i), ...queued]
          return false
        }
      }
      return true
    },

    receive(data, onFrame) {
      if (failure !== undefined) return []
      if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        fail(WIRE_REQUIRED_ERROR, 1003)
        return []
      }
      let decoded: string[]
      try {
        decoded = wire.decoder.decode(toBytes(data))
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const code = reason.includes('max_frame_bytes') ? 1009 : 1003
        fail(reason, code)
        return []
      }
      const delivered: string[] = []
      for (const text of decoded) {
        if (failure !== undefined) break
        const resolved = deliver(text, onFrame)
        if (resolved !== undefined) delivered.push(resolved)
      }
      return delivered
    },

    refuse(reason) {
      fail(reason, 1008, reason)
    },

    reject(reason) {
      fail(reason, 1002)
    },

    release() {
      owner = {}
    },

    sendFrame(frame) {
      if (failure !== undefined) throw new Error(failure)
      if (parked !== undefined) {
        queued.push(frame)
        return
      }
      socket.send(wire.encoder.encodeOne(frame))
    },
  }

  if (options.listen) {
    socket.addEventListener('message', (event) => executor.receive(event.data))
    socket.addEventListener('close', () => executor.disconnected())
    socket.addEventListener('error', () => executor.disconnected('runner connection failed'))
  }

  return executor
}

function validate(policy: Policy) {
  for (const key of ['max_frame_bytes', 'timeout_ms'] as const)
    if (!Number.isSafeInteger(policy[key]) || policy[key] <= 0)
      throw new Error(`remote ${key} must be a positive integer`)
}
