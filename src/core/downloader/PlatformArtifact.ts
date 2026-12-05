import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { TextDecoder } from 'node:util'
import { normalizeWxapkgPath, readWxapkg } from '@utils/wxapkgArchive'
import { assertOutputFile } from '@utils/outputPaths'
import { writeAtomic } from './http'

export type ArtifactKind = 'wxapkg' | 'source_map_bundle' | 'app_config' | 'config_stub'
export type PluginDependency = { appid: string; version: number; md5: string; namespace: string }
export type SourceMapRecord = { module: string; path: string; data: Buffer; sha256: string }
export type PlatformArtifact = {
  kind: ArtifactKind
  archive?: ReturnType<typeof readWxapkg>
  sourceMaps?: SourceMapRecord[]
  configuration?: { orientation: string; plugins: PluginDependency[] }
}
type Field = { number: number; value: Buffer | bigint | null }
const utf8 = new TextDecoder('utf-8', { fatal: true })

export function protobufFields(bytes: Buffer): Field[] {
  let offset = 0
  const varint = () => {
    let value = BigInt(0)
    for (let i = 0; i < 10; i++) {
      if (offset >= bytes.length) throw new Error('Truncated protobuf varint')
      const byte = bytes[offset++]
      if (i === 9 && byte > 1) throw new Error('Overflowing protobuf varint')
      value |= BigInt(byte & 127) << BigInt(i * 7)
      if (byte < 128) return value
    }
    throw new Error('Overflowing protobuf varint')
  }
  const fields: Field[] = []
  while (offset < bytes.length) {
    if (fields.length >= 100_000) throw new Error('Too many protobuf fields')
    const tag = varint(),
      number = Number(tag >> BigInt(3)),
      wire = Number(tag & BigInt(7))
    if (!number || number > 0x1fffffff) throw new Error('Invalid protobuf field number')
    if (wire === 0) fields.push({ number, value: varint() })
    else if ([1, 2, 5].includes(wire)) {
      const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4
      if (!Number.isSafeInteger(length) || offset + length > bytes.length) throw new Error('Truncated protobuf field')
      fields.push({ number, value: wire === 2 ? bytes.subarray(offset, offset + length) : null })
      offset += length
    } else throw new Error('Unsupported protobuf wire type')
  }
  return fields
}

function one(fields: Field[], number: number): Buffer | bigint {
  const matches = fields.filter((field) => field.number === number)
  if (matches.length !== 1 || matches[0].value === null)
    throw new Error('Missing, duplicated or mistyped protobuf field')
  return matches[0].value
}
function bytes(fields: Field[], number: number): Buffer {
  const value = one(fields, number)
  if (!Buffer.isBuffer(value)) throw new Error('Mistyped protobuf byte field')
  return value
}
function text(fields: Field[], number: number): string {
  return utf8.decode(bytes(fields, number))
}
function artifactPath(input: string): string {
  if (input.length > 4096 || /[\x00-\x1f:*?"<>|\\]/.test(input)) throw new Error('Unsafe platform artifact path')
  return normalizeWxapkgPath(input)
}

export function inspectPlatformArtifact(
  data: Buffer,
  type: number,
  file: string,
  appid: string,
  expectedMd5?: string,
): PlatformArtifact {
  if (data[0] === 0xbe || data.subarray(0, 6).toString() === 'V1MMWX')
    return { kind: 'wxapkg', archive: readWxapkg(data, file, appid) }
  if (!data.length && [8, 15, 28].includes(type) && expectedMd5?.toLowerCase() === 'd41d8cd98f00b204e9800998ecf8427e')
    return { kind: 'config_stub' }
  if (type === 8) {
    if (data.length > 128 * 1024 * 1024) throw new Error('Source map bundle exceeds 128 MiB')
    const fields = protobufFields(data)
    if (!fields.length) throw new Error('Empty source map bundle')
    const sourceMaps = fields.map((field) => {
      if (field.number !== 1 || !Buffer.isBuffer(field.value)) throw new Error('Unknown source map bundle field')
      const record = protobufFields(field.value)
      if (record.length !== 3) throw new Error('Invalid source map record')
      const module = artifactPath(text(record, 1).replace(/^\/+|\/+$/g, ''))
      const name = artifactPath(text(record, 2)),
        content = bytes(record, 3)
      if (!name.endsWith('.map')) throw new Error('Source map record does not name a .map file')
      const map = JSON.parse(utf8.decode(content))
      if (
        map?.version !== 3 ||
        !Array.isArray(map.sources) ||
        !map.sources.every((s: unknown) => typeof s === 'string') ||
        typeof map.mappings !== 'string'
      )
        throw new Error('Unsupported source map shape')
      if (
        map.sourcesContent !== undefined &&
        (!Array.isArray(map.sourcesContent) ||
          map.sourcesContent.length !== map.sources.length ||
          !map.sourcesContent.every((s: unknown) => s === null || typeof s === 'string'))
      )
        throw new Error('Invalid source map sourcesContent')
      return { module, path: name, data: content, sha256: createHash('sha256').update(content).digest('hex') }
    })
    return { kind: 'source_map_bundle', sourceMaps }
  }
  if (type === 28) {
    if (data.length > 1024 * 1024) throw new Error('Platform configuration exceeds 1 MiB')
    const fields = protobufFields(data),
      orientation = text(fields, 1)
    if (!['portrait', 'landscape', 'auto'].includes(orientation))
      throw new Error('Unsupported platform configuration shape')
    const plugins: PluginDependency[] = []
    for (const field of fields.filter((field) => field.number === 23)) {
      if (!Buffer.isBuffer(field.value)) throw new Error('Mistyped declared plugin field')
      const record = protobufFields(field.value),
        owner = text(record, 1),
        version = one(record, 3),
        md5 = text(record, 6),
        namespace = text(record, 9).replace(/^\/+|\/+$/g, '')
      if (
        !/^wx[a-f\d]{16}$/i.test(owner) ||
        typeof version !== 'bigint' ||
        version < BigInt(0) ||
        version > BigInt(4294967295) ||
        !/^[a-f\d]{32}$/i.test(md5) ||
        namespace !== `__plugin__/${owner}`
      )
        throw new Error('Invalid declared plugin identity')
      const plugin = { appid: owner, version: Number(version), md5: md5.toLowerCase(), namespace }
      if (!plugins.some((p) => p.appid === owner && p.version === plugin.version && p.md5 === plugin.md5))
        plugins.push(plugin)
    }
    return { kind: 'app_config', configuration: { orientation, plugins } }
  }
  throw new Error('Unsupported non-wxapkg artifact; upgrade the download component or inspect its format')
}

export function restoreSupplementalArtifacts(output: string, artifacts: Map<string, PlatformArtifact>) {
  const planned = new Map<string, { data: Buffer; kind: ArtifactKind; logicalPath: string }>()
  for (const [file, artifact] of artifacts) {
    for (const record of artifact.sourceMaps || []) {
      // Do not select or overwrite a source map when multiple runtime variants share a name.
      const name = `${record.path.slice(0, -4)}.${record.sha256}.map`
      planned.set(`.platform/sourcemaps/${name}`, { data: record.data, kind: artifact.kind, logicalPath: record.path })
    }
    if (artifact.kind === 'app_config' || artifact.kind === 'config_stub') {
      const data = fs.readFileSync(file),
        hash = createHash('sha256').update(data).digest('hex')
      const name = `.platform/config/${path.basename(file)}.${hash}`
      planned.set(name, { data, kind: artifact.kind, logicalPath: path.basename(file) })
      if (artifact.configuration)
        planned.set(`${name}.json`, {
          data: Buffer.from(JSON.stringify(artifact.configuration, null, 2)),
          kind: artifact.kind,
          logicalPath: path.basename(file),
        })
    }
  }
  for (const [name, item] of planned) {
    const target = path.join(output, name)
    assertOutputFile(output, target)
    if (fs.existsSync(target) && !fs.readFileSync(target).equals(item.data))
      throw new Error('Conflicting retained platform artifact')
  }
  const files = []
  for (const [name, item] of planned) {
    writeAtomic(output, path.join(output, name), item.data)
    files.push({
      path: name,
      kind: item.kind,
      logicalPath: item.logicalPath,
      size: item.data.length,
      sha256: createHash('sha256').update(item.data).digest('hex'),
    })
  }
  return files
}
