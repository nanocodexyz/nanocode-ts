import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  WIRE_HEADER,
  WIRE_ZSTD_STREAM,
  WireDecoder,
  WireEncoder,
  negotiateWire,
} from '../src/internal/ZstdStream.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const wasmCandidates = [
  join(root, 'target/wasm32-unknown-unknown/debug/nanocode_wasm.wasm'),
  join(root, 'target/wasm32-unknown-unknown/release/nanocode_wasm.wasm'),
  join(root, 'dist/nanocode_wasm.wasm'),
]

function loadWasmWireExports() {
  const path = wasmCandidates.find((p) => existsSync(p))
  if (!path) return undefined
  const module = new WebAssembly.Module(readFileSync(path))
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {}
  const noop = () => 0
  for (const imp of WebAssembly.Module.imports(module)) {
    imports[imp.module] ??= {}
    if (imp.kind === 'function') imports[imp.module]![imp.name] = noop
  }
  const instance = new WebAssembly.Instance(module, imports)
  const exp = instance.exports as Record<string, unknown>
  if (typeof exp.wire_encoder_new !== 'function') return undefined
  return exp as {
    memory: WebAssembly.Memory
    allocate(length: number): number
    wire_encoder_new(): number
    wire_encoder_encode(handle: number, ptr: number, len: number): number
    wire_encoder_free(handle: number): void
    wire_decoder_new(maxFrameBytes: number): number
    wire_decoder_decode(handle: number, ptr: number, len: number): number
    wire_decoder_free(handle: number): void
    wire_output_ptr(): number
    wire_output_len(): number
  }
}

describe('ZstdStream wire codec', () => {
  it('negotiates nanocode-wire: zstd-stream header case-insensitively', () => {
    assert.equal(WIRE_HEADER, 'nanocode-wire')
    assert.equal(WIRE_ZSTD_STREAM, 'zstd-stream')
    assert.equal(negotiateWire('zstd-stream'), 'zstd-stream')
    assert.equal(negotiateWire('ZSTD-STREAM'), 'zstd-stream')
    assert.equal(negotiateWire('foo, zstd-stream, bar'), 'zstd-stream')
    assert.equal(negotiateWire('plain'), undefined)
    assert.equal(negotiateWire(''), undefined)
    assert.equal(negotiateWire(null), undefined)
    assert.equal(negotiateWire(undefined), undefined)
  })

  it('round-trips frames and batches in pure TS and enforces limits', () => {
    const encoder = new WireEncoder()
    const decoder = new WireDecoder(1024 * 1024)
    const frames = [
      '{"type":"ack","ids":[]}',
      JSON.stringify({ type: 'catalog', name: 'box', text: 'hello 🌍 日本語' }),
      JSON.stringify({ type: 'reply', id: 1, big: 'x'.repeat(200_000) }),
    ]
    assert.deepEqual(decoder.decode(encoder.encodeOne(frames[0]!)), [frames[0]])
    assert.deepEqual(decoder.decode(encoder.encodeBatch(frames.slice(1))), frames.slice(1))

    const small = new WireDecoder(16)
    const smallEnc = new WireEncoder()
    assert.throws(() => small.decode(smallEnc.encodeOne('x'.repeat(64))), /exceeds max/)

    const bad = new WireDecoder(1024)
    assert.throws(() => bad.decode(new Uint8Array([0, 1, 2, 3, 4, 5])), /invalid magic/)
  })

  it('interoperates byte-for-byte with Rust WASM WireEncoder and WireDecoder', (t) => {
    const exp = loadWasmWireExports()
    if (!exp) {
      t.skip('no compiled nanocode_wasm.wasm with wire_* exports present')
      return
    }
    const enc = new TextEncoder()
    const dec = new TextDecoder('utf-8', { fatal: true })

    const packBatch = (frames: string[]) => {
      const parts = frames.map((f) => enc.encode(f))
      const total = parts.reduce((n, p) => n + 4 + p.length, 0)
      const buf = new Uint8Array(total)
      const view = new DataView(buf.buffer)
      let off = 0
      for (const p of parts) {
        view.setUint32(off, p.length, true)
        off += 4
        buf.set(p, off)
        off += p.length
      }
      return buf
    }

    const unpackBatch = (buf: Uint8Array) => {
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
      const out: string[] = []
      let off = 0
      while (off < buf.length) {
        const len = view.getUint32(off, true)
        off += 4
        out.push(dec.decode(buf.subarray(off, off + len)))
        off += len
      }
      return out
    }

    const rustEncode = (handle: number, frames: string[]) => {
      const packed = packBatch(frames)
      const ptr = exp.allocate(packed.length)
      new Uint8Array(exp.memory.buffer, ptr, packed.length).set(packed)
      const n = exp.wire_encoder_encode(handle, ptr, packed.length)
      const out = new Uint8Array(exp.memory.buffer, exp.wire_output_ptr(), exp.wire_output_len()).slice()
      if (n < 0) throw new Error('rust encode failed: ' + dec.decode(out))
      return out
    }

    const rustDecode = (handle: number, bytes: Uint8Array) => {
      const ptr = exp.allocate(bytes.length)
      new Uint8Array(exp.memory.buffer, ptr, bytes.length).set(bytes)
      const n = exp.wire_decoder_decode(handle, ptr, bytes.length)
      const out = new Uint8Array(exp.memory.buffer, exp.wire_output_ptr(), exp.wire_output_len()).slice()
      if (n < 0) throw new Error('rust decode failed: ' + dec.decode(out))
      return unpackBatch(out)
    }

    const catalog = JSON.stringify({
      type: 'catalog',
      name: 'devbox',
      runtime_id: 'rt-123',
      definitions: Array.from({ length: 120 }, (_, i) => ({
        name: 'tool_' + i,
        description:
          'Runs operation ' +
          i +
          ' on the remote hand workspace with structured JSON output and telemetry.',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            args: { type: 'array', items: { type: 'string' } },
          },
        },
      })),
    })

    const testBatches: string[][] = [
      ['{"type":"ack","ids":[]}'],
      [catalog],
      [JSON.stringify({ type: 'reply', id: 1, output: 'a'.repeat(50_000) })],
      [
        JSON.stringify({ type: 'update', id: 2, text: 'hello 🌍🚀 日本語 café naïve' }),
        JSON.stringify({ type: 'reply', id: 2, ok: true }),
      ],
      ...Array.from({ length: 25 }, (_, i) => [
        JSON.stringify({
          type: 'update',
          id: 100 + i,
          payload: ('frame-' + i + '-' + 'the quick brown fox jumps over the lazy dog. ').repeat(200),
          unique: Math.sin(i * 13.37).toFixed(12) + ':' + i,
        }),
      ]),
      [
        JSON.stringify({
          type: 'reply',
          id: 999,
          big: Array.from({ length: 6000 }, (_, i) => 'line_' + (i % 97) + '_' + i).join('\n'),
        }),
      ],
      [
        JSON.stringify({
          type: 'reply',
          id: 1000,
          rand: Array.from({ length: 10_000 }, (_, i) =>
            String.fromCharCode(35 + ((i * 7919 + (i >> 3) * 104729) % 88)),
          ).join(''),
        }),
      ],
    ]

    // 1. Rust WireEncoder -> TS WireDecoder
    const rEnc = exp.wire_encoder_new()
    const tsDec = new WireDecoder(2 * 1024 * 1024)
    try {
      for (let i = 0; i < testBatches.length; i++) {
        const batch = testBatches[i]!
        const compressed = rustEncode(rEnc, batch)
        const decoded = tsDec.decode(compressed)
        assert.deepEqual(decoded, batch, 'Rust->TS mismatch at batch ' + i)
      }
    } finally {
      exp.wire_encoder_free(rEnc)
    }

    // 2. Chunked 17-byte delivery from Rust -> TS
    const rEnc2 = exp.wire_encoder_new()
    const tsDec2 = new WireDecoder(2 * 1024 * 1024)
    try {
      const allChunks = testBatches.slice(0, 6).map((b) => rustEncode(rEnc2, b))
      const flat = new Uint8Array(allChunks.reduce((n, c) => n + c.length, 0))
      let pos = 0
      for (const c of allChunks) {
        flat.set(c, pos)
        pos += c.length
      }
      const got: string[] = []
      for (let i = 0; i < flat.length; i += 17) {
        got.push(...tsDec2.decode(flat.subarray(i, Math.min(flat.length, i + 17))))
      }
      assert.deepEqual(got, testBatches.slice(0, 6).flat())
    } finally {
      exp.wire_encoder_free(rEnc2)
    }

    // 3. TS WireEncoder -> Rust WireDecoder
    const tsEnc = new WireEncoder()
    const rDec = exp.wire_decoder_new(2 * 1024 * 1024)
    try {
      for (let i = 0; i < testBatches.length; i++) {
        const batch = testBatches[i]!
        const wire = tsEnc.encodeBatch(batch)
        const decoded = rustDecode(rDec, wire)
        assert.deepEqual(decoded, batch, 'TS->Rust mismatch at batch ' + i)
      }
    } finally {
      exp.wire_decoder_free(rDec)
    }
  })
})
