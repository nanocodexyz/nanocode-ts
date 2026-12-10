import {
  FsError,
  normalize,
  type FileStat,
  type LinkStat,
  type SyncFileSystem,
} from '../../FileSystem.ts'
import { encode, parentOf } from '../Fs.ts'
import * as Bio from './bio.ts'
import * as Crypto from './crypto.ts'
import * as Extra from './extra.ts'
import * as Gemmi from './gemmi.ts'
import * as Lxml from './lxml.ts'
import * as Pydantic from './pydantic.ts'
import * as Pytest from './pytest.ts'
import * as Rdkit from './rdkit.ts'
import * as ScipyCore from './scipy-core.ts'
import * as ScipyNum from './scipy-num.ts'
import * as ScipyStats from './scipy-stats.ts'
import * as Shapely from './shapely.ts'

export const sitePackages = '/usr/local/lib/python3.14/site-packages'

export type EmbeddedPackage = {
  aliases?: readonly string[] | undefined
  files: Record<string, string>
  name: string
  summary: string
  version: string
}

export const embeddedPackages: readonly EmbeddedPackage[] = [
  {
    aliases: ['pytest-json-ctrf'],
    files: Pytest.files,
    name: 'pytest',
    summary: 'Embedded pytest test runner with --ctrf support',
    version: '9.1.1',
  },
  {
    files: { ...ScipyCore.files, ...ScipyStats.files, ...ScipyNum.files },
    name: 'scipy',
    summary:
      'Embedded numpy-backed SciPy core (stats, spatial, optimize, linalg, sparse, signal, integrate, interpolate, ndimage, special, io, fft, cluster)',
    version: '1.16.1',
  },
  {
    aliases: ['pycryptodome', 'pycryptodomex'],
    files: Crypto.files,
    name: 'cryptography',
    summary: 'Embedded pure-Python cryptography and PyCryptodome (Crypto) primitives',
    version: '44.0.0',
  },
  {
    files: Lxml.files,
    name: 'lxml',
    summary: 'Embedded lxml.etree and lxml.html over stdlib XML/HTML parsers',
    version: '6.0.0',
  },
  {
    files: Bio.files,
    name: 'biopython',
    summary: 'Embedded Bio.PDB, Bio.Seq, Bio.SeqIO, Bio.SeqUtils and Bio.Align',
    version: '1.85',
  },
  {
    aliases: ['rdkit-pypi'],
    files: Rdkit.files,
    name: 'rdkit',
    summary:
      'Embedded pure-Python rdkit.Chem V2000 MOL parser, SMARTS matcher, and rdMolTransforms',
    version: '2024.09.1',
  },
  {
    files: Shapely.files,
    name: 'shapely',
    summary: 'Embedded 2D computational geometry (Point, LineString, Polygon, STRtree)',
    version: '2.1.2',
  },
  {
    files: Gemmi.files,
    name: 'gemmi',
    summary: 'Embedded CIF reader and crystallographic unit cell symmetry expander',
    version: '0.7.5',
  },
  {
    aliases: ['pydantic-core'],
    files: Pydantic.files,
    name: 'pydantic',
    summary: 'Embedded pure-Python Pydantic v2 and pydantic_core shim',
    version: '2.10.6',
  },
  {
    aliases: [
      'orjson',
      'psutil',
      'rtree',
      'statsmodels',
      'pytest-asyncio',
      'pytest-subtests',
      'pytest-timeout',
      'pytest-xdist',
    ],
    files: Extra.files,
    name: 'pypdfium2',
    summary: 'Embedded pypdfium2, psutil, rtree and statsmodels.stats.multitest shims',
    version: '4.30.0',
  },
]

function normalizeDist(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-')
}

function distDirName(name: string, version: string): string {
  return name.replace(/[-_.]+/g, '_') + '-' + version + '.dist-info'
}

type PackageSlot =
  | { readonly kind: 'cold'; readonly pkg: EmbeddedPackage }
  | { readonly kind: 'indexed' }

type VirtualTree = {
  dirs: Map<string, string[]>
  dists: Map<string, { name: string; summary: string; version: string }>
  encoded: Map<string, Uint8Array>
  files: Map<string, string>
  materialized: boolean
  roots: Map<string, PackageSlot[]>
  slots: PackageSlot[]
}

let cachedTree: VirtualTree | undefined
const cachedExtraTrees = new WeakMap<readonly EmbeddedPackage[], VirtualTree>()

const sitePrefix = sitePackages + '/'

function indexSlot(vt: VirtualTree, slot: PackageSlot, index: number): void {
  if (slot.kind === 'indexed') return
  const pkg = slot.pkg
  vt.slots[index] = { kind: 'indexed' }
  const dirSets = new Map<string, Set<string>>()
  const registerFile = (fullPath: string, body: string) => {
    const clean = normalize(fullPath)
    vt.files.set(clean, body)
    let cur = clean
    for (;;) {
      const parent = parentOf(cur)
      if (parent === cur) break
      const name = cur.slice(parent === '/' ? 1 : parent.length + 1)
      let set = dirSets.get(parent)
      if (!set) {
        set = new Set<string>(vt.dirs.get(parent) ?? [])
        dirSets.set(parent, set)
      }
      set.add(name)
      cur = parent
    }
  }
  const distDir = sitePrefix + distDirName(pkg.name, pkg.version)
  registerFile(
    distDir + '/METADATA',
    'Metadata-Version: 2.1\nName: ' +
      pkg.name +
      '\nVersion: ' +
      pkg.version +
      '\nSummary: ' +
      pkg.summary +
      '\n',
  )
  registerFile(distDir + '/INSTALLER', 'nanocode\n')
  for (const alias of pkg.aliases ?? []) {
    const aliasDir = sitePrefix + distDirName(alias, pkg.version)
    registerFile(
      aliasDir + '/METADATA',
      'Metadata-Version: 2.1\nName: ' +
        alias +
        '\nVersion: ' +
        pkg.version +
        '\nSummary: ' +
        pkg.summary +
        '\n',
    )
    registerFile(aliasDir + '/INSTALLER', 'nanocode\n')
  }
  for (const [rel, body] of Object.entries(pkg.files)) registerFile(sitePrefix + rel, body)
  for (const [dir, entries] of dirSets) vt.dirs.set(dir, [...entries].sort())
}

function ensurePath(vt: VirtualTree, path: string): void {
  if (vt.materialized || !path.startsWith(sitePrefix)) return
  const rest = path.slice(sitePrefix.length)
  const slash = rest.indexOf('/')
  const top = slash === -1 ? rest : rest.slice(0, slash)
  const bucket = vt.roots.get(top)
  if (!bucket) return
  for (const slot of bucket) {
    if (slot.kind === 'cold') {
      const idx = vt.slots.indexOf(slot)
      if (idx !== -1) indexSlot(vt, slot, idx)
    }
  }
  vt.roots.delete(top)
  if (vt.roots.size === 0) vt.materialized = true
}

function ensureAll(vt: VirtualTree): void {
  if (vt.materialized) return
  for (let i = 0; i < vt.slots.length; i++) {
    const slot = vt.slots[i]!
    if (slot.kind === 'cold') indexSlot(vt, slot, i)
  }
  vt.roots.clear()
  vt.materialized = true
}

function readVirtual(vt: VirtualTree, path: string): Uint8Array | undefined {
  ensurePath(vt, path)
  let data = vt.encoded.get(path)
  if (data !== undefined) return data
  const body = vt.files.get(path)
  if (body === undefined) return undefined
  data = encode(body)
  vt.encoded.set(path, data)
  return data
}

function buildTree(packages: readonly EmbeddedPackage[]): VirtualTree {
  const files = new Map<string, string>()
  const encoded = new Map<string, Uint8Array>()
  const dirs = new Map<string, string[]>()
  const dists = new Map<string, { name: string; summary: string; version: string }>()
  const roots = new Map<string, PackageSlot[]>()
  const slots: PackageSlot[] = []
  const siteEntries = new Set<string>()

  const addRoot = (top: string, slot: PackageSlot) => {
    siteEntries.add(top)
    let bucket = roots.get(top)
    if (!bucket) {
      bucket = []
      roots.set(top, bucket)
    }
    if (!bucket.includes(slot)) bucket.push(slot)
  }

  for (const pkg of packages) {
    const meta = { name: pkg.name, summary: pkg.summary, version: pkg.version }
    dists.set(normalizeDist(pkg.name), meta)
    const slot: PackageSlot = { kind: 'cold', pkg }
    slots.push(slot)
    addRoot(distDirName(pkg.name, pkg.version), slot)
    for (const alias of pkg.aliases ?? []) {
      dists.set(normalizeDist(alias), { name: alias, summary: pkg.summary, version: pkg.version })
      addRoot(distDirName(alias, pkg.version), slot)
    }
    for (const rel of Object.keys(pkg.files)) {
      const slash = rel.indexOf('/')
      addRoot(slash === -1 ? rel : rel.slice(0, slash), slot)
    }
  }

  let cur = sitePackages
  dirs.set(cur, [...siteEntries].sort())
  for (;;) {
    const parent = parentOf(cur)
    if (parent === cur) break
    const name = cur.slice(parent === '/' ? 1 : parent.length + 1)
    dirs.set(parent, [name])
    cur = parent
  }

  return { dirs, dists, encoded, files, materialized: false, roots, slots }
}

function tree(extra?: readonly EmbeddedPackage[]): VirtualTree {
  if (!extra?.length) {
    cachedTree ??= buildTree(embeddedPackages)
    return cachedTree
  }
  const cached = cachedExtraTrees.get(extra)
  if (cached) return cached
  const built = buildTree([...embeddedPackages, ...extra])
  cachedExtraTrees.set(extra, built)
  return built
}

export function embeddedDist(
  key: string,
  extra?: readonly EmbeddedPackage[],
): { name: string; summary: string; version: string } | undefined {
  return tree(extra).dists.get(normalizeDist(key))
}

export function embeddedDistKeys(extra?: readonly EmbeddedPackage[]): readonly string[] {
  const packages = extra?.length ? [...embeddedPackages, ...extra] : embeddedPackages
  const keys: string[] = []
  for (const pkg of packages) {
    keys.push(normalizeDist(pkg.name))
    for (const alias of pkg.aliases ?? []) keys.push(normalizeDist(alias))
  }
  return keys
}

export function embeddedDistList(extra?: readonly EmbeddedPackage[]): readonly {
  key: string
  name: string
  summary: string
  version: string
}[] {
  return [...tree(extra).dists.entries()].map(([key, value]) => ({ key, ...value }))
}

export function embeddedFileMap(): ReadonlyMap<string, Uint8Array> {
  const vt = tree()
  ensureAll(vt)
  if (vt.encoded.size < vt.files.size) {
    for (const path of vt.files.keys()) readVirtual(vt, path)
  }
  return vt.encoded
}

function ensureParents(base: SyncFileSystem, path: string): void {
  const parent = parentOf(path)
  if (parent === path) return
  if (!base.stat(parent)) {
    ensureParents(base, parent)
    try {
      base.mkdir(parent)
    } catch {}
  }
}

export function embeddedOverlay(
  base: SyncFileSystem,
  extra?: readonly EmbeddedPackage[],
): SyncFileSystem {
  const vt = tree(extra)
  const deleted = new Set<string>()
  const isDeleted = (path: string): boolean => {
    if (deleted.has(path)) return true
    for (const d of deleted) if (path.startsWith(d + '/')) return true
    return false
  }
  const vstat = (path: string): FileStat | null => {
    if (isDeleted(path)) return null
    ensurePath(vt, path)
    const data = readVirtual(vt, path)
    if (data) return { kind: 'file', size: data.length, mtime: 0, mode: 0o644 }
    if (vt.dirs.has(path)) return { kind: 'directory', size: 0, mtime: 0, mode: 0o755 }
    return null
  }
  return {
    stat(path) {
      const clean = normalize(path)
      return base.stat(clean) ?? vstat(clean)
    },
    ...(base.lstat
      ? {
          lstat(path): LinkStat | null {
            const clean = normalize(path)
            return base.lstat!(clean) ?? vstat(clean)
          },
        }
      : {}),
    read(path) {
      const clean = normalize(path)
      try {
        return base.read(clean)
      } catch (error) {
        if (error instanceof FsError && error.code === 'EIO') throw error
        if (!isDeleted(clean)) {
          const data = readVirtual(vt, clean)
          if (data) return data
        }
        throw error
      }
    },
    list(path) {
      const clean = normalize(path)
      ensurePath(vt, clean)
      let real: string[] | undefined
      try {
        real = base.list(clean)
      } catch (error) {
        if (error instanceof FsError && error.code === 'EIO') throw error
        if (!vt.dirs.has(clean) || isDeleted(clean)) throw error
      }
      const virt = isDeleted(clean) ? undefined : vt.dirs.get(clean)
      if (!virt) return real ?? []
      const merged = new Set<string>(real ?? [])
      const prefix = clean === '/' ? '/' : clean + '/'
      for (const name of virt) {
        if (!isDeleted(prefix + name)) merged.add(name)
      }
      return [...merged].sort()
    },
    mkdir(path) {
      const clean = normalize(path)
      deleted.delete(clean)
      ensureParents(base, clean)
      if (!base.stat(clean)) base.mkdir(clean)
    },
    write(path, data, append) {
      const clean = normalize(path)
      deleted.delete(clean)
      ensureParents(base, clean)
      if (append && !base.stat(clean) && vt.files.has(clean)) {
        const existing = readVirtual(vt, clean)!
        const joined = new Uint8Array(existing.length + data.length)
        joined.set(existing, 0)
        joined.set(data, existing.length)
        base.write(clean, joined, false)
        return
      }
      base.write(clean, data, append)
    },
    remove(path) {
      const clean = normalize(path)
      deleted.add(clean)
      try {
        base.remove(clean)
      } catch (error) {
        if (!vt.files.has(clean) && !vt.dirs.has(clean)) throw error
      }
    },
    rename(from, to) {
      const src = normalize(from)
      const dst = normalize(to)
      deleted.delete(dst)
      if (!base.stat(src) && vt.files.has(src) && !isDeleted(src)) {
        ensureParents(base, dst)
        base.write(dst, readVirtual(vt, src)!)
        deleted.add(src)
        return
      }
      ensureParents(base, dst)
      base.rename(src, dst)
      if (vt.files.has(src) || vt.dirs.has(src)) deleted.add(src)
    },
    ...(base.chmod
      ? {
          chmod(path, mode) {
            const clean = normalize(path)
            if (base.stat(clean)) base.chmod!(clean, mode)
            else if (!vstat(clean)) throw new FsError('ENOENT', clean)
          },
        }
      : {}),
    ...(base.utimes
      ? {
          utimes(path, mtime) {
            const clean = normalize(path)
            if (base.stat(clean)) base.utimes!(clean, mtime)
            else if (!vstat(clean)) throw new FsError('ENOENT', clean)
          },
        }
      : {}),
    ...(base.symlink ? { symlink: (target, path) => base.symlink!(target, path) } : {}),
    ...(base.readlink ? { readlink: (path) => base.readlink!(path) } : {}),
    ...(base.link ? { link: (existing, path) => base.link!(existing, path) } : {}),
    ...(base.links ? { links: (path, follow) => base.links!(path, follow) } : {}),
  }
}
