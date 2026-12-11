import { CommandError, type CommandContext, type CommandHandler } from '../Shell.ts'
import { FsError, type FileSystem, type SyncFileSystem } from '../../FileSystem.ts'
import { breathe, decode, encode, parentOf } from '../Fs.ts'
import * as WasmModule from '../../../internal/WasmModule.ts'
import * as Psh from '../Psh.ts'
import { mkdirs } from './files.ts'
import * as Journal from './journal.ts'
import { pip, shippedModules, sitePackages, unsupportedImport } from './pip.ts'
import * as RustPython from './rustpython.ts'
import { embeddedOverlay, embeddedRootNames, preloadEmbedded } from '../python/index.ts'
import * as PythonWheels from '../../PythonWheels.ts'
import type { Options as PythonOptions, Sci, Spawn, SpawnResult } from '../../Python.ts'

type Mode =
  | {
      kind: 'code' | 'stdin' | 'file' | 'module' | 'pip'
      target: string
      argv: string[]
      filename: string
    }
  | {
      kind: 'venv'
      target: string
    }

export type Host = {
  has(name: string): boolean
  run(request: {
    cwd: string
    env: Record<string, string>
    fs: FileSystem
    script: string
    signal: AbortSignal
    stdin: Uint8Array
  }): Promise<{ status: number; stderr: Uint8Array; stdout: Uint8Array }>
}

const NO_IMAGE =
  "python3 needs nanocode-ts's python.data beside python.wasm: pass it as Python's data option"

const NO_MODULE =
  "python3 needs nanocode-ts's python.wasm: this host can't load it, so pass it as Python's module option"

function join(base: string, name: string): string {
  return base === '/' ? '/' + name : base + '/' + name
}

function usage(name: string): string {
  return 'usage: ' + name + ' [-c CMD | -m MOD | FILE | -] [ARGS...]'
}

function shellQuote(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'"
}

async function createVenv(ctx: CommandContext, target: string): Promise<number> {
  const base = ctx.resolve(target)
  const py = encode('#!/bin/sh\nexec python3 "$@"\n')
  const pipBin = encode('#!/bin/sh\nexec pip "$@"\n')
  const pytestBin = encode('#!/bin/sh\nexec python3 -m pytest "$@"\n')
  const activate = encode(
    'VIRTUAL_ENV=' +
      shellQuote(base) +
      '\nexport VIRTUAL_ENV\nPATH="$VIRTUAL_ENV/bin:$PATH"\nexport PATH\n',
  )
  const cfg = encode('home = /usr/bin\ninclude-system-site-packages = true\nversion = 3.14.0\n')
  const bins = [
    ['python', py],
    ['python3', py],
    ['pip', pipBin],
    ['pip3', pipBin],
    ['pytest', pytestBin],
    ['activate', activate],
  ] as const
  if (ctx.fs.writeMany) {
    const dirs = new Set<string>()
    let cur = base + '/bin'
    while (cur && cur !== '/') {
      dirs.add(cur)
      cur = parentOf(cur)
    }
    const now = Date.now()
    const files = [
      ...bins.map(([name, data]) => ({
        data,
        mode: 0o755,
        mtime: now,
        path: base + '/bin/' + name,
      })),
      { data: cfg, mode: 0o644, mtime: now, path: base + '/pyvenv.cfg' },
    ]
    await ctx.fs.writeMany([...dirs].sort(), files)
    return 0
  }
  await mkdirs(ctx.fs, base + '/bin')
  for (const [name, data] of bins) {
    const full = base + '/bin/' + name
    await ctx.fs.write(full, data)
    if (ctx.fs.chmod) await ctx.fs.chmod(full, 0o755).catch(() => {})
  }
  await ctx.fs.write(base + '/pyvenv.cfg', cfg)
  return 0
}

async function runUvCommand(
  ctx: CommandContext,
  mode: 'uv' | 'uvx',
  runPython: CommandHandler,
  extra?: PythonOptions['packages'],
  carriedKey?: object,
): Promise<number> {
  const args = ctx.args.slice()
  if (mode === 'uv') {
    if (args[0] === '--version' || args[0] === 'version') {
      ctx.stdout.write('uv 0.9.5 (nanocode)\n')
      return 0
    }
    if (args[0] === 'pip') {
      const rest = args.slice(1).filter((arg) => arg !== '--system')
      return pip(ctx, rest, extra, carriedKey)
    }
    if (args[0] === 'add') {
      const rest = args.slice(1).filter((arg) => arg !== '--system')
      return pip(ctx, ['install', ...rest], extra, carriedKey)
    }
    if (args[0] === 'remove') {
      const rest = args.slice(1).filter((arg) => arg !== '--system')
      return pip(ctx, ['uninstall', '-y', ...rest], extra, carriedKey)
    }
    if (args[0] === 'venv') {
      let target = '.venv'
      for (let i = 1; i < args.length; i++) {
        const arg = args[i]!
        if (arg === '--python' || arg === '-p' || arg === '--seed') {
          if (arg !== '--seed') i++
          continue
        }
        if (arg.startsWith('-')) continue
        target = arg
        break
      }
      return createVenv(ctx, target)
    }
    if (args[0] === 'sync') {
      let projectDir = ctx.cwd
      for (let i = 1; i < args.length; i++) {
        const arg = args[i]!
        if (arg === '--project' || arg === '--directory') projectDir = ctx.resolve(args[++i] ?? '.')
        else if (arg.startsWith('--project=')) projectDir = ctx.resolve(arg.slice(10))
        else if (arg.startsWith('--directory=')) projectDir = ctx.resolve(arg.slice(12))
      }
      const pyprojectPath = join(projectDir, 'pyproject.toml')
      const text = await ctx.fs
        .read(pyprojectPath)
        .then(decode)
        .catch(() => '')
      const reqs = PythonWheels.parsePyproject(text)
      const specs = reqs.map((req) => (req.version ? req.name + '==' + req.version : req.name))
      if (!specs.length) return 0
      return pip(ctx, ['install', '-q', ...specs], extra, carriedKey)
    }
    if (args[0] !== 'run')
      throw new CommandError(
        'only uv pip, uv add, uv remove, uv venv, uv sync and uv run work here; they use pip and python3',
        2,
      )
    args.shift()
  }
  const withPkgs: string[] = []
  let workdir = ctx.cwd
  let i = 0
  while (i < args.length) {
    const a = args[i]!
    if (a === '--') {
      i++
      break
    }
    if (a === '--with' || a === '--from') {
      if (i + 1 < args.length) withPkgs.push(args[i + 1]!)
      i += 2
      continue
    }
    if (a.startsWith('--with=')) {
      withPkgs.push(a.slice(7))
      i++
      continue
    }
    if (a.startsWith('--from=')) {
      withPkgs.push(a.slice(7))
      i++
      continue
    }
    if (a === '--directory' || a === '--project') {
      if (i + 1 < args.length) workdir = ctx.resolve(args[i + 1]!)
      i += 2
      continue
    }
    if (a.startsWith('--directory=')) {
      workdir = ctx.resolve(a.slice(12))
      i++
      continue
    }
    if (a === '--python' || a === '-p' || a === '--with-requirements' || a === '-w') {
      i += 2
      continue
    }
    if (a.startsWith('-')) {
      i++
      continue
    }
    break
  }
  const missing = withPkgs.filter(
    (spec) =>
      !PythonWheels.defaultProvidedPackages.has(
        PythonWheels.normalizeName(spec.replace(/[[<>=!~;].*$/, '')),
      ),
  )
  if (missing.length) {
    const status = await pip(ctx, ['install', '-q', ...missing], extra, carriedKey)
    if (status !== 0) return status
  }
  const cmd = args.slice(i)
  if (!cmd.length) return 0
  const runCtx =
    workdir === ctx.cwd
      ? ctx
      : {
          ...ctx,
          cwd: workdir,
          resolve: (path: string) => (path.startsWith('/') ? path : join(workdir, path)),
        }
  if (cmd[0] === 'python' || cmd[0] === 'python3')
    return (await runPython({ ...runCtx, name: 'python3', args: cmd.slice(1) })) ?? 0
  if (cmd[0]!.endsWith('.py'))
    return (await runPython({ ...runCtx, name: 'python3', args: cmd })) ?? 0
  if (cmd[0] === 'pytest')
    return (
      (await runPython({ ...runCtx, name: 'python3', args: ['-m', 'pytest', ...cmd.slice(1)] })) ??
      0
    )
  const ran = await runCtx.exec(cmd.map(shellQuote).join(' '))
  if (ran.stdout) ctx.stdout.write(ran.stdout)
  return ran.status
}

function parse(ctx: CommandContext, args: string[]): Mode | 'help' | 'version' {
  if (ctx.name === 'pip' || ctx.name === 'pip3')
    return { kind: 'pip', target: '', argv: args, filename: '' }
  let i = 0
  for (; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      i++
      break
    }
    if (!arg.startsWith('-') || arg === '-') break
    if (/^-[uBEsSIOqbdRPW]+[cm]/.test(arg)) {
      const at = arg.search(/[cm]/)
      return parse(ctx, [
        ...args.slice(0, i),
        arg.slice(0, at),
        '-' + arg.slice(at),
        ...args.slice(i + 1),
      ])
    }
    if (/^-[cm]./.test(arg))
      return parse(ctx, [...args.slice(0, i), arg.slice(0, 2), arg.slice(2), ...args.slice(i + 1)])
    if (arg === '-c' || arg === '-m') {
      const value = args[i + 1]
      if (value === undefined)
        throw new CommandError(
          'Argument expected for the ' + arg + ' option\n' + usage(ctx.name),
          2,
        )
      const rest = args.slice(i + 2)
      if (arg === '-c')
        return { kind: 'code', target: value, argv: ['-c', ...rest], filename: '<string>' }
      if (value === 'pip' || value === 'pip3')
        return { kind: 'pip', target: '', argv: rest, filename: '' }
      if (value === 'venv' || value === 'virtualenv')
        return { kind: 'venv', target: rest.find((arg) => !arg.startsWith('-')) ?? '.venv' }
      return { kind: 'module', target: value, argv: [value, ...rest], filename: value }
    }
    if (arg === '-V' || arg === '--version') return 'version'
    if (arg === '-h' || arg === '--help') return 'help'
    if (arg === '-W' || arg === '-X') {
      i++
      continue
    }
    if (/^-[uBEsSIOqbdRPW]+$/.test(arg) || /^-[WX]./.test(arg)) continue
    throw new CommandError('unsupported option ' + arg + '\n' + usage(ctx.name), 2)
  }
  const file = args[i]
  if (file === undefined || file === '-')
    return {
      kind: 'stdin',
      target: '',
      argv: [file ?? '', ...args.slice(i + 1)],
      filename: '<stdin>',
    }
  return { kind: 'file', target: '', argv: args.slice(i), filename: ctx.resolve(file) }
}

const defaultCarriedKey = {}

export function pythonCommands(
  options: PythonOptions = {},
  psh?: WasmModule.Source,
  host?: Host,
): Record<string, CommandHandler> {
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024
  const carriedKey: object =
    options.module && typeof options.module !== 'boolean' ? options.module : defaultCarriedKey
  const handler: CommandHandler = async (given) => {
    if (options.unavailable) throw new CommandError(options.unavailable, 126)
    if (given.name === 'uv') return runUvCommand(given, 'uv', handler, options.packages, carriedKey)
    if (given.name === 'uvx')
      return runUvCommand(given, 'uvx', handler, options.packages, carriedKey)
    if (given.name === 'pytest')
      return handler({ ...given, name: 'python3', args: ['-m', 'pytest', ...given.args] })
    const ctx = given
    const mode = parse(ctx, ctx.args.slice())
    if (mode === 'help') {
      ctx.stdout.write(
        usage(ctx.name) +
          '\nPython on nanocode-python (RustPython with compiled-in extensions); pip installs pure-Python wheels into ' +
          sitePackages +
          '\n',
      )
      return 0
    }
    if (mode === 'version') {
      ctx.stdout.write('Python 3.14.0.alpha\n')
      return 0
    }
    if (mode.kind === 'pip') return pip(ctx, mode.argv, options.packages, carriedKey)
    if (mode.kind === 'venv') return createVenv(ctx, mode.target)
    const stdin = ctx.stdin.read()
    const sci = options.sci
    const modules = sci?.modules ?? sciModules
    const pshMod = WasmModule.peek(psh)
    const run = {
      engine: pshMod ? Psh.peek(pshMod) : undefined,
      host,
      maxBytes,
      maxConcurrency: options.maxConcurrency,
      maxRetainBytes: options.maxRetainBytes,
      packages: options.packages,
      stdin,
      cpuMs: options.cpuMs,
      stepsPerMs: options.stepsPerMs,
    }
    if (sci && (sci.mode === 'all' || (await importsAny(ctx, mode, stdin, modules))))
      return runSci(ctx, sci, run)
    const resolved = peekRustModule(options)
    const modulePromise = rustModule(options)
    const eagerData =
      resolved && !RustPython.needsImage(resolved) ? undefined : startPreparedData(options)
    const compiled = await modulePromise
    if (!compiled) {
      dropPreparedData(options, eagerData)
      ctx.stderr.write(NO_MODULE + '\n')
      return 126
    }
    const missing = await rustImage(options, compiled, eagerData)
    if (missing) {
      ctx.stderr.write(missing + '\n')
      return 126
    }
    if (!run.engine && !host && psh !== undefined)
      run.engine = await Psh.load(await WasmModule.resolve(psh))
    const status = await executeRust(ctx, compiled, { ...run, sci: sci && modules })
    return status === 'sci' ? runSci(ctx, sci!, run) : status
  }
  return {
    pip: handler,
    pip3: handler,
    pytest: handler,
    python: handler,
    python3: handler,
    uv: handler,
    uvx: handler,
  }
}

async function erase(fs: FileSystem, path: string): Promise<void> {
  const stat = await fs.stat(path)
  if (stat?.kind === 'directory')
    for (const name of await fs.list(path)) await erase(fs, join(path, name))
  await fs.remove(path)
}

async function apply(fs: FileSystem, changes: RustPython.Changes): Promise<void> {
  for (const path of [...changes.deleted].sort((a, b) => b.length - a.length)) {
    await erase(fs, path).catch((error) => {
      if (!(error instanceof FsError)) throw error
    })
  }
  const allDirs = new Set<string>()
  const addDirTree = (dir: string) => {
    let cur = dir
    while (cur && cur !== '/' && !allDirs.has(cur)) {
      allDirs.add(cur)
      cur = parentOf(cur)
    }
  }
  for (const dir of changes.dirs) addDirTree(dir)
  for (const path of changes.files.keys()) addDirTree(parentOf(path))
  if (fs.writeMany && (changes.files.size > 1 || allDirs.size > 1)) {
    const now = Date.now()
    const newFiles = [...changes.files.entries()].map(([path, data]) => ({
      data,
      mtime: now,
      path,
    }))
    const refused = await fs.writeMany([...allDirs].sort(), newFiles)
    if (refused.length) throw new FsError('EFBIG', refused[0]!)
    return
  }
  for (const dir of [...changes.dirs].sort()) await mkdirs(fs, dir)
  for (const [path, data] of changes.files) {
    await breathe()
    await mkdirs(fs, parentOf(path))
    await fs.write(path, data)
  }
}

function absent(missing: RustPython.Missing): string {
  const top = missing.module.split('.')[0]
  const unsupported = unsupportedImport(missing.module)
  if (sciModules.includes(top))
    return (
      'python3: ' +
      unsupported +
      '; ' +
      top +
      " runs on nanocode-ts's separate polars interpreter (python-polars.wasm), which this host doesn't offer; pass it as Python's sci option"
    )
  if (!missing.package) return unsupported ? 'python3: ' + unsupported : missing.text
  const head = 'python3: ' + missing.module + ': '
  const error = missing.text.startsWith(head)
    ? missing.text.slice(head.length).replace(/ \(this simulated shell has no [^)]*\)$/, '')
    : missing.text
  const named = /^No module named '([^']+)'/.exec(error)?.[1]
  if (unsupported && (named === undefined || named === top)) return 'python3: ' + unsupported
  if (named === undefined) return 'python3: import ' + missing.module + ' failed: ' + error
  if (named !== top && !missing.module.startsWith(named + '.'))
    return (
      "python3: No module named '" +
      named +
      "', which " +
      missing.module +
      ' imports (pip install ' +
      named.split('.')[0] +
      ' if it is a pure-Python package)'
    )
  return (
    "python3: No module named '" +
    top +
    "' (nanocode's Python ships " +
    shippedModules.join(', ') +
    '; pure-Python packages: pip install ' +
    top +
    ')'
  )
}

const canCompile = WasmModule.canCompile

const packagedRust: { module?: Promise<WebAssembly.Module | undefined> } = {}

const packagedPython = '../../../python.wasm'

const packagedImage = '../../../python.data'

const imageLoads = new WeakMap<WebAssembly.Module, Promise<string | undefined>>()

const preparedDataLoads = new WeakMap<object, Promise<RustPython.PreparedImage | undefined>>()

const sessionRoots = new WeakMap<FileSystem, object>()

const packagedDataKey = {}

type Data = Uint8Array | ArrayBuffer

async function packagedData(): Promise<Data | undefined> {
  const process = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
    .process
  const fs = process?.getBuiltinModule?.('node:fs') as
    | { promises: { readFile(path: URL): Promise<Uint8Array> } }
    | undefined
  const meta = import.meta as { resolve?: (specifier: string) => string; url?: string }
  const url = meta.resolve
    ? new URL(meta.resolve('nanocode-ts/python.data'))
    : meta.url
      ? new URL(packagedImage, meta.url)
      : undefined
  if (!fs || !url) return undefined
  return fs.promises.readFile(url)
}

function preparedDataKey(options: PythonOptions): object {
  return options.data === undefined ? packagedDataKey : (options.data as object)
}

function dropPreparedData(
  options: PythonOptions,
  pending: Promise<RustPython.PreparedImage | undefined> | undefined,
): void {
  if (!pending) return
  const key = preparedDataKey(options)
  if (preparedDataLoads.get(key) === pending) preparedDataLoads.delete(key)
}

function startPreparedData(options: PythonOptions): Promise<RustPython.PreparedImage | undefined> {
  const key = preparedDataKey(options)
  const existing = preparedDataLoads.get(key)
  if (existing) return existing
  const promise = (async () => {
    const data = await (typeof options.data === 'function'
      ? options.data()
      : (options.data ?? packagedData()))
    return !data ? undefined : RustPython.isPrepared(data) ? data : RustPython.prepareImage(data)
  })()
  preparedDataLoads.set(key, promise)
  void promise.then(
    (prepared) => {
      if (!prepared && preparedDataLoads.get(key) === promise) preparedDataLoads.delete(key)
    },
    () => {
      if (preparedDataLoads.get(key) === promise) preparedDataLoads.delete(key)
    },
  )
  promise.catch(() => {})
  return promise
}

function rustImage(
  options: PythonOptions,
  module: WebAssembly.Module,
  prepared?: Promise<RustPython.PreparedImage | undefined>,
): Promise<string | undefined> {
  if (!RustPython.needsImage(module)) {
    dropPreparedData(options, prepared)
    return Promise.resolve(undefined)
  }
  let loading = imageLoads.get(module)
  if (!loading) {
    loading = (async () => {
      const pending = prepared ?? startPreparedData(options)
      try {
        const ready = await pending
        if (!ready) return NO_IMAGE
        await RustPython.provide(module, ready)
        return undefined
      } finally {
        dropPreparedData(options, pending)
      }
    })().catch(
      (error: unknown) =>
        NO_IMAGE + ': ' + (error instanceof Error ? error.message : String(error)),
    )
    imageLoads.set(module, loading)
    void loading.finally(() => {
      if (imageLoads.get(module) === loading) imageLoads.delete(module)
    })
  }
  return loading
}

let packagedResolved: WebAssembly.Module | undefined

function peekRustModule(options: PythonOptions): WebAssembly.Module | undefined {
  if (options.module === false) return undefined
  if (options.module) return WasmModule.peek(options.module)
  return packagedResolved
}

function rustModule(options: PythonOptions): Promise<WebAssembly.Module | undefined> {
  if (options.module === false) return Promise.resolve(undefined)
  if (options.module) return WasmModule.resolve(options.module)
  packagedRust.module ??= (async () => {
    const process = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
      .process
    const fs = process?.getBuiltinModule?.('node:fs') as
      | { promises: { readFile(path: URL): Promise<Uint8Array> } }
      | undefined
    const meta = import.meta as { resolve?: (specifier: string) => string; url?: string }
    const url = meta.resolve
      ? new URL(meta.resolve('nanocode-ts/python.wasm'))
      : meta.url
        ? new URL(packagedPython, meta.url)
        : undefined
    if (!fs || !url || !canCompile()) return undefined
    const bytes = await fs.promises.readFile(url)
    const compile = (
      WebAssembly as unknown as { compile(bytes: Uint8Array): Promise<WebAssembly.Module> }
    ).compile
    const mod = await compile(bytes)
    packagedResolved = mod
    return mod
  })().catch(() => undefined)
  return packagedRust.module
}

const notFound = 127

type Known = {
  effects: Journal.Effects
  exited: RustPython.Exited
  key: string
  replaced: boolean
}

function changing(child: RustPython.Child): RustPython.Exited {
  return {
    status: refusedStatus,
    stderr: encode(
      program(child.argv[0] ?? '') +
        ': python3 runs this command by running the script again up to it, and the script asked for a different command each time; make the command depend only on the files and earlier commands, not on the time or random numbers\n',
    ),
    stdout: new Uint8Array(),
  }
}

function words(argv: readonly string[]): string {
  return [program(argv[0] ?? ''), ...argv.slice(1)]
    .map((word) => "'" + word.replaceAll("'", "'\\''") + "'")
    .join(' ')
}

function shellScript(argv: readonly string[]): string | undefined {
  const name = program(argv[0] ?? '')
  return (name === 'sh' || name === 'bash') && argv[1] === '-c' && argv.length === 3
    ? argv[2]
    : undefined
}

const refusedStatus = 126

const programs = ['/usr/local/bin/', '/usr/bin/', '/bin/', '/usr/sbin/', '/sbin/']

function program(path: string): string {
  const directory = programs.find((prefix) => path.startsWith(prefix))
  const name = directory === undefined ? path : path.slice(directory.length)
  return name.includes('/') ? path : name
}

function fsMaxFileBytes(fs: FileSystem): number | undefined {
  return 'maxFileBytes' in fs && typeof (fs as { maxFileBytes?: unknown }).maxFileBytes === 'number'
    ? (fs as { maxFileBytes: number }).maxFileBytes
    : undefined
}

const pythonPrograms = new Set(['python', 'python3', 'pytest', 'uv', 'uvx'])
const shellPrograms = new Set(['sh', 'bash', 'dash', 'ash', 'zsh', 'ksh'])

function baseName(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? path : path.slice(slash + 1)
}

function skipOptions(argv: readonly string[], valueFlags: ReadonlySet<string>, start = 1): number {
  let i = start
  while (i < argv.length) {
    const arg = argv[i]!
    if (arg === '--') return i + 1
    if (!arg.startsWith('-') || arg === '-') return i
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const flag = eq === -1 ? arg : arg.slice(0, eq)
      i += eq === -1 && valueFlags.has(flag) ? 2 : 1
    } else if (valueFlags.has(arg)) {
      i += 2
    } else {
      i += 1
    }
  }
  return i
}

const timeoutValueFlags = new Set(['-k', '--kill-after', '-s', '--signal'])
const envValueFlags = new Set([
  '-u',
  '--unset',
  '-C',
  '--chdir',
  '-S',
  '--split-string',
  '--block-signal',
  '--default-signal',
  '--ignore-signal',
])
const niceValueFlags = new Set(['-n', '--adjustment'])
const timeValueFlags = new Set(['-f', '--format', '-o', '--output'])
const execValueFlags = new Set(['-a'])
const stdbufValueFlags = new Set(['-i', '-o', '-e', '--input', '--output', '--error'])
const ioniceValueFlags = new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata'])
const sudoValueFlags = new Set([
  '-u',
  '-g',
  '-C',
  '-D',
  '-h',
  '-p',
  '-r',
  '-t',
  '-T',
  '-U',
  '-c',
  '--user',
  '--group',
  '--chdir',
])

function unwrapCommand(argv: readonly string[]): readonly string[] {
  let cur = argv
  for (let depth = 0; depth < 8 && cur.length > 0; depth++) {
    const cmd = baseName(cur[0]!)
    if (cmd === 'timeout') {
      const i = skipOptions(cur, timeoutValueFlags)
      // Skip the required duration operand.
      cur = cur.slice(i + 1)
      continue
    }
    if (cmd === 'env') {
      let i = skipOptions(cur, envValueFlags)
      while (i < cur.length && (cur[i] === '-' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(cur[i]!))) i++
      cur = cur.slice(i)
      continue
    }
    if (cmd === 'nice') {
      cur = cur.slice(skipOptions(cur, niceValueFlags))
      continue
    }
    if (cmd === 'nohup') {
      cur = cur[1] === '--' ? cur.slice(2) : cur.slice(1)
      continue
    }
    if (cmd === 'setsid') {
      cur = cur.slice(skipOptions(cur, new Set()))
      continue
    }
    if (cmd === 'time') {
      cur = cur.slice(skipOptions(cur, timeValueFlags))
      continue
    }
    if (cmd === 'exec') {
      cur = cur.slice(skipOptions(cur, execValueFlags))
      continue
    }
    if (cmd === 'command') {
      let i = 1
      while (i < cur.length && cur[i]!.startsWith('-') && cur[i] !== '-') {
        const arg = cur[i]!
        if (arg === '--') {
          i++
          break
        }
        if (arg.includes('v') || arg.includes('V')) return []
        i++
      }
      cur = cur.slice(i)
      continue
    }
    if (cmd === 'stdbuf') {
      cur = cur.slice(skipOptions(cur, stdbufValueFlags))
      continue
    }
    if (cmd === 'ionice') {
      cur = cur.slice(skipOptions(cur, ioniceValueFlags))
      continue
    }
    if (cmd === 'sudo' || cmd === 'runuser') {
      let i = skipOptions(cur, sudoValueFlags)
      while (i < cur.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(cur[i]!)) i++
      cur = cur.slice(i)
      continue
    }
    break
  }
  return cur
}

function extractShellScript(argv: readonly string[]): string | undefined {
  const cmd = baseName(argv[0] ?? '')
  if (!shellPrograms.has(cmd)) return undefined
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') return undefined
    if (arg === '-o' || arg === '+o') {
      i++
      continue
    }
    if (arg === '-c') return argv[i + 1]
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      if (arg.includes('c')) return argv[i + 1]
      continue
    }
    if (arg.startsWith('+')) continue
    return undefined
  }
  return undefined
}

function hasPythonShebang(files: SyncFileSystem, cwd: string, cmd: string): boolean {
  if (!cmd.includes('/')) return false
  const path = cmd.startsWith('/') ? cmd : (cwd === '/' ? '' : cwd) + '/' + cmd
  try {
    const bytes = files.read(path)
    const end = Math.min(bytes.length, 128)
    const line = decode(bytes.subarray(0, end)).split('\n', 1)[0] ?? ''
    return line.startsWith('#!') && /\bpython3?(?:\.\d+)?\b/.test(line)
  } catch {
    return false
  }
}

function isPythonInvocation(
  argv: readonly string[],
  context?: { cwd: string; files: SyncFileSystem },
): boolean {
  const inner = unwrapCommand(argv)
  const first = inner[0] ?? ''
  const cmd = baseName(first)
  if (pythonPrograms.has(cmd) || /^python3?(?:\.\d+)?$/.test(cmd)) return true
  const script = extractShellScript(inner)
  if (script !== undefined)
    return /(?:^|[;&|(\s`"'])(?:[^\s;&|(`"']*\/)?(?:python3?(?:\.\d+)?|pytest|uvx?)(?=$|[\s;&|)`"'])/.test(
      script,
    )
  if (context && hasPythonShebang(context.files, context.cwd, first)) return true
  return false
}

async function executeRust(
  ctx: CommandContext,
  module: WebAssembly.Module,
  options: {
    cpuMs: number | undefined
    engine: Psh.Instance | undefined
    host: Host | undefined
    maxBytes: number
    maxConcurrency?: number | undefined
    maxRetainBytes?: number | undefined
    packages?: PythonOptions['packages']
    sci?: readonly string[] | undefined
    stdin: string
    stepsPerMs: number | undefined
  },
): Promise<number | 'sci'> {
  const sessionRoot = sessionRoots.get(ctx.fs) ?? ctx.fs
  const fsFileLimit = fsMaxFileBytes(ctx.fs)
  const limit =
    fsFileLimit === undefined ? options.maxBytes : Math.min(options.maxBytes, fsFileLimit)
  const cpuMs = Math.min(ctx.limits.timeoutMs, options.cpuMs ?? ctx.limits.timeoutMs)
  const deadline = Date.now() + ctx.limits.timeoutMs
  const cache = ctx.fs.sync
    ? undefined
    : RustPython.layered(ctx.fs, { limits: ctx.limits, maxFileBytes: limit })
  const overlay = embeddedOverlay(ctx.fs.sync ?? cache!.files, options.packages)
  const journal = Journal.create(overlay, {
    bytes: ctx.limits.maxMemoryBytes,
  })
  const runMark = journal.mark()
  const files = journal.files
  const engine = options.engine
  const host = options.host
  const known: Known[] = []
  let spawned = 0
  let replaced = false
  const tape: RustPython.Tape = {
    clock: [],
    clockAt: 0,
    random: [],
    randomAt: 0,
    time: [],
    timeAt: 0,
  }
  let pending:
    | {
        at: number
        child: RustPython.Child
        clock: number
        key: string
        mark: Journal.Mark
        random: number
        time: number
      }
    | undefined
  const hasExec = (child: RustPython.Child): boolean => {
    const target = child.argv[0] ?? ''
    if (!target) return false
    if (target.includes('/')) {
      const resolved = target.startsWith('/')
        ? target
        : (child.cwd === '/' ? '/' : child.cwd + '/') + target
      return files.stat(resolved)?.kind === 'file'
    }
    for (const dir of (child.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':')) {
      if (dir && files.stat((dir.endsWith('/') ? dir : dir + '/') + target)?.kind === 'file')
        return true
    }
    return false
  }
  const now = (child: RustPython.Child): RustPython.Exited | 'host' | FsError['code'] => {
    const name = program(child.argv[0] ?? '')
    if (!engine) return 'host'
    const fs: FileSystem = {
      list: async (path) => files.list(path),
      mkdir: async (path) => files.mkdir(path),
      read: async (path) => files.read(path),
      remove: async (path) => files.remove(path),
      rename: async (from, to) => files.rename(from, to),
      stat: async (path) => files.stat(path),
      sync: files,
      write: async (path, data, append) => files.write(path, data, append),
    }
    const ran = Psh.runNow(engine, {
      commandFs: fs,
      commands: new Map(),
      cwd: child.cwd,
      env: child.env,
      fetch: undefined,
      fs,
      identity: Psh.identity(child.env),
      kept: undefined,
      limits: {
        depth: ctx.limits.maxCallDepth,
        file: fsFileLimit ?? Math.max(options.maxBytes, ctx.limits.maxMemoryBytes),
        fuel: ctx.limits.maxCommands,
        memory: ctx.limits.maxMemoryBytes,
        operations: ctx.limits.maxFileOperations,
        output: ctx.limits.maxOutputLength,
      },
      machine: undefined,
      script: words(child.argv) + (child.merged ? ' 2>&1' : ''),
      shellLimits: ctx.limits,
      signal: ctx.signal,
      stdin: child.stdin,
      strict: false,
      without: ['curl', 'wget'],
    })
    if (!ran) return host ? 'host' : 'EAGAIN'
    if (ran.ended === 'cancelled') return 'EINTR'
    const missing = ran.missing.length > 0 || (ran.ended === 'exited' && ran.status === notFound)
    if (
      host &&
      missing &&
      (hasExec(child) || ran.missing.some((item) => host.has(item) || host.has(program(item))))
    )
      return 'host'
    if (ran.ended === 'exited' && ran.status === notFound && ran.missing.includes(name))
      return 'ENOENT'
    if (ran.ended === 'exited')
      return { status: ran.status, stderr: ran.stderr, stdout: ran.stdout }
    return {
      status: refusedStatus,
      stderr: encode(name + ': it ran more than this shell allows\n'),
      stdout: ran.stdout,
    }
  }
  const spawn: RustPython.Spawn | undefined =
    (engine || host) &&
    ((child) => {
      if (pending) return 'EAGAIN'
      try {
        return start(child)
      } catch (error) {
        if (error instanceof FsError) return error.code
        throw error
      }
    })
  const start = (child: RustPython.Child): ReturnType<RustPython.Spawn> => {
    const at = spawned++
    const key = JSON.stringify([
      child.argv,
      child.cwd,
      child.env,
      child.merged,
      decode(child.stdin),
    ])
    const before = known[at]
    if (before?.key === key) {
      journal.replay(before.effects)
      return before.exited
    }
    if (before?.replaced) return changing(child)
    if (before) known.length = at
    const mark = journal.mark()
    const ran = now(child)
    if (typeof ran === 'object') {
      if (!cache?.missed() && !overlay.missed())
        known.push({
          effects: journal.capture(journal.touched(mark)),
          exited: ran,
          key,
          replaced: false,
        })
      return ran
    }
    if (ran !== 'host') return ran
    replaced = before !== undefined
    journal.rollback(mark)
    const name = program(child.argv[0] ?? '')
    if (shellScript(child.argv) === undefined && !host!.has(name) && !hasExec(child))
      return 'ENOENT'
    if (journal.overflowed()) return 'ENOMEM'
    pending = {
      at,
      child,
      clock: tape.clockAt,
      key,
      mark,
      random: tape.randomAt,
      time: tape.timeAt,
    }
    return 'EAGAIN'
  }
  const request = (): RustPython.Request => ({
    argv: effectiveArgv,
    cwd: ctx.cwd,
    depth: ctx.limits.maxCallDepth,
    env: { ...ctx.env, PWD: ctx.cwd },
    file: limit,
    memory: ctx.limits.maxMemoryBytes,
    output: ctx.limits.maxOutputLength,
    stdin: encode(options.stdin),
    steps:
      options.stepsPerMs === undefined
        ? Number.MAX_SAFE_INTEGER
        : Math.ceil(cpuMs * options.stepsPerMs),
    timeMs: deadline - Date.now(),
  })
  const stopped = () =>
    ctx.signal.aborted || pending !== undefined || (cache?.missed() ?? false) || overlay.missed()
  const attempt = (): Promise<RustPython.Ran> =>
    RustPython.suspends
      ? RustPython.runAsync(module, {
          files,
          fresh: known.length > 0 || retriedStdlib || hasSitecustomize,
          ...(options.maxConcurrency === undefined
            ? {}
            : { maxConcurrency: options.maxConcurrency }),
          ...(options.maxRetainBytes === undefined
            ? {}
            : { maxRetainBytes: options.maxRetainBytes }),
          request: request(),
          retry,
          session: sessionRoot,
          signal: ctx.signal,
          spawn: suspended,
          stopped,
          tape,
        })
      : Promise.resolve(
          RustPython.run(module, {
            files,
            fresh: known.length > 0 || retriedStdlib || hasSitecustomize,
            ...(options.maxConcurrency === undefined
              ? {}
              : { maxConcurrency: options.maxConcurrency }),
            ...(options.maxRetainBytes === undefined
              ? {}
              : { maxRetainBytes: options.maxRetainBytes }),
            request: request(),
            session: sessionRoot,
            signal: ctx.signal,
            spawn,
            stopped,
            tape,
          }),
        )
  const retry = async () => {
    const needCache = cache?.missed() ?? false
    const needOverlay = overlay.missed()
    if (!needCache && !needOverlay) return false
    await Promise.all([
      needCache ? cache!.fetch().then(() => cache!.settle()) : undefined,
      needOverlay ? overlay.fetch() : undefined,
    ])
    return true
  }
  const hosted = async (at: number, child: RustPython.Child, key: string) => {
    const started = journal.mark()
    const script = shellScript(child.argv) ?? words(child.argv)
    const view = Object.assign(Journal.view(files, { retry, sync: !cache }), {
      dirty: () => journal.touched(runMark),
    })
    sessionRoots.set(view, sessionRoot)
    const exited = await host!.run({
      cwd: child.cwd,
      env: child.env,
      fs: view,
      script: child.merged ? '{ ' + script + '\n} 2>&1' : script,
      signal: ctx.signal,
      stdin: child.stdin,
    })
    const touched = journal.touched(started)
    let effects: Journal.Effects | undefined
    while (!effects)
      try {
        effects = journal.capture(touched)
      } catch (error) {
        if (!retry || !(await retry())) throw error
      }
    known.length = at
    known.push({ effects, exited, key, replaced })
    return exited
  }
  const nests = (child: RustPython.Child) =>
    isPythonInvocation(child.argv, { cwd: child.cwd, files }) &&
    !RustPython.fits(module, ctx.limits.maxMemoryBytes, options.maxConcurrency)
  const resumed = async (
    child: RustPython.Child,
    at: number,
    mark: Journal.Mark,
  ): Promise<RustPython.Exited | FsError['code']> => {
    for (;;) {
      journal.rollback(mark)
      spawned = at
      known.length = at
      pending = undefined
      await retry!()
      const ran = spawn!(child)
      if (!(cache?.missed() ?? false) && !overlay.missed()) return onward(child, at, ran)
    }
  }
  const onward = (
    child: RustPython.Child,
    at: number,
    ran: RustPython.Exited | FsError['code'],
  ): RustPython.Exited | FsError['code'] | Promise<RustPython.Exited | FsError['code']> => {
    if (ran !== 'EAGAIN' || !pending || !host || nests(pending.child)) return ran
    const { key } = pending
    pending = undefined
    return hosted(at, child, key).catch((error: unknown) => {
      if (error instanceof FsError) return error.code
      throw error
    })
  }
  const suspended: RustPython.Suspended | undefined =
    spawn &&
    ((child) => {
      const at = spawned
      const mark = journal.mark()
      const ran = spawn(child)
      return cache?.missed() || overlay.missed() ? resumed(child, at, mark) : onward(child, at, ran)
    })
  const hints = hintEmbedded(ctx.args, options.stdin, options.packages)
  await Promise.all([
    cache?.probe([
      ctx.cwd,
      '/usr',
      '/usr/local',
      '/usr/local/lib',
      '/usr/local/lib/python3.14',
      sitePackages,
    ]),
    hints.length ? preloadEmbedded(hints) : undefined,
  ])
  const siteCustomizePath = sitePackages + '/sitecustomize.py'
  const cachedSite = cache?.hasFile(siteCustomizePath)
  const hasSitecustomize = ctx.fs.sync
    ? ctx.fs.sync.stat(siteCustomizePath)?.kind === 'file'
    : cachedSite !== undefined
      ? cachedSite
      : (await ctx.fs.stat(siteCustomizePath).catch(() => undefined))?.kind === 'file'
  const forceSite =
    hasSitecustomize || (ctx.env['VIRTUAL_UID'] !== undefined && ctx.env['VIRTUAL_UID'] !== '0')
  if (forceSite) await preloadEmbedded(['_nanocode_site_hooks_impl'])
  let effectiveArgv: readonly string[] =
    (forceSite ? wrapWithSitecustomize(ctx.args) : undefined) ?? ctx.args
  let wrappedSite = forceSite && effectiveArgv !== ctx.args
  let retriedStdlib = false
  const again = () => {
    if (cache) cache.reset()
    else journal.rollback({ first: 0, changes: 0 })
    journal.clear()
    spawned = 0
    pending = undefined
    tape.clockAt = 0
    tape.randomAt = 0
    tape.timeAt = 0
    return attempt()
  }
  const runToSettle = async () => {
    let result = await attempt()
    for (;;) {
      if (cache?.missed() || overlay.missed()) {
        await Promise.all([
          cache?.missed() ? cache.fetch() : undefined,
          overlay.missed() ? overlay.fetch() : undefined,
        ])
        result = await again()
        continue
      }
      if (!pending || !host || ctx.signal.aborted) return result
      const { at, child, key, mark } = pending
      tape.clock.length = pending.clock
      tape.random.length = pending.random
      tape.time.length = pending.time
      journal.rollback(mark)
      await hosted(at, child, key)
      result = await again()
    }
  }
  let ran = await runToSettle()
  if (!wrappedSite && !ctx.signal.aborted && needsStdlibUnlock(ran)) {
    const wrapped = wrapWithSitecustomize(ctx.args)
    if (wrapped) {
      await preloadEmbedded(['_nanocode_site_hooks_impl'])
      wrappedSite = true
      retriedStdlib = true
      effectiveArgv = wrapped
      ran = await again()
      while (cache?.missed() || overlay.missed()) {
        await Promise.all([
          cache?.missed() ? cache.fetch() : undefined,
          overlay.missed() ? overlay.fetch() : undefined,
        ])
        ran = await again()
      }
    }
  }
  const notImported =
    ran.kind === 'needs'
      ? ran.missing.map((missing) => missing.module.split('.')[0]!)
      : ran.kind === 'exited' && ran.status !== 0
        ? uncaughtImport(decode(ran.stderr))
        : []
  if (
    options.sci &&
    !ctx.signal.aborted &&
    notImported.some((name) => options.sci!.includes(name))
  ) {
    if (!cache) journal.rollback({ first: 0, changes: 0 })
    return 'sci'
  }
  if (cache) await apply(ctx.fs, cache.changes())
  if (ran.kind !== 'needs') {
    const status = RustPython.report(ctx, ran, {
      cpuMs,
      stepsPerMs: options.stepsPerMs,
    })
    for (const name of notImported)
      if (sciModules.includes(name) || unsupportedImport(name))
        ctx.stderr.write(absent({ module: name, package: false, text: '' }) + '\n')
    return status
  }
  for (const missing of ran.missing) ctx.stderr.write(absent(missing) + '\n')
  return 127
}

const embeddedHintPattern = new RegExp('\\b(' + embeddedRootNames().join('|') + ')\\b', 'g')

function hintEmbedded(
  args: readonly string[],
  stdin: string,
  extra?: PythonOptions['packages'],
): string[] {
  const found = new Set<string>()
  if (extra?.length) found.add('sitecustomize')
  const scan = (text: string) => {
    embeddedHintPattern.lastIndex = 0
    for (let match = embeddedHintPattern.exec(text); match; match = embeddedHintPattern.exec(text))
      found.add(match[1]!)
  }
  for (const arg of args) scan(arg)
  if (stdin.length > 0) scan(stdin.length > 65536 ? stdin.slice(0, 65536) : stdin)
  return [...found]
}

const stdlibShims = new Set([
  'ctypes',
  'curses',
  'fcntl',
  'grp',
  'mmap',
  'pwd',
  'resource',
  'ssl',
  'termios',
  'tty',
])

function needsStdlibUnlock(ran: RustPython.Ran): boolean {
  if (ran.kind === 'needs') return ran.missing.some((m) => stdlibShims.has(m.module.split('.')[0]!))
  if (ran.kind === 'exited' && ran.status !== 0) {
    const err = decode(ran.stderr) + '\n' + decode(ran.stdout)
    for (const name of stdlibShims) {
      if (err.includes("No module named '" + name + "'")) return true
    }
    if (err.includes("Pandas requires version '2.0.2' or newer of 'xlrd'")) return true
  }
  return false
}

function wrapWithSitecustomize(args: readonly string[]): string[] | undefined {
  let i = 0
  while (i < args.length) {
    const a = args[i]!
    if (a === '-c' && i + 1 < args.length) {
      const code = args[i + 1]!
      const rest = args.slice(i + 2)
      const boot = 'import sitecustomize\n' + code
      return [...args.slice(0, i), '-c', boot, ...rest]
    }
    if (a === '-m' && i + 1 < args.length) {
      const mod = args[i + 1]!
      const rest = args.slice(i + 2)
      const boot =
        "import sitecustomize, runpy, sys; sys.argv = [sys.argv[1], *sys.argv[2:]]; runpy.run_module(sys.argv[0], run_name='__main__', alter_sys=True)"
      return [...args.slice(0, i), '-c', boot, mod, ...rest]
    }
    if (a === '-' || !a.startsWith('-')) {
      if (a === '-') return undefined
      const rest = args.slice(i + 1)
      const boot =
        "import os, sitecustomize, runpy, sys; p = sys.argv[1]; sys.argv = [p, *sys.argv[2:]]; d = os.path.dirname(os.path.abspath(p)); (d not in sys.path) and sys.path.insert(0, d); runpy.run_path(p, run_name='__main__')"
      return [...args.slice(0, i), '-c', boot, a, ...rest]
    }
    if (a === '-W' || a === '-X') i += 2
    else i += 1
  }
  return undefined
}

const sciModules: readonly string[] = ['polars']

function uncaughtImport(stderr: string): string[] {
  if (
    /UserWarning: Polars binary is missing!/.test(stderr) &&
    /File "[^"]*\/polars\/[^"]+\.py", line \d+/.test(stderr)
  )
    return ['polars']

  const match = /ModuleNotFoundError: No module named '([A-Za-z_]\w*)[.']\S*\s*$/.exec(stderr)
  return match ? [match[1]!] : []
}

const importLines =
  /(?:^|;)[ \t]*(?:from[ \t]+([A-Za-z_]\w*)[\w.]*[ \t]+import\b|import[ \t]+([^\n#;]+))/gm

export function importing(source: string, modules: readonly string[]): boolean {
  for (const match of source.matchAll(importLines)) {
    const names = match[1]
      ? [match[1]]
      : match[2]!.split(',').map((part) => part.trim().split(/[\s.]/)[0]!)
    if (names.some((name) => modules.includes(name))) return true
  }
  return modules.some((name) =>
    new RegExp('(?:__import__|import_module)\\(\\s*[\'"]' + name + '(?:[\'".])').test(source),
  )
}

async function readText(fs: FileSystem, path: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(path)
    if (stat?.kind !== 'file') return undefined
    return decode(await fs.read(path))
  } catch {
    return undefined
  }
}

async function importsAny(
  ctx: CommandContext,
  mode: Mode,
  stdin: string,
  modules: readonly string[],
): Promise<boolean> {
  if (mode.kind === 'code') return importing(mode.target, modules)
  if (mode.kind === 'stdin') return importing(stdin, modules)
  if (mode.kind === 'file') return importing((await readText(ctx.fs, mode.filename)) ?? '', modules)
  if (mode.kind !== 'module') return false
  if (modules.includes(mode.target.split('.')[0]!)) return true
  const base = join(ctx.cwd, mode.target.replaceAll('.', '/'))
  const source =
    (await readText(ctx.fs, base + '.py')) ?? (await readText(ctx.fs, base + '/__main__.py'))
  return importing(source ?? '', modules)
}

const skipped = new Set(['node_modules'])
const skippedRoot = new Set(['dev', 'proc', 'sys'])

async function gather(
  ctx: CommandContext,
  cap: number,
  stdin: string,
  manifestOnly = false,
): Promise<{
  dirs: Set<string>
  files: Map<string, Uint8Array>
  left: number
  links: Map<string, string>
  manifest: [string, number, number][]
  modes: Record<string, number>
}> {
  const manifest: [string, number, number][] = []
  const dirs = new Set<string>()
  const files = new Map<string, Uint8Array>()
  const links = new Map<string, string>()
  const modes: Record<string, number> = {}
  const seen = new Set<string>()
  let bytes = 0
  let left = 0
  const statOne = (path: string) =>
    (ctx.fs.lstat ? ctx.fs.lstat(path) : ctx.fs.stat(path)).catch(() => null)
  const readQueued = async (
    pending: { mode: number | undefined; path: string }[],
  ): Promise<void> => {
    if (!pending.length) return
    await breathe()
    const paths = pending.map((item) => item.path)
    const values = ctx.fs.readMany
      ? await ctx.fs.readMany(paths).catch(() => paths.map(() => null))
      : await Promise.all(paths.map((path) => ctx.fs.read(path).catch(() => null)))
    for (let i = 0; i < pending.length; i++) {
      const data = values[i]
      if (!data) continue
      const item = pending[i]!
      files.set(item.path, data)
      bytes += data.length
      if (item.mode !== undefined) modes[item.path] = item.mode & 0o777
    }
  }
  const visit = async (
    rawPaths: readonly string[],
    flush = true,
    sharedPending?: { mode: number | undefined; path: string }[],
    sharedReserved?: { bytes: number },
  ): Promise<void> => {
    const pending = sharedPending ?? []
    const reserved = sharedReserved ?? { bytes }
    let frontier: string[] = []
    for (const rawPath of rawPaths) {
      const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
      if (seen.has(path)) continue
      seen.add(path)
      frontier.push(path)
    }
    while (frontier.length) {
      const dirPaths: string[] = []
      if (ctx.fs.statMany && (ctx.fs.readlink || !ctx.fs.lstat)) {
        const linkTargets = ctx.fs.readlink
          ? await Promise.all(frontier.map((path) => ctx.fs.readlink!(path).catch(() => null)))
          : undefined
        const plainPaths: string[] = []
        for (let i = 0; i < frontier.length; i++) {
          const path = frontier[i]!
          const target = linkTargets?.[i]
          if (target) links.set(path, target)
          else plainPaths.push(path)
        }
        const plainStats = plainPaths.length
          ? await ctx.fs.statMany(plainPaths).catch(() => plainPaths.map(() => null))
          : []
        for (let i = 0; i < plainPaths.length; i++) {
          const path = plainPaths[i]!
          const stat = plainStats[i]
          if (!stat) continue
          if (stat.kind === 'directory') {
            if (path !== '/') dirs.add(path)
            dirPaths.push(path)
            continue
          }
          if (manifestOnly) {
            manifest.push([path, stat.size, stat.mode & 0o777])
            continue
          }
          if (reserved.bytes + stat.size > cap) {
            left++
            continue
          }
          reserved.bytes += stat.size
          pending.push({ mode: stat.mode, path })
        }
      } else {
        const stats = await Promise.all(frontier.map((path) => statOne(path)))
        for (let i = 0; i < frontier.length; i++) {
          const path = frontier[i]!
          const stat = stats[i]
          if (!stat) continue
          if (stat.kind === 'symlink') {
            const target = stat.target ?? (await ctx.fs.readlink?.(path).catch(() => null))
            if (target) links.set(path, target)
            continue
          }
          if (stat.kind === 'directory') {
            if (path !== '/') dirs.add(path)
            dirPaths.push(path)
            continue
          }
          if (stat.kind !== 'file') continue
          if (manifestOnly) {
            manifest.push([path, stat.size, stat.mode & 0o777])
            continue
          }
          if (reserved.bytes + stat.size > cap) {
            left++
            continue
          }
          reserved.bytes += stat.size
          pending.push({ mode: stat.mode, path })
        }
      }
      if (!dirPaths.length) break
      const lists = ctx.fs.listMany
        ? await ctx.fs.listMany(dirPaths).catch(() => dirPaths.map(() => null))
        : await Promise.all(dirPaths.map((dir) => ctx.fs.list(dir).catch(() => null)))
      const next: string[] = []
      for (let i = 0; i < dirPaths.length; i++) {
        const dir = dirPaths[i]!
        const names = lists[i]
        if (!names) continue
        const children = names
          .slice()
          .sort()
          .filter((name) => !skipped.has(name) && !(dir === '/' && skippedRoot.has(name)))
        for (const name of children) {
          const child = join(dir, name)
          if (seen.has(child)) continue
          seen.add(child)
          next.push(child)
        }
      }
      frontier = next
    }
    if (flush) await readQueued(pending)
  }
  const sources = [...ctx.args, ...(stdin ? [stdin] : [])]
  for (const arg of ctx.args)
    if (!arg.startsWith('-') && arg !== '/') {
      const path = ctx.resolve(arg)
      const stat = await ctx.fs.stat(path).catch(() => null)
      if (!stat) continue
      if (manifestOnly && stat.kind === 'file' && stat.size <= 16_384) {
        seen.add(path)
        const data = await ctx.fs.read(path).catch(() => null)
        if (data) {
          files.set(path, data)
          modes[path] = stat.mode & 0o777
          if (path.endsWith('.py')) sources.push(decode(data))
        }
      } else {
        await visit([path])
        if (stat.kind === 'file' && path.endsWith('.py')) {
          const cached = files.get(path)
          sources.push(cached ? decode(cached) : ((await readText(ctx.fs, path)) ?? ''))
        }
      }
    }
  const pending: { mode: number | undefined; path: string }[] = []
  const reserved = { bytes }
  const literals: string[] = []
  for (const source of sources)
    for (const match of source.matchAll(/["'](\/[^"'\n*?]+)["']/g))
      if (match[1] !== '/' && !match[1]!.startsWith('/dev/') && !match[1]!.startsWith('/proc/'))
        literals.push(match[1]!.replace(/\/+$/, ''))
  if (literals.length) await visit(literals, false, pending, reserved)
  if (ctx.cwd !== '/') await visit([ctx.cwd], false, pending, reserved)
  await visit([sitePackages], false, pending, reserved)
  await visit(['/'], false, pending, reserved)
  await readQueued(pending)
  return { dirs, files, left, links, manifest, modes }
}

async function runSci(
  ctx: CommandContext,
  sci: Sci,
  run: Parameters<typeof executeRust>[2],
): Promise<number> {
  if (sci.module) {
    const sciResolved = WasmModule.peek(sci.module)
    const sciModulePromise = WasmModule.resolve(sci.module)
    const sciEagerData =
      sciResolved && !RustPython.needsImage(sciResolved)
        ? undefined
        : startPreparedData({ data: sci.data })
    const compiled = await sciModulePromise
    const missing = await rustImage({ data: sci.data }, compiled, sciEagerData)
    if (missing) {
      ctx.stderr.write(missing.replace('python.data', 'python-polars.data') + '\n')
      return 126
    }
    const status = await executeRust(ctx, compiled, { ...run, sci: undefined })
    return status === 'sci' ? 127 : status
  }
  const cap = sci.sendBytes ?? ctx.limits.maxMemoryBytes
  const demandPaged = sci.demandPaged === true
  const { dirs, files, left, links, manifest, modes } = await gather(
    ctx,
    cap,
    run.stdin,
    demandPaged,
  )
  if (!demandPaged && left) {
    ctx.stderr.write(
      'python3: the scientific interpreter was not dispatched: ' +
        left +
        ' files exceed sendBytes=' +
        cap +
        '\n',
    )
    return 1
  }
  const vfs = demandPaged
    ? {
        read: (path: string) => ctx.fs.read(path).catch(() => null),
      }
    : undefined
  let result
  try {
    result = await sci.run(
      {
        argv: ctx.args,
        ...(run.cpuMs === undefined ? {} : { cpuMs: run.cpuMs }),
        cwd: ctx.cwd,
        ...(dirs.size ? { dirs: [...dirs].sort() } : {}),
        env: { ...ctx.env, PWD: ctx.cwd },
        files: [...files],
        ...(links.size ? { links: [...links] } : {}),
        ...(manifest.length ? { manifest } : {}),
        memory: ctx.limits.maxMemoryBytes,
        ...(Object.keys(modes).length ? { modes } : {}),
        stdin: encode(run.stdin),
        ...(run.stepsPerMs === undefined ? {} : { stepsPerMs: run.stepsPerMs }),
        timeMs: ctx.limits.timeoutMs,
      },
      ctx.signal,
      run.host && spawner(ctx, run.host),
      vfs,
    )
  } catch (error) {
    if (ctx.signal.aborted) return 130
    ctx.stderr.write(
      'python3: the scientific interpreter failed: ' +
        (error instanceof Error ? error.message : String(error)) +
        '\n',
    )
    return 1
  }
  await write(ctx.fs, result)
  ctx.stdout.write(result.stdout)
  ctx.stderr.write(result.stderr)
  return result.status
}

type Written = Omit<SpawnResult, 'status' | 'stderr' | 'stdout'>

// Applies the files a remote run (or a command it started) changed to this shell's workspace.
async function write(fs: FileSystem, result: Written): Promise<void> {
  for (const path of [...(result.deleted ?? [])].sort((a, b) => b.length - a.length))
    await erase(fs, path).catch((error) => {
      if (!(error instanceof FsError)) throw error
    })
  const allDirs = new Set<string>()
  const addDirTree = (dir: string) => {
    let cur = dir
    while (cur && cur !== '/' && !allDirs.has(cur)) {
      allDirs.add(cur)
      cur = parentOf(cur)
    }
  }
  for (const dir of result.dirs ?? []) addDirTree(dir)
  for (const [path] of result.files) addDirTree(parentOf(path))
  const writtenModes = new Set<string>()
  if (fs.writeMany && (result.files.length > 0 || allDirs.size > 0)) {
    for (const [path] of result.files) {
      const isLink = fs.readlink
        ? (await fs.readlink(path)) !== null
        : (await fs.lstat?.(path))?.kind === 'symlink'
      if (isLink) await fs.remove(path)
    }
    const now = Date.now()
    const newFiles = result.files.map(([path, data]) => {
      writtenModes.add(path)
      return {
        data,
        mode: (result.modes?.[path] ?? 0o644) & 0o777,
        mtime: now,
        path,
      }
    })
    await fs.writeMany([...allDirs].sort(), newFiles)
  } else {
    for (const dir of result.dirs ?? []) {
      await mkdirs(fs, dir)
    }
    for (const [path, data] of result.files) {
      await breathe()
      await mkdirs(fs, parentOf(path))
      if ((await fs.lstat?.(path))?.kind === 'symlink') await fs.remove(path)
      await fs.write(path, data)
    }
  }
  for (const [path, target] of result.links ?? []) {
    await mkdirs(fs, parentOf(path))
    await fs.remove(path).catch(() => {})
    await fs.symlink?.(target, path)
  }
  for (const [path, mode] of Object.entries(result.modes ?? {})) {
    if (writtenModes.has(path)) continue
    await fs.chmod?.(path, mode & 0o777)
  }
}

const marks: Record<string, (args: unknown[], touched: Set<string>, moved: Set<string>) => void> = {
  chmod: ([path], touched) => void touched.add(path as string),
  link: ([, path], touched) => void touched.add(path as string),
  mkdir: ([path], touched) => void touched.add(path as string),
  remove: ([path], touched) => void touched.add(path as string),
  rename: ([from, to], touched, moved) => {
    touched.add(from as string)
    moved.add(to as string)
  },
  symlink: ([, path], touched) => void touched.add(path as string),
  write: ([path], touched) => void touched.add(path as string),
  writeMany: ([dirs, files], touched) => {
    for (const dir of dirs as string[]) touched.add(dir)
    for (const file of files as { path: string }[]) touched.add(file.path)
  },
}

// The workspace as a command sees it, noting every path the command changes.
function noting<T extends object>(fs: T, touched: Set<string>, moved: Set<string>): T {
  return new Proxy(fs, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown
      if (key === 'sync') return value && noting(value as object, touched, moved)
      if (typeof value !== 'function') return value
      const mark = typeof key === 'string' ? marks[key] : undefined
      return (...args: unknown[]) => {
        mark?.(args, touched, moved)
        return (value as (...args: unknown[]) => unknown).apply(target, args)
      }
    },
  })
}

async function changed(fs: FileSystem, touched: Set<string>, moved: Set<string>): Promise<Written> {
  const files: [string, Uint8Array][] = []
  const dirs: string[] = []
  const links: [string, string][] = []
  const modes: Record<string, number> = {}
  const deleted: string[] = []
  const toRead: { mode: number; path: string }[] = []
  const statBatch = async (paths: string[]) =>
    !fs.lstat && fs.statMany
      ? fs.statMany(paths)
      : Promise.all(paths.map((p) => (fs.lstat ? fs.lstat(p) : fs.stat(p)).catch(() => null)))
  const processLevel = async (paths: string[], deep: boolean): Promise<void> => {
    if (!paths.length) return
    const stats = await statBatch(paths)
    const nextDirs: string[] = []
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i]!
      const stat = stats[i]
      if (!stat) {
        deleted.push(path)
        continue
      }
      if (stat.kind === 'directory') {
        dirs.push(path)
        if (deep) nextDirs.push(path)
      } else if (stat.kind === 'symlink') {
        const target = stat.target ?? (await fs.readlink?.(path))
        if (target) links.push([path, target])
      } else {
        toRead.push({ mode: stat.mode & 0o777, path })
      }
    }
    if (deep && nextDirs.length) {
      const lists = fs.listMany
        ? await fs.listMany(nextDirs)
        : await Promise.all(nextDirs.map((d) => fs.list(d).catch(() => null)))
      const children: string[] = []
      for (let i = 0; i < nextDirs.length; i++) {
        const dir = nextDirs[i]!
        for (const name of lists[i] ?? []) children.push(join(dir, name))
      }
      await processLevel(children, true)
    }
  }
  const shallow = [...touched].filter((path) => !moved.has(path))
  await processLevel(shallow, false)
  await processLevel([...moved], true)
  if (toRead.length) {
    const paths = toRead.map((item) => item.path)
    const dataList = fs.readMany
      ? await fs.readMany(paths)
      : await Promise.all(paths.map((p) => fs.read(p).catch(() => null)))
    for (let i = 0; i < toRead.length; i++) {
      const data = dataList[i]
      if (!data) continue
      files.push([toRead[i]!.path, data])
      modes[toRead[i]!.path] = toRead[i]!.mode
    }
  }
  return {
    ...(deleted.length ? { deleted } : {}),
    ...(dirs.length ? { dirs: dirs.sort() } : {}),
    files,
    ...(links.length ? { links } : {}),
    ...(Object.keys(modes).length ? { modes } : {}),
  }
}

// Runs the commands a remote python3 run starts in this shell, on its workspace: the files the script
// changed first, then the command, then the files the command changed go back to the run.
function spawner(ctx: CommandContext, host: Host): Spawn {
  return async (request) => {
    await write(ctx.fs, request)
    const touched = new Set<string>()
    const moved = new Set<string>()
    const exited = await host.run({
      cwd: request.cwd,
      env: request.env,
      fs: noting(ctx.fs, touched, moved),
      script: request.script,
      signal: ctx.signal,
      stdin: request.stdin,
    })
    return { ...exited, ...(await changed(ctx.fs, touched, moved)) }
  }
}
