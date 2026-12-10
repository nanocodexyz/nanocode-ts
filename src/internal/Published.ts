import type * as Contracts from '../Contracts.ts'

export const frameTag = 1

const decoder = new TextDecoder()
const agentPrefix = new TextEncoder().encode('{"source":"agent","event":{"type":"')

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  )
}

const eventDescriptor: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  get(this: PublishedEvent): unknown {
    return PublishedEvent.readEvent(this)
  },
  set(this: PublishedEvent, next: unknown): void {
    PublishedEvent.writeEvent(this, next)
  },
}

class PublishedEvent implements Contracts.LoggedEvent {
  seq: number
  request_id: string | null
  created_at: number
  declare event: unknown
  #raw: Uint8Array | undefined
  #value: unknown
  #agentType: string | undefined
  #unread: boolean

  constructor(
    seq: number,
    request_id: string | null,
    created_at: number,
    raw: Uint8Array | undefined,
    value: unknown,
    agentType: string | undefined,
    unread: boolean,
  ) {
    this.seq = seq
    this.request_id = request_id
    this.created_at = created_at
    this.#raw = raw
    this.#value = value
    this.#agentType = agentType
    this.#unread = unread
    Object.defineProperty(this, 'event', eventDescriptor)
  }

  static readEvent(self: PublishedEvent): unknown {
    const raw = self.#raw
    if (raw !== undefined) {
      self.#value = JSON.parse(decoder.decode(raw))
      self.#raw = undefined
    }
    return self.#value
  }

  static writeEvent(self: PublishedEvent, next: unknown): void {
    self.#raw = undefined
    self.#value = next
  }

  static agentType(event: Contracts.LoggedEvent): string | undefined {
    return event instanceof PublishedEvent ? event.#agentType : undefined
  }

  static unread(event: Contracts.LoggedEvent): boolean {
    return event instanceof PublishedEvent ? event.#unread : false
  }
}

export function decode(frame: Uint8Array): { events: Contracts.LoggedEvent[]; bytes: number[] } {
  const count = readU32(frame, 1)
  if (count === 0) return { events: [], bytes: [] }
  const copy = frame.slice()
  const view = new DataView(copy.buffer)
  const events: Contracts.LoggedEvent[] = new Array(count)
  const bytes: number[] = new Array(count)
  let at = 5
  for (let index = 0; index < count; index++) {
    const seq = view.getFloat64(at, true)
    const created_at = view.getFloat64(at + 8, true)
    const idLength = readU32(copy, at + 16)
    at += 20
    let request_id: string | null = null
    if (idLength !== 0xffffffff) {
      request_id = decoder.decode(copy.subarray(at, at + idLength))
      at += idLength
    }
    const length = readU32(copy, at)
    at += 4
    if (length === 0xffffffff) {
      const typeLength = readU32(copy, at)
      at += 4
      const type = decoder.decode(copy.subarray(at, at + typeLength))
      at += typeLength
      events[index] = new PublishedEvent(
        seq,
        request_id,
        created_at,
        undefined,
        { source: 'agent', event: { type } },
        type,
        true,
      )
      bytes[index] = 0
      continue
    }
    const body = copy.subarray(at, at + length)
    at += length
    events[index] = new PublishedEvent(
      seq,
      request_id,
      created_at,
      body,
      undefined,
      peek(body),
      false,
    )
    bytes[index] = length
  }
  return { events, bytes }
}

export function agentType(event: Contracts.LoggedEvent): string | undefined {
  return PublishedEvent.agentType(event)
}

export function unread(event: Contracts.LoggedEvent): boolean {
  return PublishedEvent.unread(event)
}

function peek(body: Uint8Array): string | undefined {
  const start = agentPrefix.length
  if (body.length <= start) return undefined
  for (let index = 0; index < start; index++)
    if (body[index] !== agentPrefix[index]) return undefined
  const end = body.indexOf(0x22, start)
  if (end < 0) return undefined
  return decoder.decode(body.subarray(start, end))
}
