import { WorkerEntrypoint } from 'cloudflare:workers'
import * as RustPython from '../bash/internal/commands/rustpython.ts'
import type * as PythonTypes from '../bash/Python.ts'
import * as PythonSci from '../bash/PythonSci.ts'
import * as IsolateMemory from './internal/IsolateMemory.ts'

export type Env = {
  ASSETS?: Fetcher
}

export type Service = PythonSci.Service

const defaultAssetPath = '/nanocode-ts/python.data'
const defaultMaxMemoryBytes = 48 * 1024 * 1024

function assetLoader(
  options: create.Options<Env>,
): (env: Env) => () => Promise<Uint8Array | ArrayBuffer | RustPython.PreparedImage> {
  const path = options.assetPath ?? defaultAssetPath
  let pending: Promise<Uint8Array | ArrayBuffer | RustPython.PreparedImage> | undefined
  let currentAssets: Fetcher | undefined
  const fetchRange = async (start: number, endInclusive: number): Promise<Uint8Array> => {
    const assets = currentAssets
    if (!assets) throw new Error('ASSETS binding is required for python.data')
    const response = await assets.fetch(
      new Request('https://assets.invalid' + path, {
        headers: { range: 'bytes=' + start + '-' + endInclusive },
      }),
    )
    if (!response.ok && response.status !== 206)
      throw new Error('ASSETS answered ' + response.status + ' for ' + path)
    return new Uint8Array(await response.arrayBuffer())
  }
  return (env) => {
    if (env.ASSETS) currentAssets = env.ASSETS
    return async () => {
      if (env.ASSETS) currentAssets = env.ASSETS
      if (pending !== undefined) return pending
      const load = (async () => {
        if (options.data) return options.data(env)
        if (!env.ASSETS) throw new Error('ASSETS binding is required for python.data')
        if (RustPython.suspends) return RustPython.prepareRangeImage(fetchRange)
        const response = await env.ASSETS.fetch(new Request('https://assets.invalid' + path))
        if (!response.ok) throw new Error('ASSETS answered ' + response.status + ' for ' + path)
        return new Uint8Array(await response.arrayBuffer())
      })()
      pending = load
      try {
        return await load
      } finally {
        if (pending === load) pending = undefined
      }
    }
  }
}

export function create<E extends Env = Env>(options: create.Options<E>): create.ReturnType<E> {
  const loadData = assetLoader(options as create.Options<Env>)
  const activeControllers = new Map<string, AbortController>()
  const maxMemoryBytes = options.maxMemoryBytes ?? defaultMaxMemoryBytes

  IsolateMemory.registerOverhead('python', () => RustPython.retainedBytes())

  class PythonRunner extends WorkerEntrypoint<E> implements Service {
    async cancel(runId: string): Promise<void> {
      const controller = activeControllers.get(runId)
      if (!controller) return
      activeControllers.delete(runId)
      if (!controller.signal.aborted) controller.abort(new Error('python run cancelled'))
    }

    run(request: PythonTypes.SciRequest, spawn?: PythonTypes.Spawn, vfs?: PythonTypes.Vfs) {
      const controller = request.runId ? new AbortController() : undefined
      if (request.runId && controller) activeControllers.set(request.runId, controller)
      return PythonSci.run(
        request,
        {
          data: loadData(this.env),
          ...(options.maxConcurrency !== undefined
            ? { maxConcurrency: options.maxConcurrency }
            : {}),
          maxMemoryBytes,
          ...(options.maxRetainBytes !== undefined
            ? { maxRetainBytes: options.maxRetainBytes }
            : {}),
          module: options.module,
          ...(spawn ? { spawn } : {}),
          ...(vfs ? { vfs } : {}),
        },
        controller?.signal,
      ).finally(() => {
        if (request.runId && activeControllers.get(request.runId) === controller)
          activeControllers.delete(request.runId)
      })
    }
  }

  const handler: ExportedHandler<E> = {
    fetch(request, env) {
      return PythonSci.serve(request, {
        data: loadData(env),
        ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
        maxMemoryBytes,
        ...(options.maxRetainBytes !== undefined ? { maxRetainBytes: options.maxRetainBytes } : {}),
        module: options.module,
      })
    },
  }

  return { default: handler, PythonRunner }
}

export declare namespace create {
  type Options<E extends Env = Env> = {
    assetPath?: string | undefined
    data?: ((env: E) => Uint8Array | ArrayBuffer | Promise<Uint8Array | ArrayBuffer>) | undefined
    maxConcurrency?: number | undefined
    maxMemoryBytes?: number | undefined
    maxRetainBytes?: number | undefined
    module: WebAssembly.Module | Promise<WebAssembly.Module> | (() => Promise<WebAssembly.Module>)
  }

  type ReturnType<E extends Env = Env> = {
    default: ExportedHandler<E>
    PythonRunner: new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E> & Service
  }
}
