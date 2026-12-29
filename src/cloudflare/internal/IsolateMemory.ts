import {
  isolateMemoryBudgetBytes,
  isolateReadCeilingBytes,
  maxConcurrentActiveRuntimes,
  maxConcurrentReadOnlyRuntimes,
  runtimeFloorBytes,
  runtimeJsOverheadBytes,
  workspaceShellOverheadBytes,
} from './SessionOptions.ts'

export class CapacityError extends Error {
  override name = 'IsolateMemory.CapacityError'

  constructor(message = 'worker isolate at memory capacity; retry') {
    super(message)
  }
}

export type TrackedRuntime = {
  active: boolean
  child: boolean
  evict(): Promise<void>
  externalMemoryBytes?: (() => number) | undefined
  hasWorkspace: boolean
  lastUsedAt(): number
  memoryBytes(): number
  readOnly?: boolean | undefined
}

export type Reservation = {
  readonly bytes: number
  readonly child: boolean
  readonly readOnly: boolean
  release(): void
}

export type AdmitOptions = {
  budgetBytes?: number | undefined
  child?: boolean | undefined
  expectedRuntimeBytes?: number | undefined
  hasWorkspace: boolean
  maxActive?: number | undefined
  maxReadOnly?: number | undefined
  readCeilingBytes?: number | undefined
  readOnly?: boolean | undefined
  waitMs?: number | undefined
}

export type Snapshot = {
  activeCount: number
  idleCount: number
  readOnlyCount: number
  reservationCount: number
  runtimeCount: number
  totalBytes: number
}

const maxDriveWaiters = 16
const maxReadWaiters = 64

const runtimes = new Map<symbol, TrackedRuntime>()
const reservations = new Map<
  symbol,
  { bytes: number; child: boolean; readOnly: boolean; runtimeBytes: number }
>()
const evictors = new Map<string, (targetBytes: number) => void>()
const overheads = new Map<string, () => number>()

export function registerOverhead(name: string, measure: () => number): void {
  overheads.set(name, measure)
}

export function registerEvictor(name: string, evict: (targetBytes: number) => void): void {
  evictors.set(name, evict)
}

export function unregisterEvictor(name: string): void {
  evictors.delete(name)
}
const evicting = new Set<symbol>()
const waiters = new Set<() => void>()
const readWaiters = new Set<() => void>()

export function reservationBytes(hasWorkspace: boolean, runtimeBytes = runtimeFloorBytes): number {
  return runtimeBytes + runtimeJsOverheadBytes + (hasWorkspace ? workspaceShellOverheadBytes : 0)
}

export function estimatedBytes(entry: TrackedRuntime): number {
  return (
    Math.max(entry.memoryBytes(), runtimeFloorBytes) +
    (entry.externalMemoryBytes?.() ?? 0) +
    runtimeJsOverheadBytes +
    (entry.hasWorkspace ? workspaceShellOverheadBytes : 0)
  )
}

export function totalBytes(): number {
  let total = 0
  for (const entry of runtimes.values()) total += estimatedBytes(entry)
  for (const entry of reservations.values()) total += entry.bytes
  for (const measure of overheads.values()) total += measure()
  return total
}

export function rawWasmBytes(): number {
  let total = 0
  for (const entry of runtimes.values()) {
    total += Math.max(entry.memoryBytes(), runtimeFloorBytes) + (entry.externalMemoryBytes?.() ?? 0)
  }
  for (const entry of reservations.values()) {
    total += entry.runtimeBytes
  }
  for (const measure of overheads.values()) total += measure()
  return total
}

export function activeCount(): number {
  let count = 0
  for (const entry of runtimes.values()) {
    if (entry.active && !entry.child && !entry.readOnly) count++
  }
  for (const entry of reservations.values()) {
    if (!entry.child && !entry.readOnly) count++
  }
  return count
}

export function readOnlyCount(): number {
  let count = 0
  for (const entry of runtimes.values()) {
    if (entry.active && entry.readOnly) count++
  }
  for (const entry of reservations.values()) {
    if (entry.readOnly) count++
  }
  return count
}

export function snapshot(): Snapshot {
  let idle = 0
  for (const entry of runtimes.values()) {
    if (!entry.active) idle++
  }
  return {
    activeCount: activeCount(),
    idleCount: idle,
    readOnlyCount: readOnlyCount(),
    reservationCount: reservations.size,
    runtimeCount: runtimes.size,
    totalBytes: totalBytes(),
  }
}

export function notify(): void {
  if (readWaiters.size > 0) {
    const currentReads = [...readWaiters]
    readWaiters.clear()
    for (const wake of currentReads) wake()
  }
  if (waiters.size > 0) {
    const current = [...waiters]
    waiters.clear()
    for (const wake of current) wake()
  }
}

function reserve(
  bytes: number,
  child: boolean,
  readOnly: boolean,
  runtimeBytes: number,
): Reservation {
  const token = Symbol('isolate-reservation')
  reservations.set(token, { bytes, child, readOnly, runtimeBytes })
  let released = false
  return {
    bytes,
    child,
    readOnly,
    release() {
      if (released) return
      released = true
      if (reservations.delete(token)) notify()
    },
  }
}

export function register(entry: TrackedRuntime, reservation?: Reservation): symbol {
  const id = Symbol('isolate-runtime')
  runtimes.set(id, entry)
  reservation?.release()
  return id
}

export function unregister(id: symbol | undefined): void {
  if (id === undefined) return
  evicting.delete(id)
  if (runtimes.delete(id)) notify()
}

export function setActive(id: symbol | undefined, active: boolean): void {
  if (id === undefined) return
  const entry = runtimes.get(id)
  if (!entry || entry.active === active) return
  entry.active = active
  if (!active) notify()
}

export async function evictIdleToFit(
  targetBytes = isolateMemoryBudgetBytes,
  exclude?: symbol,
): Promise<void> {
  if (totalBytes() > targetBytes && evictors.size > 0) {
    for (const evict of evictors.values()) {
      if (totalBytes() <= targetBytes) break
      try {
        evict(targetBytes)
      } catch {}
    }
  }
  const tried = new Set<symbol>()
  while (totalBytes() > targetBytes) {
    let oldestId: symbol | undefined
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [id, entry] of runtimes) {
      if (id === exclude || entry.active || evicting.has(id) || tried.has(id)) continue
      const at = entry.lastUsedAt()
      if (at < oldestAt) {
        oldestAt = at
        oldestId = id
      }
    }
    if (oldestId === undefined) break
    const victim = runtimes.get(oldestId)
    if (!victim || victim.active) break
    tried.add(oldestId)
    evicting.add(oldestId)
    try {
      await victim.evict()
    } catch {
      runtimes.delete(oldestId)
    } finally {
      evicting.delete(oldestId)
    }
  }
}

function waitForChange(ms: number, queue: Set<() => void>): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    let done = false
    const finish = (timedOut: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      queue.delete(onNotify)
      resolve(timedOut)
    }
    const onNotify = () => finish(false)
    const timer = setTimeout(() => finish(true), ms)
    queue.add(onNotify)
  })
}

export async function admit(options: AdmitOptions): Promise<Reservation> {
  const runtimeBytes = Math.max(runtimeFloorBytes, options.expectedRuntimeBytes ?? runtimeFloorBytes)
  const needed = reservationBytes(options.hasWorkspace, runtimeBytes)
  const budget = options.budgetBytes ?? isolateMemoryBudgetBytes
  const maxActive = options.maxActive ?? maxConcurrentActiveRuntimes
  const child = options.child === true
  const readOnly = options.readOnly === true

  const readCeiling =
    options.readCeilingBytes ??
    (options.budgetBytes === undefined
      ? isolateReadCeilingBytes
      : Math.min(
          isolateReadCeilingBytes,
          options.budgetBytes + (isolateReadCeilingBytes - isolateMemoryBudgetBytes),
        ))

  if (child) {
    const fitsChild = () => totalBytes() + needed <= readCeiling
    if (totalBytes() + needed > budget) {
      await evictIdleToFit(Math.max(0, Math.min(budget, readCeiling - needed)))
    }
    if (fitsChild()) return reserve(needed, true, false, runtimeBytes)
    const waitMs = options.waitMs ?? 0
    if (waitMs > 0 && waiters.size < maxDriveWaiters) {
      const deadline = Date.now() + waitMs
      for (let spins = 0; spins < 8; spins++) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const timedOut = await waitForChange(remaining, waiters)
        if (totalBytes() + needed > readCeiling) {
          await evictIdleToFit(Math.max(0, readCeiling - needed))
        }
        if (fitsChild()) return reserve(needed, true, false, runtimeBytes)
        if (timedOut) break
      }
    }
    throw new CapacityError()
  }

  if (readOnly) {
    const maxReadOnly = options.maxReadOnly ?? maxConcurrentReadOnlyRuntimes
    const readNeeded = runtimeBytes
    const fitsRead = () =>
      readOnlyCount() < maxReadOnly && rawWasmBytes() + readNeeded <= readCeiling
    if (totalBytes() > budget) {
      await evictIdleToFit(budget)
    }
    if (fitsRead()) return reserve(needed, false, true, runtimeBytes)
    if (rawWasmBytes() + readNeeded > readCeiling) {
      await evictIdleToFit(Math.max(0, readCeiling - readNeeded))
      if (fitsRead()) return reserve(needed, false, true, runtimeBytes)
    }
    const waitMs = options.waitMs ?? 3_000
    if (waitMs > 0 && readWaiters.size < maxReadWaiters) {
      const deadline = Date.now() + waitMs
      for (let spins = 0; spins < 32; spins++) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const timedOut = await waitForChange(remaining, readWaiters)
        if (rawWasmBytes() + readNeeded > readCeiling) {
          await evictIdleToFit(Math.max(0, readCeiling - readNeeded))
        }
        if (fitsRead()) return reserve(needed, false, true, runtimeBytes)
        if (timedOut) break
      }
    }
    throw new CapacityError()
  }

  const fits = () => activeCount() < maxActive && totalBytes() + needed <= budget
  if (fits()) return reserve(needed, false, false, runtimeBytes)

  if (totalBytes() + needed > budget) {
    await evictIdleToFit(Math.max(0, budget - needed))
    if (fits()) return reserve(needed, false, false, runtimeBytes)
  }

  const waitMs = options.waitMs ?? 0
  if (waitMs > 0 && waiters.size < maxDriveWaiters) {
    const deadline = Date.now() + waitMs
    for (let spins = 0; spins < 8; spins++) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const timedOut = await waitForChange(remaining, waiters)
      if (totalBytes() + needed > budget) {
        await evictIdleToFit(Math.max(0, budget - needed))
      }
      if (fits()) return reserve(needed, false, false, runtimeBytes)
      if (timedOut) break
    }
  }

  throw new CapacityError()
}
