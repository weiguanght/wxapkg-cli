import { posix } from 'node:path'
import { checkMacEncryption, checkWxapkg, checkWxapkgType } from './checkWxapkg'
import { decryptWxapkgBuffer } from './crypto'

export function normalizeWxapkgPath(name: string): string {
  const normalized = name.replace(/\\/g, '/')
  const parts = normalized.replace(/^\//, '').split('/')
  if (
    normalized.startsWith('//') ||
    parts.some(
      (part) =>
        /[:\0]/.test(part) ||
        (part !== '.' && /[. ]$/.test(part)) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
    )
  ) {
    throw new Error(`Unsafe path in wxapkg: ${JSON.stringify(name)}`)
  }
  const path = parts.filter((part) => part && part !== '.').join('/')
  if (!path) throw new Error(`Empty path in wxapkg: ${JSON.stringify(name)}`)
  return path
}

export function getWxAppId(path: string): string | null {
  return path.match(/wx[a-z\d]{16}/i)?.[0] || null
}

export function readWxapkg(raw: Buffer, filePath: string, explicitAppId?: string) {
  try {
    const encrypted = raw.subarray(0, 6).toString() === 'V1MMWX'
    const appid = explicitAppId || getWxAppId(filePath)
    if (!checkMacEncryption(raw)) throw new Error('this Mac-encrypted package must be decrypted first')
    if (encrypted && !appid) throw new Error('encrypted package requires --appid or an appid in its path')
    if (encrypted && !/^wx[a-z\d]{16}$/i.test(appid)) throw new Error('invalid AppID')
    const data = encrypted ? decryptWxapkgBuffer(appid, raw) : raw
    if (!checkWxapkg(data)) {
      throw new Error(encrypted ? 'invalid decrypted wxapkg header; check the AppID' : 'invalid wxapkg header')
    }
    const version = data.readUInt32BE(1)
    const headerLength = version === 1 ? 18 : 14
    const indexLength = data.readUInt32BE(5)
    const dataLength = data.readUInt32BE(9)
    const dataStart = headerLength + indexLength
    const dataEnd = dataStart + dataLength
    if (indexLength < 4 || dataStart > data.length) throw new Error('invalid wxapkg index length')
    if (dataEnd > data.length) throw new Error('invalid wxapkg data length')
    const count = data.readUInt32BE(headerLength)
    const entrySize = version === 1 ? 13 : 12
    if (count > Math.floor((indexLength - 4) / entrySize)) throw new Error('invalid wxapkg file count')
    const entries: Array<{ name: string; path: string; start: number; end: number }> = []
    let offset = headerLength + 4
    for (let i = 0; i < count; i++) {
      if (offset + 4 > dataStart) throw new Error('truncated wxapkg file index')
      const length = data.readUInt32BE(offset)
      offset += 4
      if (offset + length + (version === 1 ? 9 : 8) > dataStart) throw new Error('truncated wxapkg file index entry')
      const name = data.toString('utf8', offset, offset + length)
      offset += length
      let segment = -1
      if (version === 1) {
        segment = data[offset++]
        if (segment !== 0 && segment !== 1) throw new Error('invalid wxapkg segment selector')
      }
      const relativeOffset = data.readUInt32BE(offset)
      const start = version === 1 ? (segment === 1 ? dataStart : dataEnd) + relativeOffset : relativeOffset
      const end = start + data.readUInt32BE(offset + 4)
      offset += 8
      const limit = version === 1 && segment === 0 ? data.length : dataEnd
      if (start < dataStart || end > limit) throw new Error(`invalid data range for ${JSON.stringify(name)}`)
      entries.push({ name, path: normalizeWxapkgPath(name), start, end })
    }
    const type = checkWxapkgType(entries.map((entry) => posix.basename(entry.path)))
    return { data, entries, type, encrypted, appid, version }
  } catch (error) {
    throw new Error(`${filePath}: ${error.message}`)
  }
}
