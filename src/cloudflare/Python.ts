import { WorkerEntrypoint } from 'cloudflare:workers'
import type * as PythonTypes from '../bash/Python.ts'
import * as PythonSci from '../bash/PythonSci.ts'

export type Env = {
  ASSETS?: Fetcher
}

export type Service = PythonSci.Service

const defaultAssetPath = '/nanocode-ts/python.data'

function assetLoader(
  options: create.Options<Env>,
): (env: Env) => () => Promise<Uint8Array | ArrayBuffer> {
  const path = options.assetPath ?? defaultAssetPath
  let cached: Uint8Array | ArrayBuffer | undefined
  return (env) => async () => {
    if (cached !== undefined) return cached
    if (options.data) {
      const loaded = await options.data(env)
      cached = loaded
      return loaded
    }
    if (!env.ASSETS) throw new Error('ASSETS binding is required for python.data')
    const response = await env.ASSETS.fetch(new Request('https://assets.invalid' + path))
    if (!response.ok) throw new Error(`ASSETS answered ${response.status} for ${path}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    cached = bytes
    return bytes
  }
}

export function create<E extends Env = Env>(options: create.Options<E>): create.ReturnType<E> {
  const loadData = assetLoader(options as create.Options<Env>)

  class PythonRunner extends WorkerEntrypoint<E> implements Service {
    run(request: PythonTypes.SciRequest, spawn?: PythonTypes.Spawn) {
      return PythonSci.run(request, {
        data: loadData(this.env),
        ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
        ...(options.maxMemoryBytes !== undefined ? { maxMemoryBytes: options.maxMemoryBytes } : {}),
        ...(options.maxRetainBytes !== undefined ? { maxRetainBytes: options.maxRetainBytes } : {}),
        module: options.module,
        ...(spawn ? { spawn } : {}),
      })
    }
  }

  const handler: ExportedHandler<E> = {
    fetch(request, env) {
      return PythonSci.serve(request, {
        data: loadData(env),
        ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
        ...(options.maxMemoryBytes !== undefined ? { maxMemoryBytes: options.maxMemoryBytes } : {}),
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
