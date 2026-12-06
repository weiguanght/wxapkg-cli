import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { decodeCocosUuid, nativeExtensions } from '../src/core/downloader/CocosDownloader'
import { makePackage, withWorkspace } from './fixtures'
import { readWxapkg } from '../src/utils/wxapkgArchive'
import { createHash } from 'node:crypto'
import { buildDownloadReport, finalizeDownloadReport } from '../src/core/downloader/DownloadReport'
import {
  inspectPlatformArtifact,
  protobufFields,
  restoreSupplementalArtifacts,
} from '../src/core/downloader/PlatformArtifact'

const entry = resolve('bin/index.js')
const imageUuid = '338d3a3c-11fb-488f-a510-5acb23fa04ed'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==',
  'base64',
)

function varint(value: number): Buffer {
  const bytes: number[] = []
  while (value >= 128) {
    bytes.push(value % 128 | 128)
    value = Math.floor(value / 128)
  }
  return Buffer.from([...bytes, value])
}
function blob(number: number, value: Buffer | string): Buffer {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value)
  return Buffer.concat([varint(number * 8 + 2), varint(data.length), data])
}
const pluginAppid = 'wxabcdef0123456789'
const pluginPackage = makePackage([
  { name: '/plugin.json', data: Buffer.from('{}') },
  { name: '/plugin.js', data: Buffer.from('define("plugin-entry.js", function(){module.exports=3})') },
])
const pluginMd5 = createHash('md5').update(pluginPackage).digest('hex')
const pluginRecord = Buffer.concat([
  blob(1, pluginAppid),
  Buffer.from([24, 7]),
  blob(6, pluginMd5),
  blob(9, `__plugin__/${pluginAppid}`),
])
const platformConfig = Buffer.concat([blob(1, 'portrait'), blob(2, pluginRecord), blob(23, pluginRecord)])
function sourceMapBundle(name = '/__APP__/game.js.map', source = 'original source'): Buffer {
  const map = JSON.stringify({ version: 3, sources: ['main.ts'], sourcesContent: [source], names: [], mappings: '' })
  return blob(1, Buffer.concat([blob(1, '__APP__'), blob(2, name), blob(3, map)]))
}

function cli(
  root: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: root,
      env: { ...process.env, HOME: root, USERPROFILE: root, DEV: 'false', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '',
      stderr = ''
    const timer = setTimeout(() => child.kill(), 20_000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

async function server(
  run: (url: string) => Promise<void>,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const http = createServer(handler)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const address = http.address() as { port: number }
  try {
    await run(`http://127.0.0.1:${address.port}/`)
  } finally {
    http.closeAllConnections()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  }
}

function project(root: string, url: string, config?: any) {
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(
    join(root, 'src/settings.test.json'),
    JSON.stringify({
      assets: {
        server: url,
        remoteBundles: ['battle'],
        bundleVers: { battle: 'v1' },
      },
    }),
  )
  if (config) {
    mkdirSync(join(root, 'remote/battle'), { recursive: true })
    writeFileSync(join(root, 'remote/battle/config.v1.json'), JSON.stringify(config))
  }
}

function fakeBackend(
  root: string,
  packageBuffer = makePackage([
    { name: '/game.js', data: Buffer.from('define("main.js", function(){ module.exports=1 })') },
    { name: '/app-config.json', data: Buffer.from('{}') },
  ]),
) {
  const file = join(root, 'fake-wx-dump.cjs')
  writeFileSync(
    file,
    `
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2); fs.writeFileSync(path.join(__dirname, 'backend-args.json'), JSON.stringify(args));
const mode = process.env.MOCK_MODE || '';
if (process.env.NO_COLOR !== 'true') { process.exitCode=2; return; }
if (mode === 'legacy' && !args.includes('ilink')) { process.exitCode=2; return; }
if (mode === 'hang' || mode === 'ignore-term') {
  if (mode === 'ignore-term') process.on('SIGTERM', () => {});
  setTimeout(() => {}, 30000); return;
}
if (mode === 'bad-json') { console.log('not json'); return; }
const envelope = data => console.log(JSON.stringify({ok:true, data}));
if (args.includes('account-status') || args.includes('status')) { envelope({account:{nick_name:'Tester', state:'online', login_buffer:'NEVER-PRINT-SECRET', session:{token:'secret'}}}); return; }
if (args.includes('get-qr')) { envelope({session:'mock-session', qr_url:'https://example.com/qr', expires_in:300, credentials:'NEVER-PRINT-SECRET'}); return; }
if (args.includes('check-qr')) { envelope({status: mode === 'expired' ? 'expired' : 'confirmed', nick_name:'Tester', token:'NEVER-PRINT-SECRET'}); return; }
const out = args[args.indexOf('--out')+1], appid = args[args.indexOf('--appid')+1];
fs.mkdirSync(out, {recursive:true}); const target = path.join(out, 'main.wxapkg');
fs.writeFileSync(target, Buffer.from('${packageBuffer.toString('base64')}', 'base64'));
const pkg = {module:'', package_type:4, saved_path:target, url:'https://cdn.example.com/file?token=NEVER-PRINT-SECRET'};
if (mode === 'no-main') pkg.module = 'sub';
if (mode === 'main-alias') pkg.module = '__APP__';
if (mode === 'bad-md5') pkg.expected_md5 = '0'.repeat(32);
const packages = [pkg];
if (mode === 'variants' || mode === 'variant-conflict') {
  pkg.module = '__APP__';
  const full = path.join(out,'full.wxapkg'), copy = path.join(out,'full-copy.wxapkg');
  const data = Buffer.from('${makePackage([
    { name: '/game.js', data: Buffer.from('define("main.js", function(){ module.exports=2 })') },
    { name: '/app-config.json', data: Buffer.from('{}') },
    { name: '/asset.bin', data: Buffer.from('full variant resource') },
  ]).toString('base64')}','base64');
  fs.writeFileSync(full,data); fs.writeFileSync(copy,data);
  packages.push({module:'',package_type:0,saved_path:full},{module:'',package_type:12,saved_path:copy});
  if (mode === 'variant-conflict') fs.writeFileSync(target,Buffer.from('${makePackage([
    { name: '/game.js', data: Buffer.from('define("main.js", function(){})') },
    { name: '/app-config.json', data: Buffer.from('{"differentVersion":true}') },
  ]).toString('base64')}','base64'));
}
if (mode === 'partial') packages.push({module:'sub', error:'NEVER-PRINT-SECRET', saved_path:''});
if (mode === 'skipped') packages.push({module:'resource', skipped:true, error:'resource widget skipped', saved_path:''});
if (mode === 'skipped-code') packages.push({module:'sub', package_type:23, skipped:true, error:'skipped', saved_path:''});
if (mode === 'assets') { const p=path.join(out,'assets.wxapkg');fs.writeFileSync(p,Buffer.from('${makePackage([
      { name: '/asset.bin', data: Buffer.from('resource') },
    ]).toString('base64')}','base64')); packages.push({module:'resource',package_type:8,saved_path:p}); }
const other_packages=[];
if (mode === 'platform-artifacts') {
  const maps=path.join(out,'maps.pb'), config=path.join(out,'config.pb'), plugin=path.join(out,'plugin.wxapkg');
  fs.writeFileSync(maps,Buffer.from('${sourceMapBundle().toString('base64')}','base64'));
  fs.writeFileSync(config,Buffer.from('${platformConfig.toString('base64')}','base64'));
  fs.writeFileSync(plugin,Buffer.from('${pluginPackage.toString('base64')}','base64'));
  packages.push({module:'',package_type:8,saved_path:maps},{module:'',package_type:28,saved_path:config});
  other_packages.push({appid:'${pluginAppid}',module:'',package_type:6,version:7,saved_path:plugin,is_zstd:true},{appid:'${pluginAppid}',module:'',package_type:6,version:7,saved_path:plugin,is_zstd:false});
}
envelope({appid, out_dir:out, packages, missing_sub_packages:mode==='missing'?['sub']:[], other_packages});
if (mode === 'partial' || mode === 'exit-error') process.exitCode=1;
`,
  )
  return file
}

test('decodes compressed Cocos UUIDs and native formats without guessing file extensions', () => {
  assert.equal(decodeCocosUuid('33jTo8EftIj6UQWssj+gTt'), imageUuid)
  assert.equal(decodeCocosUuid('0aadc5188'), '0aadc5188')
  assert.equal(decodeCocosUuid('33jTo8EftIj6UQWssj+gTt@abc'), `${imageUuid}@abc`)
  assert.deepEqual(nativeExtensions([{ fmt: '7@93_0' }]), ['.astc', '.png'])
  assert.deepEqual(nativeExtensions([0, 'music', '.mp3', 30]), ['.mp3'])
  assert.deepEqual(nativeExtensions({ fmt: '' }), [])
})

test('protobuf artifacts are recognized by validated structure, not by type numbers or backend labels', () =>
  withWorkspace((root) => {
    const maps = sourceMapBundle()
    const parsed = inspectPlatformArtifact(maps, 8, 'maps.pb', 'wx0123456789abcdef')
    assert.equal(parsed.kind, 'source_map_bundle')
    assert.equal(parsed.sourceMaps.length, 1)
    assert.equal(
      inspectPlatformArtifact(platformConfig, 28, 'config.pb', 'wx0123456789abcdef').configuration.plugins.length,
      1,
    )
    assert.equal(
      inspectPlatformArtifact(
        Buffer.alloc(0),
        28,
        'empty.stub',
        'wx0123456789abcdef',
        'd41d8cd98f00b204e9800998ecf8427e',
      ).kind,
      'config_stub',
    )
    for (const data of [Buffer.alloc(0), Buffer.from('<html>error</html>'), Buffer.from([10, 5, 1])])
      assert.throws(() => inspectPlatformArtifact(data, 28, 'bad.pb', 'wx0123456789abcdef'))
    assert.throws(() => inspectPlatformArtifact(sourceMapBundle('/../escape.map'), 8, 'bad.pb', 'wx0123456789abcdef'))
    assert.throws(() => inspectPlatformArtifact(sourceMapBundle('/CON.map'), 8, 'bad.pb', 'wx0123456789abcdef'))
    for (const data of [Buffer.from([0]), Buffer.from([11]), Buffer.alloc(11, 128), Buffer.from([9, 0])])
      assert.throws(() => protobufFields(data))
    const records = inspectPlatformArtifact(
      Buffer.concat([maps, maps, sourceMapBundle('/__APP__/game.js.map', 'alternate source')]),
      8,
      'maps.pb',
      'wx0123456789abcdef',
    )
    const files = restoreSupplementalArtifacts(root, new Map([['maps.pb', records]]))
    assert.equal(files.length, 2)
    assert.ok(files.every((item) => existsSync(join(root, item.path))))
    assert.notEqual(files[0].path, files[1].path)
    const unsafe = join(root, 'unsafe'),
      outside = join(root, 'outside')
    mkdirSync(unsafe)
    mkdirSync(outside)
    symlinkSync(outside, join(unsafe, '.platform'), 'dir')
    assert.throws(() => restoreSupplementalArtifacts(unsafe, new Map([['maps.pb', parsed]])), /incompatible/)
    assert.deepEqual(require('node:fs').readdirSync(outside), [])
  }))

test('download reports separate metadata, code, external dependencies and unchecked project stages', () =>
  withWorkspace((root) => {
    const appid = 'wx0123456789abcdef',
      main = join(root, 'main.wxapkg'),
      maps = join(root, 'maps.pb'),
      config = join(root, 'config.pb'),
      plugin = join(root, 'plugin.wxapkg')
    writeFileSync(
      main,
      makePackage([
        { name: '/game.js', data: Buffer.from('define("__plugin__/' + pluginAppid + '", function(){})') },
        { name: '/app-config.json', data: Buffer.from('{}') },
      ]),
    )
    writeFileSync(maps, sourceMapBundle())
    writeFileSync(config, platformConfig)
    writeFileSync(plugin, pluginPackage)
    const raw = {
      appid,
      backendExitCode: 0,
      inventory_complete: true,
      packages: [
        { module: '', package_type: 4, saved_path: main },
        { module: '', package_type: 8, saved_path: maps },
        { module: '', package_type: 28, saved_path: config },
      ],
      other_packages: [
        { appid: pluginAppid, module: '', version: 7, package_type: 6, saved_path: plugin, is_zstd: true },
        { appid: pluginAppid, module: '', version: 7, package_type: 6, saved_path: plugin, is_zstd: false },
      ],
    }
    const options = { allPackages: true, version: 0, versionType: 0 }
    const { report } = buildDownloadReport(raw, root, appid, options)
    finalizeDownloadReport(report, options)
    assert.equal(report.downloadedCount, 3)
    assert.equal(report.wxapkgCount, 1)
    assert.equal(report.supplementalArtifactCount, 2)
    assert.equal(report.externalPackageCount, 1)
    assert.equal(report.externalDuplicateCount, 1)
    assert.equal(report.codeComplete, true)
    assert.equal(report.dependenciesComplete, true)
    assert.equal(report.complete, true)
    assert.equal(report.projectComplete, null)
    assert.equal((report as any).completeness.remoteResources, 'not-checked')
    const missing = buildDownloadReport({ ...raw, other_packages: [] }, root, appid, options).report
    finalizeDownloadReport(missing, options)
    assert.equal(missing.codeComplete, true)
    assert.equal(missing.dependenciesComplete, false)
    assert.equal(missing.complete, false)
    assert.equal(missing.dependencies[0].state, 'embedded-unverified')
    const oldFailure = buildDownloadReport(
      {
        ...raw,
        backendExitCode: 1,
        packages: [raw.packages[0], { module: '', package_type: 8, error: 'failed', saved_path: '' }],
      },
      root,
      appid,
      options,
    ).report
    finalizeDownloadReport(oldFailure, options)
    assert.equal(oldFailure.failedCount, 1)
    assert.equal(oldFailure.codeComplete, true)
    assert.equal(oldFailure.platformComplete, false)
    const wrongOwner = buildDownloadReport(
      { ...raw, other_packages: [{ ...raw.other_packages[0], appid: 'wx1111111111111111' }] },
      root,
      appid,
      options,
    ).report
    assert.equal(wrongOwner.externalPackageCount, 1)
    assert.equal(wrongOwner.dependenciesComplete, false)
    const mismatched = buildDownloadReport(
      { ...raw, other_packages: [{ ...raw.other_packages[0], expected_md5: '0'.repeat(32) }] },
      root,
      appid,
      options,
    ).report
    assert.equal(mismatched.externalFailedCount, 1)
    assert.equal(mismatched.externalPackages[0].errorCode, 'md5_mismatch')
    const partialPlugin = buildDownloadReport(
      { ...raw, other_packages: [{ ...raw.other_packages[0], module: 'only-a-submodule' }] },
      root,
      appid,
      options,
    ).report
    assert.equal(partialPlugin.dependenciesComplete, false)
    assert.ok(partialPlugin.dependencies.some((entry) => entry.state === 'embedded-unverified'))
    const noOwner = buildDownloadReport(
      {
        ...raw,
        other_packages: [
          { ...raw.other_packages[0], appid: undefined },
          { ...raw.other_packages[0], appid: undefined, version: 8 },
        ],
      },
      root,
      appid,
      options,
    ).report
    assert.equal(noOwner.externalPackageCount, 2)
    assert.equal(noOwner.dependenciesComplete, false)
    writeFileSync(
      main,
      makePackage([
        { name: '/game.js', data: Buffer.from('define("main.js",function(){})') },
        {
          name: '/app-config.json',
          data: Buffer.from(JSON.stringify({ plugins: { Plugin: { provider: pluginAppid, version: '7.0.0' } } })),
        },
      ]),
    )
    const unknownVersion = buildDownloadReport({ ...raw, packages: [raw.packages[0]] }, root, appid, options).report
    assert.equal(unknownVersion.dependenciesComplete, false)
    assert.ok(unknownVersion.dependencies.some((entry) => entry.state === 'unresolved-version'))
  }))

test('CLI restores source-map variants, metadata and a deduplicated external code dependency without mixing project completion', () =>
  withWorkspace(async (root) => {
    const backend = fakeBackend(root)
    const result = await cli(
      root,
      ['download', 'wx0123456789abcdef', '--wx-dump', backend, '--unpack', '--json', '-o', 'output'],
      { MOCK_MODE: 'platform-artifacts' },
    )
    assert.equal(result.code, 0, result.stdout + result.stderr)
    const r = JSON.parse(result.stdout)
    assert.equal(r.supplementalFiles.length, 3)
    assert.equal(r.externalPackageCount, 1)
    assert.equal(r.externalDuplicateCount, 1)
    assert.equal(r.externalPackages[0].integrity.md5Verified, true)
    assert.equal(r.completeness.restoration, 'complete')
    assert.equal(r.completeness.remoteResources, 'not-checked')
    assert.equal(r.projectComplete, null)
    assert.ok(existsSync(join(r.externalPackages[0].restoredDir, 'plugin-entry.js')))
    assert.doesNotMatch(result.stdout + result.stderr, /NEVER-PRINT-SECRET|original source|cdn.example/)
  }))

test('CLI login and account whitelist public fields and use only short-lived CLI processes', () =>
  withWorkspace(async (root) => {
    const backend = fakeBackend(root)
    const account = await cli(root, ['account', '--json', '--wx-dump', backend])
    assert.equal(account.code, 0, account.stderr)
    assert.equal(JSON.parse(account.stdout).account.nickName, 'Tester')
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'backend-args.json'), 'utf8')), ['--json', 'account-status'])
    assert.doesNotMatch(account.stdout + account.stderr, /NEVER-PRINT-SECRET|login_buffer|token/)
    const login = await cli(root, ['login', '--json', '--wx-dump', backend])
    assert.equal(JSON.parse(login.stdout).session, 'mock-session')
    assert.doesNotMatch(login.stdout + login.stderr, /NEVER-PRINT-SECRET|credentials/)
    const check = await cli(root, ['login', '--session', 'mock-session', '--json', '--wx-dump', backend])
    assert.equal(JSON.parse(check.stdout).status, 'confirmed')
    const expired = await cli(root, ['login', '--session', 'mock-session', '--json', '--wx-dump', backend], {
      MOCK_MODE: 'expired',
    })
    assert.equal(expired.code, 1)
    assert.equal(JSON.parse(expired.stdout).ok, false)
    const legacy = await cli(root, ['account', '--json', '--wx-dump', backend], { MOCK_MODE: 'legacy' })
    assert.equal(legacy.code, 0, legacy.stderr)
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'backend-args.json'), 'utf8')), ['--json', 'ilink', 'status'])
  }))

test('downloads all platform package types by default, validates files and restores code plus raw assets', () =>
  withWorkspace(async (root) => {
    const backend = fakeBackend(root)
    const result = await cli(
      root,
      ['download', 'wx0123456789abcdef', '--wx-dump', backend, '--unpack', '--json', '-o', 'output'],
      { MOCK_MODE: 'assets' },
    )
    assert.equal(result.code, 0, result.stderr + result.stdout)
    const report = JSON.parse(result.stdout)
    assert.equal(report.downloadedCount, 2)
    assert.equal(report.complete, true)
    assert.equal(readFileSync(join(report.restoredDir, 'game.json'), 'utf8'), '{}')
    assert.equal(readFileSync(join(report.restoredDir, 'asset.bin'), 'utf8'), 'resource')
    assert.ok(JSON.parse(readFileSync(join(root, 'backend-args.json'), 'utf8')).includes('--all-packages'))
    assert.doesNotMatch(result.stdout + result.stderr, /NEVER-PRINT-SECRET|cdn.example/)
  }))

test('partial downloads, missing packages, backend failures and wrong MD5 are not reported as complete', () =>
  withWorkspace(async (root) => {
    const backend = fakeBackend(root)
    for (const mode of ['partial', 'missing', 'bad-md5', 'exit-error', 'no-main']) {
      const result = await cli(root, ['download', 'wx0123456789abcdef', '--wx-dump', backend, '--json', '-o', mode], {
        MOCK_MODE: mode,
      })
      assert.equal(result.code, 1, result.stdout)
      assert.equal(JSON.parse(result.stdout).complete, false)
      assert.doesNotMatch(result.stdout + result.stderr, /NEVER-PRINT-SECRET/)
    }
    const skipped = await cli(
      root,
      ['download', 'wx0123456789abcdef', '--wx-dump', backend, '--json', '-o', 'skipped', '--no-all-packages'],
      { MOCK_MODE: 'skipped' },
    )
    assert.equal(skipped.code, 0, skipped.stdout)
    assert.equal(JSON.parse(skipped.stdout).failedCount, 0)
    const skippedCode = await cli(
      root,
      ['download', 'wx0123456789abcdef', '--wx-dump', backend, '--json', '-o', 'skipped-code', '--no-all-packages'],
      { MOCK_MODE: 'skipped-code' },
    )
    assert.equal(skippedCode.code, 1)
    const fixed = await cli(root, [
      'download',
      'wx0123456789abcdef',
      '--wx-dump',
      backend,
      '--json',
      '-o',
      'fixed',
      '--version',
      '6',
    ])
    assert.equal(fixed.code, 1)
    assert.equal(JSON.parse(fixed.stdout).inventoryComplete, false)
    const fixedArgs = JSON.parse(readFileSync(join(root, 'backend-args.json'), 'utf8'))
    assert.equal(fixedArgs[fixedArgs.indexOf('--version') + 1], '6')
    const trial = await cli(root, [
      'download',
      'wx0123456789abcdef',
      '--wx-dump',
      backend,
      '--json',
      '-o',
      'trial',
      '--version-type',
      '1',
    ])
    assert.equal(trial.code, 1)
    assert.equal(JSON.parse(trial.stdout).inventoryComplete, false)
  }))

test('restores one complete main variant, retains every archive and rejects conflicting main configurations', () =>
  withWorkspace(async (root) => {
    const backend = fakeBackend(root)
    for (const raw of [false, true]) {
      const result = await cli(
        root,
        [
          'download',
          'wx0123456789abcdef',
          '--wx-dump',
          backend,
          '--unpack',
          '--json',
          '-o',
          raw ? 'raw-variants' : 'variants',
          ...(raw ? ['--no-parse'] : []),
        ],
        { MOCK_MODE: 'variants' },
      )
      assert.equal(result.code, 0, result.stdout + result.stderr)
      const report = JSON.parse(result.stdout)
      assert.equal(report.downloadedCount, 3)
      assert.equal(report.alternateMainPackages.length, 2)
      assert.equal(report.complete, true)
      assert.ok(report.packages.every((entry) => existsSync(entry.path)))
      assert.equal(readFileSync(join(report.restoredDir, 'asset.bin'), 'utf8'), 'full variant resource')
      assert.match(readFileSync(join(report.restoredDir, raw ? 'game.js' : 'main.js'), 'utf8'), /exports\s*=\s*2/)
    }
    const alias = await cli(root, ['download', 'wx0123456789abcdef', '--wx-dump', backend, '--json', '-o', 'alias'], {
      MOCK_MODE: 'main-alias',
    })
    assert.equal(alias.code, 0, alias.stdout)
    const conflict = await cli(
      root,
      ['download', 'wx0123456789abcdef', '--wx-dump', backend, '--unpack', '--json', '-o', 'conflict'],
      { MOCK_MODE: 'variant-conflict' },
    )
    assert.equal(conflict.code, 1)
    assert.match(JSON.parse(conflict.stdout).restoreError, /Conflicting main package configurations/)
    assert.equal(existsSync(join(root, 'conflict/project')), false)
  }))

test('download --resources connects platform download, our own unpacker and Cocos resource filling', () =>
  withWorkspace(async (root) => {
    await server(
      async (url) => {
        const buffer = makePackage([
          { name: '/game.js', data: Buffer.from('define("main.js", function(){})') },
          { name: '/app-config.json', data: Buffer.from('{}') },
          {
            name: '/src/settings.test.json',
            data: Buffer.from(
              JSON.stringify({ assets: { server: url, remoteBundles: ['battle'], bundleVers: { battle: 'v1' } } }),
            ),
          },
        ])
        const backend = fakeBackend(root, buffer)
        const result = await cli(root, [
          'download',
          'wx0123456789abcdef',
          '--wx-dump',
          backend,
          '--resources',
          '--json',
          '-o',
          'full',
        ])
        assert.equal(result.code, 0, result.stdout + result.stderr)
        const report = JSON.parse(result.stdout)
        assert.equal(report.resources.downloadedCount, 3)
        assert.equal(report.resources.projectComplete, true)
        assert.deepEqual(readFileSync(join(report.restoredDir, `remote/battle/native/33/${imageUuid}.n1.png`)), png)
      },
      (request, response) => {
        if (request.url?.endsWith('config.v1.json'))
          response.end(
            JSON.stringify({
              name: 'battle',
              uuids: ['33jTo8EftIj6UQWssj+gTt'],
              versions: { import: [0, 'i1'], native: [0, 'n1'] },
            }),
          )
        else if (request.url?.endsWith('.png')) response.end(png)
        else response.end(JSON.stringify([{ fmt: '0' }]))
      },
    )
  }))

test('invalid native responses fail without leaving a partial resource or being skipped as existing', () =>
  withWorkspace(async (root) => {
    await server(
      async (url) => {
        project(root, url)
        const result = await cli(root, ['resources', root, '--json'])
        assert.equal(result.code, 1)
        const report = JSON.parse(result.stdout)
        assert.equal(report.failedCount, 1)
        assert.equal(report.resourcesComplete, false)
        const target = join(root, `remote/battle/native/33/${imageUuid}.n1.png`)
        assert.equal(existsSync(target), false)
        mkdirSync(join(root, 'remote/battle/native/33'), { recursive: true })
        writeFileSync(target, 'wrong existing file')
        const retained = await cli(root, ['resources', root, '--json'])
        assert.equal(retained.code, 1)
        assert.equal(JSON.parse(retained.stdout).failedCount, 1)
        assert.equal(readFileSync(target, 'utf8'), 'wrong existing file')
      },
      (request, response) => {
        if (request.url?.endsWith('config.v1.json'))
          response.end(
            JSON.stringify({
              name: 'battle',
              uuids: ['33jTo8EftIj6UQWssj+gTt'],
              versions: { import: [0, 'i1'], native: [0, 'n1'] },
            }),
          )
        else if (request.url?.endsWith('.png')) response.end('<html>not an image</html>')
        else response.end(JSON.stringify([{ fmt: '0' }]))
      },
    )
  }))

test('CLI rejects bad parameters, missing backends, malformed JSON, timeouts and nonempty outputs', () =>
  withWorkspace(async (root) => {
    const backend = fakeBackend(root)
    for (const args of [
      ['download', 'invalid', '--json'],
      ['resources', root, '--concurrency', '0'],
      ['download', 'wx0123456789abcdef', '--version-type', '5'],
      ['download', 'wx0123456789abcdef', '--version', '-1'],
      ['download', 'wx0123456789abcdef', '--version', '4294967296'],
      ['account', '--wx-dump', join(root, 'missing')],
    ])
      assert.equal((await cli(root, args)).code, 1)
    const bad = await cli(root, ['account', '--json', '--wx-dump', backend], { MOCK_MODE: 'bad-json' })
    assert.equal(bad.code, 1)
    assert.equal(bad.stdout, '')
    const hang = await cli(root, ['account', '--json', '--wx-dump', backend, '--timeout', '1'], { MOCK_MODE: 'hang' })
    assert.equal(hang.code, 1)
    assert.match(hang.stderr, /timed out/)
    const ignored = await cli(root, ['account', '--json', '--wx-dump', backend, '--timeout', '1'], {
      MOCK_MODE: 'ignore-term',
    })
    assert.equal(ignored.code, 1)
    assert.match(ignored.stderr, /timed out/)
    const nonempty = await cli(root, ['download', 'wx0123456789abcdef', '--wx-dump', backend, '-o', root, '--json'])
    assert.equal(nonempty.code, 1)
    assert.match(nonempty.stderr, /must be empty/)
  }))

test('resources stage config, packed imports and native downloads, then validate and skip existing files', () =>
  withWorkspace(async (root) => {
    const config = {
      name: 'battle',
      uuids: ['33jTo8EftIj6UQWssj+gTt', 'audio', '0aadc5188'],
      versions: { import: [0, 'i1', 1, 'i2', 2, 'pack'], native: [0, 'n1', 1, 'n2'] },
      extensionMap: { '.ccon': [0] },
      packs: { '0aadc5188': [0] },
    }
    const requests: string[] = []
    await server(
      async (url) => {
        project(root, url)
        const first = await cli(root, ['resources', root, '--json'])
        assert.equal(first.code, 0, first.stdout + first.stderr)
        const report = JSON.parse(first.stdout)
        assert.equal(report.fileCount, 6)
        assert.equal(report.downloadedCount, 6)
        assert.equal(report.resourcesComplete, true)
        assert.deepEqual(readFileSync(join(root, `remote/battle/native/33/${imageUuid}.n1.png`)), png)
        const count = requests.length
        const second = await cli(root, ['resources', root, '--json'])
        assert.equal(second.code, 0, second.stdout)
        assert.equal(JSON.parse(second.stdout).existingCount, 6)
        assert.equal(requests.length, count)
      },
      (request, response) => {
        requests.push(request.url || '')
        if (request.url?.endsWith('config.v1.json')) response.end(JSON.stringify(config))
        else if (request.url?.endsWith('.png')) response.end(png)
        else if (request.url?.endsWith('.mp3'))
          response.end(Buffer.concat([Buffer.from([255, 251, 144, 0]), Buffer.alloc(413)]))
        else if (request.url?.includes('/audio.')) response.end(JSON.stringify([0, 'music', '.mp3', 30]))
        else response.end(JSON.stringify([{ fmt: '0' }]))
      },
    )
  }))

test('resource dry-run is offline and reports unknown native extensions and missing platform subpackages', () =>
  withWorkspace(async (root) => {
    project(root, 'https://invalid.example.test/', {
      name: 'battle',
      uuids: ['asset'],
      versions: { import: [0, 'i1'], native: [0, 'n1'] },
    })
    writeFileSync(join(root, 'game.json'), JSON.stringify({ subPackages: [{ root: 'subpackages/missing' }] }))
    const result = await cli(root, ['resources', root, '--dry-run', '--json', '-o', 'preview'])
    assert.equal(result.code, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.fileCount, 2)
    assert.equal(report.unresolved.length, 1)
    assert.deepEqual(report.missingSubpackages, ['subpackages/missing'])
    assert.equal(report.resourcesComplete, false)
    assert.equal(existsSync(join(root, 'preview')), false)
  }))

test('resources retry transient HTTP failures and block redirects to undeclared origins', () =>
  withWorkspace(async (root) => {
    let attempts = 0
    await server(
      async (url) => {
        project(root, url)
        const result = await cli(root, ['resources', root, '--json'])
        assert.equal(result.code, 0, result.stdout)
        assert.equal(attempts, 3)
        const next = join(root, 'redirect')
        mkdirSync(next)
        project(next, url + 'redirect/')
        const redirect = await cli(root, ['resources', next, '--json'])
        assert.equal(redirect.code, 1)
        assert.equal(JSON.parse(redirect.stdout).failedCount, 1)
      },
      (request, response) => {
        if (request.url?.startsWith('/redirect/')) {
          response.writeHead(302, { Location: 'https://not-allowed.example.test/config.json?token=secret' })
          response.end()
          return
        }
        attempts++
        if (attempts < 3) {
          response.statusCode = 503
          response.end()
          return
        }
        response.end(JSON.stringify({ name: 'battle', versions: { import: [], native: [] } }))
      },
    )
  }))

test('resources reject oversized files, invalid images, unsafe manifest paths and retained symlinks', () =>
  withWorkspace(async (root) => {
    await server(
      async (url) => {
        project(root, url)
        const large = await cli(root, ['resources', root, '--json', '--max-file-mib', '1'])
        assert.equal(large.code, 1)
        assert.equal(JSON.parse(large.stdout).failedCount, 1)
      },
      (_request, response) => {
        response.setHeader('Content-Length', 2 * 1024 * 1024)
        response.end(Buffer.alloc(2 * 1024 * 1024))
      },
    )
    const unsafe = join(root, 'unsafe')
    mkdirSync(unsafe)
    project(unsafe, 'https://invalid.example.test/', {
      name: 'battle',
      uuids: ['../outside'],
      versions: { import: [0, 'i1'], native: [] },
    })
    const traversal = await cli(root, ['resources', unsafe, '--json', '--dry-run'])
    assert.equal(JSON.parse(traversal.stdout).unresolved.length, 1)
    project(unsafe, 'https://invalid.example.test/', {
      name: 'battle',
      uuids: ['%2e%2e'],
      versions: { import: [0, 'i1'], native: [] },
    })
    const encodedTraversal = await cli(root, ['resources', unsafe, '--json', '--dry-run'])
    assert.equal(JSON.parse(encodedTraversal.stdout).unresolved.length, 1)
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const links = join(root, 'links')
    mkdirSync(links)
    project(links, 'https://invalid.example.test/')
    symlinkSync(outside, join(links, 'remote'), 'dir')
    const symlink = await cli(root, ['resources', links, '--json', '--dry-run'])
    assert.equal(symlink.code, 1)
    assert.equal(symlink.stdout, '')
    assert.equal(existsSync(join(outside, 'battle')), false)
  }))

test('v1 mixed wxapkg entries use segment-relative offsets and reject invalid segment selectors', () => {
  const name = Buffer.from('/asset.bin'),
    index = Buffer.alloc(4 + 4 + name.length + 1 + 8)
  index.writeUInt32BE(1, 0)
  index.writeUInt32BE(name.length, 4)
  name.copy(index, 8)
  const offset = 8 + name.length
  index[offset] = 0
  index.writeUInt32BE(0, offset + 1)
  index.writeUInt32BE(3, offset + 5)
  const header = Buffer.alloc(18)
  header[0] = 0xbe
  header.writeUInt32BE(1, 1)
  header.writeUInt32BE(index.length, 5)
  header.writeUInt32BE(2, 9)
  header[17] = 0xed
  const raw = Buffer.concat([header, index, Buffer.from([9, 9, 1, 2, 3])])
  const result = readWxapkg(raw, 'mixed.wxapkg')
  assert.equal(result.version, 1)
  assert.deepEqual(raw.subarray(result.entries[0].start, result.entries[0].end), Buffer.from([1, 2, 3]))
  raw[18 + offset] = 2
  assert.throws(() => readWxapkg(raw, 'bad.wxapkg'), /segment selector/)
})
