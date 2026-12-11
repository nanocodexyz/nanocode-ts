import type * as Contracts from '../Contracts.ts'
import * as Utf8 from '../internal/Utf8.ts'

export type Cursor = {
  raw(): IterableIterator<Contracts.SqlValue[]>
  readonly rowsRead: number
  readonly rowsWritten: number
}

export type Storage = {
  readonly sql: { exec(query: string, ...bindings: Contracts.SqlValue[]): Cursor }
  transactionSync<T>(closure: () => T): T
}

export type Observation = {
  kind: Contracts.SqlKind
  access: Contracts.SqlAccess
  operation: string
  statements: number
  rows_read: number
  rows_written: number
  duration_ms: number
}

export type Host = Contracts.SqlHost & {
  readonly sole_writer: true
  readonly value_limit: number
  readonly storage: Storage
  transaction(
    kind: Contracts.SqlKind,
    operation: string,
    statements: Contracts.Statement[],
    access?: Contracts.SqlAccess,
  ): Contracts.SqlValue[][][]
}

export const valueLimitBytes = 2_097_152

const integerBytes = BigInt64Array.BYTES_PER_ELEMENT

export function bytes(values: readonly Contracts.SqlValue[]): number {
  let total = 0
  for (const value of values) {
    if (typeof value === 'string') total += Utf8.length(value)
    else if (value instanceof ArrayBuffer) total += value.byteLength
    else if (typeof value === 'number') total += integerBytes
  }
  return total
}

export function create(storage: Storage, options: create.Options = {}): Host {
  const valueLimit = options.valueLimit ?? valueLimitBytes
  if (!Number.isSafeInteger(valueLimit) || valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')

  return {
    storage,
    transaction(kind, operation, statements, access = 'write') {
      if (access !== 'read') {
        for (let s = 0; s < statements.length; s++) {
          const statement = statements[s]!
          let most = 0
          for (let i = 1; i < statement.length; i++) {
            const value = statement[i]
            most +=
              typeof value === 'string'
                ? value.length * 3
                : value instanceof ArrayBuffer
                  ? value.byteLength
                  : integerBytes
          }
          if (most <= valueLimit) continue

          const bound = bytes(statement.slice(1) as Contracts.SqlValue[])
          if (bound > valueLimit)
            throw new TooLargeError({ bytes: bound, max: valueLimit, query: statement[0] })
        }
      }

      const observe = options.observe
      const started = observe ? performance.now() : 0
      let rows_read = 0
      let rows_written = 0
      const run = () => {
        const out: Contracts.SqlValue[][][] = new Array(statements.length)
        for (let i = 0; i < statements.length; i++) {
          const s = statements[i]!
          const n = s.length
          let cursor: Cursor
          if (n === 1) cursor = storage.sql.exec(s[0])
          else if (n === 2) cursor = storage.sql.exec(s[0], s[1]!)
          else if (n === 3) cursor = storage.sql.exec(s[0], s[1]!, s[2]!)
          else if (n === 4) cursor = storage.sql.exec(s[0], s[1]!, s[2]!, s[3]!)
          else if (n === 5) cursor = storage.sql.exec(s[0], s[1]!, s[2]!, s[3]!, s[4]!)
          else if (n === 6) cursor = storage.sql.exec(s[0], s[1]!, s[2]!, s[3]!, s[4]!, s[5]!)
          else cursor = storage.sql.exec(s[0], ...(s.slice(1) as Contracts.SqlValue[]))
          const rows: Contracts.SqlValue[][] = []
          for (const row of cursor.raw()) rows.push(row)
          if (observe) {
            rows_read += cursor.rowsRead
            rows_written += cursor.rowsWritten
          }
          out[i] = rows
        }
        return out
      }
      try {
        return access === 'read' ? run() : storage.transactionSync(run)
      } finally {
        observe?.({
          kind,
          access,
          operation,
          statements: statements.length,
          rows_read,
          rows_written,
          duration_ms: performance.now() - started,
        })
      }
    },
    sole_writer: true,
    sync_reads: true,
    value_limit: valueLimit,
  }
}

export declare namespace create {
  type Options = {
    observe?: ((observation: Observation) => void) | undefined
    valueLimit?: number | undefined
  }
}

export class TooLargeError extends Error {
  readonly bytes: number
  readonly max: number

  override name = 'Sql.TooLargeError'

  constructor(options: TooLargeError.Options) {
    super(
      `a statement binding ${options.bytes} bytes exceeds the host's ${options.max}-byte SQL row limit: ${options.query.slice(0, 80)}`,
    )
    this.bytes = options.bytes
    this.max = options.max
  }
}

export declare namespace TooLargeError {
  type Options = { bytes: number; max: number; query: string }
}
