import type * as Contracts from '../Contracts.ts'
import * as Utf8 from './Utf8.ts'

const absent = 0xffffffff
const moduleDecoder = new TextDecoder()
const moduleEncoder = new TextEncoder()

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  )
}

function writeU32(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff
  out[offset + 1] = (value >>> 8) & 0xff
  out[offset + 2] = (value >>> 16) & 0xff
  out[offset + 3] = (value >>> 24) & 0xff
}

function encodeRows(statements: Contracts.SqlValue[][][], encoder: TextEncoder): Uint8Array {
  const parts: (Uint8Array | string | null)[] = []
  const shape: number[] = []
  let rows = 0
  let length = 4
  for (let statement = 0; statement < statements.length; statement++) {
    const found = statements[statement]!
    for (let r = 0; r < found.length; r++) {
      const row = found[r]!
      rows++
      shape.push(statement, row.length)
      length += 8
      for (let c = 0; c < row.length; c++) {
        const cell = row[c]
        let prepared: Uint8Array | string | null
        if (cell === null || cell === undefined) {
          prepared = null
        } else if (cell instanceof Uint8Array) {
          prepared = cell
        } else if (cell instanceof ArrayBuffer) {
          prepared = new Uint8Array(cell)
        } else if (ArrayBuffer.isView(cell)) {
          prepared = new Uint8Array(cell.buffer, cell.byteOffset, cell.byteLength)
        } else {
          const text = typeof cell === 'string' ? cell : String(cell)
          prepared = Utf8.ascii(text) ? text : encoder.encode(text)
        }
        parts.push(prepared)
        length += 4 + (prepared === null ? 0 : prepared.length)
      }
    }
  }

  const out = new Uint8Array(length)
  let offset = 0
  writeU32(out, offset, rows)
  offset += 4
  let part = 0
  for (let at = 0; at < shape.length; at += 2) {
    const columns = shape[at + 1]!
    writeU32(out, offset, shape[at]!)
    writeU32(out, offset + 4, columns)
    offset += 8
    for (let column = 0; column < columns; column++) {
      const item = parts[part++] ?? null
      if (item === null) {
        writeU32(out, offset, absent)
        offset += 4
        continue
      }
      if (typeof item === 'string') {
        const len = item.length
        writeU32(out, offset, len)
        offset += 4
        if (len <= 256) {
          for (let i = 0; i < len; i++) out[offset + i] = item.charCodeAt(i)
        } else {
          encoder.encodeInto(item, out.subarray(offset, offset + len))
        }
        offset += len
      } else {
        writeU32(out, offset, item.byteLength)
        offset += 4
        out.set(item, offset)
        offset += item.byteLength
      }
    }
  }
  return out
}

function decodeStatements(bytes: Uint8Array, decoder: TextDecoder): Contracts.Statement[] {
  let offset = 0
  const count = readU32(bytes, offset)
  offset += 4
  const statements: Contracts.Statement[] = new Array(count)
  for (let i = 0; i < count; i++) {
    const queryLen = readU32(bytes, offset)
    offset += 4
    const query = decoder.decode(bytes.subarray(offset, offset + queryLen))
    offset += queryLen
    const params = readU32(bytes, offset)
    offset += 4
    const statement: Contracts.Statement = [query]
    for (let p = 0; p < params; p++) {
      const tag = bytes[offset++]
      const len = readU32(bytes, offset)
      offset += 4
      const value = bytes.subarray(offset, offset + len)
      offset += len
      statement.push(tag === 0 ? decoder.decode(value) : value.slice().buffer)
    }
    statements[i] = statement
  }
  return statements
}

export function render(engine: Contracts.Engine, options: render.Options): render.ReturnType {
  const decoder = moduleDecoder
  const encoder = moduleEncoder
  if (!engine.resume) return { kind: 'declined', reason: 'the engine renders no resumed request' }

  const output = engine.resume(encoder.encode(JSON.stringify(options.request)), (request) => {
    const rows = options.sql.transaction(
      'log',
      'mws_resume',
      decodeStatements(request, decoder),
      'read',
    )
    if (rows instanceof Promise)
      throw new Error('the resume path reads only a synchronous SQL host')
    return encodeRows(rows, encoder)
  })
  const status = output[0]
  if (status === 1) return { kind: 'declined', reason: decoder.decode(output.subarray(1)) }
  if (status !== 0) throw new Error(decoder.decode(output.subarray(1)))

  const headersLength = readU32(output, 1)
  const headersJson = decoder.decode(output.subarray(5, 5 + headersLength))
  return {
    body: output.subarray(5 + headersLength),
    headers: JSON.parse(headersJson) as [string, string][],
    headersJson,
    kind: 'rendered',
  }
}

export declare namespace render {
  type Options = {
    request: {
      prompt: string
      request_id: string
      resend_turns: number
      session_id: string
      tools: readonly { effect?: string | undefined; name: string }[]
    }
    sql: Contracts.SqlHost
  }
  type ReturnType =
    | { body: Uint8Array; headers: [string, string][]; headersJson: string; kind: 'rendered' }
    | { kind: 'declined'; reason: string }
}
