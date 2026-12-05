import fs from 'node:fs'
import path from 'node:path'
import { assertOutputFile, resolveOutputDirectory } from '@utils/outputPaths'
import { normalizeWxapkgPath } from '@utils/wxapkgArchive'
import { parallel, publicUrl, redactUrl, requestBytes, writeAtomic } from './http'

export interface ResourceOptions {
  onProgress?: (event: { phase: string; completed: number; total: number }) => void
  output?: string
  server?: string
  allowOrigin?: string[]
  dryRun?: boolean
  overwrite?: boolean
  concurrency: number
  timeout: number
  maxFileMib: number
}
type Resource = {
  path: string
  url: string
  kind: 'config' | 'import' | 'native' | 'archive'
  state: 'planned' | 'downloaded' | 'existing' | 'failed'
  error?: string
}
type Issue = { bundle: string; path?: string; reason: string }
type Bundle = { name: string; server: URL; base: string; configFile: string }
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.bmp', '.webp', '.pvr', '.pkm', '.astc']

export function decodeCocosUuid(input: string): string {
  const [base, ...suffix] = input.split('@')
  if (base.length !== 22) return input
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let hex = base.slice(0, 2)
  if (!/^[a-f\d]{2}$/i.test(hex)) throw new Error('Invalid compressed Cocos UUID')
  for (let i = 2; i < 22; i += 2) {
    const left = alphabet.indexOf(base[i]),
      right = alphabet.indexOf(base[i + 1])
    if (left < 0 || right < 0) throw new Error('Invalid compressed Cocos UUID')
    hex += ((left << 6) | right).toString(16).padStart(3, '0')
  }
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  return suffix.length ? `${uuid}@${suffix.join('@')}` : uuid
}

function safePath(input: string): string {
  if (!input || /^[\\/]/.test(input) || /[%?#]/.test(input))
    throw new Error('Resource path must be relative and cannot contain URL escape, query or fragment characters')
  return normalizeWxapkgPath(input)
}

function readJson(root: string, relative: string): any | undefined {
  const target = path.join(root, safePath(relative))
  assertOutputFile(root, target)
  const stat = fs.lstatSync(target, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (stat.size > 16 * 1024 * 1024) throw new Error('Resource metadata exceeds 16 MiB')
  return JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''))
}

export function nativeExtensions(data: unknown): string[] {
  const found = new Set<string>(),
    pending: unknown[] = [data]
  while (pending.length) {
    const value = pending.pop()
    if (typeof value === 'string' && /^\.[a-z\d]{2,8}$/i.test(value)) found.add(value)
    if (value && typeof value === 'object') {
      const object = value as Record<string, unknown>
      if (typeof object.fmt === 'string') {
        for (const variant of object.fmt.split('_')) {
          if (!/^\d+(?:@[^_]+)?$/.test(variant)) continue
          const code = Number(variant.split('@')[0])
          if (Number.isInteger(code) && IMAGE_EXTENSIONS[code]) found.add(IMAGE_EXTENSIONS[code])
        }
      }
      pending.push(...Object.values(object))
    }
  }
  return [...found]
}

function versionEntries(config: any, group: string): Array<{ id: string; index: string; version: string }> {
  const values = config.versions?.[group] || []
  if (!Array.isArray(values) || values.length % 2) throw new Error('Invalid Cocos version table')
  const result: Array<{ id: string; index: string; version: string }> = []
  for (let i = 0; i < values.length; i += 2) {
    const index = String(values[i])
    const raw = typeof values[i] === 'number' ? config.uuids?.[values[i]] : values[i]
    if (typeof raw !== 'string' || !raw || typeof values[i + 1] !== 'string')
      throw new Error('Invalid Cocos asset version entry')
    const id = safePath(decodeCocosUuid(raw)),
      version = safePath(values[i + 1])
    if (id.includes('/') || version.includes('/')) throw new Error('Invalid Cocos asset UUID or version')
    result.push({ id, index, version })
  }
  return result
}

function importExtension(config: any, index: string): string {
  for (const [extension, indices] of Object.entries(config.extensionMap || {})) {
    if (!Array.isArray(indices) || !indices.some((value) => String(value) === index)) continue
    if (extension === '.cconb') return '.bin' // WeChat adapter's transform.
    if (extension === '.ccon') return '.json'
    if (!/^\.[a-z\d]{2,8}$/i.test(extension)) throw new Error('Invalid Cocos import extension')
    return extension
  }
  return '.json'
}

function validateResource(entry: Resource, data: Buffer): void {
  if (!data.length) throw new Error('Resource response is empty')
  if (entry.path.endsWith('.json')) JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''))
  const extension = path.extname(entry.path).toLowerCase()
  const signatures: Record<string, Buffer> = {
    '.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
    '.jpg': Buffer.from([0xff, 0xd8]),
    '.jpeg': Buffer.from([0xff, 0xd8]),
    '.ogg': Buffer.from('OggS'),
    '.astc': Buffer.from([0x13, 0xab, 0xa1, 0x5c]),
  }
  const signature = signatures[extension]
  if (signature && !data.subarray(0, signature.length).equals(signature))
    throw new Error(`Invalid ${extension} resource signature`)
  if (entry.kind === 'archive' && !data.subarray(0, 2).equals(Buffer.from('PK')))
    throw new Error('Invalid ZIP response')
}

export async function downloadCocosResources(input: string, options: ResourceOptions) {
  const source = resolveOutputDirectory(input)
  fs.statSync(source) // Require an existing input, unlike a new output directory.
  const output = resolveOutputDirectory(options.output || source)
  const settings: any[] = []
  for (const directory of ['', 'src']) {
    const parent = path.join(source, directory)
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isDirectory()) throw new Error('Unsafe settings directory')
    for (const name of fs.readdirSync(parent)) {
      if (!/^settings(?:\.[^.]+)?\.json$/i.test(name)) continue
      const json = readJson(source, directory ? `${directory}/${name}` : name)
      const assets = json?.assets || json
      if (Array.isArray(assets?.remoteBundles)) settings.push(assets)
    }
  }
  if (!settings.length) throw new Error('No supported Cocos settings*.json found in the project or src directory')
  const resources = new Map<string, Resource>(),
    unresolved: Issue[] = []
  const origins = new Set((options.allowOrigin || []).map((origin) => publicUrl(origin).origin))
  for (const assets of settings) {
    const server = options.server || assets.server || assets.remoteServerAddress
    if (server) origins.add(publicUrl(String(server)).origin)
  }
  const add = (relative: string, url: string, kind: Resource['kind']): Resource => {
    const name = safePath(relative)
    assertOutputFile(output, path.join(output, name))
    const candidate = publicUrl(url)
    if (!origins.has(candidate.origin)) throw new Error('Resource origin is not allowed')
    const previous = resources.get(name)
    if (previous && previous.url !== candidate.href) throw new Error(`Conflicting resource destination: ${name}`)
    if (previous) return previous
    const entry: Resource = { path: name, url: candidate.href, kind, state: 'planned' }
    resources.set(name, entry)
    return entry
  }
  const fetchFile = async (entry: Resource) => {
    if (options.dryRun) return
    try {
      const target = path.join(output, entry.path)
      assertOutputFile(output, target)
      const existing = fs.lstatSync(target, { throwIfNoEntry: false })
      if (existing && !options.overwrite) {
        if (!existing.size) throw new Error('Existing resource is empty; use --overwrite')
        if (existing.size > options.maxFileMib * 1024 * 1024)
          throw new Error('Existing resource exceeds the file size limit')
        validateResource(entry, fs.readFileSync(target))
        entry.state = 'existing'
        return
      }
      const data = await requestBytes(entry.url, {
        timeout: options.timeout * 1000,
        maxBytes: options.maxFileMib * 1024 * 1024,
        origins,
      })
      validateResource(entry, data)
      writeAtomic(output, target, data)
      entry.state = 'downloaded'
    } catch (error) {
      entry.state = 'failed'
      entry.error = error instanceof SyntaxError ? 'Invalid JSON response or existing JSON file' : error.message
    } finally {
      options.onProgress?.({
        phase: 'resources',
        completed: [...resources.values()].filter((file) => file.state !== 'planned').length,
        total: resources.size,
      })
    }
  }
  const bundles: Bundle[] = []
  for (const assets of settings) {
    const rawServer = options.server || assets.server || assets.remoteServerAddress
    if (!rawServer && assets.remoteBundles.length) {
      unresolved.push({ bundle: '*', reason: 'No remote resource server configured' })
      continue
    }
    if (!rawServer) continue
    const server = publicUrl(String(rawServer))
    if (server.search || server.hash) throw new Error('Resource server must not contain query parameters or a fragment')
    if (!server.pathname.endsWith('/')) server.pathname += '/'
    for (const raw of assets.remoteBundles) {
      if (typeof raw !== 'string') throw new Error('Invalid Cocos remote bundle name')
      const name = safePath(raw)
      if (name.includes('/')) throw new Error('Remote bundle name must be a single path segment')
      const version = assets.bundleVers?.[name]
      if (version != null && (typeof version !== 'string' || !/^[a-z\d_-]+$/i.test(version)))
        throw new Error('Invalid bundle version')
      const base = `remote/${name}`,
        configFile = `${base}/config${version ? `.${version}` : ''}.json`
      add(configFile, new URL(configFile, server).href, 'config')
      if (!bundles.some((bundle) => bundle.configFile === configFile)) bundles.push({ name, server, base, configFile })
    }
  }
  await parallel([...resources.values()], options.concurrency, fetchFile)
  const parsed: Array<{ bundle: Bundle; config: any; imports: ReturnType<typeof versionEntries> }> = []
  for (const bundle of bundles) {
    try {
      const config = readJson(output, bundle.configFile) ?? readJson(source, bundle.configFile)
      if (!config) {
        unresolved.push({ bundle: bundle.name, reason: 'Bundle configuration is not available locally yet' })
        continue
      }
      if (config.name && config.name !== bundle.name) throw new Error('Bundle configuration name mismatch')
      if (config.hasPreloadScript && !fs.existsSync(path.join(source, `src/bundle-scripts/${bundle.name}`))) {
        unresolved.push({
          bundle: bundle.name,
          reason: 'Bundle preload script is absent; platform package may be missing',
        })
      }
      if (config.isZip) {
        const version = config.zipVersion
        if (version && !/^[a-z\d_-]+$/i.test(version)) throw new Error('Invalid resource ZIP version')
        const file = `${bundle.base}/res${version ? `.${version}` : ''}.zip`
        add(file, new URL(file, bundle.server).href, 'archive')
        continue
      }
      const imports = versionEntries(config, 'import')
      for (const item of imports) {
        const file = `${bundle.base}/${safePath(config.importBase || 'import')}/${item.id.slice(0, 2)}/${item.id}.${
          item.version
        }${importExtension(config, item.index)}`
        add(file, new URL(file, bundle.server).href, 'import')
      }
      parsed.push({ bundle, config, imports })
    } catch (error) {
      unresolved.push({
        bundle: bundle.name,
        reason: error instanceof SyntaxError ? 'Invalid bundle JSON' : error.message,
      })
    }
  }
  await parallel(
    [...resources.values()].filter((entry) => entry.state === 'planned' && entry.kind !== 'config'),
    options.concurrency,
    fetchFile,
  )
  for (const { bundle, config, imports } of parsed) {
    let native: ReturnType<typeof versionEntries>
    try {
      native = versionEntries(config, 'native')
    } catch (error) {
      unresolved.push({ bundle: bundle.name, reason: error.message })
      continue
    }
    for (const item of native) {
      const imported = imports.find((entry) => entry.id === item.id)
      const prefix = `${bundle.base}/${safePath(config.nativeBase || 'native')}/${item.id.slice(0, 2)}/${item.id}.${
        item.version
      }`
      try {
        if (!imported) throw new Error('Native import metadata is not individually listed (possibly packed)')
        const metadataFile = `${bundle.base}/${safePath(config.importBase || 'import')}/${item.id.slice(0, 2)}/${
          item.id
        }.${imported.version}${importExtension(config, imported.index)}`
        if (!metadataFile.endsWith('.json'))
          throw new Error('Native extension requires unsupported binary import metadata')
        const extensions = nativeExtensions(readJson(output, metadataFile) ?? readJson(source, metadataFile))
        if (!extensions.length) throw new Error('Native extension is unresolved until import metadata is available')
        for (const extension of extensions) {
          const file = `${prefix}${extension}`
          add(file, new URL(file, bundle.server).href, 'native')
        }
      } catch (error) {
        unresolved.push({
          bundle: bundle.name,
          path: prefix,
          reason: error instanceof SyntaxError ? 'Invalid import JSON' : error.message,
        })
      }
    }
  }
  await parallel(
    [...resources.values()].filter((entry) => entry.state === 'planned' && entry.kind === 'native'),
    options.concurrency,
    fetchFile,
  )
  const game = readJson(source, 'game.json') ?? readJson(source, 'app-config.json'),
    missingSubpackages: string[] = []
  for (const subpackage of game?.subPackages || game?.subpackages || []) {
    const root = safePath(String(subpackage.root).replace(/^\/+|\/+$/g, ''))
    if (!fs.lstatSync(path.join(source, root), { throwIfNoEntry: false })?.isDirectory()) missingSubpackages.push(root)
  }
  const items = [...resources.values()].map((entry) => ({ ...entry, url: redactUrl(entry.url) }))
  const failedCount = items.filter((entry) => entry.state === 'failed').length
  const resourcesComplete = !failedCount && !unresolved.length && !options.dryRun
  return {
    schemaVersion: 1,
    ok: !failedCount && !unresolved.length && (Boolean(options.dryRun) || !missingSubpackages.length),
    command: 'resources',
    sourceDir: source,
    outputDir: output,
    dryRun: Boolean(options.dryRun),
    bundleCount: bundles.length,
    fileCount: items.length,
    downloadedCount: items.filter((entry) => entry.state === 'downloaded').length,
    existingCount: items.filter((entry) => entry.state === 'existing').length,
    failedCount,
    unresolved,
    missingSubpackages,
    resourcesComplete,
    projectComplete: resourcesComplete && !missingSubpackages.length,
    files: items,
  }
}
