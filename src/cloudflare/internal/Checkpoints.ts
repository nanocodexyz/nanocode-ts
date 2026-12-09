import * as Timing from '../../Timing.ts'
import * as Sql from '../Sql.ts'

export type Row = Record<string, SqlStorageValue>

export type Metrics = {
  operations: Record<string, number>
  statements: number
  point_queries: number
  rows_read: number
  rows_written: number
}

export type Checkpoints = Sql.Host & {
  readonly log: Metrics
  readonly metrics: Metrics
  row(query: string, ...values: SqlStorageValue[]): Row | undefined
  readonly timings: Timing.Timings
}

export function create(storage: DurableObjectStorage, options: create.Options = {}): Checkpoints {
  const log = metrics()
  const counters = metrics()
  const timings = Timing.create()

  const sql = Sql.create(storage, {
    observe: (observation) => {
      const into = observation.kind === 'log' ? log : counters
      into.operations[observation.operation] = (into.operations[observation.operation] ?? 0) + 1
      into.statements += observation.statements
      into.rows_read += observation.rows_read
      into.rows_written += observation.rows_written
      timings.record(observation.operation, observation.duration_ms)
    },
    valueLimit: options.valueLimit,
  })

  const row = (query: string, ...values: SqlStorageValue[]): Row | undefined => {
    counters.point_queries++
    return storage.sql.exec(query, ...values).toArray()[0]
  }

  return {
    log,
    metrics: counters,
    row,
    storage,
    sole_writer: sql.sole_writer,
    sync_reads: sql.sync_reads,
    timings,
    transaction: sql.transaction,
    value_limit: sql.value_limit,
  }
}

export declare namespace create {
  type Options = {
    valueLimit?: number | undefined
  }
}

function metrics(): Metrics {
  return { operations: {}, statements: 0, point_queries: 0, rows_read: 0, rows_written: 0 }
}
