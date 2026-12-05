import fs from 'node:fs'
import path from 'node:path'
import { cacheAppId, warnSkipped } from '@utils/cacheInputs'
import { isWithin } from '@utils/outputPaths'
import { normalizeWxapkgPath } from '@utils/wxapkgArchive'

export interface GameCacheFile {
  source: string
  path: string
  size: number
}

export interface GameCache {
  path: string
  appid: string | null
  indexPath: string | null
  files: GameCacheFile[]
  entryCount: number
  skippedEntries: number
  modified: string
}

function safeRelative(input: string): string {
  // Unlike archive names, resource paths must be relative before normalization.
  if (/^[\\/]|^[a-z]:/i.test(input)) throw new Error(`Unsafe game cache path: ${JSON.stringify(input)}`)
  return normalizeWxapkgPath(input)
}

function resolveSource(root: string, input: string): string {
  const normalized = input.replace(/\\/g, '/')
  const marker = /(?:^|\/)gamecaches(?:\/|$)/i.exec(normalized)
  const suffix = marker ? normalized.slice(marker.index + marker[0].length) : normalized
  const source = suffix ? path.join(root, safeRelative(suffix)) : root
  // Reject links at every level, including a linked cache root. Cache indexes
  // contain paths from another device, not permission to read arbitrary files.
  let current = root
  const parts = path.relative(root, source).split(path.sep).filter(Boolean)
  for (let i = 0; i <= parts.length; i++) {
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) throw new Error(`Refusing to read a cache symlink: ${current}`)
    if (i < parts.length) current = path.join(current, parts[i])
  }
  if (!isWithin(root, fs.realpathSync.native(source))) throw new Error(`Cache path escapes its directory: ${source}`)
  return source
}

function resourcePath(origin: string, bundle?: string): string {
  // Decode before checking traversal. URL parsing would otherwise silently
  // normalize '..' segments, including percent-encoded traversal.
  const withoutQuery = origin.split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/]+\//i, '')
  const decoded = decodeURIComponent(withoutQuery).replace(/\\/g, '/')
  const full = safeRelative(decoded)
  const parts = full.split('/')
  const remote = parts.indexOf('remote')
  const assets = parts.indexOf('assets')
  if (remote >= 0) return parts.slice(remote).join('/')
  if (assets >= 0) return parts.slice(assets).join('/')
  if (bundle) {
    const name = safeRelative(bundle)
    if (name.includes('/')) throw new Error(`Invalid cache bundle: ${bundle}`)
    const index = parts.indexOf(name)
    return `remote/${name}/${index >= 0 ? parts.slice(index + 1).join('/') : full}`
  }
  return full
}

function collectFiles(root: string, source: string, destination: string): GameCacheFile[] {
  const files: GameCacheFile[] = []
  const pending = [{ source, destination }]
  while (pending.length) {
    const item = pending.pop()
    const stat = fs.lstatSync(item.source)
    if (stat.isSymbolicLink()) throw new Error(`Refusing to read a cache symlink: ${item.source}`)
    if (!isWithin(root, fs.realpathSync.native(item.source))) throw new Error(`Cache path escapes: ${item.source}`)
    if (stat.isFile()) files.push({ source: item.source, path: safeRelative(item.destination), size: stat.size })
    else if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(item.source, { withFileTypes: true })) {
        pending.push({ source: path.join(item.source, entry.name), destination: `${item.destination}/${entry.name}` })
      }
    } else throw new Error(`Unsupported cache file: ${item.source}`)
  }
  return files
}

export function readGameCache(input: string): GameCache {
  const directory = path.resolve(input)
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory()) throw new Error(`Game cache path is not a directory: ${directory}`)
  const root = fs.realpathSync.native(directory)
  const index = path.join(root, 'cacheList.json')
  const cache: GameCache = {
    path: root,
    appid: cacheAppId(root),
    indexPath: null,
    files: [],
    entryCount: 0,
    skippedEntries: 0,
    modified: stat.mtime.toISOString(),
  }
  if (!fs.existsSync(index)) {
    cache.files = collectFiles(root, root, 'gamecaches')
    cache.entryCount = cache.files.length
    return cache
  }
  resolveSource(root, 'cacheList.json')
  const data = JSON.parse(fs.readFileSync(index, 'utf8').replace(/^\uFEFF/, ''))
  if (!data || typeof data.files !== 'object' || !data.files || Array.isArray(data.files)) {
    throw new Error(`Invalid game cache index (expected a files object): ${index}`)
  }
  cache.indexPath = index
  cache.modified = fs.statSync(index).mtime.toISOString()
  const destinations = new Map<string, GameCacheFile>()
  for (const [origin, entry] of Object.entries(data.files)) {
    cache.entryCount++
    try {
      if (!entry || typeof entry !== 'object' || typeof entry['url'] !== 'string') {
        throw new Error('Invalid cache entry (expected a local url)')
      }
      if (entry['bundle'] != null && typeof entry['bundle'] !== 'string') throw new Error('Invalid cache bundle')
      const source = resolveSource(root, entry['url'])
      const target = resourcePath(origin, entry['bundle'])
      // Cocos caches an unzipped bundle as a directory keyed by its original
      // res.zip URL. Its children (usually res/) belong beside config.json.
      const destination = fs.statSync(source).isDirectory() ? path.posix.dirname(target) : target
      const files = collectFiles(root, source, destination)
      for (const file of files) {
        const previous = destinations.get(file.path)
        if (previous && previous.source !== file.source) throw new Error(`Conflicting cache destination: ${file.path}`)
      }
      for (const file of files) destinations.set(file.path, file)
    } catch (error) {
      cache.skippedEntries++
      // Avoid leaking tokens that may occur in the original resource URL.
      warnSkipped(`${index} entry ${cache.entryCount}`, error)
    }
  }
  cache.files = [...destinations.values()].sort((a, b) => a.path.localeCompare(b.path))
  return cache
}
