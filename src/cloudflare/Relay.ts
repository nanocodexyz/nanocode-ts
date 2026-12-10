import { DurableObject } from 'cloudflare:workers'
import * as Remote from '../Remote.ts'

export const tokenPattern = /^[0-9a-f]{32,128}$/

const handReplaced = 'another hand attached under this name'

const maxRelayFrameBytes = 4 * 1024 * 1024

type Side = 'hand' | 'brain'

function catalogField(catalog: string | undefined, field: 'name' | 'runtime_id'): string | null {
  if (catalog === undefined) return null
  try {
    const value = (JSON.parse(catalog) as Record<string, unknown>)[field]
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

export class HandRelay extends DurableObject {
  #codecs = new WeakMap<WebSocket, Remote.WirePair>()

  #createCodec(socket: WebSocket): Remote.WirePair {
    const pair: Remote.WirePair = {
      decoder: new Remote.WireDecoder(maxRelayFrameBytes),
      encoder: new Remote.WireEncoder(),
    }
    this.#codecs.set(socket, pair)
    return pair
  }

  #sendEncoded(socket: WebSocket, frames: readonly string[]): boolean {
    const codec = this.#codecs.get(socket)
    if (!codec) {
      try {
        socket.close(1012, 'hand wire stream reset after hibernation')
      } catch {}
      return false
    }
    try {
      socket.send(codec.encoder.encodeBatch(frames))
      return true
    } catch {
      return false
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams
    const side: Side = query.get('role') === 'brain' ? 'brain' : 'hand'
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      const hand = this.#hand()
      const catalog = hand ? await this.ctx.storage.get<string>('catalog') : undefined
      const name = catalogField(catalog, 'name')
      return Response.json(
        {
          hands: hand ? [name] : [],
          tools_only: catalog !== undefined && Remote.toolsOnly(catalog) ? [name] : [],
        },
        { headers: { 'cache-control': 'no-store' } },
      )
    }
    if (Remote.negotiateWireRequest(request) !== Remote.wireProtocol) {
      return Response.json({ error: 'hand requires nanocode-wire: zstd-stream' }, { status: 426 })
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket]
    this.ctx.acceptWebSocket(server, [side])
    const codec = this.#createCodec(server)
    if (side === 'hand') {
      try {
        server.send(codec.encoder.encodeOne(Remote.handAccepted))
      } catch {}
    }
    if (side === 'brain' && !query.has('wait') && !this.#hand())
      server.close(Remote.handLeft, 'no hand is attached')
    else if (side === 'brain') {
      for (const older of this.ctx.getWebSockets('brain'))
        if (older !== server) {
          try {
            older.close(Remote.brainReplaced, 'a newer brain took the hand')
          } catch {}
        }
      const catalog = await this.ctx.storage.get<string>('catalog')
      if (catalog !== undefined && this.#hand()) this.#offer(server, catalog)
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: Remote.wireAccepted(request),
    })
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const codec = this.#codecs.get(socket)
    if (!codec) {
      try {
        socket.close(1012, 'hand wire stream reset after hibernation')
      } catch {}
      return
    }
    if (typeof message === 'string') {
      try {
        socket.close(1003, 'hand wire requires zstd-stream binary frames')
      } catch {}
      return
    }
    let decoded: string[]
    try {
      decoded = codec.decoder.decode(Remote.toBytes(message))
    } catch (error) {
      try {
        socket.close(
          1003,
          (error instanceof Error ? error.message : String(error)).slice(0, 120),
        )
      } catch {}
      return
    }
    if (decoded.length === 0) return

    if (this.ctx.getTags(socket)[0] === 'hand') {
      let start = 0
      if (socket.deserializeAttachment() === null) {
        const catalog = decoded[0]!
        const previous = catalogField(await this.ctx.storage.get<string>('catalog'), 'runtime_id')
        const same = previous !== null && previous === catalogField(catalog, 'runtime_id')
        for (const other of this.ctx.getWebSockets('hand'))
          if (other !== socket) {
            try {
              other.close(same ? 1000 : 1008, same ? 'the hand reconnected' : handReplaced)
            } catch {}
          }
        socket.serializeAttachment({ cataloged: true })
        await this.ctx.storage.put('catalog', catalog)
        for (const brain of this.ctx.getWebSockets('brain')) {
          if (brain.deserializeAttachment() === null) this.#offer(brain, catalog)
          else {
            try {
              brain.close(Remote.handLeft, 'the hand reconnected')
            } catch {}
          }
        }
        start = 1
      }
      if (start < decoded.length) {
        const rest = decoded.slice(start)
        for (const brain of this.ctx.getWebSockets('brain'))
          if (brain.deserializeAttachment() !== null) {
            this.#sendEncoded(brain, rest)
          }
      }
      return
    }
    if (socket.deserializeAttachment() === null) return
    const hand = this.#hand()
    if (hand) {
      this.#sendEncoded(hand, decoded)
    }
  }

  override async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    await this.#gone(socket)
    try {
      socket.close(code, reason)
    } catch {}
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    await this.#gone(socket)
  }

  #offer(brain: WebSocket, catalog: string): void {
    if (this.#sendEncoded(brain, [catalog])) {
      try {
        brain.serializeAttachment({ cataloged: true })
      } catch {}
    }
  }

  #hand(): WebSocket | undefined {
    return this.ctx
      .getWebSockets('hand')
      .find(
        (socket) => socket.readyState === WebSocket.OPEN && socket.deserializeAttachment() !== null,
      )
  }

  async #gone(socket: WebSocket): Promise<void> {
    if (this.ctx.getTags(socket)[0] !== 'hand' || socket.deserializeAttachment() === null) return
    if (
      this.ctx
        .getWebSockets('hand')
        .some(
          (other) =>
            other !== socket &&
            other.readyState === WebSocket.OPEN &&
            other.deserializeAttachment() !== null,
        )
    )
      return
    await this.ctx.storage.delete('catalog')
    for (const brain of this.ctx.getWebSockets('brain')) {
      try {
        brain.close(Remote.handLeft, 'the hand disconnected')
      } catch {}
    }
  }
}

export function token(request: Request): string | undefined {
  const value = Remote.bearerToken(request) ?? new URL(request.url).searchParams.get('token') ?? ''
  return tokenPattern.test(value) ? value : undefined
}

export function refuse(request: Request, options: refuse.Options): Response {
  const accepted = Remote.bearerAccepted(request)
  if (
    request.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
    !accepted['sec-websocket-protocol']
  )
    return Response.json({ error: options.reason }, { status: options.status })

  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket]
  server.accept()
  server.close(1008, options.reason.slice(0, 120))
  return new Response(null, { status: 101, webSocket: client, headers: accepted })
}

export declare namespace refuse {
  type Options = {
    reason: string
    status: number
  }
}

export function route(request: Request, options: route.Options): Response | Promise<Response> {
  const value = token(request)
  if (!value)
    return refuse(request, {
      reason:
        "hands and brains connect with the relay's token, as Authorization: Bearer, the bearer WebSocket subprotocol or ?token=",
      status: 403,
    })
  return options.namespace.get(options.namespace.idFromName(value)).fetch(request)
}

export declare namespace route {
  type Options = {
    namespace: DurableObjectNamespace<HandRelay>
  }
}
