import * as Relay from './client/Relay.ts'
import * as Remote from './Remote.ts'

export type Hand = {
  executor: Remote.Executor<WebSocket>
  name: string | null
  connection: string
}

function field(catalog: string, key: 'name' | 'runtime_id'): string | null {
  try {
    const value = (JSON.parse(catalog) as Record<string, unknown>)[key]
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

function dialRelay(address: string, token: string): WebSocket {
  const node =
    typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions
      ?.node === 'string'
  const socket = node
    ? new (WebSocket as unknown as new (url: string, init: unknown) => WebSocket)(address, {
        headers: {
          authorization: `Bearer ${token}`,
          [Remote.wireHeader]: Remote.wireProtocol,
        },
      })
    : new WebSocket(address, Remote.wireProtocols(token))
  socket.binaryType = 'arraybuffer'
  return socket
}

export function relay(
  url: string,
  token: string,
  policy: Remote.Policy,
  onHand: (hand: Hand | undefined) => void,
  signal: AbortSignal,
): void {
  const address = `${Relay.socketUrl(url)}${url.includes('?') ? '&' : '?'}role=brain&wait`
  let current: Hand | undefined
  let runtime: string | null = null
  const lost = (executor: Remote.Executor<WebSocket>) => {
    if (current?.executor !== executor) return
    current = undefined
    if (!signal.aborted) onHand(undefined)
  }
  signal.addEventListener('abort', () => current?.executor.disconnected('the brain left'), {
    once: true,
  })
  const dial = (delay: number) => {
    if (signal.aborted) return
    const socket = dialRelay(address, token)
    const wire: Remote.WirePair = {
      decoder: new Remote.WireDecoder(policy.max_frame_bytes),
      encoder: new Remote.WireEncoder(),
    }
    let cataloged = false
    const stop = () => {
      try {
        socket.close(1000, 'the brain left')
      } catch {}
    }
    signal.addEventListener('abort', stop, { once: true })
    socket.addEventListener('message', (event) => {
      if (cataloged)
        return void (current?.executor.socket === socket && current.executor.receive(event.data))
      if (!(event.data instanceof ArrayBuffer) && !ArrayBuffer.isView(event.data)) {
        try {
          socket.close(1003, 'hand wire requires zstd-stream binary frames')
        } catch {}
        return
      }
      let decoded: string[]
      try {
        decoded = wire.decoder.decode(Remote.toBytes(event.data))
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
      cataloged = true
      const catalog = decoded[0]!
      const extra = decoded.length > 1 ? decoded.slice(1) : undefined
      const id = field(catalog, 'runtime_id')
      if (
        current &&
        id !== null &&
        id === runtime &&
        current.executor.rebind(socket, catalog, wire, extra)
      )
        return
      current?.executor.disconnected('the hand restarted')
      const executor = Remote.restore(socket, { catalog, frames: extra, policy, wire })
      runtime = id
      current = { executor, name: field(catalog, 'name'), connection: crypto.randomUUID() }
      void executor.closed.then(() => lost(executor))
      onHand(current)
    })
    let ended = false
    const end = (code: number, reason: string) => {
      if (ended) return
      ended = true
      signal.removeEventListener('abort', stop)
      if (current?.executor.socket === socket) current.executor.park('the hand disconnected')
      if (signal.aborted) return
      if (code === Remote.brainReplaced)
        return current?.executor.disconnected(reason || 'another brain took the hand')
      const next = cataloged ? 1000 : Math.min(delay * 2, 30_000)
      setTimeout(() => dial(next), cataloged ? 0 : delay)
    }
    socket.addEventListener('close', (event) => end(event.code, event.reason))
    socket.addEventListener('error', () => end(1006, 'the relay connection failed'))
  }
  dial(1000)
}
