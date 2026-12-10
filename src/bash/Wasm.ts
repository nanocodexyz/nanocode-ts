import type * as WasmModule from '../internal/WasmModule.ts'

export type Options = {
  force?: boolean
  fuel?: number
  interpreter?: WasmModule.Source
  memoryBytes?: number
  rootDepth?: number
}
