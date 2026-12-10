export type Source =
  | WebAssembly.Module
  | Promise<WebAssembly.Module>
  | (() => Promise<WebAssembly.Module>)

const loads = new WeakMap<() => Promise<WebAssembly.Module>, Promise<WebAssembly.Module>>()

const resolved = new WeakMap<object, WebAssembly.Module>()

let compiles: boolean | undefined

export function canCompile(): boolean {
  if (compiles !== undefined) return compiles
  try {
    new (WebAssembly as unknown as { Module: new (bytes: Uint8Array) => unknown }).Module(
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    )
    compiles = true
  } catch {
    compiles = false
  }
  return compiles
}

export function peek(source: Source | undefined): WebAssembly.Module | undefined {
  if (!source) return undefined
  if (source instanceof WebAssembly.Module) return source
  return resolved.get(source)
}

export function resolve(source: Source): Promise<WebAssembly.Module> {
  if (source instanceof WebAssembly.Module) return Promise.resolve(source)
  if (typeof source === 'function') {
    let loading = loads.get(source)
    if (!loading) {
      loading = source().then((module) => {
        resolved.set(source, module)
        return module
      })
      loads.set(source, loading)
      loading.catch(() => loads.delete(source))
    }
    return loading
  }
  const hit = resolved.get(source)
  if (hit) return Promise.resolve(hit)
  return source.then((module) => {
    resolved.set(source, module)
    return module
  })
}
