import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchCrates, root } from './wasm.mjs'

export const pin = JSON.parse(readFileSync(join(root, 'psh-revision.json'), 'utf8'))

const paths = [
  'Cargo.toml',
  'Cargo.lock',
  'crates/core/bytes',
  'crates/core/compression',
  'crates/core/digest',
  'crates/core/memchr',
  'crates/core/shell',
  'crates/core/sys',
  'crates/core/windows-sys',
  'crates/patches/djs/Cargo.toml',
  'crates/patches/djs/crates/djs-libm',
  'crates/patches/psh',
]
const workspace = join('crates', 'patches', 'psh')

function run(command, cwd, env = process.env) {
  const result = spawnSync(command[0], command.slice(1), { cwd, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function source() {
  if (process.env.NANOCODE_PSH_SOURCE) return process.env.NANOCODE_PSH_SOURCE

  const directory = join(root, 'target', 'psh-source', pin.revision)
  if (existsSync(join(directory, workspace, 'Cargo.toml'))) return directory

  const sdk = join(root, '..', 'nanocodex')
  const held = spawnSync('git', ['cat-file', '-e', pin.revision + '^{commit}'], { cwd: sdk })
  if (held.status !== 0) run(['git', 'fetch', '--depth', '1', pin.repository, pin.revision], sdk)

  const partial = directory + '.partial'
  rmSync(partial, { recursive: true, force: true })
  mkdirSync(partial, { recursive: true })
  run(
    [
      'sh',
      '-c',
      'revision=$1; shift; git archive "$revision" "$@" | tar -x -C "$0"',
      partial,
      pin.revision,
      ...paths,
    ],
    sdk,
  )
  renameSync(partial, directory)
  return directory
}

function nightlySysroot() {
  if (process.env.NANOCODE_BUILD_STD === '0') return null
  const probe = spawnSync(
    'rustc',
    ['+nightly', '-Z', 'unstable-options', '-C', 'panic=immediate-abort', '--print', 'sysroot'],
    { encoding: 'utf8' },
  )
  const path = probe.status === 0 ? probe.stdout.trim() : ''
  if (path && existsSync(join(path, 'lib', 'rustlib', 'src', 'rust', 'library', 'Cargo.toml')))
    return path
  if (process.env.NANOCODE_BUILD_STD === '1') {
    console.error(
      'NANOCODE_BUILD_STD=1 requires rustc +nightly with rust-src and -C panic=immediate-abort',
    )
    process.exit(1)
  }
  return null
}

export function build() {
  const target = join(root, 'target', 'psh')
  const directory = join(source(), workspace)
  fetchCrates(directory)
  const nightly = nightlySysroot()
  const sysroot =
    nightly ?? spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).stdout.trim()
  const toolchainArgs = nightly ? ['+nightly'] : []
  const buildStdArgs = nightly
    ? ['-Z', 'build-std=std,panic_abort', '-Z', 'build-std-features=optimize_for_size']
    : []
  const nightlyFlags = nightly ? ['-Z unstable-options', '-C panic=immediate-abort'] : []
  const cargoHome = process.env.CARGO_HOME || join(homedir(), '.cargo')
  const rustflags = [
    process.env.RUSTFLAGS,
    '--remap-path-prefix=' + directory + '=/psh',
    '--remap-path-prefix=' + cargoHome + '=/cargo',
    sysroot ? '--remap-path-prefix=' + sysroot + '=/rust' : '',
    '-C target-feature=+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext,+mutable-globals,+multivalue,+reference-types,+extended-const,+relaxed-simd',
    '-C link-arg=--merge-data-segments',
    ...nightlyFlags,
  ]
    .filter(Boolean)
    .join(' ')
  run(
    [
      'cargo',
      ...toolchainArgs,
      'build',
      '--locked',
      '--offline',
      '-p',
      'psh-wasm-core',
      '--target',
      'wasm32-unknown-unknown',
      '--profile',
      'wasm',
      '--target-dir',
      target,
      ...buildStdArgs,
    ],
    directory,
    { ...process.env, RUSTFLAGS: rustflags },
  )
  return join(target, 'wasm32-unknown-unknown', 'wasm', 'psh_wasm_core.wasm')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(build())
