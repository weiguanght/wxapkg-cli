import fs from 'node:fs'
import path from 'node:path'
import { cliHome, readPrivateJson, writePrivateJson } from '@utils/privateStore'
import { cacheAppId, discoverCacheInputs } from '@utils/cacheInputs'
import { readGameCache } from '@core/extractor/GameCacheExtractor'
import { APP_ID, safeText } from '@utils/publicData'

export type CatalogItem = {
  appid: string
  name: string
  packages: Array<{ path: string; size: number; modified: string; version: number | null; encrypted: boolean }>
  gameCaches: Array<{ path: string; fileCount: number }>
}
export type Catalog = {
  schemaVersion: 1
  generatedAt: string
  root: string
  items: CatalogItem[]
  unassociatedCount: number
}
const catalogPath = () => path.join(cliHome(), 'catalog.json')

export function loadCatalog(): Catalog {
  const data = readPrivateJson(catalogPath())
  if (!data) throw new Error('No local index; run wxapkg index rebuild [directory] first')
  if (
    data.schemaVersion !== 1 ||
    !Array.isArray(data.items) ||
    data.items.some((i: any) => !APP_ID.test(i.appid) || !Array.isArray(i.packages) || !Array.isArray(i.gameCaches))
  )
    throw new Error('Invalid local index; rebuild it')
  return data
}

function owner(file: string): string | null {
  for (const part of path.resolve(file).split(path.sep).reverse()) {
    const found = part.match(/^(wx[a-f\d]{16})(?:$|[_\.])/i)
    if (found) return found[1]
  }
  return cacheAppId(file)
}

function projectName(file: string, id: string): string {
  const parts = path.resolve(file).split(path.sep)
  if (parts.some((name, index) => name === 'external' && parts[index + 1] === id)) return id
  let parent = path.dirname(file)
  for (let i = 0; i < 8 && parent !== path.dirname(parent); i++, parent = path.dirname(parent)) {
    if (fs.existsSync(path.join(parent, 'game.json')) || fs.existsSync(path.join(parent, 'project.config.json'))) {
      return safeText(path.basename(parent), 200)
    }
  }
  return id
}

export function buildCatalog(root: string, depth: number, explicit = true): Catalog {
  root = path.resolve(root)
  const found = discoverCacheInputs(root, depth, explicit)
  const items = new Map<string, CatalogItem>()
  let unassociatedCount = 0
  const get = (id: string, file: string) => {
    if (!items.has(id)) items.set(id, { appid: id, name: projectName(file, id), packages: [], gameCaches: [] })
    return items.get(id)!
  }
  for (const file of found.packages) {
    const id = owner(file)
    if (!id) {
      unassociatedCount++
      continue
    }
    const stat = fs.lstatSync(file)
    if (!stat.isFile()) continue
    const header = Buffer.alloc(6)
    const fd = fs.openSync(file, 'r')
    try {
      fs.readSync(fd, header, 0, header.length, 0)
    } finally {
      fs.closeSync(fd)
    }
    const versionPart = path.basename(path.dirname(file))
    get(id, file).packages.push({
      path: file,
      size: stat.size,
      modified: stat.mtime.toISOString(),
      version: /^\d+$/.test(versionPart) && Number.isSafeInteger(Number(versionPart)) ? Number(versionPart) : null,
      encrypted: header.toString('ascii') === 'V1MMWX',
    })
  }
  for (const directory of found.gameCaches) {
    const cache = readGameCache(directory)
    const id = cache.appid || owner(directory)
    if (!id) {
      unassociatedCount++
      continue
    }
    get(id, directory).gameCaches.push({ path: cache.path, fileCount: cache.files.length })
  }
  for (const item of items.values()) item.packages.sort((a, b) => b.modified.localeCompare(a.modified))
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    root,
    items: [...items.values()].sort((a, b) => a.appid.localeCompare(b.appid)),
    unassociatedCount,
  }
}

export function saveCatalog(catalog: Catalog): void {
  writePrivateJson(catalogPath(), catalog)
}

export function searchCatalog(catalog: Catalog, keyword: string, limit: number) {
  const query = keyword.toLowerCase()
  const all = catalog.items.filter(
    (item) => item.appid.toLowerCase().includes(query) || item.name.toLowerCase().includes(query),
  )
  return {
    items: all.slice(0, limit),
    total: all.length,
    truncated: all.length > limit,
    generatedAt: catalog.generatedAt,
    catalogExhaustive: false,
  }
}
