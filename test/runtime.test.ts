import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { CdpClient, CdpTargetError, evaluate, localEndpoint } from '../src/core/runtime/CdpClient'
import { installObserver, collectObserver, removeObserver } from '../src/core/runtime/Hooks'
import { zipStore } from '../src/core/diagnostics/Diagnostics'
import { makePackage, withWorkspace } from './fixtures'
import { waitForFreePort } from '../src/core/runtime/DevTools'
import { captureConsole, consoleSummary } from '../src/core/runtime/Console'
import { redact } from '../src/utils/redact'

const entry = resolve('bin/index.js'),
  appid = 'wx0123456789abcdef'
async function cli(root: string, ...args: string[]) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: root,
    env: {
      ...process.env,
      DEV: 'false',
      HOME: root,
      WXAPKG_CLI_HOME: join(root, 'state'),
      WXAPKG_REMOTE_HOME: join(root, 'remote'),
      WXAPKG_DUMP_BIN: join(root, 'provider.cjs'),
      WXAPKG_SEARCH_BIN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '',
    stderr = ''
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const status = await new Promise<number>((resolve, reject) => {
    child.once('close', (code) => resolve(code ?? 1))
    child.once('error', reject)
  }).finally(() => clearTimeout(timer))
  return { status, stdout, stderr }
}
async function json(root: string, ...args: string[]) {
  const r = await cli(root, ...args, '--json')
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}

async function fixture(failApp = false, closeOnRequest = false) {
  const calls: any[] = [],
    failMethods = new Set<string>()
  const wx: any = {
    request(options: any) {
      setTimeout(() => options.success?.({ data: { ok: true, token: 'NEVER-PRINT-SECRET' } }), 5)
      return { abort() {} }
    },
    navigateTo(options: any) {
      setTimeout(() => options.success?.({ errMsg: 'ok' }), 1)
    },
    cloud: {
      callFunction(options: any) {
        return Promise.resolve({ result: { ok: true, token: 'NEVER-PRINT-SECRET' } })
      },
    },
  }
  const original = wx.request,
    context = vm.createContext({
      wx,
      setTimeout,
      clearTimeout,
      console: { log() {} },
      getCurrentPages: () => [{ route: 'pages/index/index' }],
    })
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify([
          {
            id: 'test',
            title: 'Test runtime',
            type: 'page',
            url: 'https://example.com/?token=private',
            webSocketDebuggerUrl: `ws://127.0.0.1:${(server.address() as any).port}/test`,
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
      const message = JSON.parse(bytes.toString()),
        devtools = typeof message.id === 'string'
      calls.push(message)
      const event = (method: string, params: any) => {
        if (socket.readyState !== WebSocket.OPEN) return
        const [domain, name] = method.split('.')
        socket.send(
          JSON.stringify(
            devtools ? { method: 'App.CDPEvent', params: { domain, event: name, params } } : { method, params },
          ),
        )
      }
      const run = async (method: string, params: any): Promise<any> => {
        if (failMethods.has(method)) throw new Error('Injected fixture command failure')
        if (method === 'App.CDPCommand') return run(params.domain + '.' + params.method, params.params)
        if (method === 'Tool.invokeGameMethod' && params.method === 'evaluate')
          return {
            status: 0,
            value: await new vm.Script(`(${params.data.functionDeclaration})()`).runInContext(context),
          }
        if (method === 'App.callFunction' && failApp) throw new Error('simulator unavailable')
        if (method === 'App.callFunction')
          return {
            result: await new vm.Script(
              `(${params.functionDeclaration})(${(params.args || []).map((v: any) => JSON.stringify(v)).join(',')})`,
            ).runInContext(context),
          }
        if (method === 'Runtime.evaluate') {
          const value = await new vm.Script(params.expression).runInContext(context)
          if (params.expression.includes('state.restore'))
            setTimeout(
              () =>
                wx.request({
                  url: 'https://example.com/?token=private',
                  header: { Authorization: 'NEVER-PRINT-SECRET' },
                  success() {},
                }),
              20,
            )
          return { result: { value } }
        }
        if (method === 'Tool.getInfo') return { SDKVersion: '3.6.6', ticket: 'NEVER-PRINT-SECRET' }
        if (method === 'Runtime.enable') {
          event('Runtime.executionContextCreated', {
            context: {
              id: 1,
              name: 'game',
              origin: 'https://example.com/?token=private',
              auxData: { isDefault: true },
            },
          })
          setTimeout(() => {
            event('Runtime.consoleAPICalled', {
              type: 'error',
              executionContextId: 1,
              args: [
                { type: 'string', value: 'resource 404' },
                { type: 'object', preview: { properties: [{ name: 'secret_key', value: 'NEVER-PRINT-SECRET' }] } },
              ],
            })
            event('Runtime.exceptionThrown', {
              exceptionDetails: {
                executionContextId: 1,
                text: 'Uncaught',
                exception: {
                  type: 'object',
                  subtype: 'error',
                  description: 'TypeError: spriteFrame is null; secret_key="NEVER-PRINT-SECRET"',
                },
              },
            })
          }, 10)
        }
        if (method === 'Log.enable')
          event('Log.entryAdded', {
            entry: { level: 'error', text: 'resource 404', url: 'https://example.com/?token=private' },
          })
        if (method === 'Tool.close' && closeOnRequest)
          setTimeout(() => {
            for (const client of wss.clients) client.terminate()
            server.close()
          }, 50)
        if (method === 'App.getCurrentPage') return { path: 'pages/index/index', pageId: 'page' }
        if (method === 'App.getPageStack') return { pageStack: [{ path: 'pages/index/index' }] }
        if (method === 'Network.enable')
          setTimeout(() => {
            event('Network.requestWillBeSent', {
              requestId: 'req',
              request: {
                method: 'POST',
                url: 'https://example.com/?token=private',
                headers: { Authorization: 'NEVER-PRINT-SECRET' },
                postData: JSON.stringify({ token: 'NEVER-PRINT-SECRET', ok: true }),
              },
            })
            event('Network.responseReceived', {
              requestId: 'req',
              response: { status: 200, mimeType: 'application/json', headers: { 'Set-Cookie': 'NEVER-PRINT-SECRET' } },
            })
            event('Network.loadingFinished', { requestId: 'req' })
            event('Network.webSocketFrameReceived', {
              requestId: 'ws',
              response: { opcode: 1, payloadData: JSON.stringify({ token: 'NEVER-PRINT-SECRET' }) },
            })
          }, 20)
        if (method === 'Network.getResponseBody')
          return { body: JSON.stringify({ ok: true, token: 'NEVER-PRINT-SECRET' }), base64Encoded: false }
        if (method === 'Fetch.enable')
          setTimeout(
            () =>
              event('Fetch.requestPaused', {
                requestId: 'paused',
                request: { method: 'GET', url: 'https://example.com' },
              }),
            20,
          )
        if (method === 'Debugger.enable')
          setTimeout(
            () =>
              event('Debugger.scriptParsed', { scriptId: 'script', url: 'https://example.com/code.js?token=private' }),
            10,
          )
        if (method === 'Debugger.getScriptSource') return { scriptSource: 'globalThis.fixture = 1;' }
        if (method === 'Debugger.setBreakpointByUrl')
          return { breakpointId: 'temporary-point', locations: [{ scriptId: 'script', lineNumber: 0 }] }
        return {}
      }
      try {
        socket.send(JSON.stringify({ id: message.id, result: await run(message.method, message.params || {}) }))
      } catch {
        socket.send(JSON.stringify({ id: message.id, error: { message: 'timeout NEVER-PRINT-SECRET' } }))
      }
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${(server.address() as any).port}`
  return {
    calls,
    failMethods,
    wx,
    original,
    context,
    endpoint,
    socket: endpoint.replace('http:', 'ws:') + '/test',
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

test('CDP transport rejects remote/auth endpoints and correlates independent calls on a real V8 inspector', async () => {
  for (const value of ['http://example.com', 'ws://127.0.0.1:9222/?token=secret', 'http://user:pass@127.0.0.1'])
    assert.throws(() => localEndpoint(value))
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', 'setInterval(()=>{},1000)'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let client: CdpClient | undefined
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Inspector did not start')), 5000)
      child.stderr.on('data', (chunk) => {
        const match = String(chunk).match(/ws:\/\/127\.0\.0\.1:\d+\/[a-f\d-]+/)
        if (match) {
          clearTimeout(timer)
          resolve(match[0])
        }
      })
    })
    client = await CdpClient.connect(endpoint)
    assert.deepEqual(await Promise.all([evaluate(client, '21*2'), evaluate(client, '1+2')]), [42, 3])
    const console = await captureConsole(client, { seconds: 0.05, limit: 10 })
    assert.equal(console.logDomainSupported, false)
    assert.equal(console.cleanupConfirmed, true)
    await assert.rejects(client.call('Page.getFrameTree'), /unsafe/)
  } finally {
    client?.close()
    child.kill()
    await new Promise<void>((resolve) => child.once('close', () => resolve()))
  }
})

test('CLI supports CDP target discovery/evaluation/source and the distinct DevTools UUID protocol', () =>
  withWorkspace(async (root) => {
    const f = await fixture()
    try {
      const target = await json(root, 'cdp', 'targets', '--endpoint', f.endpoint)
      assert.equal(target.targets[0].id, 'test')
      assert.equal(target.targets[0].socket, undefined)
      assert.equal(
        (await json(root, 'cdp', 'eval', '--endpoint', f.endpoint, '--expression', '6*7', '--yes')).value,
        42,
      )
      assert.equal(
        (
          await json(
            root,
            'cdp',
            'eval',
            '--endpoint',
            f.socket,
            '--protocol',
            'devtools',
            '--expression',
            '6*7',
            '--yes',
          )
        ).value,
        42,
      )
      const info = await json(root, 'runtime', 'status', '--endpoint', f.socket, '--protocol', 'devtools')
      assert.equal(info.info.SDKVersion, '3.6.6')
      assert.doesNotMatch(JSON.stringify(info), /NEVER-PRINT-SECRET|ticket/)
      const game = await json(
        root,
        'cdp',
        'eval',
        '--endpoint',
        f.socket,
        '--protocol',
        'devtools-game',
        '--expression',
        'Promise.resolve(42)',
        '--yes',
      )
      assert.equal(game.value, 42)
      assert.ok(f.calls.some((c) => c.method === 'Tool.invokeGameMethod' && c.params.method === 'evaluate'))
      assert.ok(
        f.calls
          .filter((call) => call.method === 'App.callFunction')
          .every((call) => call.params.functionDeclaration.startsWith('function(){return (')),
      )
      const out = join(root, 'source.js')
      assert.equal(
        (await json(root, 'cdp', 'source', '--endpoint', f.endpoint, '--script-id', 'script', '--output', out))
          .cleanupConfirmed,
        true,
      )
      assert.equal(readFileSync(out, 'utf8'), 'globalThis.fixture = 1;')
      const rejected = await cli(root, 'cdp', 'eval', '--endpoint', f.endpoint, '--expression', '1')
      assert.equal(rejected.status, 1)
      assert.match(rejected.stderr, /--yes/)
    } finally {
      await f.close()
    }
  }))

test('API observers preserve callbacks/promises, redact arguments/results, and restore originals', async () => {
  const f = await fixture()
  try {
    vm.runInContext(installObserver('wxapi', 'test'), f.context)
    assert.notEqual(f.wx.request, f.original)
    let success = false
    f.wx.request({
      url: 'https://example.com/?token=private',
      header: { Authorization: 'NEVER-PRINT-SECRET' },
      success() {
        success = true
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const data = vm.runInContext(collectObserver('test'), f.context)
    assert.equal(success, true)
    assert.equal(data.records[0].state, 'success')
    assert.doesNotMatch(JSON.stringify(data), /NEVER-PRINT-SECRET|token=private/)
    assert.equal(vm.runInContext(removeObserver('test'), f.context), true)
    assert.equal(f.wx.request, f.original)
    vm.runInContext(installObserver('cloud', 'cloud'), f.context)
    await f.wx.cloud.callFunction({ name: 'test', data: { token: 'NEVER-PRINT-SECRET' } })
    assert.equal(vm.runInContext(collectObserver('cloud'), f.context).records[0].state, 'success')
    vm.runInContext(removeObserver('cloud'), f.context)
  } finally {
    await f.close()
  }
})

test('native console includes exceptions/resource errors, omits object previews and restores enabled domains', () =>
  withWorkspace(async (root) => {
    const f = await fixture()
    try {
      const report = await json(root, 'cdp', 'console', '--endpoint', f.endpoint, '--seconds', '1')
      assert.equal(report.cleanupConfirmed, true)
      assert.equal(report.logDomainSupported, true)
      assert.deepEqual(
        new Set(report.events.map((e: any) => e.method)),
        new Set(['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded']),
      )
      assert.doesNotMatch(JSON.stringify(report), /NEVER-PRINT-SECRET|token=private/)
      assert(f.calls.some((c) => c.method === 'Runtime.disable'))
      assert(f.calls.some((c) => c.method === 'Log.disable'))
      const contexts = await json(root, 'cdp', 'contexts', '--endpoint', f.endpoint)
      assert.equal(contexts.contexts[0].id, 1)
      assert.equal(contexts.cleanupConfirmed, true)
      const loaded = await json(root, 'cdp', 'scripts', '--endpoint', f.endpoint, '--seconds', '1')
      assert.equal(loaded.cleanupConfirmed, true)
      assert(loaded.events.some((e: any) => e.method === 'Debugger.scriptParsed'))
      const point = await json(
        root,
        'cdp',
        'breakpoint',
        '--endpoint',
        f.endpoint,
        '--url',
        'https://example.com/code.js',
        '--condition',
        'false',
        '--seconds',
        '1',
        '--yes',
      )
      assert.equal(point.cleanupConfirmed, true)
      assert.equal(point.resolvedLocationCount, 1)
      assert(f.calls.some((c) => c.method === 'Debugger.setBreakpointByUrl' && c.params.condition === 'false'))
      assert(f.calls.some((c) => c.method === 'Debugger.removeBreakpoint'))
      assert(f.calls.some((c) => c.method === 'Debugger.disable'))
    } finally {
      await f.close()
    }
  }))

test('console string labels and serialized credential fields are redacted without reading RemoteObjects', () => {
  const row = consoleSummary({
    method: 'Runtime.consoleAPICalled',
    params: {
      args: [
        { type: 'string', value: 'secret_key' },
        { type: 'string', value: 'NEVER-PRINT-SECRET' },
        {
          type: 'object',
          objectId: 'private-object',
          preview: { properties: [{ name: 'token', value: 'NEVER-PRINT-SECRET' }] },
        },
      ],
    },
  })
  assert.doesNotMatch(JSON.stringify(row), /NEVER-PRINT-SECRET|private-object/)
  assert.doesNotMatch(
    redact('{"secret_key":"NEVER-PRINT-SECRET","access_token":"NEVER-PRINT-SECRET"}'),
    /NEVER-PRINT-SECRET/,
  )
  assert.doesNotMatch(
    JSON.stringify(
      redact({
        preview: { properties: [{ name: 'token', value: 'NEVER-PRINT-SECRET' }] },
        sourceMapURL: 'data:application/json;base64,NEVER-PRINT-SECRET',
      }),
    ),
    /NEVER-PRINT-SECRET/,
  )
  assert.equal(redact({ headersCollected: false }).headersCollected, false)
  assert.equal(redact({ headersCollected: 'NEVER-PRINT-SECRET' }).headersCollected, '[REDACTED]')
})

test('breakpoint cleanup still disables Debugger after target rejection and invalid conditions do not enable it', () =>
  withWorkspace(async (root) => {
    const f = await fixture()
    const args = [
      'cdp',
      'breakpoint',
      '--endpoint',
      f.endpoint,
      '--url',
      'https://example.com/code.js',
      '--seconds',
      '1',
      '--yes',
      '--json',
    ]
    try {
      assert.equal((await cli(root, ...args, '--condition', 'x'.repeat(4097))).status, 1)
      assert.equal(f.calls.length, 0)
      f.failMethods.add('Debugger.setBreakpointByUrl')
      assert.equal((await cli(root, ...args)).status, 1)
      assert(f.calls.some((c) => c.method === 'Debugger.disable'))
      f.failMethods.clear()
      f.calls.length = 0
      f.failMethods.add('Debugger.removeBreakpoint')
      const report = await cli(root, ...args)
      assert.equal(report.status, 1)
      assert.equal(JSON.parse(report.stdout).cleanupConfirmed, false)
      assert(f.calls.some((c) => c.method === 'Debugger.disable'))
      assert.doesNotMatch(report.stdout + report.stderr, /NEVER-PRINT-SECRET/)
    } finally {
      await f.close()
    }
  }))

test('DevTools status distinguishes an open automation socket from a ready app without leaking errors', () =>
  withWorkspace(async (root) => {
    const f = await fixture(true)
    try {
      const r = await cli(root, 'runtime', 'status', '--endpoint', f.socket, '--protocol', 'devtools', '--json')
      assert.equal(r.status, 1)
      const result = JSON.parse(r.stdout)
      assert.equal(result.automationConnected, true)
      assert.equal(result.ready, false)
      assert.equal(result.reason, 'timeout')
      assert.doesNotMatch(r.stdout + r.stderr, /NEVER-PRINT-SECRET|ticket/)
      assert.equal(new CdpTargetError({ message: 'unimplemented private' }).category, 'unsupported')
      assert.equal(new CdpTargetError({ message: 'agent mini program is not open' }).category, 'not-ready')
      assert.doesNotMatch(new CdpTargetError({ message: 'private credential value' }).message, /credential value/)
    } finally {
      await f.close()
    }
  }))

test('DevTools launch cleans up the explicitly selected project after a partially failed official command', () =>
  withWorkspace(async (root) => {
    const f = await fixture(),
      config = JSON.stringify({ appid: 'touristappid', compileType: 'miniprogram' }),
      adapter = join(root, 'devtools.cjs'),
      operations = join(root, 'operations.jsonl')
    writeFileSync(join(root, 'project.config.json'), config)
    writeFileSync(
      adapter,
      `const fs=require('fs');const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(
        operations,
      )},JSON.stringify(args)+'\\n');console.error('NEVER-PRINT-SECRET');process.exit(args[0]==='auto'?1:0);`,
    )
    try {
      const common = ['--project', root, '--devtools', adapter, '--timeout', '1', '--yes', '--json']
      // An occupied port must be rejected before calling auto or close.
      const occupied = await cli(root, 'runtime', 'launch', '--port', new URL(f.socket).port, ...common)
      assert.equal(occupied.status, 1)
      assert.equal(existsSync(operations), false)
      const reservation = http.createServer()
      await new Promise<void>((done) => reservation.listen(0, '127.0.0.1', done))
      const freePort = String((reservation.address() as any).port)
      await new Promise<void>((done) => reservation.close(() => done()))
      const failed = await cli(root, 'runtime', 'launch', '--port', freePort, ...common)
      assert.equal(failed.status, 1)
      const calls = readFileSync(operations, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      assert.deepEqual(
        calls.map((call) => call[0]),
        ['auto', 'close'],
      )
      assert.deepEqual(calls[1], ['close', '--project', root])
      const closed = await cli(root, 'runtime', 'close', ...common)
      assert.equal(closed.status, 1)
      assert.match(closed.stderr, /Verified close requires/)
      assert.ok(calls.every((call) => call.includes(root)))
      assert.equal(readFileSync(join(root, 'project.config.json'), 'utf8'), config)
      assert.doesNotMatch(failed.stdout + failed.stderr, /NEVER-PRINT-SECRET/)
    } finally {
      await f.close()
    }
  }))

test('verified DevTools close requires acknowledgement and actual port release', () =>
  withWorkspace(async (root) => {
    writeFileSync(join(root, 'project.config.json'), JSON.stringify({ appid, compileType: 'game' }))
    const common = ['--project', root, '--protocol', 'devtools-game', '--timeout', '1', '--yes', '--json']
    for (const closePort of [false, true]) {
      const f = await fixture(false, closePort)
      try {
        if (!closePort)
          await assert.rejects(waitForFreePort(Number(new URL(f.socket).port), 100), /cleanup unconfirmed/)
        const r = await cli(root, 'runtime', 'close', '--endpoint', f.socket, ...common)
        assert.equal(r.status, closePort ? 0 : 1)
        assert(f.calls.some((call) => call.method === 'Tool.close'))
        if (closePort) assert.equal(JSON.parse(r.stdout).automationPortReleased, true)
        else assert.match(r.stderr, /cleanup unconfirmed/)
      } finally {
        await f.close()
      }
    }
  }))

test('network capture redacts JSON bodies/WebSockets, omits headers, and disables observation at completion', () =>
  withWorkspace(async (root) => {
    const f = await fixture()
    try {
      const r = await json(
        root,
        'network',
        'capture',
        '--endpoint',
        f.endpoint,
        '--seconds',
        '1',
        '--bodies',
        '--yes',
        '--output',
        join(root, 'capture.json'),
      )
      assert.equal(r.records[0].status, 200)
      assert.equal(r.records[0].responseBody.value.ok, true)
      assert.equal(r.webSocketFrames.length, 1)
      assert.equal(r.cleanupConfirmed, true)
      assert.doesNotMatch(
        JSON.stringify(r) + readFileSync(join(root, 'capture.json'), 'utf8'),
        /NEVER-PRINT-SECRET|token=private|Authorization|Set-Cookie/,
      )
      const d = await json(
        root,
        'network',
        'capture',
        '--endpoint',
        f.socket,
        '--protocol',
        'devtools',
        '--seconds',
        '1',
      )
      assert.equal(d.records[0].status, 200)
      assert.ok(
        f.calls.some(
          (c) => c.method === 'App.CDPCommand' && c.params.domain === 'Network' && c.params.method === 'enable',
        ),
      )
      const intercepted = await json(root, 'network', 'intercept', '--endpoint', f.endpoint, '--seconds', '1', '--yes')
      assert.equal(intercepted.records[0].action, 'continued')
      assert.ok(f.calls.some((c) => c.method === 'Fetch.continueRequest'))
      assert.ok(f.calls.some((c) => c.method === 'Fetch.disable'))
    } finally {
      await f.close()
    }
  }))

test('temporary breakpoints and wx API capture clean up; replay does not accept redacted parameters', () =>
  withWorkspace(async (root) => {
    const f = await fixture()
    try {
      const p = await json(
        root,
        'cdp',
        'breakpoint',
        '--endpoint',
        f.endpoint,
        '--url',
        'https://example.com/code.js',
        '--seconds',
        '1',
        '--yes',
      )
      assert.equal(p.temporary, true)
      assert.ok(f.calls.some((c) => c.method === 'Debugger.removeBreakpoint'))
      const observed = await json(root, 'capture', 'wxapi', '--endpoint', f.endpoint, '--seconds', '1', '--yes')
      assert.equal(observed.cleanupConfirmed, true)
      assert.ok(observed.records.length)
      assert.equal(f.wx.request, f.original)
      const file = join(root, 'params.json')
      writeFileSync(file, JSON.stringify({ token: '[REDACTED]' }))
      assert.equal(
        (
          await cli(
            root,
            'capture',
            'replay',
            '--method',
            'request',
            '--params-file',
            file,
            '--endpoint',
            f.endpoint,
            '--yes',
          )
        ).status,
        1,
      )
    } finally {
      await f.close()
    }
  }))

test('userscript CRUD/run and static/runtime routes remain CLI-only and require explicit mutation consent', () =>
  withWorkspace(async (root) => {
    const file = join(root, 'script.js')
    writeFileSync(file, 'return 42;')
    await json(root, 'userscript', 'add', 'demo', '--file', file)
    assert.equal((await json(root, 'userscript', 'list')).scripts[0].enabled, true)
    const f = await fixture()
    try {
      assert.equal((await json(root, 'userscript', 'run', 'demo', '--endpoint', f.endpoint, '--yes')).value, 42)
      await json(root, 'userscript', 'disable', 'demo')
      assert.equal((await cli(root, 'userscript', 'run', 'demo', '--endpoint', f.endpoint, '--yes')).status, 1)
      assert.equal((await cli(root, 'userscript', 'remove', 'demo')).status, 1)
      await json(root, 'userscript', 'remove', 'demo', '--yes')
      writeFileSync(
        join(root, 'app.json'),
        JSON.stringify({ pages: ['pages/index/index'], subPackages: [{ root: 'sub', pages: ['page/index'] }] }),
      )
      assert.deepEqual((await json(root, 'route', 'list', root)).routes, ['pages/index/index', 'sub/page/index'])
      assert.equal(
        (await json(root, 'route', 'navigate', '--url', 'pages/index/index', '--endpoint', f.endpoint, '--yes')).method,
        'navigateTo',
      )
      assert.equal((await json(root, 'route', 'list', '--endpoint', f.endpoint)).pages[0].route, 'pages/index/index')
      writeFileSync(join(root, 'app.json'), JSON.stringify({ pages: ['../unsafe'] }))
      assert.equal((await cli(root, 'route', 'list', root)).status, 1)
    } finally {
      await f.close()
    }
  }))

function provider(root: string) {
  const archive = makePackage([
    { name: '/game.js', data: Buffer.from('module.exports={}') },
    { name: '/app-config.json', data: Buffer.from('{}') },
  ])
  writeFileSync(
    join(root, 'provider.cjs'),
    `const fs=require('fs'),p=require('path'),a=process.argv.slice(2);fs.appendFileSync(p.join(__dirname,'calls'),JSON.stringify(a)+'\\n');
 if(a.includes('--help')){console.log('  accounts manage\\n  catalog-search search\\n  wechat-search search');return;}
 if(a.includes('account-status')){console.log(JSON.stringify({ok:true,data:{account:{state:'online',openid:'NEVER-PRINT-SECRET',session:{key:'NEVER-PRINT-SECRET'}}}}));return;}
 const id=a[a.indexOf('--appid')+1],out=a[a.indexOf('--out')+1],file=p.join(out,'main.wxapkg');fs.mkdirSync(out,{recursive:true});const reused=a.includes('--resume')&&fs.existsSync(file);
 if(!reused)fs.writeFileSync(file,Buffer.from('${archive.toString('base64')}','base64'));
 console.log(JSON.stringify({ok:true,data:{appid:id,inventory_complete:true,packages:[{appid:id,module:'',package_type:4,version:1,saved_path:file,reused}],other_packages:[]}}));`,
  )
}
test('download resume requires matching checkpoints/locks and independently validates reused bytes; batch emits one summary', () =>
  withWorkspace(async (root) => {
    provider(root)
    const out = join(root, 'download')
    assert.equal((await json(root, 'download', appid, '-o', out)).complete, true)
    assert.equal((await cli(root, 'download', appid, '-o', out)).status, 1)
    assert.equal((await json(root, 'download', appid, '-o', out, '--resume')).reusedCount, 1)
    assert.equal((await cli(root, 'download', appid, '-o', out, '--resume', '--version', '2')).status, 1)
    writeFileSync(join(out, '.wxapkg-download.lock'), JSON.stringify({ pid: process.pid, nonce: 'held' }))
    assert.equal((await cli(root, 'download', appid, '-o', out, '--resume')).status, 1)
    assert.equal(existsSync(join(out, '.wxapkg-download.lock')), true)
    const batch = await json(
      root,
      'download-batch',
      appid,
      'wx1111111111111111',
      '-o',
      join(root, 'batch'),
      '--delay',
      '1',
    )
    assert.equal(batch.processedCount, 2)
    assert.equal(batch.ok, true)
    const corrupt = join(root, 'corrupt')
    await json(root, 'download', appid, '-o', corrupt)
    writeFileSync(join(corrupt, 'main.wxapkg'), 'corrupt')
    assert.equal((await cli(root, 'download', appid, '-o', corrupt, '--resume')).status, 1)
  }))

function zipEntries(bytes: Buffer) {
  const files = new Map<string, Buffer>()
  let offset = 0
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18),
      n = bytes.readUInt16LE(offset + 26),
      extra = bytes.readUInt16LE(offset + 28)
    const name = bytes.subarray(offset + 30, offset + 30 + n).toString(),
      start = offset + 30 + n + extra
    files.set(name, bytes.subarray(start, start + size))
    offset = start + size
  }
  return files
}
test('diagnostics emits a valid exclusive ZIP with verifiable hashes and no raw credentials or workspace paths', () =>
  withWorkspace(async (root) => {
    provider(root)
    const out = join(root, 'diagnostics.zip'),
      r = await json(root, 'diagnostics', '-o', out, '--account')
    const files = zipEntries(readFileSync(out))
    assert.equal(files.size, r.fileCount)
    const manifest = JSON.parse(files.get('manifest.json').toString())
    for (const item of manifest.files)
      assert.equal(createHash('sha256').update(files.get(item.name)).digest('hex'), item.sha256)
    assert.doesNotMatch(
      Buffer.concat([...files.values()]).toString(),
      new RegExp('NEVER-PRINT-SECRET|' + root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    )
    assert.equal((await cli(root, 'diagnostics', '-o', out)).status, 1)
    writeFileSync(join(root, 'account.json'), JSON.stringify({ session: { key: 'NEVER-PRINT-SECRET' } }))
    assert.equal(
      (await cli(root, 'diagnostics', '-o', join(root, 'bad.zip'), '--report', join(root, 'account.json'))).status,
      1,
    )
    assert.throws(() => zipStore([{ name: '../unsafe', data: Buffer.alloc(0) }]))
  }))
