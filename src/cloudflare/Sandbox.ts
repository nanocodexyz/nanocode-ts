import { WorkerEntrypoint } from 'cloudflare:workers'
import * as Bash from '../bash/Bash.ts'
import * as FileSystem from '../bash/FileSystem.ts'
import * as GitHub from '../bash/GitHub.ts'
import * as PythonSci from '../bash/PythonSci.ts'
import * as Sources from '../bash/Sources.ts'
import * as SqlFileSystem from '../bash/SqlFileSystem.ts'
import type * as Contracts from '../Contracts.ts'
import * as Egress from '../internal/Egress.ts'
import type * as App from './App.ts'
import * as RemoteSql from './internal/RemoteSql.ts'
import type * as Python from './Python.ts'

const defaultWorkspaceFileBytes = 32 * 1024 * 1024
const defaultWorkspaceMemoryBytes = 64 * 1024 * 1024
const defaultPythonCpuMs = 20_000
const maxCachedWorkspaces = 8

type ShellRun = Parameters<Contracts.WorkspaceHost['run']>[0]
type ShellRunResult = Awaited<ReturnType<Contracts.WorkspaceHost['run']>>
type WasmRun = Parameters<NonNullable<Contracts.WorkspaceHost['wasm']>>[0]
type WasmRunResult = Awaited<ReturnType<NonNullable<Contracts.WorkspaceHost['wasm']>>>

export type Call = {
  account: string
  cwd?: string | undefined
  env?: Record<string, string> | undefined
  epoch: number
  maxFileBytes?: number | undefined
  object: string
  scope: string
  valueLimit?: number | undefined
  workspaceEmpty?: boolean | undefined
}

export type Env = {
  SESSIONS: App.Env['SESSIONS']
}

export type Service = {
  invalidate(call: Pick<Call, 'object' | 'scope'>): Promise<void>
  read(call: Call, path: string): Promise<string | null>
  readBytes(call: Call, path: string): Promise<Uint8Array>
  remove(call: Call, path: string): Promise<void>
  run(call: Call, request: ShellRun): Promise<ShellRunResult>
  wasm(call: Call, request: WasmRun): Promise<WasmRunResult>
  write(call: Call, path: string, contents: string): Promise<void>
  writeBytes(call: Call, path: string, data: Uint8Array, append?: boolean): Promise<void>
}

type CachedEntry<E extends Env> = {
  epoch: number
  host: Contracts.WorkspaceHost
  ref: { env: E }
}

const directFetch = Egress.guard((input, init) => globalThis.fetch(input, init))

function abortable<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return pending
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function workspace(
  service: Service | (() => Service),
  call: Call,
  options?: { knownReads?: Map<string, string | null> | undefined },
): Pick<Bash.Bash, 'cwd' | 'workspace'> {
  const current = typeof service === 'function' ? service : () => service
  const cwd = call.cwd ?? '/workspace'
  const knownReads = options?.knownReads
  const host: Contracts.WorkspaceHost = {
    instructions: Bash.instructions,
    read: (path) => {
      if (knownReads && knownReads.size > 0) {
        const resolved = FileSystem.resolvePath(cwd, path)
        if (knownReads.has(resolved)) return Promise.resolve(knownReads.get(resolved) ?? null)
      }
      return current().read(call, path)
    },
    readBytes: (path) => current().readBytes(call, path),
    remove: (path) => {
      knownReads?.clear()
      return current().remove(call, path)
    },
    run: (request, signal) => {
      knownReads?.clear()
      return abortable(current().run(call, request), signal)
    },
    wasm: (request, signal) => {
      knownReads?.clear()
      return abortable(current().wasm(call, request), signal)
    },
    write: (path, contents) => {
      knownReads?.clear()
      return current().write(call, path, contents)
    },
    writeBytes: (path, data, append) => {
      knownReads?.clear()
      return current().writeBytes(call, path, data, append)
    },
  }
  return {
    cwd,
    workspace: () => host,
  }
}

export function create<E extends Env = Env>(options: create.Options<E>): create.ReturnType<E> {
  const idleCache = new Map<string, CachedEntry<E>>()

  async function withHost<T>(
    env: E,
    call: Call,
    fn: (host: Contracts.WorkspaceHost) => Promise<T>,
  ): Promise<T> {
    const key = `${call.object}:${call.scope}`
    let entry = idleCache.get(key)
    if (entry) {
      idleCache.delete(key)
      if (entry.epoch !== call.epoch) entry = undefined
    }
    if (entry) {
      entry.ref.env = env
    } else {
      const ref = { env }
      const sql = RemoteSql.create(
        () =>
          ref.env.SESSIONS.get(
            ref.env.SESSIONS.idFromString(call.object),
          ) as unknown as RemoteSql.Stub,
        {
          epoch: call.epoch,
          valueLimit: call.valueLimit ?? 1_800_000,
        },
      )
      const cellFetch: typeof fetch = (input, init) =>
        (options.fetch ? options.fetch(call.account, ref.env) : directFetch)(input, init)
      const maxFileBytes = call.maxFileBytes ?? options.maxFileBytes ?? defaultWorkspaceFileBytes
      const sources = Sources.create({
        archive:
          options.github?.archive === false
            ? undefined
            : (options.github?.archive ??
              ((owner, repo, refName) => GitHub.codeload({ owner, ref: refName, repo }))),
        fetch: cellFetch,
        maxBytes: 32 * 1024 * 1024,
        maxFileBytes,
        token: options.github?.token,
      })
      const fs = SqlFileSystem.create(sql, {
        cache: true,
        ...(call.workspaceEmpty ? { empty: true } : {}),
        maxFileBytes,
        scope: call.scope,
        sources,
      })
      const hasPythonService = Boolean(options.python?.(env))
      const python = hasPythonService
        ? {
            cpuMs: options.pythonCpuMs ?? defaultPythonCpuMs,
            module: false as const,
            sci: {
              ...PythonSci.rpc({
                run: (request, spawn) => {
                  const service = options.python?.(ref.env)
                  if (!service) throw new Error('PYTHON binding is not configured')
                  return service.run(request, spawn)
                },
              }),
              mode: 'all' as const,
            },
          }
        : options.pythonModule
          ? {
              cpuMs: options.pythonCpuMs ?? defaultPythonCpuMs,
              module: options.pythonModule,
            }
          : options.pythonUnavailable
            ? { unavailable: options.pythonUnavailable }
            : undefined
      const bash = await Bash.create({
        cwd: call.cwd ?? options.cwd ?? '/workspace',
        ...(call.env ? { env: call.env } : {}),
        fetch: cellFetch,
        fs,
        github: { archive: false, ...options.github },
        limits: { maxMemoryBytes: defaultWorkspaceMemoryBytes, ...options.limits },
        ...(options.psh ? { psh: options.psh } : {}),
        ...(python ? { python } : {}),
        ...(options.interpreter ? { wasm: { interpreter: options.interpreter } } : {}),
      })
      entry = { epoch: call.epoch, host: bash.workspace(), ref }
    }
    let failed = false
    try {
      return await fn(entry.host)
    } catch (error) {
      failed = true
      throw error
    } finally {
      if (!failed && !idleCache.has(key)) {
        while (idleCache.size >= maxCachedWorkspaces) {
          const oldest = idleCache.keys().next().value
          if (oldest === undefined) break
          idleCache.delete(oldest)
        }
        idleCache.set(key, entry)
      }
    }
  }

  class SandboxRunner extends WorkerEntrypoint<E> implements Service {
    async invalidate(call: Pick<Call, 'object' | 'scope'>): Promise<void> {
      idleCache.delete(`${call.object}:${call.scope}`)
    }

    read(call: Call, path: string): Promise<string | null> {
      return withHost(this.env, call, (host) => host.read(path))
    }

    readBytes(call: Call, path: string): Promise<Uint8Array> {
      return withHost(this.env, call, (host) => {
        if (!host.readBytes) throw new Error('sandbox has no readBytes support')
        return host.readBytes(path)
      })
    }

    remove(call: Call, path: string): Promise<void> {
      return withHost(this.env, call, (host) => host.remove(path))
    }

    run(call: Call, request: ShellRun): Promise<ShellRunResult> {
      return withHost(this.env, call, (host) => host.run(request, new AbortController().signal))
    }

    wasm(call: Call, request: WasmRun): Promise<WasmRunResult> {
      return withHost(this.env, call, (host) => {
        if (!host.wasm) throw new Error('sandbox has no wasm interpreter configured')
        return host.wasm(request, new AbortController().signal)
      })
    }

    write(call: Call, path: string, contents: string): Promise<void> {
      return withHost(this.env, call, (host) => host.write(path, contents))
    }

    writeBytes(call: Call, path: string, data: Uint8Array, append?: boolean): Promise<void> {
      return withHost(this.env, call, (host) => {
        if (!host.writeBytes) throw new Error('sandbox has no writeBytes support')
        return host.writeBytes(path, data, append ?? false)
      })
    }
  }

  const handler: ExportedHandler<E> = {
    fetch: () => new Response('sandbox'),
  }

  return { default: handler, SandboxRunner }
}

export declare namespace create {
  type Options<E extends Env = Env> = {
    cwd?: string | undefined
    fetch?: ((account: string, env: E) => typeof fetch) | undefined
    github?: GitHub.Options | undefined
    interpreter?:
      | WebAssembly.Module
      | Promise<WebAssembly.Module>
      | (() => Promise<WebAssembly.Module>)
      | undefined
    limits?: Partial<Bash.Limits> | undefined
    maxFileBytes?: number | undefined
    psh?:
      | WebAssembly.Module
      | Promise<WebAssembly.Module>
      | (() => Promise<WebAssembly.Module>)
      | undefined
    python?: ((env: E) => Python.Service | undefined) | undefined
    pythonCpuMs?: number | undefined
    pythonModule?:
      | WebAssembly.Module
      | Promise<WebAssembly.Module>
      | (() => Promise<WebAssembly.Module>)
      | undefined
    pythonUnavailable?: string | undefined
  }

  type ReturnType<E extends Env = Env> = {
    default: ExportedHandler<E>
    SandboxRunner: new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E> & Service
  }
}
