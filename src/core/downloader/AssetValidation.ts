import path from 'node:path'
import { TextDecoder } from 'node:util'
import { createHash } from 'node:crypto'
import { AssetType } from './RemoteAssets'
import { validateAudio } from './AudioValidation'

export type AssetValidation = {
  format: 'signature-container' | 'json-syntax' | 'utf8-only' | 'opaque-bytes'
  expectedSha256Verified: boolean
  expectedBytesVerified: boolean
  fullDecodePerformed: false
}

// No decoding, execution, archive extraction or recursive dependency fetching.
export function validateAsset(
  file: string,
  data: Buffer,
  type: AssetType,
  expected: { sha256?: string; bytes?: number } = {},
): AssetValidation {
  if (!data.length) throw new Error('Resource response is empty')
  if (expected.bytes !== undefined && data.length !== expected.bytes) throw new Error('Resource byte size mismatch')
  if (expected.sha256 && createHash('sha256').update(data).digest('hex') !== expected.sha256)
    throw new Error('Resource SHA256 mismatch')
  if (/^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(data.subarray(0, 1024).toString('utf8')))
    throw new Error('HTML response is not a supported CDN resource')
  const ext = path.extname(file).toLowerCase()
  const has = (bytes: number[] | string, offset = 0) => {
    const signature = typeof bytes === 'string' ? Buffer.from(bytes, 'binary') : Buffer.from(bytes)
    return data.subarray(offset, offset + signature.length).equals(signature)
  }
  const text = () => {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^\uFEFF/, '')
    } catch {
      throw new Error('Resource is not valid UTF-8 text')
    }
  }
  let format: AssetValidation['format'] = 'signature-container'
  let valid = true
  if (type === 'audio') validateAudio(file, data)
  else if (ext === '.json' || ext === '.gltf' || type === 'config') {
    try {
      JSON.parse(text())
    } catch {
      throw new Error('Resource is not valid UTF-8 JSON')
    }
    format = 'json-syntax'
  } else if (ext === '.png') {
    valid = has([137, 80, 78, 71, 13, 10, 26, 10]) && data.length >= 45 && has('IHDR', 12)
    let offset = 8,
      ended = false
    while (valid && offset + 12 <= data.length) {
      const size = data.readUInt32BE(offset),
        kind = data.toString('ascii', offset + 4, offset + 8)
      if (offset + size + 12 > data.length) break
      if (kind === 'IEND') {
        ended = size === 0 && offset + 12 === data.length
        break
      }
      offset += size + 12
    }
    valid = valid && ended
  } else if (ext === '.jpg' || ext === '.jpeg')
    valid = data.length >= 4 && has([255, 216]) && has([255, 217], data.length - 2)
  else if (ext === '.gif') valid = data.length >= 14 && (has('GIF87a') || has('GIF89a')) && data[data.length - 1] === 59
  else if (ext === '.webp')
    valid = data.length >= 20 && has('RIFF') && has('WEBP', 8) && data.readUInt32LE(4) + 8 === data.length
  else if (ext === '.bmp') valid = data.length >= 26 && has('BM') && data.readUInt32LE(2) === data.length
  else if (ext === '.ico') valid = data.length >= 22 && has([0, 0, 1, 0]) && data.readUInt16LE(4) > 0
  else if (ext === '.astc') valid = data.length > 16 && has([19, 171, 161, 92])
  else if (ext === '.ktx') valid = data.length >= 64 && has([171, 75, 84, 88, 32, 49, 49, 187, 13, 10, 26, 10])
  else if (ext === '.ktx2') valid = data.length >= 80 && has([171, 75, 84, 88, 32, 50, 48, 187, 13, 10, 26, 10])
  else if (ext === '.pvr') valid = data.length >= 52 && has([80, 86, 82, 3])
  else if (ext === '.pkm') valid = data.length > 16 && (has('PKM 10') || has('PKM 20'))
  else if (['.mp4', '.m4v', '.mov'].includes(ext)) {
    valid = data.length >= 16 && has('ftyp', 4)
    let offset = 0
    while (valid && offset < data.length) {
      if (offset + 8 > data.length) {
        valid = false
        break
      }
      let size = data.readUInt32BE(offset)
      if (size === 1) {
        if (offset + 16 > data.length) {
          valid = false
          break
        }
        const large = data.readBigUInt64BE(offset + 8)
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) {
          valid = false
          break
        }
        size = Number(large)
        if (size < 16) {
          valid = false
          break
        }
      } else if (size === 0) size = data.length - offset
      if (size < 8 || offset + size > data.length) {
        valid = false
        break
      }
      offset += size
    }
  } else if (ext === '.webm') valid = data.length >= 12 && has([26, 69, 223, 163])
  else if (ext === '.woff' || ext === '.woff2')
    valid =
      data.length >= (ext === '.woff' ? 44 : 48) &&
      has(ext === '.woff' ? 'wOFF' : 'wOF2') &&
      data.readUInt32BE(8) === data.length
  else if (ext === '.ttf' || ext === '.otf') {
    valid = data.length >= 12 && (ext === '.otf' ? has('OTTO') : has([0, 1, 0, 0]) || has('true'))
    if (valid) {
      const count = data.readUInt16BE(4)
      valid = count > 0 && 12 + count * 16 <= data.length
      for (let i = 0; valid && i < count; i++) {
        const at = 12 + i * 16
        valid = data.readUInt32BE(at + 8) + data.readUInt32BE(at + 12) <= data.length
      }
    }
  } else if (ext === '.glb')
    valid = data.length >= 20 && has('glTF') && data.readUInt32LE(4) === 2 && data.readUInt32LE(8) === data.length
  else if (ext === '.wasm') valid = data.length >= 8 && has([0, 97, 115, 109, 1, 0, 0, 0])
  else if (ext === '.zip') {
    valid = data.length >= 22 && has('PK')
    let ended = false
    for (let i = data.length - 22; valid && i >= Math.max(0, data.length - 65557); i--)
      if (has([80, 75, 5, 6], i) && i + 22 + data.readUInt16LE(i + 20) === data.length) {
        ended = true
        break
      }
    valid = valid && ended
  } else if (ext === '.gz' || ext === '.gzip') valid = data.length >= 18 && has([31, 139, 8])
  else if (ext === '.7z') valid = data.length >= 32 && has([55, 122, 188, 175, 39, 28])
  else if (ext === '.rar') valid = data.length >= 14 && (has('Rar!\x1a\x07\x00') || has('Rar!\x1a\x07\x01\x00'))
  else if (ext === '.tar') valid = data.length >= 1024 && data.length % 512 === 0 && has('ustar', 257)
  else if (ext === '.fbx' && has('Kaydara FBX Binary  \x00\x1a\x00')) valid = data.length >= 27
  else if (type === 'binary' || ext === '.br') format = 'opaque-bytes'
  else {
    const content = text()
    format = 'utf8-only'
    if (ext === '.svg')
      valid =
        /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(content) &&
        /<\/svg\s*>\s*$|\/\>\s*$/.test(content)
    if (ext === '.fbx') valid = /FBX/.test(content.slice(0, 1024))
  }
  if (!valid) throw new Error(`Invalid ${ext} resource signature/container`)
  return {
    format,
    expectedSha256Verified: Boolean(expected.sha256),
    expectedBytesVerified: expected.bytes !== undefined,
    fullDecodePerformed: false,
  }
}
