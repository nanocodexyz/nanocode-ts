import assert from 'node:assert/strict'
import test from 'node:test'
import * as Contracts from '../src/Contracts.ts'
import * as Remote from '../src/Remote.ts'

function fakeSocket(options?: { throwOnSend?: boolean }) {
  const sent: Uint8Array[] = []
  const closed: { code?: number; reason?: string }[] = []
  const socket: Contracts.MessageSocket = {
    send(message) {
      if (options?.throwOnSend) throw new Error('broken pipe')
      if (typeof message === 'string') throw new Error('expected binary zstd-stream frame')
      sent.push(Remote.toBytes(message).slice())
    },
    close(code, reason) {
      closed.push({ code, reason })
    },
    addEventListener() {},
  }
  return { closed, sent, socket }
}

function decodeAll(chunks: Uint8Array[], maxFrameBytes = 65_536): string[] {
  const decoder = new Remote.WireDecoder(maxFrameBytes)
  const frames: string[] = []
  for (const chunk of chunks) frames.push(...decoder.decode(chunk))
  return frames
}

test('remote_send parks and queues frames when send throws on a dead resumable socket, then flushes on rebind', async () => {
  const dead = fakeSocket({ throwOnSend: true })
  const catalog = JSON.stringify({ runtime_id: 'rt-1', type: 'catalog' })
  const executor = Remote.restore(dead.socket, {
    catalog,
    policy: { max_frame_bytes: 65_536, resumes: true, timeout_ms: 5_000 },
  })

  const frame = JSON.stringify({ id: 1, op: 'exec', type: 'request' })
  const result = await executor.execute({ frames: [frame], op: 'remote_send' }, 1)
  assert.equal(result, null)
  assert.equal(executor.parked, true)
  assert.equal(executor.failure, undefined)
  assert.equal(dead.closed.length, 0)

  const live = fakeSocket()
  assert.equal(executor.rebind(live.socket, catalog), true)
  assert.equal(executor.parked, false)
  assert.deepEqual(decodeAll(live.sent), [frame])

  await executor.dispose()
})

test('remote_send marks failure and throws RemoteRefusalError when send throws on a non-resumable socket', async () => {
  const dead = fakeSocket({ throwOnSend: true })
  const catalog = JSON.stringify({ type: 'catalog' })
  const executor = Remote.restore(dead.socket, {
    catalog,
    policy: { max_frame_bytes: 65_536, resumes: false, timeout_ms: 5_000 },
  })

  await assert.rejects(
    executor.execute({ frames: ['{"id":1}'], op: 'remote_send' }, 1),
    Contracts.RemoteRefusalError,
  )
  assert.equal(executor.parked, false)
  assert.equal(executor.failure, 'broken pipe')
  assert.equal(dead.closed.length, 1)
})

test('receive rejects legacy plain-text JSON frames with close code 1003', async () => {
  const peer = fakeSocket()
  const executor = Remote.accept(peer.socket, {
    max_frame_bytes: 65_536,
    resumes: false,
    timeout_ms: 5_000,
  })
  executor.receive(JSON.stringify({ type: 'catalog' }))
  assert.equal(executor.failure, 'hand wire requires zstd-stream binary frames')
  assert.equal(peer.closed.length, 1)
  assert.equal(peer.closed[0]?.code, 1003)
  await executor.dispose()
})
