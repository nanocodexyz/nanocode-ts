import resume from 'nanocode-ts/nanocode_resume.wasm'
import front from 'nanocode-ts/nanocode_wasm_front.wasm'
import gates from 'nanocode-ts/nanocode_wasm_gates.wasm'
import type * as App from '../App.ts'
import * as Slim from '../Slim.ts'

export * from '../App.ts'

export function create<E extends App.Env>(options: create.Options<E>): create.ReturnType<E> {
  return Slim.create<E>({
    ...options,
    module: options.module ?? front,
    readModule: options.readModule ?? gates,
    resumeModule: options.resumeModule ?? resume,
  })
}

export declare namespace create {
  type Limits = App.create.Limits
  type Options<E extends App.Env> = App.create.Options<E>
  type ReturnType<E extends App.Env> = Slim.create.ReturnType<E>
  type Session = App.create.Session
}
