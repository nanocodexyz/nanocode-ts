import { FsError, type FileStat, type SyncFileSystem } from '../../FileSystem.ts'

export const sitePackages = '/usr/local/lib/python3.14/site-packages'

export type EmbeddedPackage = {
  readonly aliases?: readonly string[] | undefined
  readonly files: Record<string, string>
  readonly name: string
  readonly summary: string
  readonly version: string
}

export type EmbeddedOverlay = SyncFileSystem & {
  fetch(): Promise<boolean>
  missed(): boolean
}

type LoaderState =
  | { readonly kind: 'loaded'; readonly files: Record<string, string> }
  | { readonly kind: 'loading'; readonly promise: Promise<Record<string, string>> }
  | { readonly kind: 'unloaded' }

type BuiltinSpec = {
  readonly aliases?: readonly string[] | undefined
  readonly deps?: readonly string[] | undefined
  readonly entries: readonly string[]
  readonly load: () => Promise<Record<string, string>>
  readonly name: string
  state: LoaderState
  readonly summary: string
  readonly version: string
}

const builtins: readonly BuiltinSpec[] = [
  {
    deps: ['pypdfium2'],
    entries: ['pytest'],
    load: () => import('./pytest.ts').then((mod) => mod.files),
    name: 'pytest',
    state: { kind: 'unloaded' },
    summary: 'pytest: simple powerful testing with Python',
    version: '8.3.0',
  },
  {
    entries: ['scipy'],
    load: async () => {
      const [core, stats, num] = await Promise.all([
        import('./scipy-core.ts'),
        import('./scipy-stats.ts'),
        import('./scipy-num.ts'),
      ])
      return { ...core.files, ...stats.files, ...num.files }
    },
    name: 'scipy',
    state: { kind: 'unloaded' },
    summary: 'Fundamental algorithms for scientific computing in Python',
    version: '1.14.0',
  },
  {
    aliases: ['pycryptodome', 'pycryptodomex'],
    entries: ['Crypto', '_nanocode_crypto.py', 'cryptography'],
    load: () => import('./crypto.ts').then((mod) => mod.files),
    name: 'cryptography',
    state: { kind: 'unloaded' },
    summary: 'cryptography provides cryptographic recipes and primitives to Python developers',
    version: '43.0.0',
  },
  {
    entries: ['lxml'],
    load: () => import('./lxml.ts').then((mod) => mod.files),
    name: 'lxml',
    state: { kind: 'unloaded' },
    summary: 'Powerful and Pythonic XML processing library',
    version: '5.3.0',
  },
  {
    entries: ['Bio'],
    load: () => import('./bio.ts').then((mod) => mod.files),
    name: 'biopython',
    state: { kind: 'unloaded' },
    summary: 'Freely available tools for computational molecular biology',
    version: '1.84',
  },
  {
    aliases: ['rdkit-pypi'],
    entries: ['rdkit'],
    load: () => import('./rdkit.ts').then((mod) => mod.files),
    name: 'rdkit',
    state: { kind: 'unloaded' },
    summary: 'A collection of cheminformatics and machine-learning software',
    version: '2024.3.5',
  },
  {
    entries: ['shapely'],
    load: () => import('./shapely.ts').then((mod) => mod.files),
    name: 'shapely',
    state: { kind: 'unloaded' },
    summary: 'Manipulation and analysis of geometric objects',
    version: '2.0.6',
  },
  {
    entries: ['gemmi'],
    load: () => import('./gemmi.ts').then((mod) => mod.files),
    name: 'gemmi',
    state: { kind: 'unloaded' },
    summary: 'Library for structural biology',
    version: '0.6.7',
  },
  {
    aliases: ['pydantic-core'],
    entries: ['pydantic', 'pydantic_core'],
    load: () => import('./pydantic.ts').then((mod) => mod.files),
    name: 'pydantic',
    state: { kind: 'unloaded' },
    summary: 'Data validation using Python type hints',
    version: '2.9.0',
  },
  {
    aliases: ['orjson', 'psutil', 'pytest-asyncio', 'rtree', 'statsmodels'],
    entries: [
      '_nanocode_curl_adapter.py',
      '_nanocode_site_hooks_impl.py',
      'ctypes.py',
      'curses',
      'fcntl.py',
      'grp.py',
      'mmap.py',
      'orjson.py',
      'psutil.py',
      'pwd.py',
      'pypdfium2',
      'pytest_asyncio',
      'resource.py',
      'rtree',
      'ssl.py',
      'statsmodels',
      'termios.py',
      'tty.py',
    ],
    load: () => import('./extra.ts').then((mod) => mod.files),
    name: 'pypdfium2',
    state: { kind: 'unloaded' },
    summary: 'Python bindings to PDFium',
    version: '4.30.0',
  },
]

const builtinByName = new Map<string, BuiltinSpec>()
const builtinByEntry = new Map<string, BuiltinSpec>()
const eagerSiteFiles: Record<string, string> = {
  '_nanocode_site_hooks.py':
    "import sys\n\n_H = frozenset(('os', 'signal', 'ctypes', 'pandas.compat._optional', 'requests.adapters'))\n_B = frozenset(('numpy', 'scipy', 'pandas', 'matplotlib', 'PIL', 'lxml', 'yaml', 'cryptography', 'Bio', 'shapely', 'pydantic', 'pydantic_core', 'orjson'))\n_S = '/usr/local/lib/python3.14/site-packages'\n\nclass _HFinder:\n    _b = False\n    @classmethod\n    def find_spec(cls, name, path, target=None):\n        if cls._b: return None\n        if name in _H:\n            cls._b = True\n            try:\n                import _nanocode_site_hooks_impl as h\n                return h.find_hook(cls, name, path, target)\n            finally:\n                cls._b = False\n        if name.partition('.')[0] in _B:\n            for d in sys.path:\n                if d and d != _S:\n                    cls._b = True\n                    try:\n                        import _nanocode_site_hooks_impl as h\n                        return h.find_wheel(cls, name, path, target)\n                    finally:\n                        cls._b = False\n                    break\n        return None\n\ndef install():\n    for f in sys.meta_path:\n        g = getattr(getattr(f, 'find_spec', None), '__globals__', None)\n        if isinstance(g, dict) and isinstance(g.get('_stdlib'), set):\n            g['_stdlib'].difference_update(('mmap', 'pwd', 'grp', 'resource', 'ctypes', 'ssl', 'termios', 'tty', 'curses', 'fcntl'))\n    p = sys.modules.get('posix')\n    if p is not None and hasattr(p, '_is_core') and not getattr(p, '_nanocode_site_core', False):\n        o = p._is_core\n        def _sc_core(n, m, _o=o):\n            if _o(n, m): return True\n            f = getattr(m, '__file__', None)\n            return isinstance(f, str) and f.startswith('/usr/local/lib/python')\n        p._is_core = _sc_core\n        p._nanocode_site_core = True\n    if 'os' in sys.modules or 'signal' in sys.modules:\n        import _nanocode_site_hooks_impl as h\n        h.patch_loaded()\n    if _HFinder not in sys.meta_path:\n        sys.meta_path.insert(0, _HFinder)\n",
  'sitecustomize.py':
    "import sys\nif not getattr(sys, '_nc_sc', False):\n    sys._nc_sc = True\n    import _nanocode_site_hooks\n    _nanocode_site_hooks.install()\n",
}

const rootNames: string[] = ['sitecustomize']

for (const spec of builtins) {
  builtinByName.set(spec.name, spec)
  for (const entry of spec.entries) {
    builtinByEntry.set(entry, spec)
    const root = entry.endsWith('.py') ? entry.slice(0, -3) : entry
    if (!root.startsWith('_')) rootNames.push(root)
  }
}

export function embeddedRootNames(): readonly string[] {
  return rootNames
}

function addWithDeps(spec: BuiltinSpec, into: Set<BuiltinSpec>): void {
  if (into.has(spec)) return
  into.add(spec)
  for (const dep of spec.deps ?? []) {
    const target = builtinByName.get(dep)
    if (target) addWithDeps(target, into)
  }
}

function loadSpec(spec: BuiltinSpec): Promise<Record<string, string>> {
  if (spec.state.kind === 'loaded') return Promise.resolve(spec.state.files)
  if (spec.state.kind === 'loading') return spec.state.promise
  const promise = spec.load().then(
    (files) => {
      spec.state = { files, kind: 'loaded' }
      return files
    },
    (error) => {
      spec.state = { kind: 'unloaded' }
      throw error
    },
  )
  spec.state = { kind: 'loading', promise }
  return promise
}

export async function preloadEmbedded(hints: Iterable<string>): Promise<void> {
  const targets = new Set<BuiltinSpec>()
  for (const hint of hints) {
    const spec =
      builtinByEntry.get(hint) ??
      builtinByEntry.get(hint + '.py') ??
      builtinByName.get(normalizeKey(hint))
    if (spec && spec.state.kind !== 'loaded') addWithDeps(spec, targets)
  }
  if (!targets.size) return
  await Promise.all([...targets].map(loadSpec))
}

const encoder = new TextEncoder()
const overlayMtime = 1700000000000
const sitePrefix = sitePackages + '/'

type Tree = {
  readonly dirs: Map<string, Set<string>>
  readonly files: Map<string, Uint8Array>
  readonly indexed: Set<BuiltinSpec>
}

function ensureDir(dirs: Map<string, Set<string>>, dir: string): void {
  let cur = dir
  while (cur && cur !== '/') {
    if (!dirs.has(cur)) dirs.set(cur, new Set())
    const slash = cur.lastIndexOf('/')
    const parent = slash <= 0 ? '/' : cur.slice(0, slash)
    const name = cur.slice(slash + 1)
    let children = dirs.get(parent)
    if (!children) {
      children = new Set()
      dirs.set(parent, children)
    }
    children.add(name)
    cur = parent
  }
}

function addFile(tree: Tree, full: string, content: string): void {
  tree.files.set(full, encoder.encode(content))
  const slash = full.lastIndexOf('/')
  const dir = slash <= 0 ? '/' : full.slice(0, slash)
  const name = full.slice(slash + 1)
  ensureDir(tree.dirs, dir)
  tree.dirs.get(dir)!.add(name)
}

function indexFiles(tree: Tree, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) addFile(tree, sitePrefix + rel, content)
}

function addDistInfo(
  tree: Tree,
  pkg: {
    readonly aliases?: readonly string[] | undefined
    readonly name: string
    readonly summary: string
    readonly version: string
  },
): void {
  const distName = pkg.name.replace(/-/g, '_')
  const dist = sitePrefix + distName + '-' + pkg.version + '.dist-info'
  addFile(
    tree,
    dist + '/METADATA',
    'Metadata-Version: 2.1\nName: ' +
      pkg.name +
      '\nVersion: ' +
      pkg.version +
      '\nSummary: ' +
      pkg.summary +
      '\n',
  )
  addFile(tree, dist + '/INSTALLER', 'nanocode\n')
  for (const alias of pkg.aliases ?? []) {
    const aliasDist = sitePrefix + alias.replace(/-/g, '_') + '-' + pkg.version + '.dist-info'
    addFile(
      tree,
      aliasDist + '/METADATA',
      'Metadata-Version: 2.1\nName: ' +
        alias +
        '\nVersion: ' +
        pkg.version +
        '\nSummary: ' +
        pkg.summary +
        '\n',
    )
    addFile(tree, aliasDist + '/INSTALLER', 'nanocode\n')
  }
}

function buildTree(extra?: readonly EmbeddedPackage[]): Tree {
  const tree: Tree = {
    dirs: new Map([['/', new Set()]]),
    files: new Map(),
    indexed: new Set(),
  }
  ensureDir(tree.dirs, sitePackages)
  indexFiles(tree, eagerSiteFiles)
  const siteChildren = tree.dirs.get(sitePackages)!
  for (const spec of builtins) {
    addDistInfo(tree, spec)
    for (const entry of spec.entries) siteChildren.add(entry)
    if (spec.state.kind === 'loaded') {
      indexFiles(tree, spec.state.files)
      tree.indexed.add(spec)
    }
  }
  for (const pkg of extra ?? []) {
    addDistInfo(tree, pkg)
    indexFiles(tree, pkg.files)
  }
  return tree
}

function syncSpec(tree: Tree, spec: BuiltinSpec): void {
  if (spec.state.kind !== 'loaded' || tree.indexed.has(spec)) return
  indexFiles(tree, spec.state.files)
  tree.indexed.add(spec)
}

function ensurePath(tree: Tree, clean: string, pending: Set<BuiltinSpec>): void {
  if (!clean.startsWith(sitePrefix)) return
  const rest = clean.slice(sitePrefix.length)
  const slash = rest.indexOf('/')
  const top = slash === -1 ? rest : rest.slice(0, slash)
  const owner = builtinByEntry.get(top)
  if (!owner) return
  if (owner.state.kind === 'loaded') {
    syncSpec(tree, owner)
    return
  }
  addWithDeps(owner, pending)
  throw new FsError('EAGAIN', clean)
}

let cachedTree: Tree | undefined

function normalize(path: string): string {
  if (path === '/') return '/'
  return path.endsWith('/') ? path.slice(0, -1) : path
}

export function embeddedOverlay(
  base: SyncFileSystem,
  extra?: readonly EmbeddedPackage[],
): EmbeddedOverlay {
  let tree: Tree
  if (!extra?.length) {
    cachedTree ??= buildTree()
    tree = cachedTree
  } else {
    tree = buildTree(extra)
  }
  const deleted = new Set<string>()
  const pending = new Set<BuiltinSpec>()
  const isDeleted = (path: string): boolean => {
    if (deleted.has(path)) return true
    let cur = path
    while (cur.length > 1) {
      const slash = cur.lastIndexOf('/')
      cur = slash <= 0 ? '/' : cur.slice(0, slash)
      if (deleted.has(cur)) return true
    }
    return false
  }
  const vstat = (path: string): FileStat | null => {
    if (isDeleted(path)) return null
    ensurePath(tree, path, pending)
    const file = tree.files.get(path)
    if (file) return { kind: 'file', mode: 0o644, mtime: overlayMtime, size: file.length }
    if (tree.dirs.has(path)) return { kind: 'directory', mode: 0o755, mtime: overlayMtime, size: 0 }
    return null
  }
  const overlay: EmbeddedOverlay = {
    async fetch() {
      if (!pending.size) return false
      const specs = [...pending]
      pending.clear()
      await Promise.all(specs.map(loadSpec))
      for (const spec of specs) syncSpec(tree, spec)
      return true
    },
    list(path) {
      const clean = normalize(path)
      let baseEntries: string[] | undefined
      try {
        baseEntries = base.list(clean)
      } catch (error) {
        if (error instanceof FsError && (error.code === 'EIO' || error.code === 'EAGAIN'))
          throw error
      }
      if (!isDeleted(clean)) ensurePath(tree, clean, pending)
      const vEntries = isDeleted(clean) ? undefined : tree.dirs.get(clean)
      if (!baseEntries && !vEntries) throw new FsError('ENOENT', clean)
      const merged = new Set<string>(baseEntries ?? [])
      if (vEntries) {
        const prefix = clean === '/' ? '/' : clean + '/'
        for (const name of vEntries) if (!isDeleted(prefix + name)) merged.add(name)
      }
      return [...merged].sort()
    },
    missed: () => pending.size > 0,
    mkdir(path) {
      const clean = normalize(path)
      deleted.delete(clean)
      base.mkdir(clean)
    },
    read(path) {
      const clean = normalize(path)
      try {
        return base.read(clean)
      } catch (error) {
        if (error instanceof FsError && (error.code === 'EIO' || error.code === 'EAGAIN'))
          throw error
        if (!isDeleted(clean)) {
          ensurePath(tree, clean, pending)
          const data = tree.files.get(clean)
          if (data) return data
        }
        throw error
      }
    },
    remove(path) {
      const clean = normalize(path)
      deleted.add(clean)
      try {
        base.remove(clean)
      } catch (error) {
        if (!(error instanceof FsError && error.code === 'ENOENT')) throw error
      }
    },
    rename(from, to) {
      const cleanFrom = normalize(from)
      const cleanTo = normalize(to)
      deleted.delete(cleanTo)
      base.rename(cleanFrom, cleanTo)
    },
    stat(path) {
      const clean = normalize(path)
      const real = base.stat(clean)
      if (real) return real
      return vstat(clean)
    },
    write(path, data, append) {
      const clean = normalize(path)
      deleted.delete(clean)
      base.write(clean, data, append)
    },
  }
  if (base.chmod) overlay.chmod = (path, mode) => base.chmod!(path, mode)
  if (base.utimes) overlay.utimes = (path, mtime) => base.utimes!(path, mtime)
  if (base.lstat) {
    overlay.lstat = (path) => {
      const clean = normalize(path)
      const real = base.lstat!(clean)
      if (real) return real
      return vstat(clean)
    }
  }
  if (base.symlink)
    overlay.symlink = (target, path) => {
      deleted.delete(normalize(path))
      base.symlink!(target, path)
    }
  if (base.readlink) overlay.readlink = (path) => base.readlink!(path)
  if (base.link)
    overlay.link = (existing, path) => {
      deleted.delete(normalize(path))
      base.link!(existing, path)
    }
  if (base.hasLinks) overlay.hasLinks = () => base.hasLinks!()
  if (base.links) overlay.links = (path, follow) => base.links!(path, follow)
  return overlay
}

function normalizeKey(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-')
}

function distEntries(extra?: readonly EmbeddedPackage[]): readonly {
  readonly aliases?: readonly string[] | undefined
  readonly name: string
  readonly summary: string
  readonly version: string
}[] {
  return extra?.length ? [...builtins, ...extra] : builtins
}

export function embeddedDist(
  key: string,
  extra?: readonly EmbeddedPackage[],
): { readonly name: string; readonly version: string } | undefined {
  for (const pkg of distEntries(extra)) {
    if (normalizeKey(pkg.name) === key) return { name: pkg.name, version: pkg.version }
    for (const alias of pkg.aliases ?? [])
      if (normalizeKey(alias) === key) return { name: alias, version: pkg.version }
  }
  return undefined
}

export function embeddedDistKeys(extra?: readonly EmbeddedPackage[]): string[] {
  const keys: string[] = []
  for (const pkg of distEntries(extra)) {
    keys.push(normalizeKey(pkg.name))
    for (const alias of pkg.aliases ?? []) keys.push(normalizeKey(alias))
  }
  return keys
}

export function embeddedDistList(
  extra?: readonly EmbeddedPackage[],
): { readonly key: string; readonly name: string; readonly version: string }[] {
  const out: { readonly key: string; readonly name: string; readonly version: string }[] = []
  for (const pkg of distEntries(extra)) {
    out.push({ key: normalizeKey(pkg.name), name: pkg.name, version: pkg.version })
    for (const alias of pkg.aliases ?? [])
      out.push({ key: normalizeKey(alias), name: alias, version: pkg.version })
  }
  return out
}
