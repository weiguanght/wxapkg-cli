import fs from 'node:fs'
import path from 'node:path'
import { checkWxapkgType } from './checkWxapkg'
import { normalizeWxapkgPath } from './wxapkgArchive'
import { WxapkgType } from '@/enum'

// Read only the bounded plaintext index, never the resource payload.
export function indexPackageType(file: string): WxapkgType | null {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size,
      header = Buffer.alloc(18),
      read = fs.readSync(fd, header, 0, 18, 0)
    if (read < 14 || header[0] !== 0xbe) return null
    const version = header.readUInt32BE(1),
      length = version === 0 ? 14 : 18
    if (!([0, 1].includes(version) && read >= length && header[length - 1] === 0xed)) return null
    const indexLength = header.readUInt32BE(5),
      dataStart = length + indexLength,
      dataEnd = dataStart + header.readUInt32BE(9)
    if (indexLength < 4 || indexLength > 16 * 1024 * 1024 || dataStart > size || dataEnd > size) return null
    const index = Buffer.alloc(indexLength)
    if (fs.readSync(fd, index, 0, indexLength, length) !== indexLength) return null
    const count = index.readUInt32BE(0)
    if (count > Math.floor((indexLength - 4) / (version === 1 ? 13 : 12))) return null
    const names: string[] = []
    let offset = 4
    for (let i = 0; i < count; i++) {
      if (offset + 4 > indexLength) return null
      const nameLength = index.readUInt32BE(offset)
      offset += 4
      if (offset + nameLength + (version === 1 ? 9 : 8) > indexLength) return null
      const name = normalizeWxapkgPath(index.toString('utf8', offset, offset + nameLength))
      offset += nameLength
      let segment = 1
      if (version === 1) {
        segment = index[offset++]
        if (segment !== 0 && segment !== 1) return null
      }
      const relative = index.readUInt32BE(offset),
        start = version === 1 ? (segment === 1 ? dataStart : dataEnd) + relative : relative,
        end = start + index.readUInt32BE(offset + 4)
      if (start < dataStart || end > (version === 1 && segment === 0 ? size : dataEnd)) return null
      names.push(path.posix.basename(name))
      offset += 8
    }
    return checkWxapkgType(names)
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
