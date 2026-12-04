import * as crypto from 'node:crypto'
import * as http from 'node:http'
import type * as net from 'node:net'
import { Readable } from 'node:stream'
import { fetch as undiciFetch, WebSocket as UpstreamSocket } from 'undici'
import { WebSocketServer } from 'ws'

export const secretHeader = 'x-nanocode-relay-secret'

export const upstream = 'https://chatgpt.com'

const paths = new Set(['/backend-api/codex/responses', '/backend-api/codex/responses/compact'])

const dropped = new Set([
  secretHeader,
  'host',
  'connection',
  'keep-alive',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
])

export function create(options: create.Options): http.Server {
  if (options.secret.length < 32) throw new Error('the relay secret needs at least 32 characters')
  const expected = crypto.createHash('sha256').update(options.secret).digest()
  const origin = options.upstream ?? upstream
  const sockets = new WebSocketServer({ noServer: true })

  const admitted = (request: http.IncomingMessage): string | undefined => {
    const url = new URL(request.url ?? '/', 'http://relay')
    const presented = crypto
      .createHash('sha256')
      .update(String(request.headers[secretHeader] ?? ''))
      .digest()
    if (!crypto.timingSafeEqual(presented, expected)) return 'the relay secret is missing or wrong'
    if (!paths.has(url.pathname) || url.search) return 'the relay does not forward ' + url.pathname
    return undefined
  }

  const forwarded = (request: http.IncomingMessage): Record<string, string> => {
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers))
      if (
        value !== undefined &&
        !dropped.has(name) &&
        !name.startsWith('cf-') &&
        name !== 'cdn-loop'
      )
        headers[name] = Array.isArray(value) ? value.join(', ') : value
    return headers
  }

  const server = http.createServer(async (request, response) => {
    const refused = admitted(request)
    if (refused || request.method !== 'POST') {
      response.writeHead(refused?.includes('secret') ? 401 : 403, {
        'content-type': 'application/json',
      })
      response.end(JSON.stringify({ error: refused ?? 'the relay forwards POST requests only' }))
      return
    }
    const abort = new AbortController()
    request.on('error', () => abort.abort())
    response.once('close', () => {
      if (!response.writableEnded) abort.abort()
    })
    try {
      const upstreamResponse = await undiciFetch(
        origin + new URL(request.url ?? '/', 'http://relay').pathname,
        {
          method: 'POST',
          headers: forwarded(request),
          body: Readable.toWeb(request) as ReadableStream,
          duplex: 'half',
          redirect: 'manual',
          signal: abort.signal,
        },
      )
      const headers: Record<string, string> = {}
      upstreamResponse.headers.forEach((value, name) => {
        if (
          name !== 'content-encoding' &&
          name !== 'content-length' &&
          name !== 'transfer-encoding'
        )
          headers[name] = value
      })
      if (response.destroyed || response.writableEnded) return
      response.writeHead(upstreamResponse.status, headers)
      if (upstreamResponse.body) {
        const body = Readable.fromWeb(upstreamResponse.body as never)
        body.on('error', () => {
          if (!response.destroyed) response.destroy()
        })
        response.on('error', () => {
          if (!body.destroyed) body.destroy()
        })
        response.once('close', () => {
          if (!body.destroyed) body.destroy()
        })
        body.pipe(response)
      } else response.end()
    } catch (error) {
      if (response.destroyed || response.writableEnded) return
      if (response.headersSent) {
        response.destroy()
        return
      }
      response.writeHead(502, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ error: 'the relay could not reach ' + origin + ': ' + String(error) }),
      )
    }
  })

  server.on('upgrade', (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const refused = admitted(request)
    if (refused) {
      socket.end(
        'HTTP/1.1 ' +
          (refused.includes('secret') ? 401 : 403) +
          ' Forbidden\r\nconnection: close\r\n\r\n',
      )
      return
    }
    const target =
      origin.replace(/^http/, 'ws') + new URL(request.url ?? '/', 'http://relay').pathname
    const outbound = new UpstreamSocket(target, { headers: forwarded(request) })
    const pending: (string | Buffer)[] = []
    let client: import('ws').WebSocket | undefined

    const closeOutbound = (code: number, reason: string) => {
      if (
        outbound.readyState === UpstreamSocket.OPEN ||
        outbound.readyState === UpstreamSocket.CONNECTING
      )
        outbound.close(code, reason)
    }

    const closeClient = (code: number, reason: string) => {
      if (client && (client.readyState === client.OPEN || client.readyState === client.CONNECTING))
        client.close(code, reason)
    }

    socket.on('error', () => closeOutbound(1011, 'client socket error'))

    outbound.addEventListener('error', () => {
      if (client) closeClient(1011, 'chatgpt.com closed the relay')
      else if (!socket.destroyed)
        socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n')
    })
    outbound.addEventListener('open', () => {
      if (socket.destroyed) {
        closeOutbound(1000, 'client closed')
        return
      }
      sockets.handleUpgrade(request, socket, head, (accepted) => {
        client = accepted
        accepted.on('error', () => closeOutbound(1011, 'client socket error'))
        accepted.on('message', (data, binary) => {
          const message = binary ? (data as Buffer) : data.toString()
          if (outbound.readyState === UpstreamSocket.OPEN) outbound.send(message)
          else pending.push(message)
        })
        accepted.on('close', (code, reason) =>
          closeOutbound(code >= 3000 && code < 5000 ? code : 1000, reason.toString()),
        )
        for (const message of pending.splice(0)) outbound.send(message)
      })
    })
    outbound.addEventListener('message', (event) => {
      if (client && client.readyState === client.OPEN)
        client.send(
          typeof event.data === 'string' ? event.data : Buffer.from(event.data as ArrayBuffer),
        )
    })
    outbound.addEventListener('close', (event) => {
      closeClient(event.code >= 3000 && event.code < 5000 ? event.code : 1000, event.reason)
    })
  })

  return server
}

export declare namespace create {
  type Options = {
    secret: string
    upstream?: string | undefined
  }
}
