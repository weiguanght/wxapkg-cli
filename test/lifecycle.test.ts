import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { WebSocketServer, WebSocket } from 'ws'
import { withWorkspace, makePackage } from './fixtures'
import { installScript, unloadScript } from '../src/core/runtime/UserScriptRuntime'
import { selectTarget } from '../src/core/runtime/TargetSession'

const ID = 'wx0123456789abcdef',
  entry = path.resolve('bin/index.js'),
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(fn: () => boolean) {
  const deadline = Date.now() + 6000
  while (!fn() && Date.now() < deadline) await sleep(20)
  assert(fn(), 'Expected runtime state was not reached')
}
function cli(root: string, ...args: string[]): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DEV: 'false',
        HOME: root,
        WXAPKG_CLI_HOME: path.join(root, 'state'),
        WXAPKG_REMOTE_HOME: path.join(root, 'account'),
        WXAPKG_DUMP_BIN: path.join(root, 'provider.cjs'),
      },
    })
    let stdout = '',
      stderr = ''
    child.stdout.on('data', (b) => {
      stdout += b
    })
    child.stderr.on('data', (b) => {
      stderr += b
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 25000)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, data: stdout ? JSON.parse(stdout) : null })
    })
  })
}
async function fixture(rotate = false, different: boolean | 'query' = false) {
  const pages = [{ route: 'pages/index' }],
    calls: any[] = []
  const task = { abort() {} },
    wx: any = {
      getAccountInfoSync: () => ({ miniProgram: { appId: ID } }),
      navigateTo(options: any) {
        setTimeout(() => {
          if (options.url.startsWith('pages/fail')) options.fail?.call(wx, { errMsg: 'failed' })
          else {
            pages.push({ route: options.url.split('?')[0] })
            options.success?.call(wx, { errMsg: 'ok' })
          }
        }, 10)
        return task
      },
    }
  const context = vm.createContext({
    wx,
    globalThis: undefined,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    getCurrentPages: () => pages,
  })
  vm.runInContext('globalThis = this; flag = 0', context)
  let current = 'old',
    rotated = false
  const url = 'https://example.com/game',
    server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify([
            {
              id: current,
              type: 'page',
              url:
                different === 'query'
                  ? `${url}?token=${current}`
                  : rotated && different
                  ? 'https://example.com/other'
                  : url,
              webSocketDebuggerUrl: `ws://127.0.0.1:${(server.address() as any).port}/${current}`,
            },
          ]),
        )
      } else {
        res.writeHead(404)
        res.end()
      }
    })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) =>
    socket.on('message', async (bytes) => {
      const m = JSON.parse(bytes.toString())
      calls.push(m)
      const event = (method: string, params: any) =>
        socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ method, params }))
      try {
        let result: any = {}
        if (m.method === 'Runtime.evaluate')
          result = { result: { value: await new vm.Script(m.params.expression).runInContext(context) } }
        if (m.method === 'Runtime.enable') {
          event('Runtime.consoleAPICalled', {
            type: 'log',
            args: [{ type: 'string', value: current + ' token=NEVER-PRINT-SECRET' }],
          })
          if (rotate && !rotated)
            setTimeout(() => {
              rotated = true
              current = 'new'
              for (const c of wss.clients) c.terminate()
            }, 200)
        }
        socket.send(JSON.stringify({ id: m.id, result }))
      } catch {
        if (socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ id: m.id, error: { message: 'rejected fixture error' } }))
      }
    }),
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    endpoint: `http://127.0.0.1:${(server.address() as any).port}`,
    context,
    wx,
    pages,
    task,
    calls,
    close: async () => {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>((r) => wss.close(() => server.close(() => r())))
    },
  }
}

test('managed scripts restore property descriptors, timers and custom cleanup; failed setup rolls back', async () => {
  const c = vm.createContext({ setInterval, clearInterval, setTimeout, clearTimeout, flag: 0, cleaned: 0 })
  const before = Object.getOwnPropertyDescriptor(c, 'flag'),
    script = installScript(
      'probe',
      'api.set(globalThis,"flag",1); api.interval(()=>{},1000); return ()=>{globalThis.cleaned++}',
      'owner',
    )
  assert((await vm.runInContext(script.expression, c)).installed)
  assert.equal(c.flag, 1)
  assert((await vm.runInContext(unloadScript('probe', 'owner'), c)).cleanupConfirmed)
  assert.deepEqual(Object.getOwnPropertyDescriptor(c, 'flag'), before)
  assert.equal(c.cleaned, 1)
  const broken = installScript('broken', 'api.set(globalThis,"flag",2); throw Error("private source")', 'broken-owner')
  await assert.rejects(vm.runInContext(broken.expression, c), /managed changes rolled back/)
  assert.equal(c.flag, 0)
  assert.equal(c.__wxapkg_cli_userscripts__, undefined)
})
test('managed unload refuses ownership mismatch and does not overwrite an application replacement', async () => {
  const c = vm.createContext({ setInterval, clearInterval, setTimeout, clearTimeout, flag: 0, cleaned: 0 })
  await vm.runInContext(
    installScript('probe', 'api.onCleanup(()=>{globalThis.cleaned++}); api.set(globalThis,"flag",1)', 'owner')
      .expression,
    c,
  )
  await assert.rejects(vm.runInContext(unloadScript('probe', 'not-owner'), c), /ownership/)
  c.flag = 7
  assert.equal((await vm.runInContext(unloadScript('probe', 'owner'), c)).cleanupConfirmed, false)
  assert.equal(c.flag, 7)
  assert.equal(c.cleaned, 1, 'A property conflict must not prevent other managed cleanup')
  const d = vm.createContext({ flag: 0 })
  await vm.runInContext(installScript('descriptor', 'api.set(globalThis,"flag",1)', 'owner').expression, d)
  Object.defineProperty(d, 'flag', { enumerable: false })
  assert.equal((await vm.runInContext(unloadScript('descriptor', 'owner'), d)).cleanupConfirmed, false)
  assert.equal(Object.getOwnPropertyDescriptor(d, 'flag').enumerable, false)
})
test('CLI managed install/unload and file watch hot-reload keep the original runtime property', () =>
  withWorkspace(async (root) => {
    const f = await fixture()
    try {
      const source = path.join(root, 'probe.js')
      fs.writeFileSync(source, 'api.set(globalThis,"flag",1)')
      assert.equal((await cli(root, 'userscript', 'add', 'probe', '--file', source, '--json')).code, 0)
      assert.equal(
        (await cli(root, 'userscript', 'install', 'probe', '--endpoint', f.endpoint, '--yes', '--json')).code,
        0,
      )
      assert.equal(f.context.flag, 1)
      assert.equal(
        (await cli(root, 'userscript', 'unload', 'probe', '--endpoint', f.endpoint, '--yes', '--json')).data
          .cleanupConfirmed,
        true,
      )
      const watching = cli(
        root,
        'userscript',
        'watch',
        'probe',
        '--file',
        source,
        '--endpoint',
        f.endpoint,
        '--seconds',
        '2',
        '--yes',
        '--json',
      )
      await until(() => f.context.flag === 1)
      fs.writeFileSync(source, 'api.set(globalThis,"flag",2)')
      await until(() => f.context.flag === 2)
      const r = await watching
      assert.equal(r.code, 0, r.stderr)
      assert(r.data.reloads >= 1)
      assert(r.data.cleanupConfirmed)
      assert.equal(f.context.flag, 0)
      assert.equal(f.context.__wxapkg_cli_userscripts__, undefined)
    } finally {
      await f.close()
    }
  }))
test('route map separates requested failures from observed transitions and preserves callbacks and task identity', () =>
  withWorkspace(async (root) => {
    const f = await fixture(),
      original = f.wx.navigateTo
    try {
      const capturing = cli(root, 'route', 'map', '--endpoint', f.endpoint, '--seconds', '2', '--yes', '--json')
      await until(() => f.wx.navigateTo !== original)
      let callback = false
      const result = f.wx.navigateTo({
        url: 'pages/next?token=NEVER-PRINT-SECRET',
        success() {
          callback = this === f.wx
        },
      })
      assert.equal(result, f.task)
      await sleep(100)
      f.wx.navigateTo({ url: 'pages/fail', fail() {} })
      const r = await capturing
      assert.equal(r.code, 0, r.stderr)
      assert(r.data.cleanupConfirmed)
      assert(callback)
      assert(r.data.edges.some((e: any) => e.from === 'pages/index' && e.to === 'pages/next'))
      assert(r.data.requests.some((r: any) => r.requested === 'pages/fail' && r.state === 'fail'))
      assert(!r.data.nodes.includes('pages/fail'))
      assert.doesNotMatch(r.stdout, /NEVER-PRINT-SECRET/)
      assert.equal(f.wx.navigateTo, original)
    } finally {
      await f.close()
    }
  }))
test('read-only CDP reconnect retains both target segments without replaying mutations', () =>
  withWorkspace(async (root) => {
    const f = await fixture(true)
    try {
      const r = await cli(
        root,
        'cdp',
        'console',
        '--endpoint',
        f.endpoint,
        '--target',
        'old',
        '--reconnect',
        '--seconds',
        '2',
        '--json',
      )
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.data.reconnectCount, 1)
      assert(r.data.partial)
      assert.deepEqual(
        r.data.segments.map((s: any) => s.targetId),
        ['old', 'new'],
      )
      assert(r.data.segments[0].events.length > 0)
      assert.equal(r.data.mutationsReplayed, false)
      assert.doesNotMatch(r.stdout, /NEVER-PRINT-SECRET/)
      assert(!f.calls.some((c) => /^(?:Page\.|Fetch\.|Debugger\.set)/.test(c.method)))
      const invalid = await cli(
        root,
        'cdp',
        'eval',
        '--endpoint',
        f.endpoint,
        '--target',
        'new',
        '--reconnect',
        '--expression',
        '1',
        '--yes',
        '--json',
      )
      assert.equal(invalid.code, 1)
      assert.match(invalid.stderr, /mutations/)
    } finally {
      await f.close()
    }
  }))
test('target selection rejects a wrong app identity; reconnect never switches to a different URL', () =>
  withWorkspace(async (root) => {
    const f = await fixture(true, true)
    try {
      assert.equal(await selectTarget(f.endpoint, { id: 'old', appid: 'wx1111111111111111' }), null)
      const wrong = await cli(
        root,
        'cdp',
        'eval',
        '--endpoint',
        f.endpoint,
        '--target',
        'old',
        '--app-id',
        'wx1111111111111111',
        '--expression',
        'flag=99',
        '--yes',
        '--json',
      )
      assert.equal(wrong.code, 1)
      assert.equal(f.context.flag, 0, 'Identity rejection must happen before the requested evaluation')
      const r = await cli(
        root,
        'cdp',
        'console',
        '--endpoint',
        f.endpoint,
        '--target',
        'old',
        '--reconnect',
        '--seconds',
        '1',
        '--json',
      )
      assert.equal(r.code, 1)
    } finally {
      await f.close()
    }
  }))
test('reconnect identity includes query even though public discovery omits it', () =>
  withWorkspace(async (root) => {
    const f = await fixture(true, 'query')
    try {
      const selected = await selectTarget(f.endpoint, { url: 'https://example.com/game?token=old' })
      assert(selected)
      assert(!Object.keys(selected).includes('rawUrl'))
      assert(!JSON.stringify(selected).includes('token=old'))
      assert.equal(await selectTarget(f.endpoint, { url: 'https://example.com/game' }), null)
      const r = await cli(
        root,
        'cdp',
        'console',
        '--endpoint',
        f.endpoint,
        '--target',
        'old',
        '--reconnect',
        '--seconds',
        '1',
        '--json',
      )
      assert.equal(r.code, 1, 'A replacement with a different raw URL must not complete the observation')
    } finally {
      await f.close()
    }
  }))
test('unpack per-file progress uses stderr numeric events and counts completed disk writes', () =>
  withWorkspace(async (root) => {
    const pack = path.join(root, 'package.wxapkg'),
      out = path.join(root, 'output')
    fs.writeFileSync(
      pack,
      makePackage([1, 2, 3].map((n) => ({ name: `/entry${n}.bin`, data: Buffer.from(`bytes-${n}`) }))),
    )
    const r = await cli(root, 'unpack', pack, '--no-parse', '-o', out, '--progress', '--json')
    assert.equal(r.code, 0, r.stderr)
    const events = r.stderr
      .split('\n')
      .filter((s: string) => s.startsWith('{'))
      .map((s: string) => JSON.parse(s))
    assert(events.every((e: any) => e.event === 'progress' && e.command === 'unpack' && !e.path && !e.url))
    for (const phase of ['extract', 'write']) {
      const rows = events.filter((e: any) => e.phase === phase)
      assert.deepEqual(
        rows.map((e: any) => e.completed),
        [0, 1, 2, 3],
      )
      assert(rows.every((e: any) => e.total === 3))
    }
    assert.equal(fs.readdirSync(out).length, 3)
    const rejected = await cli(root, 'unpack', pack, '--no-parse', '-o', out, '--progress', '--json')
    assert.equal(rejected.code, 1)
    assert(!rejected.stderr.includes('"phase":"write"'))
  }))
test('app --listing verifies detail identity/status, and an unsupported/error response is not a negative listing', () =>
  withWorkspace(async (root) => {
    fs.writeFileSync(
      path.join(root, 'provider.cjs'),
      `const fs=require('fs'),p=require('path'),a=process.argv.slice(2);if(a.includes('--help')){console.log('  catalog-detail  check');return;}if(!a.includes('catalog-detail'))process.exit(2);const mode=fs.existsSync(p.join(__dirname,'mode'))?fs.readFileSync(p.join(__dirname,'mode'),'utf8'):'listed';const negative=['not-listed','malformed-negative'].includes(mode);const data={appid:'${ID}',state:negative?'not-listed':'listed',listed:!negative,catalogPresent:!negative,status:mode==='bad'?0:negative?null:1,gameType:mode==='not-listed'?null:2,token:'NEVER-PRINT-SECRET'};console.log(JSON.stringify({ok:mode!=='error',data}));`,
    )
    const positive = await cli(root, 'app', ID, '--listing', '--json')
    assert.equal(positive.code, 0)
    assert(positive.data.listing.listed)
    assert(positive.data.listingChecked)
    assert.doesNotMatch(positive.stdout, /NEVER-PRINT-SECRET/)
    fs.writeFileSync(path.join(root, 'mode'), 'not-listed')
    const negative = await cli(root, 'app', ID, '--listing', '--json')
    assert.equal(negative.code, 0)
    assert.equal(negative.data.listing.listed, false)
    for (const mode of ['bad', 'error', 'malformed-negative']) {
      fs.writeFileSync(path.join(root, 'mode'), mode)
      assert.equal((await cli(root, 'app', ID, '--listing', '--json')).code, 1)
    }
    fs.writeFileSync(path.join(root, 'provider.cjs'), "console.log('  catalog-search search')")
    assert.equal((await cli(root, 'app', ID, '--listing', '--json')).code, 1)
  }))

async function freePort() {
  const server = net.createServer()
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  await new Promise<void>((r) => server.close(() => r()))
  return port
}
function nativeAdapter(root: string) {
  const file = path.join(root, 'native.cjs')
  fs.writeFileSync(
    file,
    `const fs=require('fs'),http=require('http'),{WebSocketServer}=require(${JSON.stringify(
      require.resolve('ws'),
    )});const args=process.argv.slice(2),port=Number(args.find(a=>a.startsWith('--remote-debugging-port=')).split('=')[1]),profile=args.find(a=>a.startsWith('--user-data-dir=')).slice(16);fs.writeFileSync(require('path').join(__dirname,'profile-path'),profile);console.error('NEVER-PRINT-SECRET');let game=true;const server=http.createServer((req,res)=>{res.setHeader('Content-Type','application/json');if(req.url==='/json/version')res.end(JSON.stringify({webSocketDebuggerUrl:'ws://127.0.0.1:'+port+'/devtools/browser/owned'}));else res.end(JSON.stringify(game?[{id:'game',type:'webview',url:'http://127.0.0.1:'+port+'/game/s0/gamePage.html',webSocketDebuggerUrl:'ws://127.0.0.1:'+port+'/game'}]:[]))});const wss=new WebSocketServer({server});wss.on('connection',s=>s.on('message',b=>{const m=JSON.parse(b);const result=m.method==='Browser.getBrowserCommandLine'?{arguments:args}:m.method==='Runtime.evaluate'?{result:{value:${JSON.stringify(
      ID,
    )}}}:{};s.send(JSON.stringify({id:m.id,result}));if(m.method==='Browser.close')game=false;}));server.listen(port,'127.0.0.1');`,
  )
  return file
}
test('native foreground lifecycle owns a fresh profile, verifies app identity, and closes lingering macOS-style host', () =>
  withWorkspace(async (root) => {
    fs.writeFileSync(path.join(root, 'project.config.json'), JSON.stringify({ appid: ID, compileType: 'game' }))
    const r = await cli(
      root,
      'runtime',
      'launch',
      '--devtools-launcher',
      'native',
      '--native-devtools',
      nativeAdapter(root),
      '--project',
      root,
      '--port',
      String(await freePort()),
      '--seconds',
      '1',
      '--startup-timeout',
      '3',
      '--yes',
      '--json',
    )
    assert.equal(r.code, 0, r.stderr)
    assert(r.data.cleanupConfirmed && r.data.nativePortReleased && r.data.profileRemoved)
    assert.equal(r.data.existingProfileReused, false)
    assert.doesNotMatch(r.stderr + r.stdout, /NEVER-PRINT-SECRET/)
    assert(!fs.existsSync(fs.readFileSync(path.join(root, 'profile-path'), 'utf8')))
  }))
test('native startup timeout still stops its owned process and deletes its fresh profile', () =>
  withWorkspace(async (root) => {
    fs.writeFileSync(
      path.join(root, 'project.config.json'),
      JSON.stringify({ appid: 'wx1111111111111111', compileType: 'game' }),
    )
    const r = await cli(
      root,
      'runtime',
      'launch',
      '--devtools-launcher',
      'native',
      '--native-devtools',
      nativeAdapter(root),
      '--project',
      root,
      '--port',
      String(await freePort()),
      '--seconds',
      '1',
      '--startup-timeout',
      '1',
      '--yes',
      '--json',
    )
    assert.equal(r.code, 1)
    assert(!fs.existsSync(fs.readFileSync(path.join(root, 'profile-path'), 'utf8')))
  }))
