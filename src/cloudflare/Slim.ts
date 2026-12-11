import { WorkerEntrypoint } from 'cloudflare:workers'
import * as App from './App.ts'
import type * as Objects from './Objects.ts'
import * as AppRunner from './internal/AppRunner.ts'
import * as IsolateMemory from './internal/IsolateMemory.ts'

export * from './App.ts'
export * as Forward from './Forward.ts'
export * as Gateway from './Gateway.ts'
export * as Limit from './Limit.ts'
export * as Listings from './Listings.ts'
export * as Objects from './Objects.ts'
export * as Plans from './Plans.ts'
export * as Pool from './Pool.ts'
export * as Relay from './Relay.ts'
export * as Sql from './Sql.ts'
export { HandRelay } from './Relay.ts'
export { McpListings } from './Listings.ts'
export { PlanVault, RelayContainer } from './Plans.ts'
export { PublicLimit } from './Limit.ts'
export { SessionPool } from './Pool.ts'

export function create<E extends App.Env>(options: create.Options<E>): create.ReturnType<E> {
  let runner!: AppRunner.create.ReturnType<E>
  const composed = App.compose(
    options,
    (inner) => (runner = AppRunner.create<E>({ ...inner, app: options })),
  )

  class SessionRunner extends WorkerEntrypoint<E> implements Objects.Runner {
    cancel(call: Objects.Call, requestId: string): Promise<Response> {
      return runner.handleCancel(requestId, this.env, params(this.env, call))
    }

    async resume(call: Objects.Call): Promise<'busy' | 'done'> {
      let state: 'busy' | 'done' = 'done'
      try {
        state = await runner.resumeSession(
          this.env,
          params(this.env, call),
          {},
          { maxDurationMs: options.recoverSliceMs ?? 20_000 },
        )
      } catch (error) {
        if (error instanceof IsolateMemory.CapacityError) {
          state = 'busy'
          return state
        }
        throw error
      } finally {
        if (state !== 'busy') await runner.evict(call.account, call.name)
      }
      return state
    }

    turn(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleTurn(request, this.env, undefined, params(this.env, call))
    }

    warm(call: Objects.Call, request: Request): Promise<Response> {
      return runner.handleWarm(request, this.env, params(this.env, call))
    }
  }

  return { ...composed, SessionRunner }
}

function params(env: App.Env, call: Objects.Call): AppRunner.SessionParams {
  const stub = env.SESSIONS.get(
    env.SESSIONS.idFromString(call.object),
    {},
  ) as unknown as AppRunner.AgentSessionStub
  return {
    account: call.account,
    descriptor: call.descriptor,
    name: call.name,
    scope: call.scope,
    stub,
  }
}

export declare namespace create {
  type Limits = App.create.Limits
  type Options<E extends App.Env> = Omit<App.create.Options<E>, 'module'> & {
    module: NonNullable<App.create.Options<E>['module']>
  }
  type ReturnType<E extends App.Env> = App.create.ReturnType<E> & {
    SessionRunner: new (ctx: ExecutionContext, env: E) => WorkerEntrypoint<E> & Objects.Runner
  }
  type Session = App.create.Session
}
