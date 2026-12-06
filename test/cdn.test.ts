import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { withWorkspace } from './fixtures'
import { assetDestination, discoverRemoteAssets, readAssetManifest } from '../src/core/downloader/RemoteAssets'
import { validateAsset } from '../src/core/downloader/AssetValidation'
import { downloadCocosResources } from '../src/core/downloader/CocosDownloader'
import { requestBytes } from '../src/core/downloader/http'

const entry = path.resolve('bin/index.js')
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const mp4 = Buffer.alloc(28)
mp4.writeUInt32BE(20, 0)
mp4.write('ftypisom', 4)
mp4.write('isom', 16)
mp4.writeUInt32BE(8, 20)
mp4.write('mdat', 24)
const woff = Buffer.alloc(48)
woff.write('wOF2')
woff.writeUInt32BE(48, 8)
const glb = Buffer.alloc(24)
glb.write('glTF')
glb.writeUInt32LE(2, 4)
glb.writeUInt32LE(24, 8)
glb.writeUInt32LE(4, 12)
glb.write('JSON', 16)
glb.write('{}  ', 20)
const zip = Buffer.alloc(22)
zip.write('PK\x05\x06', 0, 'binary')
const assets: Record<string, Buffer> = {
  'image.png': png,
  'clip.mp4': mp4,
  'font.woff2': woff,
  'config.json': Buffer.from('{"ok":true}'),
  'model.glb': glb,
  'model.gltf': Buffer.from('{"asset":{"version":"2.0"},"buffers":[{"uri":"not-fetched.bin"}]}'),
  'data.zip': zip,
  'data.gz': gzipSync('archive payload'),
  'script.js': Buffer.from('throw Error("never execute downloaded JS")'),
  'style.css': Buffer.from('body { color: red }'),
  'shader.frag': Buffer.from('void main() {}'),
  'module.wasm': Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
  'readme.txt': Buffer.from('hello'),
  'opaque.bin': Buffer.from([0, 1, 2, 255]),
  'bgm.mp3': Buffer.concat([Buffer.from([255, 251, 144, 0]), Buffer.alloc(413)]),
}
const options = { cdnOnly: true, concurrency: 3, timeout: 2, maxFileMib: 1 }
function manifest(root: string, files: any[]) {
  const file = path.join(root, 'cdn-manifest.json')
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, files }))
  return file
}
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
async function server(
  run: (url: string, requests: string[]) => Promise<void>,
  handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const requests: string[] = []
  const s = http.createServer((req, res) => {
    requests.push(req.url!)
    if (handler) return handler(req, res)
    const body = assets[new URL(req.url!, 'http://localhost').pathname.slice(1)]
    if (!body) {
      res.writeHead(404)
      res.end()
      return
    }
    res.end(body)
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  try {
    await run(`http://127.0.0.1:${(s.address() as any).port}/`, requests)
  } finally {
    s.closeAllConnections()
    await new Promise<void>((r) => s.close(() => r()))
  }
}

test('general CDN CLI downloads and revalidates every supported category with honest validation scope', () =>
  withWorkspace(async (root) => {
    await server(async (url, requests) => {
      const source = path.join(root, 'game'),
        output = path.join(root, 'out')
      fs.mkdirSync(source)
      fs.writeFileSync(path.join(source, 'settings.json'), 'not a Cocos project')
      const file = manifest(
        root,
        Object.entries(assets).map(([name, data]) => ({
          url: url + name + '?token=CDN_SECRET',
          bytes: data.length,
          sha256: digest(data),
        })),
      )
      const args = [
        'resources',
        source,
        '--cdn-only',
        '--cdn-manifest',
        file,
        '--allow-origin',
        url,
        '-o',
        output,
        '--progress',
      ]
      const r = await cli(root, args)
      assert.equal(r.code, 0, r.stderr + r.stdout)
      assert.equal(r.data.downloadedCount, Object.keys(assets).length)
      assert.equal(r.data.cdn.knownFilesComplete, true)
      assert.equal(r.data.cdn.fullInventoryComplete, null)
      assert.equal(r.data.cdn.dependencyDiscovery, 'not-performed')
      assert.equal(r.data.cdn.dynamicInventoryComplete, null)
      assert.equal(r.data.projectComplete, false)
      assert.equal(r.data.bundleCount, 0)
      assert.equal(r.data.media.downloadedCount, 1)
      assert.equal(Object.keys(r.data.cdn.byType).length, 13)
      assert.doesNotMatch(r.stdout + r.stderr, /CDN_SECRET/)
      for (const item of r.data.files) {
        const body = assets[new URL(item.url).pathname.slice(1)]
        assert(fs.readFileSync(path.join(output, item.path)).equals(body))
        assert.equal(item.bytes, body.length)
        assert.equal(item.sha256, digest(body))
        assert.equal(item.validation.expectedSha256Verified, true)
        assert.equal(item.validation.expectedBytesVerified, true)
        assert.equal(item.validation.fullDecodePerformed, false)
      }
      const opaque = r.data.files.find((f: any) => f.assetType === 'binary')
      assert.equal(opaque.validation.format, 'opaque-bytes')
      assert.equal(requests.length, Object.keys(assets).length)
      assert.equal((await cli(root, args)).data.existingCount, Object.keys(assets).length)
      assert.equal(requests.length, Object.keys(assets).length)
      assert(!requests.some((p) => p.includes('not-fetched')))
    })
  }))

test('JS, JSON and CSS static discovery is bounded, lexical and never executes project configuration or code', () =>
  withWorkspace((root) => {
    const marker = path.join(root, 'EXECUTED')
    fs.writeFileSync(
      path.join(root, 'game.js'),
      `require('fs').writeFileSync(${JSON.stringify(
        marker,
      )},'bad'); const host='https://cdn.example.test/'; const n=1+2; const image=host+n+'.png'; const font=\`https://cdn.example.test/\${flag?'a':'b'}.woff2\`;`,
    )
    fs.writeFileSync(path.join(root, '.babelrc.js'), 'throw Error("do not load")')
    fs.writeFileSync(
      path.join(root, 'data.json'),
      '{"nested":["https:\\/\\/cdn.example.test/clip.mp4",{"model":"https://cdn.example.test/model.glb"}]}',
    )
    fs.writeFileSync(
      path.join(root, 'app.wxss'),
      '@font-face {src:url("https://cdn.example.test/main.ttf")} .x {background:url(https://cdn.example.test/image.webp)}',
    )
    const r = discoverRemoteAssets(root)
    assert(!fs.existsSync(marker))
    for (const name of ['3.png', 'a.woff2', 'b.woff2', 'clip.mp4', 'model.glb', 'main.ttf', 'image.webp'])
      assert(
        r.files.some((f) => f.url.endsWith('/' + name)),
        name,
      )
    assert.equal(r.issues.length, 0)
  }))

test('dynamic resource paths, incomplete file fragments and business endpoints are not requested or invented', () =>
  withWorkspace(async (root) => {
    await server(async (url, requests) => {
      fs.writeFileSync(
        path.join(root, 'game.js'),
        `const a=${JSON.stringify(
          url + 'images/',
        )}+id+'.png'; const b=\`${url}models/\${id}.glb\`; const c=${JSON.stringify(
          url + 'image.png',
        )}+signature; const api=${JSON.stringify(url + 'api/config.json')};`,
      )
      const r = await downloadCocosResources(root, { ...options, allowOrigin: [url], output: path.join(root, 'out') })
      assert.equal(requests.length, 0)
      assert.equal(r.fileCount, 0)
      assert.equal(r.resourcesComplete, false)
      assert.equal(r.cdn.dynamicInventoryComplete, false)
      assert(r.cdn.dynamicBases.some((b) => b.endsWith('/models/')))
      assert(r.unresolved.some((i) => i.reason.includes('Business endpoint')))
    })
  }))

test('extensionless and unusual URLs require explicit path and type, not guesses or false format verification', () =>
  withWorkspace(async (root) => {
    await server(
      async (url, requests) => {
        for (const f of [
          { url: url + 'object' },
          { url: url + 'object', type: 'binary' },
          { url: url + 'object', path: 'a.bin' },
          { url: url + 'object', path: 'a.bin', type: 'constructor' },
        ])
          assert.throws(() => readAssetManifest(manifest(root, [f])))
        const file = manifest(root, [{ url: url + 'object', path: 'data/raw.bin', type: 'binary' }])
        const r = await downloadCocosResources(root, {
          ...options,
          cdnManifest: file,
          allowOrigin: [url],
          output: path.join(root, 'out'),
        })
        assert.equal(r.downloadedCount, 1)
        assert.equal(r.files[0].validation?.format, 'opaque-bytes')
        assert.equal(r.files[0].validation?.expectedSha256Verified, false)
        assert.equal(requests.length, 1)
      },
      (_req, res) => res.end(assets['opaque.bin']),
    )
  }))

test('origins and all unsafe manifest/path conflicts fail without requests, dry-run writes nothing', () =>
  withWorkspace(async (root) => {
    await server(async (url, requests) => {
      const output = path.join(root, 'out'),
        file = manifest(root, [{ url: url + 'image.png' }])
      const blocked = await downloadCocosResources(root, { ...options, cdnManifest: file, output })
      assert.deepEqual(blocked.cdn.requiredOrigins, [new URL(url).origin])
      assert.equal(blocked.ok, false)
      assert.equal(requests.length, 0)
      const dry = await downloadCocosResources(root, {
        ...options,
        cdnManifest: file,
        output,
        allowOrigin: [url],
        dryRun: true,
      })
      assert.equal(dry.files[0].state, 'planned')
      assert(!fs.existsSync(output))
      const bad = [
        [{ url: url + 'image.png', path: '../escape.png' }],
        [{ url: url + 'image.png', path: 'a/%2e.png' }],
        [{ url: url + 'image.png', path: 'a/b\\c.png' }],
        [{ url: url + 'image.png', path: 'clip.mp4' }],
        [{ url: url + 'image.png', sha256: 'bad' }],
        [{ url: url + 'image.png', bytes: 0 }],
        [{ url: url + 'image.png', type: 'script' }],
        [{ url: url + 'image.png#fragment' }],
        [
          { url: url + 'image.png', path: 'Same.png' },
          { url: url + 'image.png', path: 'same.png' },
        ],
        [
          { url: url + 'image.png', path: 'a.png' },
          { url: url + 'image.png', path: 'a.png/b.png' },
        ],
      ]
      for (const files of bad) {
        manifest(root, files)
        await assert.rejects(
          downloadCocosResources(root, { ...options, cdnManifest: file, output, allowOrigin: [url] }),
        )
        assert.equal(requests.length, 0)
      }
      manifest(root, [{ url: url + 'image.png', path: 'linked/image.png' }])
      fs.mkdirSync(output)
      fs.symlinkSync(root, path.join(output, 'linked'), 'dir')
      await assert.rejects(downloadCocosResources(root, { ...options, cdnManifest: file, output, allowOrigin: [url] }))
      assert.equal(requests.length, 0)
    })
  }))

test('HTML, malformed JSON/UTF8 and truncated containers never become successful files', () =>
  withWorkspace(async (root) => {
    for (const [name, data] of Object.entries(assets)) {
      if (!['opaque.bin', 'script.js', 'style.css', 'shader.frag', 'readme.txt', 'module.wasm'].includes(name)) {
        const type = readAssetManifest(manifest(root, [{ url: 'https://cdn.example.test/' + name }]))[0].type
        assert.throws(() => validateAsset(name, Buffer.from('<html>not found</html>'), type))
        if (!['config.json', 'model.gltf'].includes(name))
          assert.throws(() => validateAsset(name, data.subarray(0, 4), type), name)
      }
    }
    assert.throws(() => validateAsset('data.json', Buffer.from('{"bad":'), 'config'))
    assert.throws(() => validateAsset('data.txt', Buffer.from([255]), 'text'))
    assert.throws(() => validateAsset('image.png', png.subarray(0, png.length - 1), 'image'))
    await server(
      async (url) => {
        const output = path.join(root, 'out'),
          file = manifest(root, [{ url: url + 'image.png' }])
        const r = await downloadCocosResources(root, { ...options, cdnManifest: file, output, allowOrigin: [url] })
        assert.equal(r.failedCount, 1)
        assert(!fs.existsSync(path.join(output, assetDestination(url + 'image.png'))))
      },
      (_req, res) => res.end('<!doctype html><html>Error</html>'),
    )
  }))

test('expected hashes/sizes reject corrupt retained resources until explicit overwrite, query identity stays private', () =>
  withWorkspace(async (root) => {
    await server(async (url, requests) => {
      const target = url + 'image.png?signature=NEVER_PRINT',
        output = path.join(root, 'out')
      const file = manifest(root, [{ url: target, sha256: digest(png), bytes: png.length }])
      const opts = { ...options, cdnManifest: file, output, allowOrigin: [url] }
      const first = await downloadCocosResources(root, opts)
      assert.equal(first.downloadedCount, 1)
      const local = path.join(output, first.files[0].path)
      fs.writeFileSync(local, assets['opaque.bin'])
      assert.equal((await downloadCocosResources(root, opts)).failedCount, 1)
      assert.equal(requests.length, 1)
      assert.equal((await downloadCocosResources(root, { ...opts, overwrite: true })).downloadedCount, 1)
      manifest(root, [{ url: target, bytes: png.length + 1 }])
      assert.equal((await downloadCocosResources(root, opts)).failedCount, 1)
      assert.equal(requests.length, 2)
      assert.doesNotMatch(JSON.stringify(first), /NEVER_PRINT/)
      assert.notEqual(assetDestination(url + 'image.png?token=a'), assetDestination(url + 'image.png?token=b'))
    })
  }))

test('legacy audio-only flags remain scoped, no-media skips audio, no-cdn skips every independent type', () =>
  withWorkspace(async (root) => {
    await server(async (url, requests) => {
      fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ assets: { server: url, remoteBundles: [] } }))
      fs.writeFileSync(
        path.join(root, 'game.js'),
        `const a=${JSON.stringify(url + 'image.png')};const b=${JSON.stringify(url + 'bgm.mp3')};`,
      )
      const audio = await downloadCocosResources(root, { ...options, cdnOnly: false, mediaOnly: true })
      assert.equal(audio.fileCount, 0) // legacy audio still requires explicit origin without Cocos settings
      const noAudio = await downloadCocosResources(root, {
        ...options,
        cdnOnly: false,
        media: false,
        output: path.join(root, 'out'),
      })
      assert.equal(noAudio.cdn.downloadedCount, 1)
      assert.equal(noAudio.media.fileCount, 0)
      const none = await downloadCocosResources(root, {
        ...options,
        cdnOnly: false,
        cdn: false,
        output: path.join(root, 'none'),
      })
      assert.equal(none.fileCount, 0)
      assert.equal(none.ok, true)
      assert.equal(requests.length, 1)
      for (const args of [
        ['--cdn-only', '--no-cdn'],
        ['--media-only', '--cdn-only'],
        ['--media-only', '--no-media'],
      ])
        assert.equal((await cli(root, ['resources', root, ...args])).code, 1)
    })
  }))

test('download rejects CDN flags without resources and invalid manifests before invoking a backend', () =>
  withWorkspace(async (root) => {
    const fake = path.join(root, 'fake-dump'),
      marker = path.join(root, 'CALLED')
    fs.writeFileSync(fake, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 })
    for (const args of [
      ['--cdn-manifest', manifest(root, [{ url: 'https://cdn.example.test/a.png' }])],
      ['--resources', '--cdn-manifest', manifest(root, [{ url: 'ftp://cdn.example.test/a.png' }])],
    ]) {
      assert.equal((await cli(root, ['download', 'wx1234567890abcdef', '--wx-dump', fake, ...args])).code, 1)
      assert(!fs.existsSync(marker))
    }
  }))

test('HTTPS downgrade is refused before following a redirect, even if both origins are allowed', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return new Response(null, { status: 302, headers: { location: 'http://cdn.example.test/image.png?secret=HIDDEN' } })
  }) as typeof fetch
  try {
    await assert.rejects(
      requestBytes('https://cdn.example.test/image.png', {
        timeout: 1000,
        maxBytes: 1024,
        origins: new Set(['https://cdn.example.test', 'http://cdn.example.test']),
        attempts: 3,
      }),
      /downgrade/,
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = original
  }
})

test('HTTP blocks unapproved redirects, accepts approved redirects and enforces timeout and both size budgets', async () => {
  await server(async (other, otherRequests) => {
    await server(
      async (url) => {
        await assert.rejects(
          requestBytes(url + 'redirect', {
            timeout: 1000,
            maxBytes: 1024,
            origins: new Set([new URL(url).origin]),
            attempts: 1,
          }),
          /origin/,
        )
        assert.equal(otherRequests.length, 0)
        assert(
          (
            await requestBytes(url + 'redirect', {
              timeout: 1000,
              maxBytes: 1024,
              origins: new Set([new URL(url).origin, new URL(other).origin]),
              attempts: 1,
            })
          ).equals(png),
        )
      },
      (_req, res) => {
        res.writeHead(302, { Location: other + 'image.png' })
        res.end()
      },
    )
  })
  for (const handler of [
    (_req: http.IncomingMessage, res: http.ServerResponse) => {
      res.writeHead(200, { 'content-length': '1024' })
      res.end(Buffer.alloc(1024))
    },
    (_req: http.IncomingMessage, res: http.ServerResponse) => {
      res.writeHead(200, { 'transfer-encoding': 'chunked' })
      res.end(Buffer.alloc(1024))
    },
  ]) {
    await server(async (url) => {
      await assert.rejects(
        requestBytes(url, { timeout: 1000, maxBytes: 10, origins: new Set([new URL(url).origin]), attempts: 1 }),
        /size limit/,
      )
    }, handler)
  }
  await server(
    async (url) => {
      await assert.rejects(
        requestBytes(url, { timeout: 50, maxBytes: 1024, origins: new Set([new URL(url).origin]), attempts: 1 }),
        /timed out/,
      )
    },
    () => {},
  )
})
