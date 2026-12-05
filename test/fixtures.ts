import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export async function withWorkspace<T>(run: (root: string) => T | Promise<T>): Promise<T> {
  const cache = join(process.cwd(), '.cache')
  mkdirSync(cache, { recursive: true })
  const root = realpathSync(mkdtempSync(join(cache, 'wxapkg-cli-')))
  try {
    return await run(root)
  } finally {
    rmSync(root, { recursive: true })
  }
}

type FixtureEntry = { name: string; data: Buffer }

export function makePackage(entries: FixtureEntry[]): Buffer {
  const indexLength = 4 + entries.reduce((length, entry) => length + 12 + Buffer.byteLength(entry.name), 0)
  const dataStart = 14 + indexLength
  const index = Buffer.alloc(indexLength)
  const data = Buffer.concat(entries.map((entry) => entry.data))
  let indexOffset = 0
  let dataOffset = dataStart
  index.writeUInt32BE(entries.length, indexOffset)
  indexOffset += 4
  for (const entry of entries) {
    const nameBuffer = Buffer.from(entry.name)
    index.writeUInt32BE(nameBuffer.length, indexOffset)
    indexOffset += 4
    nameBuffer.copy(index, indexOffset)
    indexOffset += nameBuffer.length
    index.writeUInt32BE(dataOffset, indexOffset)
    index.writeUInt32BE(entry.data.length, indexOffset + 4)
    indexOffset += 8
    dataOffset += entry.data.length
  }

  const header = Buffer.alloc(14)
  header[0] = 0xbe
  header.writeUInt32BE(0, 1)
  header.writeUInt32BE(indexLength, 5)
  header.writeUInt32BE(data.length, 9)
  header[13] = 0xed
  return Buffer.concat([header, index, data])
}
