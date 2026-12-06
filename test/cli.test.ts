import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { encryptBuffer } from '../src/utils/crypto'
import { version } from '../package.json'
import { makePackage, withWorkspace } from './fixtures'

const entry = resolve('bin/index.js')

function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    env: { ...process.env, HOME: root, USERPROFILE: root, DEV: 'false' },
    encoding: 'utf8',
    timeout: 15_000,
  })
  if (result.error) throw result.error
  return result
}

function succeed(result: ReturnType<typeof cli>) {
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  return result.stdout
}

function fail(result: ReturnType<typeof cli>, message: RegExp) {
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, message)
}

function fixture(root: string, name: string, files: Record<string, string>) {
  writeFileSync(
    join(root, name),
    makePackage(Object.entries(files).map(([name, content]) => ({ name, data: Buffer.from(content) }))),
  )
}

function gameCacheFixture(root: string) {
  const cache = join(root, 'usr', 'gamecaches')
  mkdirSync(join(cache, 'battle'), { recursive: true })
  writeFileSync(join(cache, 'battle', '123.json'), 'var cached  =1')
  writeFileSync(
    join(cache, 'cacheList.json'),
    JSON.stringify({
      version: '1.0',
      files: {
        'https://cdn.example.com/game/v1/remote/battle/import/ab/asset.js?token=private': {
          bundle: 'battle',
          url: 'wxfile://usr/gamecaches/battle/123.json',
          lastTime: 123,
        },
      },
    }),
  )
  return cache
}

test('runs the CLI outside the checkout root, including global options before subcommands', () =>
  withWorkspace((root) => {
    fixture(root, '__APP__.WXAPKG', { '/asset.txt': 'content' })
    assert.equal(succeed(cli(root, '--version')).trim(), version)
    const result = JSON.parse(succeed(cli(root, '--log-level', 'error', 'scan', '--main-only', '--json', '.')))
    assert.equal(result.count, 1)
    assert.equal(result.packages[0].package, 'main')
    assert.equal(result.packages[0].path, join(root, '__APP__.WXAPKG'))
    assert.equal(JSON.parse(succeed(cli(root, 'scan', '--log-level', 'error', '--json', '.'))).count, 1)
    assert.equal(JSON.parse(succeed(cli(root, 'scan', '-l', 'error', '--json', '.'))).count, 1)
    assert.deepEqual(
      JSON.parse(succeed(cli(root, '--log-level', 'error', 'info', '--files', '--json', '__APP__.WXAPKG'))).files,
      ['/asset.txt'],
    )
  }))

test('unpack --json emits a clean machine-readable result while diagnostics stay on stderr', () =>
  withWorkspace((root) => {
    fixture(root, 'assets.wxapkg', { '/asset.txt': 'hello' })
    const result = cli(root, 'unpack', '--no-parse', '--json', 'assets.wxapkg')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /\[INFO\]/)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.schemaVersion, 1)
    assert.equal(summary.ok, true)
    assert.equal(summary.command, 'unpack')
    assert.equal(summary.mode, 'extract')
    assert.equal(summary.packageCount, 1)
    assert.deepEqual(summary.packages, [join(root, 'assets.wxapkg')])
    assert.equal(summary.outputDir, join(root, 'assets'))
  }))

test('analyze reports static API candidates and redacts secret values in JSON', () =>
  withWorkspace((root) => {
    const sourceDir = join(root, 'restored')
    mkdirSync(sourceDir)
    writeFileSync(
      join(sourceDir, 'app.js'),
      [
        `wx.request({url: "https://api.example.com/v1?token=do-not-print-this-token"});`,
        `wx.cloud.callFunction({name: "getUserProfile", data: {}});`,
        `const env = {environment: "env-production"};`,
        `const appid = "wx0123456789abcdef";`,
        `const credential = "ghp_abcdefghijklmnopqrstuvwxyz1234";`,
      ].join('\n'),
    )
    const result = cli(root, 'analyze', '--json', sourceDir)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    const report = JSON.parse(result.stdout)
    assert.equal(report.schemaVersion, 1)
    assert.equal(report.filesScanned, 1)
    assert.ok(
      report.apis.items.some(
        (item: { kind: string; value: string }) => item.kind === 'cloud_function' && item.value === 'getUserProfile',
      ),
    )
    assert.ok(
      report.apis.items.some(
        (item: { kind: string; value: string }) => item.kind === 'related_appid' && item.value === 'wx0123456789abcdef',
      ),
    )
    const url = report.apis.items.find((item: { kind: string }) => item.kind === 'request_url')
    assert.match(url.value, /token=%5BREDACTED%5D/i)
    assert.equal(report.secrets.redacted, true)
    assert.ok(
      report.secrets.findings.some(
        (item: { rule: string; match: string }) => item.rule === 'github-token' && item.match === '[REDACTED]',
      ),
    )
    assert.doesNotMatch(result.stdout, /do-not-print-this-token|ghp_abcdefghijklmnopqrstuvwxyz1234/)
  }))

test('reports input errors to stderr without emitting JSON or a stack trace', () =>
  withWorkspace((root) => {
    fail(cli(root, 'scan', '--json', 'missing'), /ENOENT/)
    fail(cli(root, 'scan', '--depth', '2abc', '--json', '.'), /non-negative integer/)
    fail(cli(root, 'unpack', '--depth=-1', '.'), /non-negative integer/)
    fail(cli(root, 'info', '--no-such-option'), /unknown option/)
    writeFileSync(join(root, 'bad.wxapkg'), Buffer.from([0xbe]))
    fail(cli(root, 'info', '--json', 'bad.wxapkg'), /invalid wxapkg header/)
  }))

test('extracts an assets-only package to -o without changing its contents', () =>
  withWorkspace((root) => {
    const source = 'var x  =1'
    fixture(root, 'assets.wxapkg', { '/asset.js': source })
    succeed(cli(root, 'wx', '--no-parse', '--format', '-o', 'requested', 'assets.wxapkg'))
    assert.equal(readFileSync(join(root, 'requested', 'asset.js'), 'utf8'), source)
    assert.equal(existsSync(join(root, 'assets')), false)
  }))

test('requires explicit permission to clear nonempty output and can retain old files', () =>
  withWorkspace((root) => {
    fixture(root, 'bundle.wxapkg', { '/asset.txt': 'new' })
    const output = join(root, 'bundle')
    mkdirSync(join(output, 'subdir'), { recursive: true })
    const existing = join(output, 'subdir', 'keep.txt')
    writeFileSync(existing, 'prior')
    fail(cli(root, '--log-level', 'error', '--no-parse', 'bundle.wxapkg'), /Output directory is not empty/)
    fail(
      cli(root, '--log-level', 'error', 'unpack', '--no-parse', '-o', 'bundle', 'bundle.wxapkg'),
      /Output directory is not empty/,
    )
    assert.equal(readFileSync(existing, 'utf8'), 'prior')
    succeed(cli(root, 'unpack', '--no-parse', '--no-clear-save', 'bundle.wxapkg'))
    assert.equal(readFileSync(existing, 'utf8'), 'prior')
    succeed(cli(root, 'unpack', '--no-parse', '--clear-output', 'bundle.wxapkg'))
    assert.equal(existsSync(existing), false)
    assert.equal(readFileSync(join(output, 'asset.txt'), 'utf8'), 'new')
  }))

test('refuses to use an output directory containing an input even with --clear-output', () =>
  withWorkspace((root) => {
    mkdirSync(join(root, 'input'))
    fixture(join(root, 'input'), 'bundle.wxapkg', { '/asset.txt': 'new' })
    fail(
      cli(root, '--log-level', 'error', 'unpack', '--no-parse', '--clear-output', '-o', 'input', 'input/bundle.wxapkg'),
      /Output directory contains an input package/,
    )
    assert.equal(existsSync(join(root, 'input', 'bundle.wxapkg')), true)
  }))

test('puts a main package and its subpackage in one project when restoring', () =>
  withWorkspace((root) => {
    fixture(root, 'main.wxapkg', {
      '/game.js': 'define("main.js", function(){ module.exports = 1 })',
      '/app-config.json': '{}',
    })
    fixture(root, 'sub.wxapkg', { '/sub/game.js': 'define("sub/module.js", function(){ module.exports = 2 })' })
    succeed(cli(root, 'unpack', 'main.wxapkg', 'sub.wxapkg'))
    assert.equal(readFileSync(join(root, 'main', 'game.json'), 'utf8'), '{}')
    assert.match(readFileSync(join(root, 'main', 'main.js'), 'utf8'), /module.exports = 1/)
    assert.match(readFileSync(join(root, 'main', 'sub', 'module.js'), 'utf8'), /module.exports = 2/)
  }))

test('inspects and extracts a synthetic V1MMWX package consistently', () =>
  withWorkspace((root) => {
    const appid = 'wx0123456789abcdef'
    const payload = Buffer.alloc(1200, 0xab)
    const raw = makePackage([{ name: '/resource.bin', data: payload }])
    const firstBlock = Buffer.alloc(1024)
    raw.copy(firstBlock, 0, 0, 1023)
    const rest = Buffer.from(raw.subarray(1023))
    for (let i = 0; i < rest.length; i++) rest[i] ^= appid.charCodeAt(appid.length - 2)
    writeFileSync(
      join(root, 'encrypted.wxapkg'),
      Buffer.concat([Buffer.from('V1MMWX'), encryptBuffer(firstBlock, appid, 'saltiest', 'the iv: 16 bytes'), rest]),
    )
    fail(cli(root, 'info', '--json', 'encrypted.wxapkg'), /requires --appid/)
    const info = JSON.parse(succeed(cli(root, 'info', '--json', '-i', appid, 'encrypted.wxapkg')))
    assert.equal(info.encrypted, true)
    assert.equal(info.appid, appid)
    assert.equal(info.fileCount, 1)
    assert.equal(info.schemaVersion, 1)
    assert.equal(info.ok, true)
    assert.equal(info.command, 'info')
    succeed(cli(root, 'unpack', '--no-parse', '-i', appid, 'encrypted.wxapkg'))
    assert.deepEqual(readFileSync(join(root, 'encrypted', 'resource.bin')), payload)
  }))

test('analyze failures return a concise nonzero error without corrupting JSON stdout', () =>
  withWorkspace((root) => {
    const missing = cli(root, 'analyze', '--json', 'missing-directory')
    assert.equal(missing.status, 1)
    assert.equal(missing.stdout, '')
    assert.match(missing.stderr, /Error: ENOENT/)
    assert.doesNotMatch(missing.stderr, /at .*\(/)

    const conflicting = cli(root, 'analyze', '--json', '--apis-only', '--secrets-only', '.')
    assert.equal(conflicting.status, 1)
    assert.equal(conflicting.stdout, '')
    assert.match(conflicting.stderr, /cannot be used together/)
  }))

test('scan discovers game caches alongside packages and respects its depth limit', () =>
  withWorkspace((root) => {
    const app = join(root, 'wx0123456789abcdef')
    mkdirSync(app)
    fixture(app, '__WITHOUT_MULTI_PLUGINCODE__.wxapkg', { '/asset.txt': 'package' })
    const cache = gameCacheFixture(app)
    const shallow = JSON.parse(succeed(cli(root, 'scan', '--depth', '0', '--json', app)))
    assert.equal(shallow.count, 1)
    assert.equal(shallow.gameCacheCount, 0)
    const report = JSON.parse(succeed(cli(root, 'scan', '--main-only', '--depth', '2', '--json', app)))
    assert.equal(report.count, 1)
    assert.equal(report.packages[0].package, 'main')
    assert.equal(report.gameCacheCount, 1)
    assert.equal(report.gameCaches[0].path, cache)
    assert.equal(report.gameCaches[0].appid, 'wx0123456789abcdef')
    assert.equal(report.gameCaches[0].fileCount, 1)
    const direct = JSON.parse(succeed(cli(root, 'scan', '--depth', '0', '--json', cache)))
    assert.equal(direct.gameCacheCount, 1)
    assert.match(succeed(cli(root, 'scan', app)), /gamecache.*1 file\(s\)/)
  }))

test('default scan finds desktop package and game cache trees without a directory argument', () =>
  withWorkspace((root) => {
    const defaultRoot =
      process.platform === 'darwin'
        ? join(root, 'Library/Containers')
        : process.platform === 'win32'
        ? join(root, 'Documents')
        : process.platform === 'linux'
        ? join(root, '.config/WeChat')
        : root
    const applet = join(defaultRoot, 'com.tencent.xinWeChat/Data/Documents/app_data/radium/users/test/applet')
    const appid = 'wx0123456789abcdef'
    const packages = join(applet, 'packages', appid, '6')
    mkdirSync(packages, { recursive: true })
    fixture(packages, '__APP__.wxapkg', { '/asset.txt': 'package' })
    const cache = gameCacheFixture(join(applet, 'local', appid))
    const result = JSON.parse(succeed(cli(root, 'scan', '--json')))
    assert.equal(result.root, defaultRoot)
    assert.equal(result.count, 1)
    assert.equal(result.gameCacheCount, 1)
    assert.equal(result.gameCaches[0].path, cache)
  }))

test('unpack accepts gamecaches or cacheList.json without a package and copies resources verbatim', () =>
  withWorkspace((root) => {
    const cache = gameCacheFixture(root)
    const result = cli(root, '--log-level', 'error', 'unpack', '--format', '--json', '-o', 'restored', cache)
    const summary = JSON.parse(succeed(result))
    assert.equal(summary.packageCount, 0)
    assert.equal(summary.gameCacheCount, 1)
    assert.equal(summary.cachedFileCount, 1)
    assert.equal(summary.outputDir, join(root, 'restored'))
    assert.equal(readFileSync(join(root, 'restored/remote/battle/import/ab/asset.js'), 'utf8'), 'var cached  =1')
    assert.doesNotMatch(result.stdout, /private/)
    succeed(cli(root, '--log-level', 'error', 'unpack', join(cache, 'cacheList.json')))
    assert.equal(
      readFileSync(join(root, 'usr/gamecaches-restored/remote/battle/import/ab/asset.js'), 'utf8'),
      'var cached  =1',
    )
  }))

test('unpack automatically finds usr/gamecaches and deduplicates explicit companion inputs', () =>
  withWorkspace((root) => {
    fixture(root, 'main.wxapkg', { '/game.js': 'define("main.js", function(){})', '/app-config.json': '{}' })
    const cache = gameCacheFixture(root)
    const result = JSON.parse(succeed(cli(root, '--log-level', 'error', 'unpack', '--json', '.', cache)))
    assert.equal(result.packageCount, 1)
    assert.equal(result.gameCacheCount, 1)
    assert.equal(readFileSync(join(root, 'main/game.json'), 'utf8'), '{}')
    assert.equal(readFileSync(join(root, 'main/remote/battle/import/ab/asset.js'), 'utf8'), 'var cached  =1')
  }))

test('unpack associates desktop applet/packages and applet/local caches by AppID', () =>
  withWorkspace((root) => {
    const appid = 'wx0123456789abcdef'
    const packages = join(root, 'applet/packages', appid, '6')
    mkdirSync(packages, { recursive: true })
    fixture(packages, '__APP__.wxapkg', { '/asset.txt': 'package' })
    gameCacheFixture(join(root, 'applet/local', appid))
    gameCacheFixture(join(root, 'applet/local', 'wxabcdef0123456789'))
    for (const [input, output] of [
      [packages, 'from-dir'],
      [join(packages, '__APP__.wxapkg'), 'from-file'],
    ]) {
      const result = JSON.parse(
        succeed(cli(root, '--log-level', 'error', 'unpack', '--no-parse', '--json', '-o', output, input)),
      )
      assert.equal(result.gameCacheCount, 1)
      assert.equal(result.cachedFileCount, 1)
      assert.equal(readFileSync(join(root, output, 'asset.txt'), 'utf8'), 'package')
      assert.equal(readFileSync(join(root, output, 'remote/battle/import/ab/asset.js'), 'utf8'), 'var cached  =1')
    }
  }))

test('cache recovery refuses unsafe output trees and preserves its input', () =>
  withWorkspace((root) => {
    const cache = gameCacheFixture(root)
    fail(cli(root, '--log-level', 'error', 'unpack', '--clear-output', '-o', 'usr', cache), /contains an input/)
    fail(cli(root, '--log-level', 'error', 'unpack', '-o', join(cache, 'output'), cache), /inside an input game cache/)
    const output = join(root, 'restored')
    const outside = join(root, 'outside')
    mkdirSync(output)
    mkdirSync(outside)
    symlinkSync(outside, join(output, 'remote'), 'dir')
    fail(
      cli(root, '--log-level', 'error', 'unpack', '--no-clear-save', '-o', output, cache),
      /incompatible output path/,
    )
    assert.equal(existsSync(join(outside, 'battle')), false)
    assert.equal(readFileSync(join(cache, 'battle/123.json'), 'utf8'), 'var cached  =1')
    succeed(cli(root, '--log-level', 'error', 'unpack', '--clear-output', '-o', output, cache))
    assert.equal(readFileSync(join(output, 'remote/battle/import/ab/asset.js'), 'utf8'), 'var cached  =1')
  }))

test('cache recovery rejects package collisions and mixed AppIDs before writing', () =>
  withWorkspace((root) => {
    const cache = gameCacheFixture(root)
    fixture(root, 'bundle.wxapkg', { '/remote/battle/import/ab/asset.js': 'package' })
    fail(
      cli(root, '--log-level', 'error', 'unpack', '--no-parse', '-o', 'output', 'bundle.wxapkg'),
      /Conflicting cache output file/,
    )
    assert.equal(existsSync(join(root, 'output')), false)
    const other = gameCacheFixture(join(root, 'wxabcdef0123456789'))
    fail(
      cli(root, '--log-level', 'error', 'unpack', '-i', 'wx0123456789abcdef', '-o', 'output', cache, other),
      /different AppIDs/,
    )
    assert.equal(existsSync(join(root, 'output')), false)
  }))

test('cache index failures are concise and do not corrupt JSON stdout', () =>
  withWorkspace((root) => {
    const cache = gameCacheFixture(root)
    writeFileSync(join(cache, 'cacheList.json'), '{}')
    fail(cli(root, 'unpack', '--json', cache), /Invalid game cache index/)
    const scan = cli(root, 'scan', '--json', cache)
    assert.equal(scan.status, 0)
    assert.equal(JSON.parse(scan.stdout).gameCacheCount, 0)
    assert.match(scan.stderr, /Skipping.*Invalid game cache index/)
  }))

test('scan recognizes downloaded renamed main/sub/plugin archives by bounded indexes', () =>
  withWorkspace((root) => {
    fixture(root, 'wx0123456789abcdef___APP___t4.wxapkg', { '/game.js': 'main', '/app-config.json': '{}' })
    fixture(root, 'wx0123456789abcdef_t22.wxapkg', { '/game.js': 'full', '/app-config.json': '{}' })
    fixture(root, 'wx0123456789abcdef_subpackages__battle_t4.wxapkg', { '/game.js': 'sub' })
    fixture(root, 'wxabcdef0123456789_t6.wxapkg', { '/plugin.json': '{}', '/plugin.js': 'plugin' })
    const all = JSON.parse(succeed(cli(root, 'scan', '--json', root)))
    assert.equal(all.packages.filter((p: any) => p.package === 'main').length, 2)
    assert.equal(all.packages.filter((p: any) => p.package === 'sub').length, 1)
    assert.equal(all.packages.filter((p: any) => p.package === 'other').length, 1)
    assert.equal(JSON.parse(succeed(cli(root, 'scan', '--main-only', '--json', root))).count, 2)
  }))
