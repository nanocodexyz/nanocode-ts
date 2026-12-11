import type * as Contracts from '../Contracts.ts'
import * as InstructionsCache from '../internal/InstructionsCache.ts'
import * as WasmModule from '../internal/WasmModule.ts'
import type * as Cc from './Cc.ts'
import type * as Command from './Command.ts'
import * as FileSystem from './FileSystem.ts'
import type * as GitHub from './GitHub.ts'
import * as MemoryFileSystem from './MemoryFileSystem.ts'
import type * as Python from './Python.ts'
import type * as Sqlite from './Sqlite.ts'
import type * as VirtualNet from './VirtualNet.ts'
import type * as Wasm from './Wasm.ts'
import { decode, display, encode, mkdirs, parentOf, useCodec, type Codec } from './internal/Fs.ts'
import * as Psh from './internal/Psh.ts'
import * as Shell from './internal/Shell.ts'

export type { Limits } from './internal/Shell.ts'
export type { Codec } from './internal/Fs.ts'

export type Bash = {
  readonly commands: Map<string, Command.Handler>
  readonly cwd: string
  readonly env: Record<string, string>
  exec(script: string, options?: ExecOptions): Promise<Result>
  readonly fs: FileSystem.FileSystem
  readonly limits: Shell.Limits
  readFile(path: string): Promise<string>
  workspace(): Contracts.WorkspaceHost
  writeFile(path: string, content: FileSystem.FileInput): Promise<void>
}

export type Category =
  | 'none'
  | 'search_admission'
  | 'resource_limit'
  | 'timeout'
  | 'cancelled'
  | 'syntax'
  | 'command_not_found'
  | 'command_exit'
  | 'input_validation'
  | 'exception'

export type Event =
  | {
      command: string
      call: number
      phase: 'started'
    }
  | {
      call: number
      category: Category
      command: string
      durationMs: number
      exitCode: number | null
      outputTruncated: boolean
      phase: 'finished'
      status: 'success' | 'error'
    }

export type Machine = {
  commands: readonly string[]
}

export type ExecOptions = {
  cwd?: string
  env?: Record<string, string>
  signal?: AbortSignal
  stdin?: string
  timeoutMs?: number
}

export type Result = {
  exitCode: number
  stderr: string
  stdout: string
  truncated: boolean
}

type EngineKept = {
  entries: [string, string][]
  held: Psh.Kept
  token: object
}

type EngineOutcome = {
  category: Category
  exitCode: number
  stderr: string
  stdout: string
  truncated: boolean
}

type EngineRequest = {
  controller: AbortController
  directory: string
  execOptions: ExecOptions
  script: string
  timeoutMs: number
}

const idle = new FinalizationRegistry<Psh.Kept>(Psh.drop)

const workspaceTimeoutMs = 600_000

export const defaultLimits: Shell.Limits = {
  maxCommands: 1_000_000,
  maxLoopIterations: 1_000_000,
  maxCallDepth: 1000,
  maxOutputLength: 1_000_000,
  maxBufferLength: 16_000_000,
  maxMemoryBytes: 1 << 30,
  maxFileOperations: 1_000_000,
  timeoutMs: 30_000,
}

function lazyGroup(
  names: readonly string[],
  load: () => Promise<Record<string, Command.Handler>>,
): Record<string, Command.Handler> {
  let pending: Promise<Record<string, Command.Handler>> | undefined
  const resolve = () => {
    if (!pending) {
      pending = load().catch((error: unknown) => {
        pending = undefined
        throw error
      })
    }
    return pending
  }
  const out: Record<string, Command.Handler> = {}
  for (const name of names) out[name] = async (context) => (await resolve())[name]!(context)
  return out
}

function lazyHandler(load: () => Promise<Command.Handler>): Command.Handler {
  let pending: Promise<Command.Handler> | undefined
  return async (context) => {
    if (!pending) {
      pending = load().catch((error: unknown) => {
        pending = undefined
        throw error
      })
    }
    return (await pending)(context)
  }
}

const fileCommandNames = [
  'basename',
  'cat',
  'chgrp',
  'chmod',
  'chown',
  'cp',
  'dirname',
  'du',
  'find',
  'ls',
  'mkdir',
  'mktemp',
  'mv',
  'readlink',
  'realpath',
  'rm',
  'rmdir',
  'stat',
  'tee',
  'touch',
] as const

const textCommandNames = [
  'base64',
  'cksum',
  'clear',
  'column',
  'comm',
  'cut',
  'date',
  'echo',
  'egrep',
  'expr',
  'fgrep',
  'fold',
  'grep',
  'head',
  'hostname',
  'nl',
  'nproc',
  'paste',
  'printf',
  'rev',
  'seq',
  'sha1sum',
  'sha256sum',
  'sha512sum',
  'sleep',
  'sort',
  'tac',
  'tail',
  'tr',
  'uname',
  'uniq',
  'wc',
  'whoami',
  'xargs',
] as const

const extraCommandNames = [
  'bc',
  'cmp',
  'csplit',
  'env',
  'envsubst',
  'expand',
  'file',
  'fmt',
  'gunzip',
  'gzip',
  'hexdump',
  'iconv',
  'id',
  'install',
  'join',
  'kill',
  'ln',
  'make',
  'md5sum',
  'numfmt',
  'od',
  'rg',
  'shuf',
  'split',
  'strings',
  'tar',
  'time',
  'timeout',
  'tree',
  'truncate',
  'unexpand',
  'which',
  'xxd',
  'yes',
  'yq',
  'zcat',
] as const

const systemCommandNames = [
  'base32',
  'dd',
  'df',
  'factor',
  'free',
  'less',
  'more',
  'nohup',
  'printenv',
  'ps',
  'runuser',
  'sponge',
  'uuidgen',
] as const

const gitCommandNames = ['gh', 'git'] as const

const wasmCommandNames = ['wasm', 'wasmtime'] as const

const pythonCommandNames = ['pip', 'pip3', 'pytest', 'python', 'python3', 'uv', 'uvx'] as const

const sqliteCommandNames = ['sqlite3'] as const

const ccCommandNames = [
  'ar',
  'c++',
  'c++filt',
  'cc',
  'clang',
  'clang++',
  'g++',
  'gcc',
  'nm',
  'objcopy',
  'objdump',
  'ranlib',
  'size',
  'strip',
  'wasm-ld',
] as const

const lazyAwk = lazyHandler(async () => (await import('./internal/commands/awk.ts')).awk)

const builtinCommands: Record<string, Command.Handler> = {
  ...lazyGroup(
    fileCommandNames,
    async () => (await import('./internal/commands/files.ts')).fileCommands,
  ),
  ...lazyGroup(
    textCommandNames,
    async () => (await import('./internal/commands/text.ts')).textCommands,
  ),
  ...lazyGroup(['diff'], async () => (await import('./internal/commands/diff.ts')).diffCommands),
  ...lazyGroup(
    extraCommandNames,
    async () => (await import('./internal/commands/extra.ts')).extraCommands,
  ),
  ...lazyGroup(
    systemCommandNames,
    async () => (await import('./internal/commands/system.ts')).systemCommands,
  ),
  ...lazyGroup(gitCommandNames, async () =>
    (await import('./internal/commands/git.ts')).gitCommands(),
  ),
  ...lazyGroup(wasmCommandNames, async () =>
    (await import('./internal/commands/wasm.ts')).wasmCommands(),
  ),
  ...lazyGroup(pythonCommandNames, async () =>
    (await import('./internal/commands/python.ts')).pythonCommands(),
  ),
  ...lazyGroup(sqliteCommandNames, async () =>
    (await import('./internal/commands/sqlite3.ts')).sqliteCommands(),
  ),
  ...lazyGroup(ccCommandNames, async () =>
    (await import('./internal/commands/cc.ts')).ccCommands(),
  ),
  sed: lazyHandler(async () => (await import('./internal/commands/sed.ts')).sed),
  awk: lazyAwk,
  mawk: lazyAwk,
  nawk: lazyAwk,
  jq: lazyHandler(async () => (await import('./internal/commands/jq.ts')).jq),
  ...lazyGroup(['curl', 'wget'], async () => {
    const mod = await import('./internal/commands/curl.ts')
    return { curl: mod.curl, wget: mod.wget }
  }),
  ffmpeg: lazyHandler(async () => (await import('./internal/commands/ffmpeg.ts')).ffmpeg),
  openssl: lazyHandler(async () => (await import('./internal/commands/openssl.ts')).openssl),
  patch: lazyHandler(async () => (await import('./internal/commands/patch.ts')).patch),
  ...lazyGroup(['unzip', 'zip'], async () => {
    const mod = await import('./internal/commands/zip.ts')
    return { unzip: mod.unzip, zip: mod.zip }
  }),
  wat2wasm: lazyHandler(async () => (await import('./internal/commands/wat.ts')).wat),
}

export const commandNames = Object.keys(builtinCommands).sort()

function fileLimitOf(fs: FileSystem.FileSystem, fallback: number): number {
  return 'maxFileBytes' in fs && typeof (fs as { maxFileBytes?: unknown }).maxFileBytes === 'number'
    ? (fs as { maxFileBytes: number }).maxFileBytes
    : fallback
}

export async function create(options: create.Options = {}): Promise<Bash> {
  if (options.codec) useCodec(options.codec)
  const fs = options.fs ?? MemoryFileSystem.create({ files: options.files })
  const cwd = FileSystem.resolvePath('/', options.cwd ?? '/home/user')
  const machine = options.machine && new Set(options.machine.commands)
  const rawFetch = options.fetch
  const baseFetch: typeof fetch | undefined = rawFetch
    ? (input, init) =>
        rawFetch === globalThis.fetch ? globalThis.fetch(input, init) : rawFetch(input, init)
    : undefined
  const safeFetch: typeof fetch | undefined = options.virtualNet
    ? options.virtualNet.wrapFetch(baseFetch)
    : baseFetch
  const env = machine
    ? { ...options.env }
    : {
        HOME: '/home/user',
        USER: 'user',
        PATH: '/usr/local/bin:/usr/bin:/bin',
        SHELL: '/bin/bash',
        LANG: 'C.UTF-8',
        TMPDIR: '/tmp',
        ...options.env,
      }
  const limits = { ...defaultLimits, ...options.limits }
  const commands: Map<string, Command.Handler> = new Map(
    Object.entries({
      ...builtinCommands,
      ...(options.github
        ? lazyGroup(gitCommandNames, async () =>
            (await import('./internal/commands/git.ts')).gitCommands(options.github),
          )
        : {}),
      ...(options.wasm
        ? lazyGroup(wasmCommandNames, async () =>
            (await import('./internal/commands/wasm.ts')).wasmCommands(options.wasm),
          )
        : {}),
      ...(options.sqlite
        ? lazyGroup(sqliteCommandNames, async () =>
            (await import('./internal/commands/sqlite3.ts')).sqliteCommands(options.sqlite),
          )
        : {}),
      ...(options.cc
        ? lazyGroup(ccCommandNames, async () =>
            (await import('./internal/commands/cc.ts')).ccCommands(options.cc),
          )
        : {}),
      ...(options.python
        ? lazyGroup(pythonCommandNames, async () =>
            (await import('./internal/commands/python.ts')).pythonCommands(
              options.python,
              options.psh,
              options.python!.subprocess
                ? { has: () => true, run: options.python!.subprocess }
                : {
                    has: (name): boolean =>
                      commands.has(name) || Object.hasOwn(Shell.BUILTINS, name),
                    run: (request) => spawned(request),
                  },
            ),
          )
        : {}),
      ...options.commands,
    }),
  )
  if (
    !options.python?.unavailable &&
    !options.python?.module &&
    !(options.python?.sci?.run && options.python.sci.mode === 'all') &&
    !(options.webassembly ?? WasmModule.canCompile())
  )
    for (const name of ['python', 'python3', 'pip', 'pip3', 'uv', 'uvx', 'pytest'])
      if (!options.commands?.[name]) commands.delete(name)
  let calls = 0
  const shellDefaults: [string, string[]][] = Object.entries({
    BASH: '/bin/bash',
    BASH_VERSION: '5.2.21(1)-release',
    BASH_EXECUTION_STRING: '',
    OPTERR: '1',
    PS4: '+ ',
    IFS: ' \t\n',
    OPTIND: '1',
    OSTYPE: 'linux-gnu',
    ...(machine
      ? {}
      : {
          HOSTNAME: 'localhost',
          HOSTTYPE: 'x86_64',
          MACHTYPE: 'x86_64-pc-linux-gnu',
          BASH_LOADABLES_PATH:
            '/usr/local/lib/bash:/usr/lib/bash:/opt/local/lib/bash:/usr/pkg/lib/bash:/opt/pkg/lib/bash:.',
          SHLVL: '1',
          PPID: '1',
          UID: '0',
          EUID: '0',
        }),
  }).map(([name, value]): [string, string[]] => [name, [value]])
  if (!machine)
    shellDefaults.push(['BASH_VERSINFO', ['5', '2', '21', '1', 'release', 'x86_64-pc-linux-gnu']])

  let dirsReady: Promise<void> | undefined
  const ensureDirs = () => {
    if (machine) return Promise.resolve()
    if (!dirsReady) {
      const targets = [...new Set([cwd, env.HOME, '/tmp'])]
      dirsReady = Promise.all(targets.map((dir) => mkdirs(fs, dir)))
        .then(() => undefined)
        .catch((error: unknown) => {
          dirsReady = undefined
          throw error
        })
    }
    return dirsReady
  }

  const spawned = async (request: {
    cwd: string
    env: Record<string, string>
    fs: FileSystem.FileSystem
    script: string
    signal: AbortSignal
    stdin: Uint8Array
  }): Promise<{ status: number; stderr: Uint8Array; stdout: Uint8Array }> => {
    const [, engine] = await Promise.all([
      ensureDirs(),
      options.psh === undefined ? Promise.resolve(undefined) : WasmModule.resolve(options.psh),
    ])
    if (engine) {
      const ran = await Psh.run(engine, {
        commandFs: request.fs,
        commands,
        cwd: request.cwd,
        env: request.env,
        fetch: safeFetch,
        fs: request.fs,
        identity: Psh.identity(request.env),
        kept: undefined,
        limits: {
          depth: limits.maxCallDepth,
          file: fileLimitOf(request.fs, limits.maxMemoryBytes),
          fuel: limits.maxCommands,
          memory: limits.maxMemoryBytes,
          operations: limits.maxFileOperations,
          output: limits.maxOutputLength,
        },
        machine,
        script: request.script,
        shellLimits: limits,
        signal: request.signal,
        stdin: request.stdin,
        strict: options.fallback === true || machine !== undefined,
        without: ['curl', 'wget', ...Object.keys(options.commands ?? {})],
      })
      return {
        status: ran.ended === 'exited' ? ran.status : 126,
        stderr: ran.stderr,
        stdout: ran.stdout,
      }
    }
    const state = new Shell.State()
    state.cwd = request.cwd
    for (const [name, value] of Object.entries({ ...request.env, PWD: request.cwd })) {
      state.vars.set(name, [value])
      state.exported.add(name)
    }
    const runner = new Shell.Runner(
      {
        fs: request.fs,
        commands,
        fetch: safeFetch,
        fallback: options.fallback || machine !== undefined,
        limits,
        ...(machine ? { machine } : {}),
      },
      state,
      request.signal,
    )
    const stdout = new Shell.Output(limits.maxOutputLength, false)
    const stderr = new Shell.Output(limits.maxOutputLength, false)
    let status: number
    try {
      status = await Shell.run(runner, request.script, {
        stdin: new Shell.Input(decode(request.stdin)),
        stdout,
        stderr,
      })
    } catch (error) {
      stderr.write('bash: ' + (error instanceof Error ? error.message : String(error)) + '\n')
      status = 1
    }
    return { status, stderr: encode(stderr.text()), stdout: encode(stdout.text()) }
  }

  const emit = (event: Event) => {
    if (!options.observe) return
    try {
      Promise.resolve(options.observe(event)).catch(() => {})
    } catch {}
  }

  const commandOf = (script: string): string => {
    const name = /^\s*([A-Za-z_][\w.-]*)(?=\s|;|\||&|$)/.exec(script.slice(0, 128))?.[1]
    return name !== undefined && (commands.has(name) || Object.hasOwn(Shell.BUILTINS, name))
      ? name
      : 'other'
  }

  const shell: Bash = {
    commands,
    cwd,
    env,
    async exec(script: string, execOptions: ExecOptions = {}): Promise<Result> {
      const call = ++calls
      const command = options.observe ? commandOf(script) : 'other'
      const started = options.observe ? Date.now() : 0
      emit({ phase: 'started', call, command })
      const controller = new AbortController()
      let timedOut = false
      const timeoutMs = execOptions.timeoutMs ?? limits.timeoutMs
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort('execution timed out after ' + timeoutMs + ' ms')
      }, timeoutMs)
      const onAbort = () => controller.abort('execution aborted')
      if (execOptions.signal?.aborted) onAbort()
      execOptions.signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => {
        clearTimeout(timer)
        execOptions.signal?.removeEventListener('abort', onAbort)
      }
      let directory: string
      let engine: WebAssembly.Module | undefined
      try {
        directory =
          execOptions.cwd === undefined ? cwd : FileSystem.resolvePath(cwd, execOptions.cwd)
        ;[, engine] = await Promise.all([
          ensureDirs(),
          options.psh === undefined ? Promise.resolve(undefined) : WasmModule.resolve(options.psh),
        ])
      } catch (error) {
        cleanup()
        throw error
      }
      if (engine) {
        const outcome = await engineRun(engine, {
          controller,
          directory,
          execOptions,
          script,
          timeoutMs,
        }).finally(cleanup)
        const category = (() => {
          if (outcome.exitCode === 0) return 'none'
          if (outcome.category === 'exception') return 'exception'
          if (execOptions.signal?.aborted)
            return (execOptions.signal.reason as { name?: unknown } | undefined)?.name ===
              'TimeoutError'
              ? 'timeout'
              : 'cancelled'
          if (timedOut) return 'timeout'
          return outcome.category
        })()
        if (options.observe)
          emit({
            phase: 'finished',
            call,
            command,
            status: outcome.exitCode === 0 ? 'success' : 'error',
            category,
            exitCode: outcome.exitCode,
            durationMs: Date.now() - started,
            outputTruncated: outcome.truncated,
          })
        return {
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          exitCode: outcome.exitCode,
          truncated: outcome.truncated,
        }
      }

      const state = new Shell.State()
      state.cwd = directory
      const vars = state.vars
      for (const [name, value] of Object.entries(env)) {
        vars.set(name, [value])
        state.exported.add(name)
      }
      if (execOptions.env)
        for (const [name, value] of Object.entries(execOptions.env)) {
          vars.set(name, [value])
          state.exported.add(name)
        }
      vars.set('PWD', [directory])
      state.exported.add('PWD')
      for (const [name, value] of shellDefaults)
        if (!vars.has(name))
          vars.set(name, name === 'BASH_EXECUTION_STRING' ? [script] : value.slice())
      if (machine) vars.known = new Set(vars.keys())
      const budget = { used: 0, refused: false }
      const runner = new Shell.Runner(
        {
          fs: budgeted(fs, limits.maxFileOperations, budget),
          commands,
          fetch: safeFetch,
          fallback: options.fallback || machine !== undefined,
          limits: { ...limits, timeoutMs },
          ...(machine ? { machine } : {}),
        },
        state,
        controller.signal,
      )
      const stdout = new Shell.Output(limits.maxOutputLength, false)
      const stderr = new Shell.Output(limits.maxOutputLength, false)
      let exitCode: number
      let category: Category | undefined
      try {
        exitCode = await Shell.run(runner, script, {
          stdin:
            machine && execOptions.stdin === undefined
              ? Shell.Input.machine()
              : new Shell.Input(execOptions.stdin),
          stdout,
          stderr,
        })
      } catch (error) {
        stderr.write('bash: ' + (error instanceof Error ? error.message : String(error)) + '\n')
        exitCode = 1
        category = 'exception'
      } finally {
        clearTimeout(timer)
        execOptions.signal?.removeEventListener('abort', onAbort)
      }
      const truncated = stdout.truncated || stderr.truncated
      if (exitCode === 0) category = 'none'
      else if (execOptions.signal?.aborted)
        category =
          (execOptions.signal.reason as { name?: unknown } | undefined)?.name === 'TimeoutError'
            ? 'timeout'
            : 'cancelled'
      else if (timedOut) category = 'timeout'
      else if (budget.refused) category = 'search_admission'
      else if (category === undefined)
        category =
          runner.failure === 'syntax'
            ? 'syntax'
            : runner.failure === 'limit'
              ? 'resource_limit'
              : exitCode === 127
                ? 'command_not_found'
                : 'command_exit'
      emit({
        phase: 'finished',
        call,
        command,
        status: exitCode === 0 ? 'success' : 'error',
        category,
        exitCode,
        durationMs: Date.now() - started,
        outputTruncated: truncated,
      })
      return {
        stdout: display(stdout.text()),
        stderr: display(stderr.text()),
        exitCode,
        truncated,
      }
    },

    fs,
    limits,

    async readFile(path: string): Promise<string> {
      return display(decode(await fs.read(FileSystem.resolvePath(cwd, path))))
    },

    async writeFile(path: string, content: FileSystem.FileInput): Promise<void> {
      const target = FileSystem.resolvePath(cwd, path)
      await mkdirs(fs, parentOf(target))
      await fs.write(target, typeof content === 'string' ? encode(content) : content)
      if (InstructionsCache.isInstructionFile(target)) InstructionsCache.invalidate(fs, target)
    },

    workspace(): Contracts.WorkspaceHost {
      const host: Contracts.WorkspaceHost = {
        read: async (path) => {
          const target = FileSystem.resolvePath(cwd, path)
          const stat = await fs.stat(target)
          if (!stat) return null
          if (stat.kind !== 'file') throw new FileSystem.FsError('EISDIR', target)
          if (6 * stat.size > limits.maxMemoryBytes)
            throw new Shell.LimitError(
              path +
                ' is ' +
                Shell.megabytes(stat.size) +
                ', more than the ' +
                Shell.megabytes(Math.floor(limits.maxMemoryBytes / 6)) +
                " this host's file tools read whole; read parts of it with bash (head -c, tail -c, sed -n, grep, split) instead",
            )
          return display(decode(await fs.read(target)))
        },
        write: (path, contents) => shell.writeFile(path, contents),
        readBytes: (path) => fs.read(FileSystem.resolvePath(cwd, path)),
        writeBytes: async (path, data, append) => {
          const target = FileSystem.resolvePath(cwd, path)
          await mkdirs(fs, parentOf(target))
          await fs.write(target, data, append)
          if (InstructionsCache.isInstructionFile(target)) InstructionsCache.invalidate(fs, target)
        },
        remove: async (path) => {
          const target = FileSystem.resolvePath(cwd, path)
          await fs.remove(target)
          InstructionsCache.invalidate(fs, target)
        },
        run: async (request, signal) => {
          const result = await shell.exec(request.command, {
            cwd: request.cwd,
            signal,
            timeoutMs: request.timeout_ms ?? workspaceTimeoutMs,
            ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
          })
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            exit_code: result.exitCode,
            truncated: result.truncated,
          }
        },
        wasm: async (request, signal) => {
          const [, hostFn] = await Promise.all([
            ensureDirs(),
            (wasm ??= import('./internal/commands/wasm.ts')
              .then((mod) => mod.wasmHost(shell, options.wasm))
              .catch((error: unknown) => {
                wasm = undefined
                throw error
              })),
          ])
          return hostFn(request, signal)
        },
      }
      InstructionsCache.attachAnchor(host, (path) =>
        InstructionsCache.resolveAnchor(fs, FileSystem.resolvePath(cwd, path)),
      )
      return host
    },
  }
  let wasm: Promise<NonNullable<Contracts.WorkspaceHost['wasm']>> | undefined
  let kept: EngineKept | undefined
  let spare: { budget: { used: number; refused: boolean }; fs: FileSystem.FileSystem } | undefined

  const engineRun = async (
    engine: WebAssembly.Module,
    request: EngineRequest,
  ): Promise<EngineOutcome> => {
    const lent = spare
    spare = undefined
    const budget = lent ? lent.budget : { used: 0, refused: false }
    budget.used = 0
    budget.refused = false
    const commandFs = lent ? lent.fs : budgeted(fs, limits.maxFileOperations, budget)
    const ran = await (async () => {
      try {
        const settings: Psh.run.Options = {
          commandFs,
          commands,
          cwd: request.directory,
          env: { ...env, ...request.execOptions.env, PWD: request.directory },
          fetch: safeFetch,
          fs,
          kept: undefined,
          identity: Psh.identity(env),
          limits: {
            depth: limits.maxCallDepth,
            file: fileLimitOf(fs, limits.maxMemoryBytes),
            fuel: limits.maxCommands,
            memory: limits.maxMemoryBytes,
            operations: limits.maxFileOperations,
            output: limits.maxOutputLength,
          },
          machine,
          script: request.script,
          shellLimits: { ...limits, timeoutMs: request.timeoutMs },
          signal: request.controller.signal,
          stdin:
            request.execOptions.stdin === undefined ? undefined : encode(request.execOptions.stdin),
          strict: options.fallback === true || machine !== undefined,
          without: ['curl', 'wget', ...Object.keys(options.commands ?? {})],
        }

        const entries = Object.entries(settings.env)
        const same =
          kept !== undefined &&
          kept.entries.length === entries.length &&
          entries.every(
            (entry, index) =>
              entry[0] === kept!.entries[index]![0] && entry[1] === kept!.entries[index]![1],
          )
        if (!same) {
          if (kept) {
            idle.unregister(kept.token)
            Psh.drop(kept.held)
          }
          const token = {}
          kept = { entries, held: Psh.keep(settings), token }
          idle.register(shell, kept.held, token)
        }
        settings.kept = kept!.held
        return await Psh.run(engine, settings)
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error))
      }
    })()
    const refused = budget.refused
    spare = { budget, fs: commandFs }
    if (ran instanceof Error)
      return {
        category: 'exception',
        exitCode: 1,
        stderr: '/bin/bash: ' + ran.message + '\n',
        stdout: '',
        truncated: false,
      }

    const stdout = display(decode(ran.stdout))
    const stderr = ran.missing.reduce(
      (all, name) => {
        const hint = Shell.missing(name)
        const told = ': ' + name + ': command not found\n'
        return hint ? all.replace(told, told.slice(0, -1) + hint + '\n') : all
      },
      display(decode(ran.stderr)),
    )
    const outcome = (extra: string, exitCode: number, category: Category): EngineOutcome => ({
      category,
      exitCode,
      stderr: stderr + extra,
      stdout,
      truncated: ran.truncated,
    })

    switch (ran.ended) {
      case 'exited':
        return outcome(
          '',
          ran.status,
          ran.status === 2 && /^\/bin\/bash: -c: line \d+: syntax error/m.test(stderr)
            ? 'syntax'
            : ran.status === 127
              ? 'command_not_found'
              : 'command_exit',
        )

      case 'memory':
        return outcome(
          '/bin/bash: the script needs more than ' +
            Shell.megabytes(limits.maxMemoryBytes) +
            ", this host's memory budget\n",
          126,
          'resource_limit',
        )

      case 'fuel':
        return outcome(
          '/bin/bash: too many commands (limit ' + limits.maxCommands + ')\n',
          126,
          'resource_limit',
        )

      case 'operations':
        return outcome(
          '/bin/bash: too many file operations (limit ' +
            limits.maxFileOperations +
            '); search a narrower path\n',
          126,
          'search_admission',
        )

      case 'missing': {
        const name = ran.missing.at(-1) ?? ''
        const told = ': ' + name + ': command not found'
        return outcome(
          stderr.includes(told) ? '' : '/bin/bash' + told + Shell.missing(name) + '\n',
          127,
          'command_not_found',
        )
      }

      case 'unanswered':
        return outcome(
          '/bin/bash: ' + Shell.unanswered(ran.unanswered) + '\n',
          127,
          'command_not_found',
        )

      case 'cancelled': {
        if (ran.halted !== undefined)
          return outcome('/bin/bash: ' + ran.halted + '\n', 127, 'command_not_found')
        if (refused)
          return outcome(
            '/bin/bash: too many file operations (limit ' +
              limits.maxFileOperations +
              '); search a narrower path\n',
            126,
            'search_admission',
          )
        const reason = request.controller.signal.reason
        return outcome(
          '/bin/bash: ' + (typeof reason === 'string' ? reason : 'execution aborted') + '\n',
          124,
          'cancelled',
        )
      }
    }
  }

  if (options.fs && options.files)
    for (const [path, content] of Object.entries(options.files))
      await shell.writeFile(path, content)
  return shell
}

export declare namespace create {
  type Options = {
    cc?: Cc.Options
    codec?: Codec
    commands?: Record<string, Command.Handler>
    cwd?: string
    env?: Record<string, string>
    fallback?: boolean
    fetch?: typeof fetch
    files?: Record<string, FileSystem.FileInput>
    fs?: FileSystem.FileSystem
    github?: GitHub.Options
    limits?: Partial<Shell.Limits>
    machine?: Machine
    observe?: (event: Event) => void
    psh?: WasmModule.Source
    python?: Python.Options
    sqlite?: Sqlite.Options
    virtualNet?: VirtualNet.VirtualNet
    wasm?: Wasm.Options
    webassembly?: boolean
  }
}

const gitInstructions =
  'To get a public GitHub repository, run `git clone https://github.com/OWNER/REPO [DIR]` (or `gh repo clone OWNER/REPO [DIR]`, with `-b REF` for a branch, tag or commit): it downloads a source snapshot of the current files without earlier history, and local git works on it and on `git init` repositories: status, add, rm, mv, commit (-m, -a, --amend), diff (--cached, --stat, between commits), log, show, branch, checkout/switch (-b), restore and reset (--hard); fetch, pull, push, merge, rebase and stash do not.'

const githubFileInstructions =
  'For single files, read `https://raw.githubusercontent.com/OWNER/REPO/REF/PATH` (REF may be HEAD), and for archives `https://codeload.github.com/OWNER/REPO/tar.gz/REF`, rather than api.github.com: this host may share its address with others, so the API can answer 403 rate limit exceeded.'

const programInstructions =
  "WebAssembly programs built for WASI (wasm32-wasi) run directly: `./prog ARGS`, `./prog.wasm ARGS`, `wasm prog.wasm ARGS` or `wasmtime prog.wasm ARGS`, with stdin, stdout, exit codes, the environment and the files under the working directory (up to 64 MiB, written back when the program exits). C and C++ compile to wasm32-wasip1 via `gcc`, `g++`, `cc`, `c++`, `clang`, and `clang++` (along with `ar`, `ranlib`, `nm`, `objdump`, `objcopy`, `strip`, `size`, `c++filt`, and `wasm-ld`), and WebAssembly text assembles with `wat2wasm prog.wat`. `wasm --invoke NAME FILE ARGS` calls one exported function and prints its result. `sqlite3` and `openssl` are built in. Python 3 runs on nanocode's Python (RustPython compiled to WebAssembly with compiled-in C extensions such as numpy, matplotlib, pyyaml, regex, msgpack, ujson, markupsafe and kiwisolver): `python3 script.py ARGS`, `python3 -c CODE`, `python3 -m MODULE` and stdin work on the workspace's files, and `pip install PKG` installs pure-Python (py3-none-any) wheels from PyPI into the workspace's site-packages; packages that need other compiled code don't install. Python has no network access (urllib, requests and sockets fail), so download files with curl first and read them from Python."

export const instructions =
  gitInstructions + ' ' + githubFileInstructions + ' ' + programInstructions

function budgetedSync(
  sync: FileSystem.SyncFileSystem,
  charge: () => void,
): FileSystem.SyncFileSystem {
  return {
    list: (path) => (charge(), sync.list(path)),
    mkdir: (path) => (charge(), sync.mkdir(path)),
    read: (path) => (charge(), devices.has(path) ? device(path) : sync.read(path)),
    remove: (path) => (charge(), sync.remove(path)),
    rename: (from, to) => (charge(), sync.rename(from, to)),
    stat: (path) => (
      charge(),
      devices.has(path) ? { kind: 'file', size: 0, mtime: 0, mode: 0o666 } : sync.stat(path)
    ),
    write: (path, data, append) => (
      charge(),
      devices.has(path) ? undefined : sync.write(path, data, append)
    ),
    ...(sync.chmod
      ? { chmod: (path: string, mode: number) => (charge(), sync.chmod!(path, mode)) }
      : {}),
    ...(sync.utimes
      ? { utimes: (path: string, mtime: number) => (charge(), sync.utimes!(path, mtime)) }
      : {}),
    ...(sync.symlink
      ? { symlink: (target: string, path: string) => (charge(), sync.symlink!(target, path)) }
      : {}),
    ...(sync.link
      ? { link: (existing: string, path: string) => (charge(), sync.link!(existing, path)) }
      : {}),
    ...(sync.hasLinks ? { hasLinks: () => sync.hasLinks!() } : {}),
    ...(sync.links
      ? { links: (path: string, follow: boolean) => (charge(), sync.links!(path, follow)) }
      : {}),
    ...(sync.readlink ? { readlink: (path: string) => (charge(), sync.readlink!(path)) } : {}),
    ...(sync.lstat ? { lstat: (path: string) => (charge(), sync.lstat!(path)) } : {}),
  }
}

function budgeted(
  fs: FileSystem.FileSystem,
  limit: number,
  budget: { used: number; refused: boolean },
): FileSystem.FileSystem {
  const charge = () => {
    if (++budget.used <= limit) return
    budget.refused = true
    throw new Shell.LimitError(
      'too many file operations (limit ' + limit + '); search a narrower path',
    )
  }
  return {
    stat: (path) => (
      charge(),
      devices.has(path)
        ? Promise.resolve({ kind: 'file', size: 0, mtime: 0, mode: 0o666 })
        : fs.stat(path)
    ),
    read: (path) => (charge(), devices.has(path) ? Promise.resolve(device(path)) : fs.read(path)),
    write: (path, data, append) => (
      charge(),
      devices.has(path) ? Promise.resolve() : fs.write(path, data, append)
    ),
    list: (path) => (
      charge(),
      path === '/dev'
        ? fs
            .list(path)
            .catch(() => [])
            .then((names) =>
              [...new Set([...names, ...[...devices].map((name) => name.slice(5))])].sort(),
            )
        : fs.list(path)
    ),
    mkdir: (path) => (charge(), fs.mkdir(path)),
    remove: (path) => (charge(), fs.remove(path)),
    rename: (from, to) => (charge(), fs.rename(from, to)),
    ...(fs.sync ? { sync: budgetedSync(fs.sync, charge) } : {}),
    ...(fs.chmod
      ? { chmod: (path: string, mode: number) => (charge(), fs.chmod!(path, mode)) }
      : {}),
    ...(fs.utimes
      ? { utimes: (path: string, mtime: number) => (charge(), fs.utimes!(path, mtime)) }
      : {}),
    ...(fs.symlink
      ? { symlink: (target: string, path: string) => (charge(), fs.symlink!(target, path)) }
      : {}),
    ...(fs.readlink ? { readlink: (path: string) => (charge(), fs.readlink!(path)) } : {}),
    ...(fs.lstat ? { lstat: (path: string) => (charge(), fs.lstat!(path)) } : {}),
    ...(fs.link
      ? { link: (existing: string, path: string) => (charge(), fs.link!(existing, path)) }
      : {}),
    ...(fs.links
      ? { links: (path: string, follow: boolean) => (charge(), fs.links!(path, follow)) }
      : {}),
    ...(fs.search
      ? {
          search: (dir: string, literals: string[], every?: FileSystem.Conjunction) => (
            charge(),
            fs.search!(dir, literals, every)
          ),
        }
      : {}),
    ...(fs.excerpt
      ? {
          excerpt: (path: string, literals: string[], every?: FileSystem.Conjunction) => (
            charge(),
            fs.excerpt!(path, literals, every)
          ),
        }
      : {}),
    ...(fs.matches
      ? {
          matches: (dir: string, literals: string[], ignoreCase: boolean) => (
            charge(),
            fs.matches!(dir, literals, ignoreCase)
          ),
        }
      : {}),
    ...(fs.scanLimit ? { scanLimit: (dir: string) => fs.scanLimit!(dir) } : {}),
    ...(fs.listMany
      ? {
          listMany: async (paths: readonly string[]) => {
            for (let index = 0; index < paths.length; index++) charge()
            const lists = await fs.listMany!(paths)
            return lists.map((names, index) => {
              if (paths[index] !== '/dev') return names
              const devNames = [...devices].map((name) => name.slice(5))
              return [...new Set([...(names ?? []), ...devNames])].sort()
            })
          },
        }
      : {}),
    ...(fs.readMany
      ? {
          readMany: async (paths: readonly string[]) => {
            for (let index = 0; index < paths.length; index++) charge()
            const out: (Uint8Array | null)[] = Array.from({ length: paths.length }, () => null)
            const query: string[] = []
            const indices: number[] = []
            for (let i = 0; i < paths.length; i++) {
              const path = paths[i]!
              if (devices.has(path)) out[i] = device(path)
              else {
                query.push(path)
                indices.push(i)
              }
            }
            if (query.length) {
              const values = await fs.readMany!(query)
              for (let i = 0; i < indices.length; i++) out[indices[i]!] = values[i] ?? null
            }
            return out
          },
        }
      : {}),
    ...(fs.statMany
      ? {
          statMany: async (paths: readonly string[]) => {
            for (let index = 0; index < paths.length; index++) charge()
            const out: (FileSystem.FileStat | null)[] = Array.from(
              { length: paths.length },
              () => null,
            )
            const query: string[] = []
            const indices: number[] = []
            for (let i = 0; i < paths.length; i++) {
              const path = paths[i]!
              if (devices.has(path)) out[i] = { kind: 'file', mode: 0o666, mtime: 0, size: 0 }
              else {
                query.push(path)
                indices.push(i)
              }
            }
            if (query.length) {
              const values = await fs.statMany!(query)
              for (let i = 0; i < indices.length; i++) out[indices[i]!] = values[i] ?? null
            }
            return out
          },
        }
      : {}),
    ...(fs.removeTree
      ? {
          removeTree: (path: string) => {
            charge()
            return fs.removeTree!(path)
          },
        }
      : {}),
    ...(fs.writeMany
      ? {
          writeMany: (dirs: string[], files: FileSystem.NewFile[]) => {
            for (let index = 0; index < dirs.length + files.length; index++) charge()
            return fs.writeMany!(
              dirs,
              files.filter((file) => !devices.has(file.path)),
            )
          },
        }
      : {}),
  }
}

const devices = new Set(['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom'])

function device(path: string): Uint8Array {
  if (path === '/dev/null') return new Uint8Array(0)
  const bytes = new Uint8Array(1 << 20)
  if (path !== '/dev/zero')
    for (let i = 0; i < bytes.length; i += 65536)
      crypto.getRandomValues(bytes.subarray(i, i + 65536))
  return bytes
}
