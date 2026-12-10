const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC_MIN = 0x184d2a50
const SKIPPABLE_MAGIC_MAX = 0x184d2a5f
const MAX_BLOCK_SIZE = 128 * 1024
const WINDOW_LOG = 17
const MAX_WINDOW_SIZE = 1 << WINDOW_LOG
const MAX_FSE_TABLE_LOG = 9
const MAX_HUFF_TABLE_LOG = 12
const MAX_HUFF_FSE_LOG = 6

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export const WIRE_HEADER = 'nanocode-wire'
export const WIRE_ZSTD_STREAM = 'zstd-stream'

export function negotiateWire(header: string | null | undefined): typeof WIRE_ZSTD_STREAM | undefined {
  if (!header) return undefined
  for (const part of header.split(',')) {
    if (part.trim().toLowerCase() === WIRE_ZSTD_STREAM) return WIRE_ZSTD_STREAM
  }
  return undefined
}

export type WireFrameEncoder = {
  encodeOne(frame: string): Uint8Array<ArrayBuffer>
  encodeBatch(frames: readonly string[]): Uint8Array<ArrayBuffer>
  dispose?(): void
}

export type WireFrameDecoder = {
  decode(bytes: Uint8Array): string[]
  dispose?(): void
}

// Standard 6-byte RFC 8878 Zstandard frame header:
// magic (4 bytes LE) + FHD (0x00: no checksum, no dict, not single-segment) + Window_Descriptor (0x38 => windowLog 17 = 128 KiB)
const STREAM_HEADER = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, (WINDOW_LOG - 10) << 3])

export class WireEncoder implements WireFrameEncoder {
  #started = false

  encodeOne(frame: string): Uint8Array<ArrayBuffer> {
    return this.encodeBatch([frame])
  }

  encodeBatch(frames: readonly string[]): Uint8Array<ArrayBuffer> {
    let payloadLen = 0
    const encoded: Uint8Array[] = new Array(frames.length)
    for (let i = 0; i < frames.length; i++) {
      const bytes = textEncoder.encode(frames[i]!)
      encoded[i] = bytes
      payloadLen += 4 + bytes.length
    }
    const payload = new Uint8Array(payloadLen)
    let pos = 0
    for (const bytes of encoded) {
      const len = bytes.length >>> 0
      payload[pos] = len & 0xff
      payload[pos + 1] = (len >>> 8) & 0xff
      payload[pos + 2] = (len >>> 16) & 0xff
      payload[pos + 3] = (len >>> 24) & 0xff
      pos += 4
      payload.set(bytes, pos)
      pos += bytes.length
    }

    const blocks = payloadLen === 0 ? 1 : Math.ceil(payloadLen / MAX_BLOCK_SIZE)
    const headerLen = this.#started ? 0 : STREAM_HEADER.length
    const out = new Uint8Array(headerLen + blocks * 3 + payloadLen)
    let outPos = 0
    if (!this.#started) {
      out.set(STREAM_HEADER, 0)
      outPos = STREAM_HEADER.length
      this.#started = true
    }

    if (payloadLen === 0) {
      // Empty Raw_Block (Last_Block=0, Block_Type=0, Block_Size=0)
      out[outPos] = 0
      out[outPos + 1] = 0
      out[outPos + 2] = 0
      return out
    }

    let inPos = 0
    while (inPos < payloadLen) {
      const chunkLen = Math.min(MAX_BLOCK_SIZE, payloadLen - inPos)
      const blockHeader = (chunkLen << 3) >>> 0 // Last_Block = 0, Block_Type = 0 (Raw_Block)
      out[outPos] = blockHeader & 0xff
      out[outPos + 1] = (blockHeader >>> 8) & 0xff
      out[outPos + 2] = (blockHeader >>> 16) & 0xff
      outPos += 3
      out.set(payload.subarray(inPos, inPos + chunkLen), outPos)
      outPos += chunkLen
      inPos += chunkLen
    }
    return out
  }
}

// --- RFC 8878 Zstandard constants ---

const LL_BASE = new Uint32Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 40, 48, 64,
  128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536,
])
const LL_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11,
  12, 13, 14, 15, 16,
])

const ML_BASE = new Uint32Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
  29, 30, 31, 32, 33, 34, 35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051,
  4099, 8195, 16387, 32771, 65539,
])
const ML_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
])

const LL_DEFAULT_DIST = new Int16Array([
  4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
  -1, -1, -1, -1,
])
const OF_DEFAULT_DIST = new Int16Array([
  1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
])
const ML_DEFAULT_DIST = new Int16Array([
  1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1,
])

type FseTable = {
  log: number
  sym: Uint8Array
  nbBits: Uint8Array
  base: Uint16Array
}

type HuffTable = {
  log: number
  sym: Uint8Array
  nbBits: Uint8Array
}

function highBit32(v: number): number {
  return 31 - Math.clz32(v >>> 0)
}

function readU16LE(src: Uint8Array, pos: number): number {
  return src[pos]! | (src[pos + 1]! << 8)
}

function readU24LE(src: Uint8Array, pos: number): number {
  return src[pos]! | (src[pos + 1]! << 8) | (src[pos + 2]! << 16)
}

function readU32LE(src: Uint8Array, pos: number): number {
  return (
    (src[pos]! | (src[pos + 1]! << 8) | (src[pos + 2]! << 16) | (src[pos + 3]! << 24)) >>> 0
  )
}

function buildFseTable(counts: Int16Array, maxSymbol: number, tableLog: number): FseTable {
  if (tableLog === 0 || tableLog > MAX_FSE_TABLE_LOG) {
    throw new Error(`zstd-stream: invalid FSE table log ${tableLog}`)
  }
  const tableSize = 1 << tableLog
  const tableMask = tableSize - 1
  const sym = new Uint8Array(tableSize)
  const nbBits = new Uint8Array(tableSize)
  const base = new Uint16Array(tableSize)
  const symbolNext = new Uint16Array(maxSymbol + 1)

  let highThreshold = tableSize - 1
  for (let s = 0; s <= maxSymbol; s++) {
    const c = counts[s]!
    if (c === -1) {
      sym[highThreshold] = s
      highThreshold--
      symbolNext[s] = 1
    } else if (c > 0) {
      symbolNext[s] = c
    }
  }

  const step = (tableSize >>> 1) + (tableSize >>> 3) + 3
  let pos = 0
  for (let s = 0; s <= maxSymbol; s++) {
    const c = counts[s]!
    if (c <= 0) continue
    for (let i = 0; i < c; i++) {
      sym[pos] = s
      pos = (pos + step) & tableMask
      while (pos > highThreshold) {
        pos = (pos + step) & tableMask
      }
    }
  }
  if (pos !== 0) {
    throw new Error('zstd-stream: corrupted FSE distribution table')
  }

  for (let i = 0; i < tableSize; i++) {
    const s = sym[i]!
    const nextState = symbolNext[s]!
    symbolNext[s] = nextState + 1
    const bits = tableLog - highBit32(nextState)
    nbBits[i] = bits
    base[i] = (nextState << bits) - tableSize
  }

  return { base, log: tableLog, nbBits, sym }
}

function buildRleFseTable(symbol: number): FseTable {
  return {
    base: new Uint16Array([0]),
    log: 0,
    nbBits: new Uint8Array([0]),
    sym: new Uint8Array([symbol]),
  }
}

const PREDEFINED_LL = buildFseTable(LL_DEFAULT_DIST, 35, 6)
const PREDEFINED_OF = buildFseTable(OF_DEFAULT_DIST, 28, 5)
const PREDEFINED_ML = buildFseTable(ML_DEFAULT_DIST, 52, 6)

function readFseNCount(
  src: Uint8Array,
  start: number,
  end: number,
  maxSymbolLimit: number,
  maxTableLog: number,
): { consumed: number; counts: Int16Array; maxSymbol: number; tableLog: number } {
  const len = end - start
  if (len <= 0) throw new Error('zstd-stream: truncated FSE table header')
  let bitPos = 0
  const totalBits = len * 8

  const peekBits = (n: number): number => {
    let acc = 0
    for (let i = 0; i < n; i++) {
      const idx = bitPos + i
      if (idx < totalBits) {
        const b = src[start + (idx >>> 3)]!
        if ((b >>> (idx & 7)) & 1) acc |= 1 << i
      }
    }
    return acc >>> 0
  }

  const accuracyLog = peekBits(4) + 5
  bitPos += 4
  if (accuracyLog > maxTableLog) {
    throw new Error(`zstd-stream: FSE table log ${accuracyLog} exceeds max ${maxTableLog}`)
  }

  const counts = new Int16Array(maxSymbolLimit + 1)
  let remaining = (1 << accuracyLog) + 1
  let threshold = 1 << accuracyLog
  let nbBits = accuracyLog + 1
  let sym = 0
  let previous0 = false

  while (remaining > 1 && sym <= maxSymbolLimit) {
    if (previous0) {
      let repeat = 0
      while (true) {
        const two = peekBits(2)
        bitPos += 2
        repeat += two
        if (two < 3) break
      }
      sym += repeat
      if (sym > maxSymbolLimit) {
        throw new Error('zstd-stream: FSE symbol count exceeds maximum')
      }
    }

    const max = 2 * threshold - 1 - remaining
    const lowMask = threshold - 1
    const rawLow = peekBits(nbBits - 1)
    let count: number
    if (rawLow < max) {
      count = rawLow
      bitPos += nbBits - 1
    } else {
      count = peekBits(nbBits)
      if (count >= threshold) count -= max
      bitPos += nbBits
    }
    count -= 1
    remaining -= count < 0 ? -count : count
    counts[sym] = count
    sym++
    previous0 = count === 0

    while (remaining < threshold) {
      nbBits--
      threshold >>>= 1
    }
    if (bitPos > totalBits) {
      throw new Error('zstd-stream: truncated FSE table header')
    }
  }

  if (remaining !== 1) {
    throw new Error('zstd-stream: invalid FSE normalized count sum')
  }
  const consumed = (bitPos + 7) >>> 3
  if (consumed > len) {
    throw new Error('zstd-stream: truncated FSE table header')
  }
  return { consumed, counts, maxSymbol: sym - 1, tableLog: accuracyLog }
}

class ReverseBits {
  readonly #src: Uint8Array
  readonly #start: number
  bitPos: number

  constructor(src: Uint8Array, start: number, end: number) {
    if (end <= start) throw new Error('zstd-stream: empty reverse bitstream')
    const last = src[end - 1]!
    if (last === 0) throw new Error('zstd-stream: invalid reverse bitstream sentinel byte')
    this.#src = src
    this.#start = start
    const top = highBit32(last)
    this.bitPos = (end - start - 1) * 8 + top
  }

  read(n: number): number {
    if (n === 0) return 0
    if (n > this.bitPos) throw new Error('zstd-stream: reverse bitstream underflow')
    if (n > 24) {
      const hi = this.read(n - 16)
      const lo = this.read(16)
      return hi * 65536 + lo
    }
    this.bitPos -= n
    const byteIdx = this.#start + (this.bitPos >>> 3)
    const bitOff = this.bitPos & 7
    const b0 = this.#src[byteIdx] ?? 0
    const b1 = this.#src[byteIdx + 1] ?? 0
    const b2 = this.#src[byteIdx + 2] ?? 0
    const b3 = this.#src[byteIdx + 3] ?? 0
    const word = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0
    return (word >>> bitOff) & ((1 << n) - 1)
  }

  peekPadded(n: number): number {
    if (n === 0) return 0
    if (this.bitPos >= n) {
      const pos = this.bitPos - n
      const byteIdx = this.#start + (pos >>> 3)
      const bitOff = pos & 7
      const b0 = this.#src[byteIdx] ?? 0
      const b1 = this.#src[byteIdx + 1] ?? 0
      const b2 = this.#src[byteIdx + 2] ?? 0
      const b3 = this.#src[byteIdx + 3] ?? 0
      const word = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0
      return (word >>> bitOff) & ((1 << n) - 1)
    }
    const avail = this.bitPos
    if (avail === 0) return 0
    const byteIdx = this.#start
    const b0 = this.#src[byteIdx] ?? 0
    const b1 = this.#src[byteIdx + 1] ?? 0
    const b2 = this.#src[byteIdx + 2] ?? 0
    const word = (b0 | (b1 << 8) | (b2 << 16)) >>> 0
    const bits = word & ((1 << avail) - 1)
    return bits << (n - avail)
  }

  skip(n: number): void {
    this.bitPos -= n
    if (this.bitPos < 0) throw new Error('zstd-stream: reverse bitstream underflow')
  }
}

function fseDecompressWeights(src: Uint8Array, start: number, end: number): Uint8Array {
  const { consumed, counts, maxSymbol, tableLog } = readFseNCount(
    src,
    start,
    end,
    MAX_HUFF_TABLE_LOG,
    MAX_HUFF_FSE_LOG,
  )
  const table = buildFseTable(counts, maxSymbol, tableLog)
  const bits = new ReverseBits(src, start + consumed, end)
  let s1 = bits.read(table.log)
  let s2 = bits.read(table.log)
  const out: number[] = []
  for (;;) {
    if (out.length > 255) throw new Error('zstd-stream: too many Huffman weights')
    out.push(table.sym[s1]!)
    const nb1 = table.nbBits[s1]!
    if (bits.bitPos < nb1) {
      out.push(table.sym[s2]!)
      break
    }
    s1 = table.base[s1]! + bits.read(nb1)

    if (out.length > 255) throw new Error('zstd-stream: too many Huffman weights')
    out.push(table.sym[s2]!)
    const nb2 = table.nbBits[s2]!
    if (bits.bitPos < nb2) {
      out.push(table.sym[s1]!)
      break
    }
    s2 = table.base[s2]! + bits.read(nb2)
  }
  return Uint8Array.from(out)
}

function readHuffmanTable(src: Uint8Array, start: number, end: number): { consumed: number; table: HuffTable } {
  if (start >= end) throw new Error('zstd-stream: truncated Huffman table header')
  const headerByte = src[start]!
  let weights: Uint8Array
  let consumed: number
  if (headerByte >= 128) {
    const numWeights = headerByte - 127
    const byteCount = (numWeights + 1) >>> 1
    if (start + 1 + byteCount > end) throw new Error('zstd-stream: truncated direct Huffman weights')
    weights = new Uint8Array(numWeights)
    for (let i = 0; i < numWeights; i += 2) {
      const packed = src[start + 1 + (i >>> 1)]!
      weights[i] = packed >>> 4
      if (i + 1 < numWeights) weights[i + 1] = packed & 0x0f
    }
    consumed = 1 + byteCount
  } else {
    const compSize = headerByte
    if (start + 1 + compSize > end) throw new Error('zstd-stream: truncated FSE Huffman weights')
    weights = fseDecompressWeights(src, start + 1, start + 1 + compSize)
    consumed = 1 + compSize
  }

  const numGiven = weights.length
  if (numGiven > 255) throw new Error('zstd-stream: too many Huffman symbols')
  const rankCount = new Uint32Array(MAX_HUFF_TABLE_LOG + 1)
  let weightTotal = 0
  for (let i = 0; i < numGiven; i++) {
    const w = weights[i]!
    if (w >= MAX_HUFF_TABLE_LOG) throw new Error('zstd-stream: invalid Huffman weight')
    rankCount[w] = rankCount[w]! + 1
    if (w > 0) weightTotal += 1 << (w - 1)
  }
  if (weightTotal === 0) throw new Error('zstd-stream: empty Huffman weight table')
  const tableLog = highBit32(weightTotal) + 1
  if (tableLog > MAX_HUFF_TABLE_LOG) throw new Error('zstd-stream: Huffman table log too large')
  const total = 1 << tableLog
  const rest = total - weightTotal
  if (rest <= 0 || (rest & (rest - 1)) !== 0) {
    throw new Error('zstd-stream: non power-of-two Huffman weight remainder')
  }
  const lastWeight = highBit32(rest) + 1
  const allWeights = new Uint8Array(numGiven + 1)
  allWeights.set(weights)
  allWeights[numGiven] = lastWeight
  rankCount[lastWeight] = rankCount[lastWeight]! + 1
  if (rankCount[1]! < 2 || (rankCount[1]! & 1) !== 0) {
    throw new Error('zstd-stream: invalid Huffman rank-1 weight count')
  }

  const rankStart = new Uint32Array(MAX_HUFF_TABLE_LOG + 1)
  let nextStart = 0
  for (let w = 1; w <= tableLog; w++) {
    rankStart[w] = nextStart
    nextStart += rankCount[w]! << (w - 1)
  }

  const sym = new Uint8Array(total)
  const nbBits = new Uint8Array(total)
  for (let s = 0; s <= numGiven; s++) {
    const w = allWeights[s]!
    if (w === 0) continue
    const len = 1 << (w - 1)
    const offset = rankStart[w]!
    const bits = tableLog + 1 - w
    for (let j = 0; j < len; j++) {
      sym[offset + j] = s
      nbBits[offset + j] = bits
    }
    rankStart[w] = offset + len
  }

  return { consumed, table: { log: tableLog, nbBits, sym } }
}

function decodeHuffStream(
  src: Uint8Array,
  start: number,
  end: number,
  table: HuffTable,
  out: Uint8Array,
  outStart: number,
  outEnd: number,
): void {
  const bits = new ReverseBits(src, start, end)
  const log = table.log
  const sym = table.sym
  const nbBits = table.nbBits
  for (let pos = outStart; pos < outEnd; pos++) {
    const code = bits.peekPadded(log)
    out[pos] = sym[code]!
    bits.skip(nbBits[code]!)
  }
  if (bits.bitPos !== 0) {
    throw new Error('zstd-stream: Huffman stream did not terminate cleanly')
  }
}

type FrameState = {
  blockSizeMax: number
  checksum: boolean
  contentSize: number | undefined
  decodedInFrame: number
  huffTable: HuffTable | undefined
  llTable: FseTable | undefined
  mlTable: FseTable | undefined
  ofTable: FseTable | undefined
  repeatOffsets: [number, number, number]
  window: Uint8Array
  windowCapacity: number
  windowLen: number
  windowPos: number
}

export class WireDecoder implements WireFrameDecoder {
  readonly #maxFrameBytes: number
  #input: Uint8Array = new Uint8Array(0)
  #inputOffset = 0
  #pending: Uint8Array = new Uint8Array(0)
  #pendingOffset = 0
  #frame: FrameState | undefined
  #awaitingChecksum = false
  #skippingBytes = 0

  constructor(maxFrameBytes: number) {
    this.#maxFrameBytes = maxFrameBytes
  }

  decode(bytes: Uint8Array): string[] {
    if (bytes.length > 0) this.#appendInput(bytes)
    this.#pump()
    return this.#drainFrames()
  }

  #appendInput(bytes: Uint8Array): void {
    const remaining = this.#input.length - this.#inputOffset
    if (remaining === 0) {
      this.#input = bytes.slice()
      this.#inputOffset = 0
      return
    }
    const next = new Uint8Array(remaining + bytes.length)
    next.set(this.#input.subarray(this.#inputOffset), 0)
    next.set(bytes, remaining)
    this.#input = next
    this.#inputOffset = 0
  }

  #appendPending(bytes: Uint8Array): void {
    if (bytes.length === 0) return
    const remaining = this.#pending.length - this.#pendingOffset
    const maxPending = Math.max(this.#maxFrameBytes * 4 + 64, 4 * 1024 * 1024)
    if (remaining + bytes.length > maxPending) {
      throw new Error(`zstd-stream: decoded output exceeds buffer limit (${maxPending} bytes)`)
    }
    if (remaining === 0) {
      this.#pending = bytes.slice()
      this.#pendingOffset = 0
      return
    }
    const next = new Uint8Array(remaining + bytes.length)
    next.set(this.#pending.subarray(this.#pendingOffset), 0)
    next.set(bytes, remaining)
    this.#pending = next
    this.#pendingOffset = 0
  }

  #compactInput(): void {
    if (this.#inputOffset === 0) return
    if (this.#inputOffset >= this.#input.length) {
      this.#input = new Uint8Array(0)
      this.#inputOffset = 0
    } else if (this.#inputOffset >= 4096) {
      this.#input = this.#input.slice(this.#inputOffset)
      this.#inputOffset = 0
    }
  }

  #pump(): void {
    for (;;) {
      const avail = this.#input.length - this.#inputOffset
      if (this.#skippingBytes > 0) {
        const take = Math.min(avail, this.#skippingBytes)
        this.#inputOffset += take
        this.#skippingBytes -= take
        if (this.#skippingBytes > 0) break
        continue
      }

      if (this.#awaitingChecksum) {
        if (avail < 4) break
        this.#inputOffset += 4
        this.#awaitingChecksum = false
        this.#frame = undefined
        continue
      }

      if (!this.#frame) {
        if (avail < 4) break
        const magic = readU32LE(this.#input, this.#inputOffset)
        if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
          if (avail < 8) break
          const skipSize = readU32LE(this.#input, this.#inputOffset + 4)
          this.#inputOffset += 8
          this.#skippingBytes = skipSize
          continue
        }
        if (magic !== ZSTD_MAGIC) {
          throw new Error(`zstd-stream: invalid magic 0x${magic.toString(16)}`)
        }
        const parsed = this.#tryParseFrameHeader()
        if (!parsed) break
        this.#frame = parsed
        continue
      }

      if (avail < 3) break
      const header = readU24LE(this.#input, this.#inputOffset)
      const lastBlock = (header & 1) !== 0
      const blockType = (header >>> 1) & 3
      const blockSize = header >>> 3
      if (blockType === 3) throw new Error('zstd-stream: reserved block type')
      const compressedPayloadLen = blockType === 1 ? 1 : blockSize
      if (avail < 3 + compressedPayloadLen) break

      const blockStart = this.#inputOffset + 3
      const blockEnd = blockStart + compressedPayloadLen
      const frame = this.#frame

      let decoded: Uint8Array
      if (blockType === 0) {
        if (blockSize > frame.blockSizeMax) {
          throw new Error(`zstd-stream: raw block size ${blockSize} exceeds ${frame.blockSizeMax}`)
        }
        decoded = this.#input.subarray(blockStart, blockEnd)
        this.#recordWindow(frame, decoded)
      } else if (blockType === 1) {
        if (blockSize > frame.blockSizeMax) {
          throw new Error(`zstd-stream: RLE block size ${blockSize} exceeds ${frame.blockSizeMax}`)
        }
        const fill = this.#input[blockStart]!
        decoded = new Uint8Array(blockSize)
        decoded.fill(fill)
        this.#recordWindow(frame, decoded)
      } else {
        if (blockSize > MAX_BLOCK_SIZE || blockSize > frame.blockSizeMax) {
          throw new Error(
            `zstd-stream: compressed block size ${blockSize} exceeds ${frame.blockSizeMax}`,
          )
        }
        decoded = this.#decodeCompressedBlock(frame, this.#input, blockStart, blockEnd)
      }

      this.#inputOffset = blockEnd
      frame.decodedInFrame += decoded.length
      if (frame.contentSize !== undefined && frame.decodedInFrame > frame.contentSize) {
        throw new Error('zstd-stream: frame decoded size exceeds Frame_Content_Size')
      }
      this.#appendPending(decoded)

      if (lastBlock) {
        if (frame.contentSize !== undefined && frame.decodedInFrame !== frame.contentSize) {
          throw new Error('zstd-stream: frame decoded size does not match Frame_Content_Size')
        }
        if (frame.checksum) {
          this.#awaitingChecksum = true
        } else {
          this.#frame = undefined
        }
      }
    }
    this.#compactInput()
  }

  #tryParseFrameHeader(): FrameState | undefined {
    const start = this.#inputOffset
    const end = this.#input.length
    if (end - start < 5) return undefined
    const fhd = this.#input[start + 4]!
    if ((fhd & 0x08) !== 0) {
      throw new Error('zstd-stream: frame header reserved bit is set')
    }
    const fcsFlag = (fhd >>> 6) & 3
    const singleSegment = (fhd & 0x20) !== 0
    const checksum = (fhd & 0x04) !== 0
    const dictIdSize = [0, 1, 2, 4][fhd & 3]!
    const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]!

    let pos = start + 5
    const need = pos + (singleSegment ? 0 : 1) + dictIdSize + fcsSize
    if (end < need) return undefined

    let windowSize = 0
    if (!singleSegment) {
      const wd = this.#input[pos++]!
      const exponent = wd >>> 3
      const mantissa = wd & 7
      const windowBase = Math.pow(2, 10 + exponent)
      windowSize = windowBase + (windowBase / 8) * mantissa
    }

    if (dictIdSize > 0) {
      let dictId = 0
      for (let i = 0; i < dictIdSize; i++) dictId |= this.#input[pos++]! << (i * 8)
      if (dictId !== 0) {
        throw new Error('zstd-stream: dictionary frames are not supported')
      }
    }

    let contentSize: number | undefined
    if (fcsSize === 1) {
      contentSize = this.#input[pos++]!
    } else if (fcsSize === 2) {
      contentSize = readU16LE(this.#input, pos) + 256
      pos += 2
    } else if (fcsSize === 4) {
      contentSize = readU32LE(this.#input, pos)
      pos += 4
    } else if (fcsSize === 8) {
      const lo = readU32LE(this.#input, pos)
      const hi = readU32LE(this.#input, pos + 4)
      contentSize = hi * 4294967296 + lo
      pos += 8
    }

    if (singleSegment) {
      if (contentSize === undefined) {
        throw new Error('zstd-stream: single-segment frame missing content size')
      }
      windowSize = contentSize
    }
    if (windowSize > MAX_WINDOW_SIZE) {
      throw new Error(
        `zstd-stream: frame window size ${windowSize} exceeds limit ${MAX_WINDOW_SIZE}`,
      )
    }

    this.#inputOffset = pos
    const capacity = Math.min(Math.max(windowSize, 1), MAX_WINDOW_SIZE)
    return {
      blockSizeMax: Math.min(windowSize, MAX_BLOCK_SIZE),
      checksum,
      contentSize,
      decodedInFrame: 0,
      huffTable: undefined,
      llTable: undefined,
      mlTable: undefined,
      ofTable: undefined,
      repeatOffsets: [1, 4, 8],
      window: new Uint8Array(capacity),
      windowCapacity: capacity,
      windowLen: 0,
      windowPos: 0,
    }
  }

  #recordWindow(frame: FrameState, data: Uint8Array): void {
    const cap = frame.windowCapacity
    if (data.length >= cap) {
      frame.window.set(data.subarray(data.length - cap), 0)
      frame.windowPos = 0
      frame.windowLen = cap
      return
    }
    const first = Math.min(data.length, cap - frame.windowPos)
    frame.window.set(data.subarray(0, first), frame.windowPos)
    const second = data.length - first
    if (second > 0) {
      frame.window.set(data.subarray(first), 0)
      frame.windowPos = second
    } else {
      frame.windowPos = (frame.windowPos + first) % cap
    }
    frame.windowLen = Math.min(cap, frame.windowLen + data.length)
  }

  #decodeCompressedBlock(
    frame: FrameState,
    src: Uint8Array,
    start: number,
    end: number,
  ): Uint8Array {
    // 1. Decode Literals Section
    if (start >= end) throw new Error('zstd-stream: empty compressed block')
    const litHeader0 = src[start]!
    const litType = litHeader0 & 3
    const sizeFormat = (litHeader0 >>> 2) & 3
    let pos = start
    let literals: Uint8Array

    if (litType === 0 || litType === 1) {
      let regenSize: number
      if (sizeFormat === 0 || sizeFormat === 2) {
        regenSize = litHeader0 >>> 3
        pos += 1
      } else if (sizeFormat === 1) {
        if (pos + 2 > end) throw new Error('zstd-stream: truncated literals header')
        regenSize = (litHeader0 >>> 4) | (src[pos + 1]! << 4)
        pos += 2
      } else {
        if (pos + 3 > end) throw new Error('zstd-stream: truncated literals header')
        regenSize = (litHeader0 >>> 4) | (src[pos + 1]! << 4) | (src[pos + 2]! << 12)
        pos += 3
      }
      if (regenSize > frame.blockSizeMax) {
        throw new Error('zstd-stream: literals size exceeds block maximum')
      }
      if (litType === 0) {
        if (pos + regenSize > end) throw new Error('zstd-stream: truncated raw literals')
        literals = src.subarray(pos, pos + regenSize)
        pos += regenSize
      } else {
        if (pos + 1 > end) throw new Error('zstd-stream: truncated RLE literals')
        const byte = src[pos++]!
        literals = new Uint8Array(regenSize)
        literals.fill(byte)
      }
    } else {
      let regenSize: number
      let compSize: number
      let fourStreams: boolean
      if (sizeFormat === 0 || sizeFormat === 1) {
        if (pos + 3 > end) throw new Error('zstd-stream: truncated compressed literals header')
        const val = readU24LE(src, pos)
        regenSize = (val >>> 4) & 0x3ff
        compSize = (val >>> 14) & 0x3ff
        fourStreams = sizeFormat === 1
        pos += 3
      } else if (sizeFormat === 2) {
        if (pos + 4 > end) throw new Error('zstd-stream: truncated compressed literals header')
        const val = readU32LE(src, pos)
        regenSize = (val >>> 4) & 0x3fff
        compSize = (val >>> 18) & 0x3fff
        fourStreams = true
        pos += 4
      } else {
        if (pos + 5 > end) throw new Error('zstd-stream: truncated compressed literals header')
        const val = readU32LE(src, pos)
        const b4 = src[pos + 4]!
        regenSize = (val >>> 4) & 0x3ffff
        compSize = ((val >>> 22) & 0x3ff) | (b4 << 10)
        fourStreams = true
        pos += 5
      }
      if (regenSize > frame.blockSizeMax) {
        throw new Error('zstd-stream: compressed literals size exceeds block maximum')
      }
      const litEnd = pos + compSize
      if (litEnd > end) throw new Error('zstd-stream: truncated compressed literals payload')

      let table: HuffTable
      let streamStart = pos
      if (litType === 2) {
        const parsed = readHuffmanTable(src, pos, litEnd)
        table = parsed.table
        frame.huffTable = table
        streamStart += parsed.consumed
      } else {
        if (!frame.huffTable) throw new Error('zstd-stream: treeless literals without prior table')
        table = frame.huffTable
      }

      literals = new Uint8Array(regenSize)
      if (!fourStreams) {
        decodeHuffStream(src, streamStart, litEnd, table, literals, 0, regenSize)
      } else {
        if (streamStart + 6 > litEnd) {
          throw new Error('zstd-stream: truncated 4-stream Huffman jump table')
        }
        const s1 = readU16LE(src, streamStart)
        const s2 = readU16LE(src, streamStart + 2)
        const s3 = readU16LE(src, streamStart + 4)
        const d0 = streamStart + 6
        const d1 = d0 + s1
        const d2 = d1 + s2
        const d3 = d2 + s3
        if (d3 > litEnd) throw new Error('zstd-stream: invalid 4-stream Huffman jump table')
        const chunk = (regenSize + 3) >>> 2
        decodeHuffStream(src, d0, d1, table, literals, 0, chunk)
        decodeHuffStream(src, d1, d2, table, literals, chunk, chunk * 2)
        decodeHuffStream(src, d2, d3, table, literals, chunk * 2, chunk * 3)
        decodeHuffStream(src, d3, litEnd, table, literals, chunk * 3, regenSize)
      }
      pos = litEnd
    }

    // 2. Decode Sequences Section
    if (pos >= end) throw new Error('zstd-stream: truncated sequences section')
    const seqByte0 = src[pos++]!
    let numSeq: number
    if (seqByte0 === 0) {
      if (pos !== end) throw new Error('zstd-stream: trailing bytes after zero-sequence block')
      this.#recordWindow(frame, literals)
      return literals
    } else if (seqByte0 < 128) {
      numSeq = seqByte0
    } else if (seqByte0 < 255) {
      if (pos >= end) throw new Error('zstd-stream: truncated sequence count')
      numSeq = ((seqByte0 - 128) << 8) + src[pos++]!
    } else {
      if (pos + 2 > end) throw new Error('zstd-stream: truncated sequence count')
      numSeq = src[pos]! + (src[pos + 1]! << 8) + 0x7f00
      pos += 2
    }

    if (pos >= end) throw new Error('zstd-stream: truncated sequence modes byte')
    const modes = src[pos++]!
    if ((modes & 3) !== 0) {
      throw new Error('zstd-stream: sequence modes reserved bits are set')
    }
    const llMode = (modes >>> 6) & 3
    const ofMode = (modes >>> 4) & 3
    const mlMode = (modes >>> 2) & 3

    const loadTable = (
      mode: number,
      predefined: FseTable,
      prev: FseTable | undefined,
      maxSym: number,
      maxLog: number,
    ): FseTable => {
      if (mode === 0) return predefined
      if (mode === 1) {
        if (pos >= end) throw new Error('zstd-stream: truncated RLE sequence table')
        const sym = src[pos++]!
        if (sym > maxSym) throw new Error('zstd-stream: RLE sequence symbol out of range')
        return buildRleFseTable(sym)
      }
      if (mode === 2) {
        const parsed = readFseNCount(src, pos, end, maxSym, maxLog)
        pos += parsed.consumed
        return buildFseTable(parsed.counts, parsed.maxSymbol, parsed.tableLog)
      }
      if (!prev) throw new Error('zstd-stream: repeat sequence table without prior table')
      return prev
    }

    const llTable = loadTable(llMode, PREDEFINED_LL, frame.llTable, 35, 9)
    const ofTable = loadTable(ofMode, PREDEFINED_OF, frame.ofTable, 31, 8)
    const mlTable = loadTable(mlMode, PREDEFINED_ML, frame.mlTable, 52, 9)
    frame.llTable = llTable
    frame.ofTable = ofTable
    frame.mlTable = mlTable

    // 3. Execute Sequences
    const bits = new ReverseBits(src, pos, end)
    let llState = bits.read(llTable.log)
    let ofState = bits.read(ofTable.log)
    let mlState = bits.read(mlTable.log)

    const out = new Uint8Array(frame.blockSizeMax)
    let outPos = 0
    let litPos = 0
    const rep = frame.repeatOffsets

    for (let i = 0; i < numSeq; i++) {
      const llCode = llTable.sym[llState]!
      const ofCode = ofTable.sym[ofState]!
      const mlCode = mlTable.sym[mlState]!
      if (llCode >= LL_BASE.length || mlCode >= ML_BASE.length || ofCode > 31) {
        throw new Error('zstd-stream: invalid sequence code')
      }

      // Exact RFC 8878 bit order: OF extra, ML extra, LL extra
      const ofExtra = bits.read(ofCode)
      const offsetValue = Math.pow(2, ofCode) + ofExtra
      const matchLen = ML_BASE[mlCode]! + bits.read(ML_BITS[mlCode]!)
      const litLen = LL_BASE[llCode]! + bits.read(LL_BITS[llCode]!)

      // Exact RFC 8878 state update order: LL, ML, OF
      if (i < numSeq - 1) {
        llState = llTable.base[llState]! + bits.read(llTable.nbBits[llState]!)
        mlState = mlTable.base[mlState]! + bits.read(mlTable.nbBits[mlState]!)
        ofState = ofTable.base[ofState]! + bits.read(ofTable.nbBits[ofState]!)
      }

      // Resolve offset with repeat-offset rules (RFC 8878 section 3.1.1.5)
      let offset: number
      if (offsetValue > 3) {
        offset = offsetValue - 3
        rep[2] = rep[1]
        rep[1] = rep[0]
        rep[0] = offset
      } else {
        const idx = offsetValue - 1 + (litLen === 0 ? 1 : 0)
        if (idx === 0) {
          offset = rep[0]
        } else if (idx === 1) {
          offset = rep[1]
          rep[1] = rep[0]
          rep[0] = offset
        } else if (idx === 2) {
          offset = rep[2]
          rep[2] = rep[1]
          rep[1] = rep[0]
          rep[0] = offset
        } else {
          offset = rep[0] - 1
          if (offset === 0) throw new Error('zstd-stream: invalid zero repeat offset')
          rep[2] = rep[1]
          rep[1] = rep[0]
          rep[0] = offset
        }
      }

      if (litPos + litLen > literals.length) {
        throw new Error('zstd-stream: sequence literal length exceeds literals buffer')
      }
      if (outPos + litLen + matchLen > frame.blockSizeMax) {
        throw new Error('zstd-stream: decoded block exceeds blockSizeMax')
      }
      if (litLen > 0) {
        out.set(literals.subarray(litPos, litPos + litLen), outPos)
        outPos += litLen
        litPos += litLen
      }

      const maxHistory = outPos + frame.windowLen
      if (offset === 0 || offset > maxHistory) {
        throw new Error(`zstd-stream: match offset ${offset} exceeds available history ${maxHistory}`)
      }

      // Copy match bytes from sliding window + current block output
      let remainingMatch = matchLen
      if (offset > outPos) {
        const fromWindow = Math.min(remainingMatch, offset - outPos)
        const cap = frame.windowCapacity
        let wIdx = (frame.windowPos - (offset - outPos)) % cap
        if (wIdx < 0) wIdx += cap
        for (let m = 0; m < fromWindow; m++) {
          out[outPos++] = frame.window[wIdx]!
          wIdx++
          if (wIdx === cap) wIdx = 0
        }
        remainingMatch -= fromWindow
      }
      if (remainingMatch > 0) {
        let srcPos = outPos - offset
        for (let m = 0; m < remainingMatch; m++) {
          out[outPos++] = out[srcPos++]!
        }
      }
    }

    if (bits.bitPos !== 0) {
      throw new Error('zstd-stream: sequence bitstream did not terminate cleanly')
    }

    const trailing = literals.length - litPos
    if (trailing > 0) {
      if (outPos + trailing > frame.blockSizeMax) {
        throw new Error('zstd-stream: trailing literals exceed blockSizeMax')
      }
      out.set(literals.subarray(litPos), outPos)
      outPos += trailing
    }

    const result = out.subarray(0, outPos)
    this.#recordWindow(frame, result)
    return result
  }

  #drainFrames(): string[] {
    const frames: string[] = []
    for (;;) {
      const avail = this.#pending.length - this.#pendingOffset
      if (avail < 4) break
      const frameLen = readU32LE(this.#pending, this.#pendingOffset)
      if (frameLen > this.#maxFrameBytes) {
        throw new Error(
          `zstd-stream: decoded frame (${frameLen} bytes) exceeds max_frame_bytes policy (${this.#maxFrameBytes} bytes)`,
        )
      }
      if (avail < 4 + frameLen) break
      const start = this.#pendingOffset + 4
      const end = start + frameLen
      const text = textDecoder.decode(this.#pending.subarray(start, end))
      frames.push(text)
      this.#pendingOffset = end
    }
    if (this.#pendingOffset >= this.#pending.length) {
      this.#pending = new Uint8Array(0)
      this.#pendingOffset = 0
    } else if (this.#pendingOffset >= 4096) {
      this.#pending = this.#pending.slice(this.#pendingOffset)
      this.#pendingOffset = 0
    }
    return frames
  }
}
