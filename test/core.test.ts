import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { initializeConfig } from '../src/core/controller/ConfigController'
import { WxapkgExtractor, normalizeWxapkgPath } from '../src/core/extractor/WxapkgExtractor'
import { WxapkgType } from '../src/enum'
import { Saver } from '../src/utils/classes/Saver'
import { flashDisk } from '../src/core/controller/SaveController'

initializeConfig({
  global: { logLevel: 'error', command: 'unpack' },
  wx: {
    format: false,
    clearDecompile: false,
    clearSave: false,
    placeholders: false,
    parse: false,
    depth: 1,
    packages: [],
  },
})

type FixtureEntry = { name: string; data: Buffer }

function makePackage(entries: FixtureEntry[]): Buffer {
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

test('normalizes archive paths and rejects escape paths', () => {
  assert.equal(normalizeWxapkgPath('/pages/./index.js'), 'pages/index.js')
  for (const unsafePath of ['../outside.js', '..\\outside.js', '//tmp/outside.js', 'C:\\outside.js', '']) {
    assert.throws(() => normalizeWxapkgPath(unsafePath), /Unsafe path|Empty path/)
  }
})

test('extracts a valid package through the string constructor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wxapkg-cli-'))
  try {
    const packagePath = join(root, 'fixture.WXAPKG')
    const packageBuffer = makePackage([
      { name: '/page-frame.js', data: Buffer.from('page-frame') },
      { name: '/app-wxss.js', data: Buffer.from('app-wxss') },
      { name: '/app-service.js', data: Buffer.from('app-service') },
    ])
    writeFileSync(packagePath, packageBuffer)

    const extractor = new WxapkgExtractor(packagePath)
    extractor.extract(true)
    await flashDisk()

    assert.equal(extractor.type, WxapkgType.APP_V2)
    assert.equal(readFileSync(join(root, 'fixture', 'app-service.js'), 'utf8'), 'app-service')
    assert.equal(readFileSync(join(root, 'fixture', 'app-wxss.js'), 'utf8'), 'app-wxss')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('does not merge relative files outside the saver base directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'wxapkg-cli-saver-'))
  try {
    const saver = new Saver(join(root, 'output'))
    saver.add('../outside.txt', Buffer.from('blocked'))
    assert.throws(() => saver.merge(), /outside base directory/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
