import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { withWorkspace } from './fixtures'
import { discoverScriptMedia, mediaDestination } from '../src/core/downloader/RemoteMedia'
import { validateAudio } from '../src/core/downloader/AudioValidation'

const entry = path.resolve('bin/index.js'),
  mp3 = Buffer.concat([Buffer.from([255, 251, 144, 0]), Buffer.alloc(413)]),
  digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')
function cli(root: string, args: string[]): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args, '--no-history', '--json'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WXAPKG_CLI_HOME: path.join(root, 'state'), DEV: 'false' },
    })
    let stdout = '',
      stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
    child.stdout.on('data', (b) => (stdout += b))
    child.stderr.on('data', (b) => (stderr += b))
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      let data: any
      try {
        data = JSON.parse(stdout)
      } catch {}
      resolve({ code, data, stdout, stderr })
    })
  })
}
async function server(run: (url: string, requests: string[]) => Promise<void>, body: Buffer = mp3, redirect?: string) {
  const requests: string[] = [],
    s = http.createServer((req, res) => {
      requests.push(req.url!)
      if (redirect) res.writeHead(302, { Location: redirect })
      res.end(body)
    })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  try {
    await run(`http://127.0.0.1:${(s.address() as any).port}/`, requests)
  } finally {
    await new Promise<void>((r) => s.close(() => r()))
  }
}
function manifest(root: string, files: any[]) {
  const file = path.join(root, 'audio-manifest.json')
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, files }))
  return file
}
test('static audio scan resolves literals, finite templates, numeric addition and lexical constants without executing code', () =>
  withWorkspace((root) => {
    const marker = path.join(root, 'EXECUTED')
    fs.writeFileSync(
      path.join(root, 'game.js'),
      `
    require('fs').writeFileSync(${JSON.stringify(marker)}, 'unsafe');
    const host='https://assets.example.test/'; const n=1+2;
    const a=host+n+'.mp3'; const theme=flag?'first':'second';
    const b=\`https://assets.example.test/\${theme}.ogg\`;
    const config={url:'https://assets.example.test/four.wav'}; const c=config.url;
    const d='https://assets.example.test/direct.m4a';
  `,
    )
    fs.writeFileSync(path.join(root, '.babelrc.js'), `throw Error('must never load project Babel configuration')`)
    const r = discoverScriptMedia(root)
    assert.equal(fs.existsSync(marker), false)
    assert(r.files.some((f) => f.url.endsWith('/3.mp3')))
    assert(!r.files.some((f) => f.url.endsWith('/12.mp3')))
    assert(r.files.some((f) => f.url.endsWith('/first.ogg')) && r.files.some((f) => f.url.endsWith('/second.ogg')))
    assert(r.files.some((f) => f.url.endsWith('/four.wav')))
    assert(r.files.some((f) => f.url.endsWith('/direct.m4a')))
    assert.equal(r.issues.length, 0)
  }))
test('dynamic CDN prefixes remain unresolved and object mutations are not treated as constants', () =>
  withWorkspace((root) => {
    fs.writeFileSync(
      path.join(root, 'game.js'),
      `
    const settings={base:'https://assets.example.test/music/'};
    settings.base=runtimeValue; const changed=settings.base+theme+'.mp3';
    const file='https://other.example.test/music/'+remoteTheme+'.mp3';
  `,
    )
    const r = discoverScriptMedia(root)
    assert.equal(r.files.length, 0)
    assert.equal(r.dynamicBases.length, 2)
    assert(r.issues.every((i) => i.reason.includes('inventory')))
  }))
test('media-only manifest download uses separate origins, validates hashes, redacts query tokens and skips verified files', () =>
  withWorkspace(async (root) => {
    await server(async (url, requests) => {
      const source = path.join(root, 'game')
      fs.mkdirSync(source)
      fs.writeFileSync(path.join(source, 'settings.json'), 'bad Cocos settings must be ignored in media-only scope')
      const target = url + 'bgm.mp3?token=NEVER-PRINT-SECRET',
        file = manifest(root, [{ url: target, sha256: digest(mp3) }]),
        out = path.join(root, 'out')
      const args = [
        'resources',
        source,
        '--media-only',
        '--media-manifest',
        file,
        '--allow-origin',
        url,
        '-o',
        out,
        '--progress',
      ]
      const first = await cli(root, args)
      assert.equal(first.code, 0, first.stderr)
      assert.equal(first.data.downloadedCount, 1)
      assert.equal(first.data.bundleCount, 0)
      assert.equal(first.data.projectComplete, false)
      assert.equal(first.data.media.dynamicInventoryComplete, null)
      assert(first.data.media.knownFilesComplete)
      assert.doesNotMatch(first.stdout + first.stderr, /NEVER-PRINT-SECRET/)
      const f = first.data.files[0]
      assert.equal(f.sha256, digest(mp3))
      assert.equal(f.bytes, mp3.length)
      assert(fs.readFileSync(path.join(out, f.path)).equals(mp3))
      assert.equal(requests.length, 1)
      assert.equal((await cli(root, args)).data.existingCount, 1)
      assert.equal(requests.length, 1)
      manifest(root, [{ url: target, sha256: '0'.repeat(64) }])
      const bad = await cli(root, args)
      assert.equal(bad.code, 1)
      assert.equal(bad.data.failedCount, 1)
      assert.equal(requests.length, 1)
      assert.notEqual(mediaDestination(url + 'bgm.mp3?token=one'), mediaDestination(url + 'bgm.mp3?token=two'))
    })
  }))
test('media origins, traversal, symlinks and conflicting manifests fail before sending requests', () =>
  withWorkspace(async (root) => {
    await server(async (url, requests) => {
      const file = manifest(root, [{ url: url + 'bgm.mp3' }]),
        out = path.join(root, 'out')
      const args = ['resources', root, '--media-only', '--media-manifest', file, '-o', out]
      const blocked = await cli(root, args)
      assert.equal(blocked.code, 1)
      assert.equal(requests.length, 0)
      assert.deepEqual(blocked.data.media.requiredOrigins, [new URL(url).origin])
      const dry = await cli(root, [...args, '--dry-run', '--allow-origin', url])
      assert.equal(dry.code, 0)
      assert.equal(requests.length, 0)
      assert(!fs.existsSync(out))
      for (const files of [
        [{ url: url + 'bgm.mp3', path: '../outside.mp3' }],
        [{ url: url + 'bgm.mp3', path: 'music/test.wav' }],
        [{ url: url + 'bgm.mp3', sha256: 'not-a-digest' }],
        [
          { url: url + 'one.mp3', path: 'same.mp3' },
          { url: url + 'two.mp3', path: 'same.mp3' },
        ],
      ]) {
        manifest(root, files)
        assert.equal((await cli(root, [...args, '--allow-origin', url])).code, 1)
        assert.equal(requests.length, 0)
      }
      manifest(root, [{ url: url + 'bgm.mp3' }])
      fs.mkdirSync(out)
      fs.symlinkSync(root, path.join(out, 'remote-media'), 'dir')
      assert.equal((await cli(root, [...args, '--allow-origin', url])).code, 1)
      assert.equal(requests.length, 0)
    })
  }))
test('CDN error pages and truncated ID3 files are not accepted as downloaded or existing MP3 audio', () =>
  withWorkspace(async (root) => {
    assert.throws(() => validateAudio('bgm.mp3', Buffer.from('ID3test')))
    assert.throws(() => validateAudio('bgm.mp3', Buffer.from('<html>HTTP error</html>')))
    assert.throws(() => validateAudio('bgm.wav', Buffer.from('RIFF')))
    validateAudio('bgm.mp3', mp3)
    await server(async (url) => {
      const file = manifest(root, [{ url: url + 'bgm.mp3' }]),
        out = path.join(root, 'out')
      const r = await cli(root, [
        'resources',
        root,
        '--media-only',
        '--media-manifest',
        file,
        '--allow-origin',
        url,
        '-o',
        out,
      ])
      assert.equal(r.code, 1)
      assert.equal(r.data.failedCount, 1)
      assert(!fs.existsSync(path.join(out, mediaDestination(url + 'bgm.mp3'))))
    }, Buffer.from('<html>Not found</html>'))
  }))
test('ordinary resources include same-origin static audio, while dynamic audio is reported rather than invented', () =>
  withWorkspace(async (root) => {
    await server(async (url, requests) => {
      fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ assets: { server: url, remoteBundles: [] } }))
      fs.writeFileSync(path.join(root, 'game.js'), `const a=${JSON.stringify(url + 'bgm.mp3')};`)
      const first = await cli(root, ['resources', root])
      assert.equal(first.code, 0, first.stderr)
      assert.equal(first.data.media.downloadedCount, 1)
      fs.writeFileSync(path.join(root, 'game.js'), `const a=${JSON.stringify(url + 'music/')}+theme+'.mp3';`)
      const count = requests.length,
        next = await cli(root, ['resources', root])
      assert.equal(next.code, 1)
      assert.equal(next.data.media.dynamicInventoryComplete, false)
      assert.equal(next.data.resourcesComplete, false)
      assert.equal(requests.length, count)
      assert.equal((await cli(root, ['resources', root, '--no-media'])).code, 0)
    })
  }))
