import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { assertOutputFile, resolveOutputDirectory } from '@utils/outputPaths'
import { normalizeWxapkgPath } from '@utils/wxapkgArchive'
import { parallel, publicUrl, redactUrl, requestBytes, writeAtomic } from './http'
import { AUDIO_EXTENSION, AssetType, discoverRemoteAssets, readAssetManifest } from './RemoteAssets'
import { AssetValidation, validateAsset } from './AssetValidation'
import { validateAudio } from './AudioValidation'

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
  cdn?: boolean
  cdnOnly?: boolean
  cdnManifest?: string
  media?: boolean
  mediaOnly?: boolean
  mediaManifest?: string
}
type Resource = {
  path: string
  url: string
  kind: 'config' | 'import' | 'native' | 'archive' | 'media' | 'cdn'
  state: 'planned' | 'downloaded' | 'existing' | 'failed'
  error?: string
  assetType?: AssetType
  validation?: AssetValidation
  expectedBytes?: number
  expectedSha256?: string
  sha256?: string
  bytes?: number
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
  if (entry.assetType) {
    entry.validation = validateAsset(entry.path, data, entry.assetType, {
      sha256: entry.expectedSha256,
      bytes: entry.expectedBytes,
    })
    return
  }
  if (!data.length) throw new Error('Resource response is empty')
  if (entry.path.endsWith('.json')) JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''))
  const extension = path.extname(entry.path).toLowerCase()
  if (AUDIO_EXTENSION.test(entry.path)) validateAudio(entry.path, data)
  if (entry.expectedSha256 && createHash('sha256').update(data).digest('hex') !== entry.expectedSha256)
    throw new Error('Resource SHA256 mismatch')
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

export function validateCdnOptions(
  options: Pick<ResourceOptions, 'cdn' | 'cdnOnly' | 'cdnManifest' | 'media' | 'mediaOnly' | 'mediaManifest'>,
): void {
  if (options.media === false && (options.mediaOnly || options.mediaManifest))
    throw new Error('--no-media conflicts with --media-only or --media-manifest')
  if (options.cdn === false && (options.cdnOnly || options.cdnManifest || options.mediaOnly || options.mediaManifest))
    throw new Error('--no-cdn conflicts with independent CDN/audio flags')
  if (options.mediaOnly && (options.cdnOnly || options.cdnManifest))
    throw new Error('--media-only conflicts with --cdn-only or --cdn-manifest')
  if (options.media === false && readAssetManifest(options.cdnManifest).some((f) => f.type === 'audio'))
    throw new Error('--no-media conflicts with audio entries in --cdn-manifest')
  readAssetManifest(options.mediaManifest, true)
  readAssetManifest(options.cdnManifest)
}

export async function downloadCocosResources(input: string, options: ResourceOptions) {
  for (const [value, maximum] of [
    [options.concurrency, 10],
    [options.timeout, 600],
    [options.maxFileMib, 1024],
  ]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
      throw new Error('Invalid resource concurrency, timeout or size limit')
  }
  const source = resolveOutputDirectory(input)
  fs.statSync(source) // Require an existing input, unlike a new output directory.
  const output = resolveOutputDirectory(options.output || source)
  validateCdnOptions(options)
  const independentOnly = Boolean(options.mediaOnly || options.cdnOnly)
  const manifestOnly = Boolean((options.mediaOnly && options.mediaManifest) || (options.cdnOnly && options.cdnManifest))
  const mediaEnabled = options.cdn !== false && options.media !== false
  const manifest = readAssetManifest(options.mediaManifest, true)
  const cdnManifest = readAssetManifest(options.cdnManifest)
  const discovery =
    options.cdn === false || manifestOnly
      ? { files: [], issues: [], dynamicBases: [], scannedFiles: 0, scannedBytes: 0 }
      : discoverRemoteAssets(source, Boolean(options.mediaOnly), mediaEnabled)
  const mediaDiscovery = {
    files: discovery.files.filter((f) => f.type === 'audio'),
    issues: discovery.issues.filter(
      (i) => i.bundle === 'media' || /analysis failed|budget|source|link|tree|depth/i.test(i.reason),
    ),
    dynamicBases: discovery.dynamicBases.filter((b) => /\/(?:music|audio|bgm)[^/]*\/$/i.test(new URL(b).pathname)),
  }
  const settings: any[] = []
  for (const directory of independentOnly ? [] : ['', 'src']) {
    const parent = path.join(source, directory)
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isDirectory()) throw new Error('Unsafe settings directory')
    for (const name of fs.readdirSync(parent)) {
      if (!/^settings(?:\.[^.]+)?\.json$/i.test(name)) continue
      const json = readJson(source, directory ? `${directory}/${name}` : name)
      const assets = json?.assets || json
      if (!independentOnly && Array.isArray(assets?.remoteBundles)) settings.push(assets)
    }
  }
  if (!settings.length && !independentOnly)
    throw new Error(
      'No supported Cocos settings*.json found in the project or src directory; use --cdn-only for independent CDN resources (or --media-only for audio)',
    )
  const resources = new Map<string, Resource>(),
    unresolved: Issue[] = [...discovery.issues]
  const origins = new Set((options.allowOrigin || []).map((origin) => publicUrl(origin).origin))
  for (const assets of settings) {
    const server = options.server || assets.server || assets.remoteServerAddress
    if (server) origins.add(publicUrl(String(server)).origin)
  }
  const destinationKeys = new Set<string>(),
    destinationParents = new Set<string>()
  const add = (relative: string, url: string, kind: Resource['kind']): Resource => {
    const name = safePath(relative)
    assertOutputFile(output, path.join(output, name))
    const candidate = publicUrl(url)
    if (!origins.has(candidate.origin)) throw new Error('Resource origin is not allowed')
    const key = name.toLowerCase()
    if (!resources.has(name) && destinationKeys.has(key))
      throw new Error('Case-insensitive resource destination conflict')
    if (destinationParents.has(key)) throw new Error('Resource file/directory destination conflict')
    const parts = key.split('/')
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/')
      if (destinationKeys.has(parent)) throw new Error('Resource file/directory destination conflict')
      destinationParents.add(parent)
    }
    destinationKeys.add(key)
    const previous = resources.get(name)
    if (previous && previous.url !== candidate.href) throw new Error(`Conflicting resource destination: ${name}`)
    if (previous) return previous
    const entry: Resource = { path: name, url: candidate.href, kind, state: 'planned' }
    resources.set(name, entry)
    return entry
  }
  const mediaRequiredOrigins = new Set<string>(),
    cdnRequiredOrigins = new Set<string>()
  for (const f of [...discovery.files, ...manifest, ...cdnManifest]) {
    const origin = publicUrl(f.url).origin
    if (!origins.has(origin)) {
      cdnRequiredOrigins.add(origin)
      if (f.type === 'audio') mediaRequiredOrigins.add(origin)
      continue
    }
    const entry = add(f.path, f.url, f.type === 'audio' ? 'media' : 'cdn')
    if (entry.assetType && entry.assetType !== f.type) throw new Error('Conflicting CDN resource type')
    entry.assetType = f.type
    if (f.sha256) {
      if (entry.expectedSha256 && entry.expectedSha256 !== f.sha256) throw new Error('Conflicting CDN SHA256')
      entry.expectedSha256 = f.sha256
    }
    if (f.bytes !== undefined) {
      if (entry.expectedBytes !== undefined && entry.expectedBytes !== f.bytes)
        throw new Error('Conflicting CDN expected bytes')
      entry.expectedBytes = f.bytes
    }
  }
  for (const origin of cdnRequiredOrigins)
    unresolved.push({
      bundle: mediaRequiredOrigins.has(origin) ? 'media' : 'cdn',
      path: origin,
      reason: 'CDN origin requires explicit --allow-origin; no request was sent to this origin',
    })
  if (independentOnly && !manifest.length && !cdnManifest.length && !discovery.files.length && !discovery.issues.length)
    unresolved.push({
      bundle: options.mediaOnly ? 'media' : 'cdn',
      reason: 'No explicit or statically resolvable CDN files found',
    })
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
        const data = fs.readFileSync(target)
        validateResource(entry, data)
        if (entry.assetType || AUDIO_EXTENSION.test(entry.path)) {
          entry.bytes = data.length
          entry.sha256 = createHash('sha256').update(data).digest('hex')
        }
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
      if (entry.assetType || AUDIO_EXTENSION.test(entry.path)) {
        entry.bytes = data.length
        entry.sha256 = createHash('sha256').update(data).digest('hex')
      }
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
  const game = independentOnly ? null : readJson(source, 'game.json') ?? readJson(source, 'app-config.json'),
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
    projectComplete: !independentOnly && resourcesComplete && !missingSubpackages.length,
    completenessScope: independentOnly ? 'known-independent-cdn-files' : 'declared-cocos-and-known-cdn-files',
    cdn: {
      enabled: options.cdn !== false,
      scope: manifestOnly
        ? 'explicit-manifest-only'
        : options.mediaOnly
        ? 'static-audio-and-explicit-manifest'
        : 'static-js-json-css-and-explicit-manifest',
      scannedFiles: discovery.scannedFiles,
      scannedBytes: discovery.scannedBytes,
      staticCandidateCount: discovery.files.length,
      manifestFileCount: manifest.length + cdnManifest.length,
      dynamicBases: discovery.dynamicBases,
      requiredOrigins: [...cdnRequiredOrigins],
      fileCount: items.filter((e) => e.assetType).length,
      downloadedCount: items.filter((e) => e.assetType && e.state === 'downloaded').length,
      existingCount: items.filter((e) => e.assetType && e.state === 'existing').length,
      failedCount: items.filter((e) => e.assetType && e.state === 'failed').length,
      byType: Object.fromEntries(
        [...new Set(items.map((e) => e.assetType).filter(Boolean))].map((type) => [
          type,
          items.filter((e) => e.assetType === type).length,
        ]),
      ),
      knownFilesComplete: items.some((e) => e.assetType)
        ? !options.dryRun &&
          !cdnRequiredOrigins.size &&
          items.filter((e) => e.assetType).every((e) => e.state === 'existing' || e.state === 'downloaded')
        : null,
      dynamicInventoryComplete:
        options.cdn === false || manifestOnly ? null : !discovery.dynamicBases.length && !discovery.issues.length,
      fullInventoryComplete: null,
      dependencyDiscovery: 'not-performed',
      sourceUrlsRewritten: false,
    },
    media: {
      enabled: mediaEnabled,
      scope: manifestOnly ? 'explicit-manifest-only' : 'static-audio-and-explicit-manifest',
      scannedFiles: discovery.scannedFiles,
      scannedBytes: discovery.scannedBytes,
      staticCandidateCount: mediaDiscovery.files.length,
      manifestFileCount: manifest.length + cdnManifest.filter((f) => f.type === 'audio').length,
      dynamicBases: mediaDiscovery.dynamicBases,
      requiredOrigins: [...mediaRequiredOrigins],
      fileCount: items.filter((e) => e.kind === 'media').length,
      downloadedCount: items.filter((e) => e.kind === 'media' && e.state === 'downloaded').length,
      existingCount: items.filter((e) => e.kind === 'media' && e.state === 'existing').length,
      failedCount: items.filter((e) => e.kind === 'media' && e.state === 'failed').length,
      knownFilesComplete: items.some((e) => e.kind === 'media')
        ? !options.dryRun &&
          !mediaRequiredOrigins.size &&
          items.filter((e) => e.kind === 'media').every((e) => e.state === 'existing' || e.state === 'downloaded')
        : null,
      dynamicInventoryComplete:
        !mediaEnabled || manifestOnly
          ? null
          : mediaDiscovery.dynamicBases.length === 0 && mediaDiscovery.issues.length === 0,
      sourceUrlsRewritten: false,
    },
    files: items,
  }
}
