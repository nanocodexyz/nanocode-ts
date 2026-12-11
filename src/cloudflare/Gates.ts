import gates from 'nanocode-ts/nanocode_wasm_gates.wasm'
import type * as App from './App.ts'
import * as Slim from './Slim.ts'

export * from './Slim.ts'

export function create<E extends App.Env>(options: create.Options<E>): create.ReturnType<E> {
  return Slim.create<E>({
    ...options,
    module: options.module ?? gates,
    subagents: false,
    workspace: false,
  })
}

export declare namespace create {
  type Limits = App.create.Limits
  type Options<E extends App.Env> = Omit<
    App.create.Options<E>,
    'harnesses' | 'mcp' | 'remoteSubagents' | 'subagents' | 'workspace'
  >
  type ReturnType<E extends App.Env> = Slim.create.ReturnType<E>
  type Session = App.create.Session
}
