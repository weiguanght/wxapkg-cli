import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parseSync, traverse } from '@babel/core'
import * as cssTree from 'css-tree'
import { normalizeWxapkgPath } from '@utils/wxapkgArchive'
import { readPrivateJson } from '@utils/privateStore'
import { publicUrl, redactUrl } from './http'

export type AssetType =
  | 'audio'
  | 'image'
  | 'video'
  | 'font'
  | 'config'
  | 'model'
  | 'archive'
  | 'script'
  | 'style'
  | 'shader'
  | 'wasm'
  | 'text'
  | 'binary'
export type AssetFile = { path: string; url: string; type: AssetType; sha256?: string; bytes?: number }
export type AssetIssue = { bundle: string; path?: string; reason: string }
export const AUDIO_EXTENSION = /\.(?:mp3|ogg|wav|aac|m4a|flac)$/i
const EXTENSIONS: Record<AssetType, string[]> = {
  audio: ['mp3', 'ogg', 'wav', 'aac', 'm4a', 'flac'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'astc', 'ktx', 'ktx2', 'pvr', 'pkm'],
  video: ['mp4', 'm4v', 'mov', 'webm'],
  font: ['woff', 'woff2', 'ttf', 'otf'],
  config: ['json'],
  model: ['glb', 'gltf', 'obj', 'mtl', 'fbx'],
  archive: ['zip', 'gz', 'gzip', '7z', 'rar', 'tar', 'br'],
  script: ['js', 'mjs', 'cjs'],
  style: ['css', 'wxss'],
  shader: ['glsl', 'vert', 'frag'],
  wasm: ['wasm'],
  text: ['txt', 'csv', 'xml', 'yaml', 'yml'],
  binary: ['bin', 'dat', 'bundle'],
}
const MAX_FILES = 1000
export function assetType(file: string): AssetType | undefined {
  const ext = path.posix.extname(file).slice(1).toLowerCase()
  return (Object.keys(EXTENSIONS) as AssetType[]).find((type) => EXTENSIONS[type].includes(ext))
}
function destinationPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || /[%?#\\\x00-\x1f]/.test(value) || /^[/\\]/.test(value))
    throw new Error('CDN destination must be a safe relative path')
  return normalizeWxapkgPath(value)
}
export function assetDestination(input: string): string {
  const u = publicUrl(input)
  const type = assetType(u.pathname)
  if (!type || u.hash) throw new Error('Expected an explicit HTTP(S) resource file URL')
  let relative: string
  try {
    relative = decodeURIComponent(u.pathname).replace(/^\/+/, '')
  } catch {
    throw new Error('Invalid CDN URL path encoding')
  }
  if (u.search) {
    const ext = path.posix.extname(relative)
    relative =
      relative.slice(0, -ext.length) + '.q-' + createHash('sha256').update(u.search).digest('hex').slice(0, 16) + ext
  }
  const host = u.hostname.replace(/[^a-z\d.-]/gi, '_') + (u.port ? '-' + u.port : '')
  return destinationPath(`${type === 'audio' ? 'remote-media' : 'cdn'}/${host}/${relative}`)
}
export function readAssetManifest(file?: string, audioOnly = false): AssetFile[] {
  if (!file) return []
  const data = readPrivateJson(file, undefined, 1024 * 1024)
  if (data?.schemaVersion !== 1 || !Array.isArray(data.files) || !data.files.length || data.files.length > MAX_FILES)
    throw new Error('CDN manifest requires schemaVersion:1 and 1..1000 explicit files')
  const destinations = new Map<string, AssetFile>()
  return data.files.map((f: any) => {
    if (!f || typeof f.url !== 'string' || f.url.length > 8192) throw new Error('Invalid CDN manifest entry')
    const u = publicUrl(f.url),
      inferred = assetType(u.pathname)
    if (u.hash) throw new Error('CDN file URL must not contain a fragment')
    const type = f.type ?? inferred
    if (
      typeof type !== 'string' ||
      !Object.prototype.hasOwnProperty.call(EXTENSIONS, type) ||
      (audioOnly && (type !== 'audio' || !AUDIO_EXTENSION.test(u.pathname)))
    )
      throw new Error('Manifest requires a supported resource type; audio manifests require audio file URLs')
    if (inferred && type !== inferred) throw new Error('CDN manifest type does not match URL extension')
    if (!inferred && (f.path === undefined || f.type === undefined))
      throw new Error('Unknown or extensionless CDN URL requires explicit path and type')
    const relative = f.path === undefined ? assetDestination(u.href) : destinationPath(f.path)
    const pathType = assetType(relative)
    if ((pathType && pathType !== type) || (!pathType && type !== 'binary'))
      throw new Error('CDN destination extension does not match resource type')
    if (inferred && path.posix.extname(relative).toLowerCase() !== path.posix.extname(u.pathname).toLowerCase())
      throw new Error('CDN destination extension does not match the URL')
    if (f.sha256 !== undefined && (typeof f.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(f.sha256)))
      throw new Error('Invalid CDN manifest SHA256')
    if (f.bytes !== undefined && (!Number.isSafeInteger(f.bytes) || f.bytes < 1))
      throw new Error('Invalid CDN manifest expected bytes')
    const item: AssetFile = {
      path: relative,
      url: u.href,
      type: type as AssetType,
      ...(f.sha256 ? { sha256: f.sha256.toLowerCase() } : {}),
      ...(f.bytes !== undefined ? { bytes: f.bytes } : {}),
    }
    const previous = destinations.get(relative.toLowerCase())
    if (
      previous &&
      (previous.path !== relative ||
        previous.url !== item.url ||
        previous.sha256 !== item.sha256 ||
        previous.bytes !== item.bytes ||
        previous.type !== item.type)
    )
      throw new Error('Conflicting CDN manifest destination or integrity metadata')
    destinations.set(relative.toLowerCase(), item)
    return item
  })
}

// Static, bounded expression analysis only; never eval/require game code.
export function discoverRemoteAssets(root: string, audioOnly = false, includeAudio = true) {
  const files = new Map<string, AssetFile>(),
    bases = new Set<string>(),
    issues: AssetIssue[] = []
  let bytes = 0,
    scannedFiles = 0,
    visitedFiles = 0,
    droppedIssues = 0
  const issue = (item: AssetIssue) => {
    if (issues.length < 200) issues.push(item)
    else droppedIssues++
  }
  const directories: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  const add = (value: unknown) => {
    if (typeof value !== 'string' || !/^https?:\/\//.test(value)) return
    try {
      if (value.length > 8192) throw new Error('CDN URL length exceeded')
      const url = publicUrl(value)
      const type = assetType(url.pathname)
      if (type && (!audioOnly || type === 'audio') && (includeAudio || type !== 'audio')) {
        if (/\/(?:api|cgi-bin|login|payment|pay|oauth)(?:\/|$)/i.test(url.pathname)) {
          issue({
            bundle: 'cdn',
            path: redactUrl(url.href),
            reason: 'Business endpoint skipped; use an explicit resource manifest if this is an authorized static file',
          })
          return
        }
        if (files.size >= MAX_FILES && !files.has(url.href)) throw new Error('CDN candidate budget exceeded')
        files.set(url.href, { path: assetDestination(url.href), url: url.href, type })
      } else if (
        (includeAudio && /\/(?:music|audio|bgm)[^/]*\/$/i.test(url.pathname)) ||
        (!audioOnly &&
          /\/(?:cdn|assets?|res(?:ources)?|images?|textures?|videos?|fonts?|models?|data)[^/]*\/$/i.test(url.pathname))
      ) {
        if (bases.size >= MAX_FILES) throw new Error('Dynamic CDN prefix budget exceeded')
        bases.add(redactUrl(url.href))
      }
    } catch {
      issue({ bundle: audioOnly ? 'media' : 'cdn', reason: 'Invalid CDN URL or candidate budget exceeded' })
    }
  }
  while (directories.length) {
    const { dir, depth } = directories.pop()!
    if (depth > 20) {
      issue({ bundle: audioOnly ? 'media' : 'cdn', reason: 'CDN source directory depth exceeded' })
      continue
    }
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['.platform', '.git', 'node_modules'].includes(e.name)) continue
      const f = path.join(dir, e.name)
      if (++visitedFiles > 100000) throw new Error('CDN source tree exceeds 100000 entries')
      if (e.isSymbolicLink()) {
        issue({ bundle: audioOnly ? 'media' : 'cdn', reason: 'Symbolic link skipped during CDN discovery' })
        continue
      }
      if (e.isDirectory()) {
        directories.push({ dir: f, depth: depth + 1 })
        continue
      }
      if (!e.isFile() || !(audioOnly ? /\.[cm]?js$/i : /\.(?:[cm]?js|json|css|wxss)$/i).test(e.name)) continue
      const stat = fs.lstatSync(f)
      if (stat.nlink !== 1) {
        issue({ bundle: audioOnly ? 'media' : 'cdn', reason: 'Hard link skipped during CDN discovery' })
        continue
      }
      if (stat.size > 8 * 1024 * 1024 || bytes + stat.size > 64 * 1024 * 1024 || scannedFiles >= 5000) {
        issue({ bundle: audioOnly ? 'media' : 'cdn', reason: 'CDN source scan input budget exceeded' })
        continue
      }
      bytes += stat.size
      scannedFiles++
      const source = fs.readFileSync(f, 'utf8')
      if (/\.[cm]?js$/i.test(e.name) && !/https?:/.test(source)) continue
      try {
        if (/\.json$/i.test(e.name)) {
          const pending: unknown[] = [JSON.parse(source.replace(/^\uFEFF/, ''))]
          let nodes = 0
          while (pending.length) {
            if (++nodes > 200000) throw new Error('JSON scan node budget exceeded')
            const value = pending.pop()
            if (typeof value === 'string') add(value)
            else if (value && typeof value === 'object') pending.push(...Object.values(value))
          }
          continue
        }
        if (/\.(?:css|wxss)$/i.test(e.name)) {
          const css = cssTree.parse(source, {
            onParseError() {
              throw new Error('Invalid CSS')
            },
          })
          let nodes = 0
          cssTree.walk(css, (node) => {
            if (++nodes > 200000) throw new Error('CSS scan node budget exceeded')
            if (node.type === 'Url') add(node.value)
          })
          continue
        }
        const ast = parseSync(source, { sourceType: 'unambiguous', babelrc: false, configFile: false })
        let steps = 0
        let boundedOut = false
        let remoteParts = false
        let audioParts = false,
          otherAssetParts = false
        const resolve = (p: any, seen = new Set<any>(), depth = 0): Array<string | number> => {
          if (!p?.node || depth > 24 || seen.has(p.node) || ++steps > 200000) return []
          const n = p.node
          seen.add(n)
          const next = (q: any) => resolve(q, seen, depth + 1)
          const combine = (a: any[], b: any[], addition = false) => {
            if (a.length * b.length > 32) {
              boundedOut = true
              return []
            }
            return a
              .flatMap((x) =>
                b.map((y) =>
                  addition && typeof x === 'number' && typeof y === 'number' ? x + y : String(x) + String(y),
                ),
              )
              .filter((v) => typeof v === 'number' || v.length <= 8192)
          }
          try {
            if (p.isStringLiteral() || p.isNumericLiteral()) {
              if (typeof n.value === 'string') {
                if (/^https?:\/\//.test(n.value)) remoteParts = true
                if (AUDIO_EXTENSION.test(n.value) || /\/(?:music|audio|bgm)[^/]*\/$/i.test(n.value)) audioParts = true
                const kind = assetType(n.value)
                if (kind && kind !== 'audio') otherAssetParts = true
              }
              return [n.value]
            }
            if (p.isBinaryExpression({ operator: '+' })) return combine(next(p.get('left')), next(p.get('right')), true)
            if (p.isConditionalExpression()) {
              const values = [...new Set([...next(p.get('consequent')), ...next(p.get('alternate'))])]
              if (values.length > 32) {
                boundedOut = true
                return []
              }
              return values
            }
            if (p.isTemplateLiteral()) {
              if (/^https?:\/\//.test(n.quasis[0].value.cooked ?? n.quasis[0].value.raw)) remoteParts = true
              if (n.quasis.some((q: any) => AUDIO_EXTENSION.test(q.value.cooked ?? q.value.raw))) audioParts = true
              let values: Array<string | number> = [n.quasis[0].value.cooked ?? n.quasis[0].value.raw]
              for (let i = 0; i < n.expressions.length; i++)
                values = combine(combine(values, next(p.get('expressions')[i])), [
                  n.quasis[i + 1].value.cooked ?? n.quasis[i + 1].value.raw,
                ])
              return values
            }
            if (p.isIdentifier()) {
              const binding = p.scope.getBinding(n.name)
              if (binding?.constant && binding.path.isVariableDeclarator()) return next(binding.path.get('init'))
            }
            if (p.isMemberExpression() && p.get('object').isIdentifier()) {
              const binding = p.scope.getBinding(n.object.name),
                object = binding?.path.get('init')
              const key =
                !n.computed && n.property.type === 'Identifier'
                  ? n.property.name
                  : n.property.type === 'StringLiteral'
                  ? n.property.value
                  : null
              if (binding?.constant && object?.isObjectExpression() && key) {
                // const protects the binding, not its properties. Refuse
                // objects that escape or are written through any reference.
                if (
                  binding.referencePaths.some((r: any) => {
                    const parent = r.parentPath
                    return (
                      !parent.isMemberExpression() ||
                      parent.node.object !== r.node ||
                      (parent.parentPath.isAssignmentExpression() && parent.parentPath.node.left === parent.node) ||
                      parent.parentPath.isUpdateExpression() ||
                      parent.parentPath.isUnaryExpression({ operator: 'delete' })
                    )
                  })
                )
                  return []
                const prop = object
                  .get('properties')
                  .find(
                    (v: any) =>
                      v.isObjectProperty() && !v.node.computed && (v.node.key.name ?? v.node.key.value) === key,
                  )
                if (prop) return next(prop.get('value'))
              }
            }
            return []
          } finally {
            seen.delete(n)
          }
        }
        const expression = (p: any) => {
          remoteParts = false
          audioParts = false
          otherAssetParts = false
          const values = resolve(p)
          for (const value of values) add(value)
          if (!values.length && remoteParts && (includeAudio || !audioParts || otherAssetParts)) {
            if (p.isTemplateLiteral()) {
              const prefix = p.node.quasis[0].value.cooked ?? p.node.quasis[0].value.raw
              try {
                if (!assetType(publicUrl(prefix).pathname)) add(prefix)
              } catch {}
            }
            issue({
              bundle: audioOnly || (audioParts && !otherAssetParts) ? 'media' : 'cdn',
              reason: 'Dynamic CDN expression has no static file inventory; supply explicit manifest entries',
            })
          }
        }
        traverse(ast, {
          StringLiteral(p: any) {
            // A file-looking fragment of a dynamic concatenation is not a complete URL.
            if (p.parentPath.isBinaryExpression({ operator: '+' })) {
              try {
                if (assetType(publicUrl(p.node.value).pathname)) return
              } catch {}
            }
            add(p.node.value)
          },
          BinaryExpression(p: any) {
            if (p.node.operator === '+' && !p.parentPath.isBinaryExpression({ operator: '+' })) expression(p)
          },
          TemplateLiteral(p: any) {
            expression(p)
          },
        })
        if (steps > 200000 || boundedOut)
          issue({ bundle: audioOnly ? 'media' : 'cdn', reason: 'CDN expression analysis budget exceeded' })
      } catch {
        issue({ bundle: audioOnly ? 'media' : 'cdn', reason: 'Static CDN analysis failed; no game code was executed' })
      }
    }
  }
  // A directory prefix is not a file inventory: do not enumerate/guess IDs.
  for (const base of bases)
    issue({
      bundle: /\/(?:music|audio|bgm)[^/]*\/$/i.test(new URL(base).pathname) ? 'media' : 'cdn',
      path: base,
      reason:
        'Dynamic CDN prefix has no complete static file inventory; supply explicit --cdn-manifest (or --media-manifest for audio) entries',
    })
  if (droppedIssues)
    issues[issues.length - 1] = {
      bundle: audioOnly ? 'media' : 'cdn',
      reason: `${droppedIssues} additional CDN issues omitted; inventory remains incomplete`,
    }
  return { files: [...files.values()], issues, dynamicBases: [...bases], scannedFiles, scannedBytes: bytes }
}
