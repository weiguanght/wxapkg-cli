// Explicit opt-in: actual downloaded game in an authorized official IDE instance.
// No fake CDP server, substitute project, cloud call or game business replay.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { getTargets, localEndpoint } from '../src/core/runtime/CdpClient'

const flag = (name: string) => {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}
assert(process.argv.includes('--yes'), 'Native game CDP test can read actual static game resources; --yes required')
const workspace = fs.realpathSync(flag('--workspace')),
  endpoint = flag('--endpoint'),
  target = flag('--target'),
  repo = path.resolve(__dirname, '..')
assert(path.basename(workspace).startsWith('game-realtest-'))
assert(target, 'An explicit real-game target is required')
localEndpoint(endpoint)
const context = JSON.parse(fs.readFileSync(path.join(workspace, 'context.json'), 'utf8')),
  connection = ['--endpoint', endpoint, '--target', target, '--protocol', 'cdp', '--timeout', '10', '--json'],
  rows: any[] = [],
  hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex'),
  evidence = path.join(workspace, 'native-cdp-results.json')
function persist() {
  fs.writeFileSync(
    evidence,
    JSON.stringify(
      {
        schemaVersion: 1,
        appid: context.appid,
        usesMockService: false,
        originalGameReadOnly: true,
        cloudAndBusinessReplay: false,
        transport: 'native-cdp',
        rows,
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  )
}
function command(args: string[], timeout = 45000): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repo, 'bin/index.js'), ...args], {
      cwd: repo,
      env: {
        ...process.env,
        WXAPKG_CLI_HOME: path.join(workspace, 'state'),
        WXAPKG_REMOTE_HOME: path.join(workspace, 'account'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })
    let stdout = '',
      stderr = '',
      stopped = false
    let force: ReturnType<typeof setTimeout>
    const stop = () => {
      stopped = true
      child.kill('SIGTERM')
      force ??= setTimeout(() => child.kill('SIGKILL'), 2000)
    }
    const timer = setTimeout(stop, timeout)
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(force)
      process.removeListener('SIGINT', stop)
      process.removeListener('SIGTERM', stop)
    }
    child.stdout.on('data', (bytes) => {
      stdout += bytes
      if (Buffer.byteLength(stdout) > 32 * 1024 * 1024) stop()
    })
    child.stderr.on('data', (bytes) => {
      if (stderr.length < 1024 * 1024) stderr += bytes
    })
    child.once('error', () => {
      cleanup()
      reject(new Error('Cannot execute CLI'))
    })
    child.once('close', (code) => {
      cleanup()
      let data: any
      try {
        data = JSON.parse(stdout)
      } catch {}
      resolve({ code: stopped ? -1 : code, data, stdoutSha256: hash(stdout), stderrSha256: hash(stderr) })
    })
  })
}
async function check(id: string, args: string[], verify: (data: any, raw: any) => any) {
  const raw = await command(args)
  const row: any = {
    id,
    state: 'passed',
    exitCode: raw.code,
    stdoutSha256: raw.stdoutSha256,
    stderrSha256: raw.stderrSha256,
  }
  try {
    row.metrics = verify(raw.data, raw) || {}
  } catch {
    row.state = 'failed'
    row.reason = 'command-or-real-assertion-failed'
  }
  rows.push(row)
  persist()
  process.stdout.write(JSON.stringify({ id, state: row.state, metrics: row.metrics }) + '\n')
  return raw.data
}
const okay = (data: any, raw: any) => {
  assert.equal(raw.code, 0)
  assert(data && data.ok !== false)
}
async function main() {
  const targets = await getTargets(endpoint),
    selected = targets.find((t) => t.id === target)
  assert(
    selected?.type === 'webview' && new URL(selected.url).pathname.endsWith('/gamePage.html'),
    'Select the actual game webview, not the IDE or nativeview',
  )
  // Generate with `resources <isolated-project> --dry-run --json`. These are
  // genuine game assets, not invented endpoints or business requests.
  const plan = JSON.parse(fs.readFileSync(path.join(workspace, 'resource-plan-private.json'), 'utf8'))
  const images = plan.files.filter((f: any) => {
    try {
      const url = new URL(f.url)
      return (
        f.kind === 'native' &&
        f.path.endsWith('.png') &&
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      )
    } catch {
      return false
    }
  })
  assert(images.length >= 2, 'Two real static image assets from the game resource plan are required')
  const imageRead = (url: string) =>
    `(async()=>{return await new Promise((resolve,reject)=>{const image=document.createElement('img');image.crossOrigin='anonymous';const timer=setTimeout(()=>{image.onload=image.onerror=null;image.removeAttribute('src');reject(Error('Static image timeout'))},10000);image.onload=()=>{clearTimeout(timer);const value={loaded:true,width:image.naturalWidth,height:image.naturalHeight};image.onload=image.onerror=null;image.removeAttribute('src');resolve(value)};image.onerror=()=>{clearTimeout(timer);image.onload=image.onerror=null;image.removeAttribute('src');reject(Error('Static image unavailable'))};image.src=${JSON.stringify(
      url,
    )}})})()`
  await check(
    'native-game-identity-evaluation',
    [
      'cdp',
      'eval',
      '--expression',
      '(()=>{const w=globalThis.wx||globalThis.GameGlobal?.wx;return {value:6*7,hasWx:!!w,appId:w?.getAccountInfoSync?.()?.miniProgram?.appId||null}})()',
      '--yes',
      ...connection,
    ],
    (d, r) => {
      okay(d, r)
      assert.equal(d.value.value, 42)
      assert(d.value.hasWx)
      assert.equal(d.value.appId, context.appid)
      return { actualGameAppidMatched: true, value: 42 }
    },
  )
  await check('native-game-domains', ['cdp', 'protocols', ...connection], (d, r) => {
    okay(d, r)
    const names = d.protocols.domains.map((x: any) => x.name)
    for (const name of ['Runtime', 'Debugger', 'Network', 'Log']) assert(names.includes(name))
    return { domains: names.length, requiredDomainsPresent: true }
  })
  await check('native-game-contexts', ['cdp', 'contexts', ...connection], (d, r) => {
    okay(d, r)
    assert(d.contexts.length > 0 && d.cleanupConfirmed)
    return { contexts: d.contexts.length, cleanupConfirmed: true }
  })
  const scripts = await check(
    'native-game-scripts',
    ['cdp', 'scripts', '--seconds', '1', '--limit', '1000', ...connection],
    (d, r) => {
      okay(d, r)
      assert(d.cleanupConfirmed && d.events.some((e: any) => e.method === 'Debugger.scriptParsed' && e.params.scriptId))
      return { scripts: d.events.length, dropped: d.droppedCount, cleanupConfirmed: true }
    },
  )
  const source = scripts?.events?.find(
    (e: any) => e.params?.url && /(?:__plugin__|index\.[a-f\d]+\.js|game\.js)/i.test(e.params.url),
  )
  if (source) {
    const output = path.join(workspace, 'private-real-game-source.js')
    await check(
      'native-game-source',
      ['cdp', 'source', '--script-id', source.params.scriptId, '-o', output, ...connection],
      (d, r) => {
        okay(d, r)
        const bytes = fs.readFileSync(output)
        assert(bytes.length > 0 && bytes.length === d.bytes)
        assert.equal(fs.statSync(output).mode & 0o777, 0o600)
        return { actualLoadedGameScript: true, bytes: bytes.length, sha256: hash(bytes), privatePermissions: true }
      },
    )
    await check(
      'native-game-source-refuses-overwrite',
      ['cdp', 'source', '--script-id', source.params.scriptId, '-o', output, ...connection],
      (_d, r) => {
        assert.notEqual(r.code, 0)
        return { expectedRejection: true }
      },
    )
    await check(
      'native-game-conditional-breakpoint',
      [
        'cdp',
        'breakpoint',
        '--url',
        source.params.url,
        '--line',
        String(source.params.startLine || 0),
        '--condition',
        'false',
        '--seconds',
        '1',
        '--yes',
        ...connection,
      ],
      (d, r) => {
        okay(d, r)
        assert(d.cleanupConfirmed && d.resolvedLocationCount > 0)
        return {
          resolvedLocations: d.resolvedLocationCount,
          conditionFalse: true,
          noPauseOrStepClaimed: true,
          cleanupConfirmed: true,
        }
      },
    )
  } else {
    rows.push({
      id: 'native-game-source-breakpoint',
      state: 'blocked',
      reason: 'No actual loaded game script metadata available; no synthetic script substituted',
    })
    persist()
  }
  const consoleTask = check(
    'native-game-console-errors',
    ['cdp', 'console', '--seconds', '8', '--limit', '500', ...connection],
    (d, r) => {
      okay(d, r)
      assert(d.cleanupConfirmed && d.events.length > 0)
      const errorEvents = d.events.filter(
        (e: any) => e.method === 'Runtime.exceptionThrown' || e.level === 'error' || e.type === 'error',
      )
      return {
        events: d.eventCount,
        errorEvents: errorEvents.length,
        eventMethods: [...new Set(d.events.map((e: any) => e.method))],
        logDomainSupported: d.logDomainSupported,
        cleanupConfirmed: true,
        objectPropertiesCollected: d.objectPropertiesCollected,
      }
    },
  )
  const networkTask = check(
    'native-game-network',
    ['network', 'capture', '--seconds', '8', '--limit', '500', ...connection],
    (d, r) => {
      okay(d, r)
      assert(d.cleanupConfirmed && d.records.some((p: any) => p.url === images[0].url && p.status === 200))
      return {
        requests: d.records.length,
        finished: d.records.filter((p: any) => p.state === 'finished').length,
        failures: d.records.filter((p: any) => p.state === 'failed' || p.status >= 400).length,
        headersCollected: d.headersCollected,
        cleanupConfirmed: true,
        scope: 'actual-webview-browser-traffic-not-all-backend-wx-requests',
      }
    },
  )
  await new Promise((r) => setTimeout(r, 1800))
  await check(
    'native-game-static-image-for-observation',
    ['cdp', 'eval', '--expression', imageRead(images[0].url), '--yes', ...connection],
    (d, r) => {
      okay(d, r)
      assert(d.value.loaded && d.value.width > 0 && d.value.height > 0)
      return { actualGameStaticImageLoaded: true, noBusinessReplay: true, noReload: true }
    },
  )
  await Promise.all([consoleTask, networkTask])
  const pattern = images[1].url
  const interceptTask = check(
    'native-game-fetch-pass-through',
    ['network', 'intercept', '--url-pattern', pattern, '--seconds', '5', '--yes', ...connection],
    (d, r) => {
      okay(d, r)
      assert(d.cleanupConfirmed && d.records.length > 0 && d.failedCount === 0)
      assert(d.records.every((x: any) => x.action === 'continued' && x.url === pattern))
      return {
        interceptedRequests: d.records.length,
        allContinued: true,
        onlyActualStaticGameImageMatched: true,
        cleanupConfirmed: true,
      }
    },
  )
  await new Promise((r) => setTimeout(r, 1500))
  await check(
    'native-game-static-image-for-interception',
    ['cdp', 'eval', '--expression', imageRead(images[1].url), '--yes', ...connection],
    (d, r) => {
      okay(d, r)
      assert(d.value.loaded && d.value.width > 0 && d.value.height > 0)
      return { actualGameStaticImageLoaded: true, noBusinessReplay: true, noReload: true }
    },
  )
  await interceptTask
  persist()
  process.stdout.write(
    JSON.stringify({ counts: rows.reduce((all, r) => ({ ...all, [r.state]: (all[r.state] || 0) + 1 }), {}) }) + '\n',
  )
  if (rows.some((r) => r.state === 'failed')) process.exitCode = 1
}
main().catch(() => {
  rows.push({
    id: 'native-phase-interrupted',
    state: 'failed',
    reason: 'Input, transport or real-game validation failed; raw details omitted',
  })
  persist()
  process.stderr.write('Native real-game phase failed; inspect private evidence.\n')
  process.exitCode = 1
})
