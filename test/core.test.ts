import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { initializeConfig } from '../src/core/controller/ConfigController'
import { WxapkgExtractor, normalizeWxapkgPath } from '../src/core/extractor/WxapkgExtractor'
import { WxapkgType } from '../src/enum'
import { Saver } from '../src/utils/classes/Saver'
import { flashDisk } from '../src/core/controller/SaveController'
import { makePackage, withWorkspace } from './fixtures'
import { generateMissingProjectFiles } from '../src/utils/placeholders'
import { readGameCache } from '../src/core/extractor/GameCacheExtractor'
import { pluginHelperAliases } from '../src/core/parser/wxapkg/PluginHelpers'
import { SaveAble } from '../src/core/controller/SaveController'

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

test('restores only missing exact plugin compiler helpers, including transitive helper imports', () => {
  const helper = Buffer.from('exports._ = require("./_type_of")._;')
  const files = new Map<string, SaveAble>([
    ['__plugin__/wx0123456789abcdef/2d.js', 'require("../@swc/runtime/_instanceof");'],
    ['@swc/runtime/_instanceof.js', helper],
    ['@swc/runtime/_type_of.js', 'exports._ = function(v){return typeof v}'],
    ['app.js', 'private application source'],
  ])
  const aliases = pluginHelperAliases(files)
  assert.deepEqual([...aliases.keys()].sort(), [
    '__plugin__/@swc/runtime/_instanceof.js',
    '__plugin__/@swc/runtime/_type_of.js',
  ])
  assert.equal(aliases.get('__plugin__/@swc/runtime/_instanceof.js'), helper)
  for (const [name, content] of aliases) files.set(name, content)
  assert.equal(pluginHelperAliases(files).size, 0)
  files.set(
    '__plugin__/wx0123456789abcdef/2d.js',
    'require("../../app"); require("../@swc/runtime/missing"); require(dynamic);',
  )
  assert.equal(pluginHelperAliases(files).size, 0)
  files.set('__plugin__/wx0123456789abcdef/2d.js', 'require("../@swc/runtime/_instanceof")')
  files.set('__plugin__/@swc/runtime/_instanceof.js', 'existing helper')
  assert.equal(pluginHelperAliases(files).size, 0)
})

test('normalizes archive paths and rejects escape paths', () => {
  assert.equal(normalizeWxapkgPath('/pages/./index.js'), 'pages/index.js')
  for (const unsafePath of [
    '../outside.js',
    '..\\outside.js',
    '//tmp/outside.js',
    'C:\\outside.js',
    'pages/con.txt',
    'trailing. ',
    '',
  ]) {
    assert.throws(() => normalizeWxapkgPath(unsafePath), /Unsafe path|Empty path/)
  }
})

test('generates only safe, missing project files', () =>
  withWorkspace((root) => {
    const output = join(root, 'output')
    mkdirSync(output)
    writeFileSync(join(output, 'app.json'), JSON.stringify({ pages: ['../outside', 'pages/home'] }))
    assert.equal(generateMissingProjectFiles(output), 4)
    assert.equal(readFileSync(join(output, 'pages/home.js'), 'utf8'), 'Page({ data: {} })\n')
    assert.equal(existsSync(join(root, 'outside.js')), false)
  }))

test('extracts a valid package through the string constructor', () =>
  withWorkspace(async (root) => {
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
  }))

test('recognizes framework packages without extracting their runtime files', () =>
  withWorkspace(async (root) => {
    const packagePath = join(root, 'framework.wxapkg')
    writeFileSync(
      packagePath,
      makePackage([
        { name: '/WAService.js', data: Buffer.from('service') },
        { name: '/WAWebview.js', data: Buffer.from('webview') },
      ]),
    )
    const extractor = new WxapkgExtractor(packagePath)
    extractor.extract(true)
    await flashDisk()
    assert.equal(extractor.type, WxapkgType.FRAMEWORK)
    assert.equal(existsSync(join(root, 'framework')), false)
  }))

test('does not merge relative files outside the saver base directory', () =>
  withWorkspace((root) => {
    const saver = new Saver(join(root, 'output'))
    saver.add('../outside.txt', Buffer.from('blocked'))
    assert.throws(() => saver.merge(), /outside base directory/)
  }))

test('maps Cocos cache files and already-unzipped bundle directories back to resource paths', () =>
  withWorkspace((root) => {
    const cache = join(root, 'gamecaches')
    mkdirSync(join(cache, 'battle/123/res/import'), { recursive: true })
    writeFileSync(join(cache, 'battle/config.json'), '{}')
    writeFileSync(join(cache, 'battle/123/res/import/asset.json'), 'data')
    writeFileSync(
      join(cache, 'cacheList.json'),
      '\uFEFF' +
        JSON.stringify({
          version: '1.0',
          files: {
            'https://cdn.example.com/build/remote/battle/config.json?version=1': {
              url: 'wxfile://usr/gamecaches/battle/config.json',
              bundle: 'battle',
            },
            'https://cdn.example.com/build/remote/battle/res.zip': {
              url: 'C:\\original\\usr\\gamecaches\\battle\\123',
              bundle: 'battle',
            },
            'https://cdn.example.com/build/remote/battle/duplicate.json': {
              url: 'battle/config.json',
              bundle: 'battle',
            },
          },
        }),
    )
    const result = readGameCache(cache)
    assert.equal(result.entryCount, 3)
    assert.equal(result.skippedEntries, 0)
    assert.deepEqual(
      result.files.map((file) => file.path),
      ['remote/battle/config.json', 'remote/battle/duplicate.json', 'remote/battle/res/import/asset.json'],
    )
  }))

test('preserves raw cache paths when no cacheList.json exists', () =>
  withWorkspace((root) => {
    const cache = join(root, 'gamecaches')
    mkdirSync(join(cache, 'battle'), { recursive: true })
    writeFileSync(join(cache, 'battle/123.png'), Buffer.from([0, 1, 2]))
    const result = readGameCache(cache)
    assert.equal(result.indexPath, null)
    assert.equal(result.files[0].path, 'gamecaches/battle/123.png')
    assert.equal(result.files[0].size, 3)
  }))

test('skips missing, malformed, traversal and symlink cache entries while keeping valid resources', () =>
  withWorkspace((root) => {
    const cache = join(root, 'gamecaches')
    mkdirSync(cache)
    writeFileSync(join(cache, '123.bin'), 'valid')
    writeFileSync(join(root, 'outside.bin'), 'private')
    symlinkSync(join(root, 'outside.bin'), join(cache, 'link.bin'))
    writeFileSync(
      join(cache, 'cacheList.json'),
      JSON.stringify({
        files: {
          'https://cdn.example.com/remote/battle/valid.bin': { url: 'gamecaches/123.bin' },
          'https://cdn.example.com/remote/battle/missing.bin': { url: 'wxfile://usr/gamecaches/missing.bin' },
          'https://cdn.example.com/remote/battle/outside.bin': { url: '../outside.bin' },
          'https://cdn.example.com/remote/battle/%2e%2e/escape.bin': { url: '123.bin' },
          'https://cdn.example.com/remote/battle/%00invalid.bin': { url: '123.bin' },
          'https://cdn.example.com/remote/battle/link.bin': { url: 'link.bin' },
          'https://cdn.example.com/remote/battle/invalid.bin': null,
        },
      }),
    )
    const result = readGameCache(cache)
    assert.equal(result.skippedEntries, 6)
    assert.deepEqual(
      result.files.map((file) => file.path),
      ['remote/battle/valid.bin'],
    )
  }))
