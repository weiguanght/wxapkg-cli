import fs from 'node:fs'
import path from 'node:path'
import { getWxAppId } from './wxapkgArchive'

export function warnSkipped(input: string, error: Error): void {
  process.stderr.write(`Skipping ${input}: ${error.message}\n`)
}

// Both commands treat gamecaches as a resource tree, not as a package directory.
export function discoverCacheInputs(root: string, maxDepth: number, explicit = true) {
  const packages: string[] = []
  const gameCaches: string[] = []
  const pending = [{ directory: path.resolve(root), depth: 0 }]
  while (pending.length) {
    const current = pending.pop()
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current.directory, { withFileTypes: true })
    } catch (error) {
      if (current.depth === 0 && (explicit || error.code !== 'ENOENT')) throw error
      if (current.depth > 0) warnSkipped(current.directory, error)
      continue
    }
    if (path.basename(current.directory).toLowerCase() === 'gamecaches') {
      gameCaches.push(current.directory)
      continue
    }
    for (const entry of entries) {
      const fullPath = path.join(current.directory, entry.name)
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.wxapkg')) packages.push(fullPath)
      else if (entry.isDirectory() && current.depth < maxDepth) {
        pending.push({ directory: fullPath, depth: current.depth + 1 })
      }
    }
  }
  return { packages, gameCaches }
}

export function findCompanionGameCaches(input: string): string[] {
  const caches = new Set<string>()
  const stat = fs.statSync(input)
  let directory = stat.isDirectory() ? path.resolve(input) : path.dirname(path.resolve(input))
  // An input inside an AppID tree may have its usr directory next to the package
  // directory. Never climb out of that application's tree into other apps.
  const parts = directory.split(path.sep)
  let appRoot = -1
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^wx[a-z\d]{16}$/i.test(parts[i])) {
      appRoot = i
      break
    }
  }
  const stop = appRoot >= 0 ? parts.slice(0, appRoot + 1).join(path.sep) : directory
  for (;;) {
    const candidates = [path.join(directory, 'gamecaches'), path.join(directory, 'usr', 'gamecaches')]
    // WeChat desktop stores packages and user resources in parallel AppID trees.
    if (path.basename(path.dirname(directory)) === 'packages' && /^wx[a-z\d]{16}$/i.test(path.basename(directory))) {
      candidates.push(
        path.join(path.dirname(path.dirname(directory)), 'local', path.basename(directory), 'usr', 'gamecaches'),
      )
    }
    for (const candidate of candidates) {
      const cacheStat = fs.lstatSync(candidate, { throwIfNoEntry: false })
      if (cacheStat?.isDirectory()) caches.add(candidate)
    }
    if (directory === stop) break
    directory = path.dirname(directory)
  }
  return [...caches]
}

export function cacheAppId(input: string): string | null {
  return getWxAppId(input)
}
