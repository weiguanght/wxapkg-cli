import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { cliHome, readPrivateJson, writePrivateJson } from '@utils/privateStore'
import { assertOutputFile } from '@utils/outputPaths'

const storePath = () => path.join(cliHome(), 'userscripts.json')
const validId = (id: string) => /^[a-z\d][a-z\d_-]{0,63}$/i.test(id || '')
const hash = (source: string) => createHash('sha256').update(source).digest('hex')
const storeLimit = 32 * 1024 * 1024
export function readSource(file: string) {
  const absolute = path.resolve(file)
  assertOutputFile(path.parse(absolute).root, absolute)
  if (fs.statSync(absolute).size > 1024 * 1024) throw new Error('Userscript exceeds 1 MiB')
  return fs.readFileSync(absolute, 'utf8')
}
export function scripts() {
  const data = readPrivateJson(storePath(), { schemaVersion: 1, scripts: [] }, storeLimit)
  if (data.schemaVersion !== 1 || !Array.isArray(data.scripts) || data.scripts.length > 20)
    throw new Error('Invalid userscript store')
  const seen = new Set<string>()
  for (const script of data.scripts) {
    if (
      !validId(script.id) ||
      seen.has(script.id) ||
      typeof script.source !== 'string' ||
      Buffer.byteLength(script.source) > 1024 * 1024 ||
      script.sha256 !== hash(script.source) ||
      typeof script.enabled !== 'boolean'
    )
      throw new Error('Invalid userscript entry')
    seen.add(script.id)
  }
  return data.scripts as Array<{ id: string; source: string; enabled: boolean; sha256: string }>
}
export function manageScripts(action: string, id?: string, file?: string, yes?: boolean) {
  const items = scripts(),
    found = items.find((item) => item.id === id)
  if (action !== 'list' && !validId(id)) throw new Error('A valid userscript ID is required')
  if (['add', 'update'].includes(action)) {
    if (!file || (action === 'add' ? Boolean(found) : !found))
      throw new Error('Userscript source file required; ID already exists or is missing')
    const source = readSource(file),
      item = { id, source, sha256: hash(source), enabled: found?.enabled ?? true }
    if (found) Object.assign(found, item)
    else items.push(item)
    if (items.length > 20) throw new Error('Userscript limit is 20')
  } else if (['enable', 'disable', 'remove'].includes(action)) {
    if (!found) throw new Error('Unknown userscript')
    if (action === 'remove') {
      if (!yes) throw new Error('Userscript removal requires --yes')
      items.splice(items.indexOf(found), 1)
    } else found.enabled = action === 'enable'
  } else if (action !== 'list' && action !== 'get') throw new Error('Unknown userscript operation')
  if (!['list', 'get'].includes(action)) {
    const next = { schemaVersion: 1, scripts: items }
    if (Buffer.byteLength(JSON.stringify(next, null, 2) + '\n') > storeLimit)
      throw new Error('Userscript store exceeds 32 MiB')
    writePrivateJson(storePath(), next)
  }
  if (action === 'get' && !found) throw new Error('Unknown userscript')
  return (action === 'get' ? [found] : items).map(({ source, ...item }) => ({
    ...item,
    bytes: Buffer.byteLength(source),
  }))
}
