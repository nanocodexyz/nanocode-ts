import type * as App from '../../cloudflare/App.ts'
import * as Egress from '../../internal/Egress.ts'
import { forward } from '../Account.ts'
import * as Mcp from '../Mcp.ts'
import type { Wallet } from './Wallets.ts'

const direct = Egress.guard((input, init) => globalThis.fetch(input, init))
const gitUploadPack = /^https:\/\/github\.com\/[^/]+\/[^/]+\.git\/git-upload-pack$/

export type Env = App.Env & {
  ASSETS?: Fetcher
  KEY_SECRET?: string
  TEMPO_RPC?: string
  WALLETS: DurableObjectNamespace<Wallet>
}

export function wallet(env: Env, options: wallet.Options) {
  return env.WALLETS.get(env.WALLETS.idFromName(options.account.toLowerCase()))
}

export declare namespace wallet {
  type Options = {
    account: string
  }
}

export function paying(env: Env, options: paying.Options): typeof fetch {
  return Egress.mark(async (input, init) => {
    const request = new Request(input, init)
    if (
      !Mcp.server(request.url) &&
      (request.method === 'GET' || request.method === 'HEAD' || gitUploadPack.test(request.url))
    ) {
      const headers = new Headers(request.headers)
      if (!headers.has('user-agent')) headers.set('user-agent', 'nanocode-ts')
      const body =
        request.method === 'GET' || request.method === 'HEAD'
          ? undefined
          : await request.arrayBuffer()
      const response = await direct(request.url, {
        ...(body === undefined ? {} : { body }),
        headers,
        method: request.method,
        signal: request.signal,
      })
      if (response.status !== 402) return response
      await response.body?.cancel().catch(() => undefined)
      return forward((req) => wallet(env, options).fetch(req), {
        init: {
          ...(body === undefined ? {} : { body }),
          headers,
          method: request.method,
          signal: request.signal,
        },
        input: request.url,
      })
    }
    return forward((req) => wallet(env, options).fetch(req), { init, input: request })
  })
}

export declare namespace paying {
  type Options = {
    account: string
  }
}
