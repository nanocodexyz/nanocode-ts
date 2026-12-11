import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'

const key = Symbol.for('nanocode-ts//vercel//module')

const boardKey = Symbol.for('nanocode-ts//vercel//board')

const gatesKey = Symbol.for('nanocode-ts//vercel//gates')

const resumeKey = Symbol.for('nanocode-ts//vercel//resume')

const pshKey = Symbol.for('nanocode-ts//vercel//psh')

let resumeAvailable: boolean | undefined

export function load(): Promise<WebAssembly.Module> {
  return shared(key, '../nanocode_wasm.wasm')
}

export function board(): Promise<WebAssembly.Module> {
  return shared(boardKey, '../nanocode_board.wasm')
}

export function gates(): Promise<WebAssembly.Module> {
  return shared(gatesKey, '../nanocode_wasm_gates.wasm')
}

export function resume(): Promise<WebAssembly.Module> {
  return shared(resumeKey, '../nanocode_resume.wasm')
}

export function hasResume(): boolean {
  resumeAvailable ??= existsSync(new URL('../nanocode_resume.wasm', import.meta.url))
  return resumeAvailable
}

export function psh(): Promise<WebAssembly.Module> {
  return shared(pshKey, '../psh.wasm')
}

function shared(slot: symbol, file: string): Promise<WebAssembly.Module> {
  const scope = globalThis as { [slot: symbol]: Promise<WebAssembly.Module> | undefined }

  scope[slot] ??= fs
    .readFile(new URL(file, import.meta.url))
    .then((bytes) => WebAssembly.compile(bytes))
    .catch((error) => {
      scope[slot] = undefined
      throw error
    })

  return scope[slot]
}
