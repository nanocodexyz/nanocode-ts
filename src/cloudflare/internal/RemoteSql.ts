import * as Sql from '../Sql.ts'
import type * as Contracts from '../../Contracts.ts'
import * as Lease from './Lease.ts'

export type CommitOptions = {
  alarm_ms?: number | null | undefined
  bind?: Record<string, string> | undefined
  clear_cancelled?: string | undefined
  clear_pending_turn?: string | undefined
  session_id?: string | undefined
  set_metadata?: Record<string, string> | undefined
  turn_report?: { report: string; request_id: string; scope: string } | undefined
}

export type Host = Contracts.SqlHost & {
  commitNext(commit: CommitOptions): void
  readonly epoch: number
  flush(): Promise<void>
  readonly sole_writer: true
  readonly value_limit: number
  transaction(
    kind: Contracts.SqlKind,
    operation: string,
    statements: Contracts.Statement[],
    access?: Contracts.SqlAccess,
  ): Promise<Contracts.SqlValue[][][]>
}

export type Stub = {
  blobGet(request: Lease.get.Request): Promise<Lease.Deleted | Lease.get.ReturnType>
  blobPut(request: Lease.put.Request): Promise<Lease.Deleted | Lease.put.ReturnType>
  sqlRead?(request: Lease.read.Request): Promise<Lease.Deleted | Lease.read.ReturnType>
  sqlTransaction(
    request: Lease.transaction.Request,
  ): Promise<Lease.Deleted | Lease.transaction.ReturnType>
}

export function blobs(
  stub: Pick<Stub, 'blobGet' | 'blobPut'> | (() => Pick<Stub, 'blobGet' | 'blobPut'>),
  options: blobs.Options,
): Contracts.BlobHost {
  const current = typeof stub === 'function' ? stub : () => stub
  return {
    async get(key: string): Promise<Uint8Array | null> {
      const found = Lease.alive(await current().blobGet({ epoch: options.epoch, key }))
      if (found.kind === 'stale')
        throw new StaleLeaseError({
          current: found.epoch,
          deleted: found.deleted,
          epoch: options.epoch,
        })
      return found.bytes
    },
    async put(key: string, bytes: Uint8Array): Promise<void> {
      const stored = Lease.alive(await current().blobPut({ bytes, epoch: options.epoch, key }))
      if (stored.kind === 'stale')
        throw new StaleLeaseError({
          current: stored.epoch,
          deleted: stored.deleted,
          epoch: options.epoch,
        })
    },
  }
}

export declare namespace blobs {
  type Options = { epoch: number }
}

function rethrowSqlError(result: Lease.SqlError): never {
  if (
    result.name === 'Sql.TooLargeError' &&
    result.bytes !== undefined &&
    result.max !== undefined &&
    result.query !== undefined
  )
    throw new Sql.TooLargeError({ bytes: result.bytes, max: result.max, query: result.query })
  const error = new Error(result.message)
  error.name = result.name
  throw error
}

export function create(
  stub: Pick<Stub, 'sqlTransaction'> | (() => Pick<Stub, 'sqlTransaction'>),
  options: create.Options,
): Host {
  if (!Number.isSafeInteger(options.valueLimit) || options.valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')

  const current = typeof stub === 'function' ? stub : () => stub
  let pendingCommit: CommitOptions | undefined
  const ahead = new Map<string, Lease.ReadAhead>()
  for (const read of options.readAhead ?? []) ahead.set(readKey(read.kind, read.statements), read)
  const opened = new Map<string, Lease.OpenRead>()
  let opening = options.readAhead !== undefined
  let freshGates = options.freshGates === true
  let freshFormatCreated = false
  let freshRootAdded = false
  let missed = false
  let deferredWrites: Contracts.Statement[] = []
  let deferredOpenReads: Lease.OpenRead[] | undefined

  const emptyGateReads = new Set(['mws_open_live', 'mws_records', 'mws_template'])

  async function sendTransaction(
    kind: Contracts.SqlKind,
    operation: string,
    statements: Contracts.Statement[],
    access: Contracts.SqlAccess | undefined,
    openReads: Lease.OpenRead[] | undefined,
  ): Promise<Contracts.SqlValue[][][]> {
    const writesGate =
      access !== 'read' &&
      statements.some(
        (statement) =>
          typeof statement[0] === 'string' &&
          (statement[0].includes('INTO mws_gate') || statement[0].includes('INTO nanocode_log')),
      )
    const attached = access !== 'read' ? pendingCommit : undefined
    const clearPending = writesGate ? attached?.clear_pending_turn : undefined
    const alarmMs =
      attached?.alarm_ms === null ? (writesGate ? null : undefined) : attached?.alarm_ms
    const result = Lease.alive(
      await current().sqlTransaction({
        ...(access === undefined ? {} : { access }),
        ...(alarmMs === undefined ? {} : { alarm_ms: alarmMs }),
        ...(attached?.bind === undefined ? {} : { bind: attached.bind }),
        ...(attached?.clear_cancelled === undefined
          ? {}
          : { clear_cancelled: attached.clear_cancelled }),
        ...(clearPending === undefined ? {} : { clear_pending_turn: clearPending }),
        ...(attached?.turn_report === undefined ? {} : { turn_report: attached.turn_report }),
        epoch: options.epoch,
        kind,
        ...(openReads === undefined ? {} : { open_reads: openReads }),
        operation,
        ...(attached?.session_id === undefined ? {} : { session_id: attached.session_id }),
        ...(attached?.set_metadata === undefined ? {} : { set_metadata: attached.set_metadata }),
        statements,
      }),
    )
    if (result.kind === 'stale')
      throw new StaleLeaseError({
        current: result.epoch,
        deleted: result.deleted,
        epoch: options.epoch,
      })
    if (result.kind === 'error') rethrowSqlError(result)
    if (attached !== undefined) {
      if (writesGate || (attached.clear_pending_turn === undefined && attached.alarm_ms !== null))
        pendingCommit = undefined
      else {
        pendingCommit = {
          ...(attached.alarm_ms === null ? { alarm_ms: null } : {}),
          ...(attached.clear_pending_turn === undefined
            ? {}
            : { clear_pending_turn: attached.clear_pending_turn }),
        }
      }
    }
    if (result.sideband !== undefined) await options.onSideband?.(result.sideband)
    return result.rows
  }

  async function flushDeferred(): Promise<void> {
    if (deferredWrites.length === 0) return
    const batch = deferredWrites
    const openReads = deferredOpenReads
    deferredWrites = []
    deferredOpenReads = undefined
    await sendTransaction('log', 'mws_put_record', batch, 'write', openReads)
  }

  return {
    commitNext(commit: CommitOptions) {
      pendingCommit = {
        ...(pendingCommit?.alarm_ms === undefined ? {} : { alarm_ms: pendingCommit.alarm_ms }),
        ...(pendingCommit?.bind === undefined && commit.bind === undefined
          ? {}
          : { bind: { ...pendingCommit?.bind, ...commit.bind } }),
        ...(pendingCommit?.clear_pending_turn === undefined
          ? {}
          : { clear_pending_turn: pendingCommit.clear_pending_turn }),
        ...(pendingCommit?.session_id === undefined
          ? {}
          : { session_id: pendingCommit.session_id }),
        ...(commit.alarm_ms === undefined ? {} : { alarm_ms: commit.alarm_ms }),
        ...(commit.clear_pending_turn === undefined
          ? {}
          : { clear_pending_turn: commit.clear_pending_turn }),
        ...(commit.session_id === undefined ? {} : { session_id: commit.session_id }),
        ...(pendingCommit?.set_metadata === undefined && commit.set_metadata === undefined
          ? {}
          : { set_metadata: { ...pendingCommit?.set_metadata, ...commit.set_metadata } }),
      }
    },
    epoch: options.epoch,
    flush: flushDeferred,
    sole_writer: true,
    async transaction(kind, operation, statements, access) {
      let openReads: Lease.OpenRead[] | undefined
      if (kind === 'log') {
        if (freshGates) {
          if (access === 'read' && operation === 'format' && !freshFormatCreated) {
            throw new Error('no such table: nanocode_formats')
          }
          if (
            access === 'schema' &&
            operation === 'format' &&
            !freshFormatCreated &&
            statements.length > 0
          ) {
            freshFormatCreated = true
            deferredWrites.push(...statements)
            return statements.map((statement) =>
              typeof statement[0] === 'string' && statement[0].startsWith('SELECT json(')
                ? [['null']]
                : [],
            )
          }
          if (access === 'read' && operation === 'mws_root_column' && freshFormatCreated) {
            return [[[freshRootAdded ? '1' : '0']]]
          }
          if (
            access === 'schema' &&
            operation === 'mws_root_column' &&
            freshFormatCreated &&
            !freshRootAdded &&
            statements.length === 1 &&
            typeof statements[0]?.[0] === 'string' &&
            statements[0][0].includes('ALTER TABLE mws_gate ADD COLUMN root INTEGER')
          ) {
            freshRootAdded = true
            deferredWrites.push(...statements)
            return [[]]
          }
          if (access === 'read' && emptyGateReads.has(operation)) {
            return statements.map(() => [])
          }
          if (
            access === 'write' &&
            operation === 'mws_put_record' &&
            statements.length > 0 &&
            statements.every((s) => typeof s[0] === 'string' && /^INSERT\b/i.test(s[0]))
          ) {
            freshGates = false
            deferredWrites.push(...statements)
            return statements.map(() => [])
          }
          freshGates = false
        }
        if (opening && access === 'read') {
          const key = readKey(kind, statements)
          opened.set(key, { kind, statements })
          const read = ahead.get(key)
          if (read !== undefined) return read.rows
          missed = true
        } else if (opening) {
          opening = false
          ahead.clear()
          if (missed) openReads = [...opened.values()]
        }
        if (deferredWrites.length > 0) {
          if (access === 'read') {
            await flushDeferred()
          } else {
            const prefix = deferredWrites
            const mergedOpenReads = openReads ?? deferredOpenReads
            deferredWrites = []
            deferredOpenReads = undefined
            const rows = await sendTransaction(
              kind,
              operation,
              [...prefix, ...statements],
              access,
              mergedOpenReads,
            )
            return rows.slice(prefix.length)
          }
        }
      }
      return sendTransaction(kind, operation, statements, access, openReads)
    },
    value_limit: options.valueLimit,
  }
}

export declare namespace create {
  type Options = {
    epoch: number
    freshGates?: boolean | undefined
    onSideband?: ((sideband: Lease.Sideband) => void | Promise<void>) | undefined
    readAhead?: Lease.ReadAhead[] | undefined
    valueLimit: number
  }
}

function readKey(kind: Contracts.SqlKind, statements: readonly Contracts.Statement[]): string {
  return JSON.stringify([kind, statements.map((statement) => statement.map(Lease.packValue))])
}

/**
 * A read-only SqlHost over sqlRead. Given readOpen's read_ahead, it answers a transaction whose
 * kind, statement texts and parameters equal one read ahead from those rows instead of a sqlRead
 * (once, or every time for a shared answer); every other transaction goes over sqlRead.
 */
export function readOnly(
  stub: { sqlRead(request: Lease.read.Request): Promise<Lease.Deleted | Lease.read.ReturnType> },
  options: readOnly.Options,
): Contracts.SqlHost {
  if (!Number.isSafeInteger(options.valueLimit) || options.valueLimit <= 0)
    throw new Error('the SQL value limit must be a positive integer')

  const ahead = new Map<string, Lease.ReadAhead>()
  for (const read of options.readAhead ?? []) ahead.set(readKey(read.kind, read.statements), read)

  return {
    sole_writer: true,
    async transaction(kind, operation, statements, access) {
      if (access === 'write')
        throw new Error('a read-only RemoteSql host executes no write transactions')
      if (ahead.size > 0) {
        const key = readKey(kind, statements)
        const read = ahead.get(key)
        if (read !== undefined) {
          if (!read.shared) ahead.delete(key)
          return read.rows
        }
      }
      const result = Lease.alive(await stub.sqlRead({ kind, operation, statements }))
      if (result.kind === 'error') rethrowSqlError(result)
      return result.rows
    },
    value_limit: options.valueLimit,
  }
}

export declare namespace readOnly {
  type Options = { readAhead?: Lease.ReadAhead[] | undefined; valueLimit: number }
}

export class StaleLeaseError extends Error {
  readonly current: number
  readonly deleted: boolean
  readonly epoch: number

  override name = 'RemoteSql.StaleLeaseError'

  constructor(options: StaleLeaseError.Options) {
    super(
      options.deleted
        ? 'session deleted'
        : `the runner lease of epoch ${options.epoch} was taken by epoch ${options.current}; this runner writes nothing more`,
    )
    this.current = options.current
    this.deleted = options.deleted === true
    this.epoch = options.epoch
  }
}

export declare namespace StaleLeaseError {
  type Options = { current: number; deleted?: boolean | undefined; epoch: number }
}
