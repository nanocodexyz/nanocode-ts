import interpreter from 'nanocode-ts/interpreter.wasm'
import wasm from 'nanocode-ts/nanocode_wasm.wasm'
import type * as App from '../App.ts'
import * as Slim from '../Slim.ts'

export * from '../App.ts'

export function create<E extends App.Env>(options: create.Options<E>): create.ReturnType<E> {
  const workspace =
    options.workspace === false
      ? false
      : {
          ...options.workspace,
          ...(options.workspace?.interpreter === undefined ? { interpreter } : {}),
        }
  return Slim.create<E>({
    ...options,
    module: options.module ?? wasm,
    workspace,
  })
}

export declare namespace create {
  type Limits = App.create.Limits
  type Options<E extends App.Env> = App.create.Options<E>
  type ReturnType<E extends App.Env> = Slim.create.ReturnType<E>
  type Session = App.create.Session
}
