import { WorkerEntrypoint } from 'cloudflare:workers'
import * as Bash from '../bash/Bash.ts'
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

type CachedEntry = {
  epoch: number
  host: Contracts.WorkspaceHost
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

export function workspace(service: Service, call: Call): Pick<Bash.Bash, 'cwd' | 'workspace'> {
  const cwd = call.cwd ?? '/workspace'
  const host: Contracts.WorkspaceHost = {
    instructions: Bash.instructions,
    read: (path) => service.read(call, path),
    readBytes: (path) => service.readBytes(call, path),
    remove: (path) => service.remove(call, path),
    run: (request, signal) => abortable(service.run(call, request), signal),
    wasm: (request, signal) => abortable(service.wasm(call, request), signal),
    write: (path, contents) => service.write(call, path, contents),
    writeBytes: (path, data, append) => service.writeBytes(call, path, data, append),
  }
  return {
    cwd,
    workspace: () => host,
  }
}

export function create<E extends Env = Env>(options: create.Options<E>): create.ReturnType<E> {
  const cache = new Map<string, CachedEntry>()

  async function hostFor(env: E, call: Call): Promise<Contracts.WorkspaceHost> {
    const key = `${call.object}:${call.scope}`
    const existing = cache.get(key)
    if (existing && existing.epoch === call.epoch) {
      cache.delete(key)
      cache.set(key, existing)
      return existing.host
    }
    if (existing) cache.delete(key)
    const stub = env.SESSIONS.get(
      env.SESSIONS.idFromString(call.object),
    ) as unknown as RemoteSql.Stub
    const sql = RemoteSql.create(stub, {
      epoch: call.epoch,
      valueLimit: call.valueLimit ?? 1_800_000,
    })
    const cellFetch = options.fetch ? options.fetch(call.account, env) : directFetch
    const maxFileBytes = call.maxFileBytes ?? options.maxFileBytes ?? defaultWorkspaceFileBytes
    const sources = Sources.create({
      archive:
        options.github?.archive === false
          ? undefined
          : (options.github?.archive ??
            ((owner, repo, ref) => GitHub.codeload({ owner, ref, repo }))),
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
    const pythonService = options.python?.(env)
    const python = pythonService
      ? {
          cpuMs: options.pythonCpuMs ?? defaultPythonCpuMs,
          module: false as const,
          sci: { ...PythonSci.rpc(pythonService), mode: 'all' as const },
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
    const host = bash.workspace()
    while (cache.size >= maxCachedWorkspaces) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
    cache.set(key, { epoch: call.epoch, host })
    return host
  }

  class SandboxRunner extends WorkerEntrypoint<E> implements Service {
    async invalidate(call: Pick<Call, 'object' | 'scope'>): Promise<void> {
      cache.delete(`${call.object}:${call.scope}`)
    }

    async read(call: Call, path: string): Promise<string | null> {
      return (await hostFor(this.env, call)).read(path)
    }

    async readBytes(call: Call, path: string): Promise<Uint8Array> {
      const host = await hostFor(this.env, call)
      if (!host.readBytes) throw new Error('sandbox has no readBytes support')
      return host.readBytes(path)
    }

    async remove(call: Call, path: string): Promise<void> {
      return (await hostFor(this.env, call)).remove(path)
    }

    async run(call: Call, request: ShellRun): Promise<ShellRunResult> {
      const host = await hostFor(this.env, call)
      return host.run(request, new AbortController().signal)
    }

    async wasm(call: Call, request: WasmRun): Promise<WasmRunResult> {
      const host = await hostFor(this.env, call)
      if (!host.wasm) throw new Error('sandbox has no wasm interpreter configured')
      return host.wasm(request, new AbortController().signal)
    }

    async write(call: Call, path: string, contents: string): Promise<void> {
      return (await hostFor(this.env, call)).write(path, contents)
    }

    async writeBytes(call: Call, path: string, data: Uint8Array, append?: boolean): Promise<void> {
      const host = await hostFor(this.env, call)
      if (!host.writeBytes) throw new Error('sandbox has no writeBytes support')
      return host.writeBytes(path, data, append ?? false)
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
