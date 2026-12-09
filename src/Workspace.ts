import type * as Contracts from './Contracts.ts'

export type Acquired = {
  workspace: Contracts.WorkspaceHost
  release?(): void | Promise<void>
}

export type LazyOptions = {
  initial: Contracts.WorkspaceHost
  acquire(signal: AbortSignal): Promise<Acquired>
  escalates?(request: Contracts.ShellRun): boolean
}

export type Status = 'initial' | 'acquiring' | 'acquired' | 'closed'

export type Lazy = {
  readonly workspace: Contracts.WorkspaceHost
  readonly status: Status
  escalate(signal?: AbortSignal): Promise<void>
  close(): Promise<void>
}

type State =
  | { kind: 'initial' }
  | { kind: 'acquiring'; pending: Promise<Acquired> }
  | { kind: 'acquired'; acquired: Acquired }
  | { kind: 'closed'; done: Promise<void> }

const optional = ['readBytes', 'writeBytes', 'wasm'] as const

export function lazy(options: LazyOptions): Lazy {
  const { initial } = options
  const escalates = options.escalates ?? (() => true)
  const lifetime = new AbortController()
  const inflight = new Set<Promise<unknown>>()
  let state: State = { kind: 'initial' }

  const open = () => {
    if (state.kind === 'closed') throw new Error('the lazy workspace is closed')
  }

  const acquire = async () => {
    await Promise.allSettled(inflight)
    lifetime.signal.throwIfAborted()
    const acquired = await options.acquire(lifetime.signal)
    const missing = optional.filter((name) => initial[name] && !acquired.workspace[name])
    if (missing.length === 0 && !lifetime.signal.aborted) return acquired
    await acquired.release?.()
    lifetime.signal.throwIfAborted()
    throw new Error('the acquired workspace lacks ' + missing.join(', '))
  }

  const escalated = (): Promise<Acquired> => {
    open()
    if (state.kind === 'acquired') return Promise.resolve(state.acquired)
    if (state.kind === 'acquiring') return state.pending
    const pending = acquire()
    const next: State = { kind: 'acquiring', pending }
    state = next
    pending.then(
      (acquired) => {
        if (state === next) state = { kind: 'acquired', acquired }
      },
      () => {
        if (state === next) state = { kind: 'initial' }
      },
    )
    return pending
  }

  const use = async <T>(
    operation: (workspace: Contracts.WorkspaceHost) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    open()
    if (state.kind === 'acquiring')
      await wait(
        state.pending.catch(() => undefined),
        signal,
      )
    open()
    signal?.throwIfAborted()
    const workspace = state.kind === 'acquired' ? state.acquired.workspace : initial
    const pending = (async () => operation(workspace))()
    inflight.add(pending)
    try {
      return await pending
    } finally {
      inflight.delete(pending)
    }
  }

  const workspace: Contracts.WorkspaceHost = {
    ...(initial.instructions === undefined ? {} : { instructions: initial.instructions }),
    read: (path) => use((host) => host.read(path)),
    write: (path, contents) => use((host) => host.write(path, contents)),
    remove: (path) => use((host) => host.remove(path)),
    async run(request, signal) {
      open()
      if (state.kind !== 'acquired' && escalates(request)) await wait(escalated(), signal)
      return use((host) => host.run(request, signal), signal)
    },
  }
  if (initial.readBytes) workspace.readBytes = (path) => use((host) => host.readBytes!(path))
  if (initial.writeBytes)
    workspace.writeBytes = (path, data, append) =>
      use((host) => host.writeBytes!(path, data, append))
  if (initial.wasm)
    workspace.wasm = (request, signal) => use((host) => host.wasm!(request, signal), signal)

  return {
    workspace,
    get status() {
      return state.kind
    },
    async escalate(signal) {
      await wait(escalated(), signal)
    },
    close() {
      if (state.kind === 'closed') return state.done
      const previous = state
      lifetime.abort(new Error('the lazy workspace is closed'))
      const done = (async () => {
        let acquired: Acquired | undefined
        const errors: unknown[] = []
        if (previous.kind === 'acquired') acquired = previous.acquired
        if (previous.kind === 'acquiring') {
          try {
            acquired = await previous.pending
          } catch (error) {
            if (error !== lifetime.signal.reason) errors.push(error)
          }
        }
        await Promise.allSettled(inflight)
        try {
          await acquired?.release?.()
        } catch (error) {
          errors.push(error)
        }
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1) throw new AggregateError(errors, 'closing the lazy workspace failed')
      })()
      state = { kind: 'closed', done }
      return done
    },
  }
}

function wait<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return pending
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
