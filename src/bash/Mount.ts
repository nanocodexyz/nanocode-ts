import * as InstructionsCache from '../internal/InstructionsCache.ts'
import { FsError, normalize, type FileStat, type FileSystem, type NewFile } from './FileSystem.ts'
import { writeMany } from './internal/Fs.ts'
import { inside } from './internal/Prune.ts'

type Mount = { point: string; fs: FileSystem }

export function create(base: FileSystem, options: create.Options): FileSystem {
  const table: Mount[] = Object.entries(options.mounts)
    .map(([point, fs]) => ({ point: normalize(point), fs }))
    .filter((mount) => mount.point !== '/')
    .sort((a, b) => b.point.length - a.point.length)
  if (!table.length) return base
  const route = (path: string): { fs: FileSystem; path: string; point: string } => {
    for (const mount of table)
      if (inside(path, mount.point))
        return { fs: mount.fs, path: path.slice(mount.point.length) || '/', point: mount.point }
    return { fs: base, path, point: '' }
  }
  const full = (point: string, path: string) =>
    point ? (path === '/' ? point : point + path) : path
  const call = async <T>(
    path: string,
    run: (fs: FileSystem, path: string) => Promise<T>,
  ): Promise<T> => {
    const target = route(path)
    try {
      return await run(target.fs, target.path)
    } catch (error) {
      if (error instanceof FsError && target.point)
        throw new FsError(
          error.code,
          full(
            target.point,
            error.message.slice(0, error.message.lastIndexOf(': ')) || target.path,
          ),
        )
      throw error
    }
  }
  const ensureParents = async (paths: Iterable<string>) => {
    const needed: string[] = []
    const seen = new Set<string>()
    for (const path of paths) {
      if (route(path).point) continue
      let current = ''
      for (const part of path.split('/').filter(Boolean).slice(0, -1)) {
        current += '/' + part
        if (seen.has(current)) continue
        if (table.some((mount) => inside(mount.point, current))) {
          seen.add(current)
          needed.push(current)
        }
      }
    }
    if (!needed.length) return
    needed.sort()
    const stats = needed.length > 1 && base.statMany ? await base.statMany(needed) : undefined
    for (let i = 0; i < needed.length; i++) {
      const dir = needed[i]!
      if (!(stats ? stats[i] : await base.stat(dir))) await base.mkdir(dir)
    }
  }

  const parents = (path: string) => ensureParents([path])

  const change = async <T>(
    path: string,
    run: (fs: FileSystem, path: string) => Promise<T>,
  ): Promise<T> => {
    await parents(path)
    return call(path, run)
  }

  const points = (dir: string) =>
    table
      .filter(
        (mount) =>
          mount.point !== dir &&
          inside(mount.point, dir === '/' ? '' : dir) &&
          mount.point.slice(dir === '/' ? 1 : dir.length + 1).indexOf('/') < 0,
      )
      .map((mount) => mount.point.slice(mount.point.lastIndexOf('/') + 1))
  const directory: FileStat = { kind: 'directory', size: 0, mtime: 0, mode: 0o555 }
  const optional = <K extends 'chmod' | 'utimes' | 'readlink' | 'lstat'>(name: K) =>
    (base[name] || table.some((mount) => mount.fs[name])
      ? {
          [name]: (path: string, value?: number) =>
            call(path, (fs, inner) => {
              const method = fs[name] as
                | ((path: string, value?: number) => Promise<unknown>)
                | undefined
              if (method) return method.call(fs, inner, value)
              if (name === 'readlink') return Promise.resolve(null)
              if (name === 'lstat') return fs.stat(inner)
              return Promise.resolve()
            }),
        }
      : {}) as Partial<FileSystem>
  const mounted: FileSystem = {
    stat: async (path) =>
      (await call(path, (fs, inner) => fs.stat(inner))) ??
      (table.some((mount) => inside(mount.point, path === '/' ? '' : path)) ? directory : null),
    read: (path) => call(path, (fs, inner) => fs.read(inner)),
    write: async (path, data, append) => {
      await change(path, (fs, inner) => fs.write(inner, data, append))
      if (InstructionsCache.isInstructionFile(path)) {
        const target = route(path)
        InstructionsCache.invalidate(target.fs, target.path)
      }
    },
    list: async (path) => {
      const own = await call(path, (fs, inner) => fs.list(inner)).catch((error) => {
        if (error instanceof FsError && error.code === 'ENOENT' && points(path).length) return []
        throw error
      })
      const extra = points(path)
      return extra.length ? [...new Set([...own, ...extra])].sort() : own
    },
    ...(base.listMany || table.some((mount) => mount.fs.listMany)
      ? {
          listMany: async (paths: readonly string[]) => {
            const out: (string[] | null)[] = Array.from({ length: paths.length }, () => null)
            const groups = new Map<FileSystem, { indices: number[]; inner: string[] }>()
            for (let i = 0; i < paths.length; i++) {
              const target = route(paths[i]!)
              let group = groups.get(target.fs)
              if (!group) groups.set(target.fs, (group = { indices: [], inner: [] }))
              group.indices.push(i)
              group.inner.push(target.path)
            }
            await Promise.all(
              [...groups].map(async ([fs, group]) => {
                const lists = fs.listMany
                  ? await fs.listMany(group.inner)
                  : await Promise.all(
                      group.inner.map((inner) =>
                        fs.list(inner).catch((error) => {
                          if (
                            error instanceof FsError &&
                            (error.code === 'ENOENT' || error.code === 'ENOTDIR')
                          )
                            return null
                          throw error
                        }),
                      ),
                    )
                for (let j = 0; j < group.indices.length; j++) {
                  const index = group.indices[j]!
                  const own = lists[j] ?? null
                  const extra = points(paths[index]!)
                  if (own === null) out[index] = extra.length ? [...new Set(extra)].sort() : null
                  else out[index] = extra.length ? [...new Set([...own, ...extra])].sort() : own
                }
              }),
            )
            return out
          },
        }
      : {}),
    ...(base.readMany || table.some((mount) => mount.fs.readMany)
      ? {
          readMany: async (paths: readonly string[]) => {
            const out: (Uint8Array | null)[] = Array.from({ length: paths.length }, () => null)
            const groups = new Map<FileSystem, { indices: number[]; inner: string[] }>()
            for (let i = 0; i < paths.length; i++) {
              const target = route(paths[i]!)
              let group = groups.get(target.fs)
              if (!group) groups.set(target.fs, (group = { indices: [], inner: [] }))
              group.indices.push(i)
              group.inner.push(target.path)
            }
            await Promise.all(
              [...groups].map(async ([fs, group]) => {
                const values = fs.readMany
                  ? await fs.readMany(group.inner)
                  : await Promise.all(
                      group.inner.map((inner) =>
                        fs.read(inner).catch((error) => {
                          if (
                            error instanceof FsError &&
                            (error.code === 'ENOENT' || error.code === 'EISDIR')
                          )
                            return null
                          throw error
                        }),
                      ),
                    )
                for (let j = 0; j < group.indices.length; j++)
                  out[group.indices[j]!] = values[j] ?? null
              }),
            )
            return out
          },
        }
      : {}),
    ...(base.statMany || table.some((mount) => mount.fs.statMany)
      ? {
          statMany: async (paths: readonly string[]) => {
            const out: (FileStat | null)[] = Array.from({ length: paths.length }, () => null)
            const groups = new Map<FileSystem, { indices: number[]; inner: string[] }>()
            for (let i = 0; i < paths.length; i++) {
              const target = route(paths[i]!)
              let group = groups.get(target.fs)
              if (!group) groups.set(target.fs, (group = { indices: [], inner: [] }))
              group.indices.push(i)
              group.inner.push(target.path)
            }
            await Promise.all(
              [...groups].map(async ([fs, group]) => {
                const values = fs.statMany
                  ? await fs.statMany(group.inner)
                  : await Promise.all(group.inner.map((inner) => fs.stat(inner)))
                for (let j = 0; j < group.indices.length; j++) {
                  const index = group.indices[j]!
                  const path = paths[index]!
                  out[index] =
                    values[j] ??
                    (table.some((mount) => inside(mount.point, path === '/' ? '' : path))
                      ? directory
                      : null)
                }
              }),
            )
            return out
          },
        }
      : {}),
    mkdir: (path) => change(path, (fs, inner) => fs.mkdir(inner)),
    writeMany: async (dirs, files) => {
      await ensureParents([...dirs, ...files.map((file) => file.path)])
      const groups = new Map<
        FileSystem,
        { point: string; dirs: string[]; files: NewFile[]; outer: NewFile[] }
      >()
      const group = (path: string) => {
        const target = route(path)
        let found = groups.get(target.fs)
        if (!found)
          groups.set(target.fs, (found = { point: target.point, dirs: [], files: [], outer: [] }))
        return { found, inner: target.path }
      }
      for (const dir of dirs) {
        const { found, inner } = group(dir)
        found.dirs.push(inner)
      }
      for (const file of files) {
        const { found, inner } = group(file.path)
        found.files.push({ ...file, path: inner })
        found.outer.push(file)
      }
      const refused: string[] = []
      for (const [fs, found] of groups) {
        for (const path of await writeMany(fs, found.dirs, found.files))
          refused.push(full(found.point, path))
        found.files.forEach((file, index) => {
          found.outer[index]!.mtime = file.mtime
        })
      }
      return refused
    },
    remove: async (path) => {
      if (table.some((mount) => mount.point === path)) throw new FsError('EBUSY', path)
      await call(path, (fs, inner) => fs.remove(inner))
      const target = route(path)
      InstructionsCache.invalidate(target.fs, target.path)
    },
    ...(base.removeTree || table.some((mount) => mount.fs.removeTree)
      ? {
          removeTree: async (path: string) => {
            const normal = normalize(path)
            if (table.some((mount) => mount.point === normal || inside(mount.point, normal)))
              throw new FsError('EBUSY', path)
            const target = route(normal)
            if (target.fs.removeTree) {
              await target.fs.removeTree(target.path)
              InstructionsCache.invalidate(target.fs, target.path)
              return
            }
            const clear = async (current: string) => {
              const info = await target.fs.stat(current)
              if (info?.kind === 'directory')
                for (const name of await target.fs.list(current))
                  await clear((current === '/' ? '' : current) + '/' + name)
              if (info) await target.fs.remove(current)
            }
            await clear(target.path)
            InstructionsCache.invalidate(target.fs, target.path)
          },
        }
      : {}),
    rename: async (from, to) => {
      const source = route(from)
      const target = route(to)
      if (source.fs !== target.fs) throw new FsError('EXDEV', to)
      await parents(to)
      await call(from, (fs, inner) => fs.rename(inner, target.path))
      InstructionsCache.invalidate(source.fs, source.path)
      InstructionsCache.invalidate(target.fs, target.path)
    },
    search: async (dir, literals, every) => {
      const target = route(dir)
      if (!target.point || !target.fs.search) return null
      const found = await target.fs.search(target.path, literals, every)
      return found && found.map((path) => full(target.point, path))
    },
    excerpt: async (path, literals, every) => {
      const target = route(path)
      return target.point && target.fs.excerpt
        ? target.fs.excerpt(target.path, literals, every)
        : null
    },
    matches: async (dir, literals, ignoreCase) => {
      const target = route(dir)
      if (!target.point || !target.fs.matches) return null
      const found = await target.fs.matches(target.path, literals, ignoreCase)
      return found && found.map((path) => full(target.point, path))
    },
    scanLimit: async (dir) => {
      const target = route(dir)
      return target.point && target.fs.scanLimit ? target.fs.scanLimit(target.path) : null
    },
    ...optional('chmod'),
    ...optional('utimes'),
    ...optional('readlink'),
    ...optional('lstat'),
    ...(base.symlink
      ? {
          symlink: (link: string, path: string) =>
            change(path, (fs, inner) =>
              fs.symlink ? fs.symlink(link, inner) : Promise.reject(new FsError('EROFS', inner)),
            ),
        }
      : {}),
  }
  InstructionsCache.attachAnchor(mounted, (path) => {
    const target = route(path)
    return InstructionsCache.resolveAnchor(target.fs, target.path)
  })
  return mounted
}

export declare namespace create {
  type Options = {
    mounts: Record<string, FileSystem>
  }
}
