// Opt-in, real downloaded game only. No mock service or business/cloud replay.
// Prepare/verify independent inputs with test/realgame.ts; excluded from npm test.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readWxapkg } from '../src/utils/wxapkgArchive'
import { getTargets, localEndpoint } from '../src/core/runtime/CdpClient'

const flag = (name: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
assert(process.argv.includes('--yes'), 'Explicit real-data opt-in is required')
const workspace = fs.realpathSync(flag('--workspace')),
  phase = flag('--phase'),
  repo = path.resolve(__dirname, '..'),
  context = JSON.parse(fs.readFileSync(path.join(workspace, 'context.json'), 'utf8')),
  rows: any[] = []
assert(path.basename(workspace).startsWith('game-realtest-'))
assert(['progress', 'native'].includes(phase))
function record(id: string, state: string, metrics: any) {
  const row = { id, state, metrics }
  rows.push(row)
  fs.writeFileSync(
    path.join(workspace, `lifecycle-${phase}-results.json`),
    JSON.stringify(
      {
        schemaVersion: 1,
        appid: context.appid,
        phase,
        usesMockService: false,
        cloudAndBusinessReplay: false,
        checkedAt: new Date().toISOString(),
        rows,
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  )
  process.stdout.write(JSON.stringify(row) + '\n')
}
function cli(args: string[], timeout = 60000): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(repo, 'bin/index.js'), ...args], {
      cwd: repo,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        DEV: 'false',
        WXAPKG_CLI_HOME: path.join(workspace, 'state'),
        WXAPKG_REMOTE_HOME: path.join(workspace, 'account'),
      },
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
    child.stdout.on('data', (b) => {
      stdout += b
      if (stdout.length > 32 * 1024 * 1024) stop()
    })
    child.stderr.on('data', (b) => {
      stderr += b
      if (stderr.length > 8 * 1024 * 1024) stop()
    })
    child.once('error', () => {
      cleanup()
      reject(Error('Cannot execute CLI'))
    })
    child.once('close', (code) => {
      cleanup()
      let data: any
      try {
        data = JSON.parse(stdout)
      } catch {}
      resolve({ code: stopped ? -1 : code, data, stderr })
    })
  })
}
function countFiles(root: string): number {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .reduce((n, item) => n + (item.isDirectory() ? countFiles(path.join(root, item.name)) : item.isFile() ? 1 : 0), 0)
}
const okay = (r: any) => {
  assert.equal(r.code, 0)
  assert(r.data && r.data.ok !== false)
}
async function progress() {
  const input = path.join(
      context.source,
      '.platform/original_wxapkg',
      context.appid,
      'wxapkg',
      `${context.appid}.wxapkg`,
    ),
    archive = readWxapkg(fs.readFileSync(input), input, context.appid)
  for (const raw of [true, false]) {
    const out = path.join(workspace, raw ? 'progress-raw' : 'progress-parsed'),
      args = ['unpack', input, '-i', context.appid, '-o', out, '--progress', '--json', ...(raw ? ['--no-parse'] : [])],
      r = await cli(args, 120000)
    okay(r)
    const events = r.stderr
      .split('\n')
      .filter((s: string) => s.startsWith('{'))
      .map((s: string) => JSON.parse(s))
    const allowed = ['schemaVersion', 'event', 'command', 'phase', 'completed', 'total', 'packageIndex', 'packageTotal']
    assert(
      events.length &&
        events.every((e: any) => e.event === 'progress' && Object.keys(e).every((k) => allowed.includes(k))),
    )
    for (const name of ['extract', 'write', ...(raw ? [] : ['parse'])]) {
      const es = events.filter((e: any) => e.phase === name)
      assert(es.length)
      assert(es.every((e: any, i: number) => e.completed === i && e.total === es[0].total))
      assert.equal(es.at(-1).completed, es.at(-1).total)
    }
    assert.equal(events.find((e: any) => e.phase === 'extract').total, archive.entries.length)
    const written = events.filter((e: any) => e.phase === 'write').at(-1).completed
    assert.equal(written, countFiles(out))
    if (raw)
      for (const entry of archive.entries)
        assert(fs.readFileSync(path.join(out, entry.path)).equals(archive.data.subarray(entry.start, entry.end)))
    record(raw ? 'real-archive-raw-progress' : 'real-archive-parsed-progress', 'passed', {
      archiveEntries: archive.entries.length,
      writtenFiles: written,
      numericOnly: true,
      stdoutSingleJson: true,
      ...(raw ? { allExtractedBytesMatched: true } : { parseUnitsAreTasks: true }),
    })
    const rejected = await cli(args)
    assert.notEqual(rejected.code, 0)
    assert(!rejected.stderr.includes('"phase":"write"'))
    record(raw ? 'raw-existing-output-refused' : 'parsed-existing-output-refused', 'passed', { noWriteProgress: true })
  }
}
async function native() {
  const endpoint = flag('--endpoint'),
    target = flag('--target')
  localEndpoint(endpoint)
  assert(target)
  const selected = (await getTargets(endpoint)).find((t) => t.id === target)
  assert(selected?.type === 'webview' && new URL(selected.url).pathname.endsWith('/gamePage.html'))
  const connection = [
      '--endpoint',
      endpoint,
      '--target',
      target,
      '--app-id',
      context.appid,
      '--protocol',
      'cdp',
      '--timeout',
      '10',
      '--json',
    ],
    probe = '__wxapkg_245_probe',
    id = 'lifecycle245',
    file = path.join(workspace, 'managed-probe.js')
  const evaluate = async (expression: string) => {
    const r = await cli(['cdp', 'eval', '--expression', expression, '--yes', ...connection])
    okay(r)
    return r.data.value
  }
  const probeValue = () =>
    evaluate(
      `({present:Object.prototype.hasOwnProperty.call(globalThis,${JSON.stringify(
        probe,
      )}),value:globalThis.${probe}||0,scriptPresent:!!globalThis.__wxapkg_cli_userscripts__?.${id}})`,
    )
  const wait = async (value: number) => {
    const deadline = Date.now() + 8000
    do {
      if ((await probeValue()).value === value) return
      await new Promise((r) => setTimeout(r, 100))
    } while (Date.now() < deadline)
    throw Error('Managed real-game state unavailable')
  }
  assert.equal((await probeValue()).present, false)
  const source = (n: number) => `api.set(globalThis,${JSON.stringify(probe)},${n}); api.interval(()=>{},1000)`
  fs.writeFileSync(file, source(1), { mode: 0o600 })
  okay(await cli(['userscript', 'add', id, '--file', file, '--json']))
  try {
    okay(await cli(['userscript', 'install', id, '--yes', ...connection]))
    assert.equal((await probeValue()).value, 1)
    const unloaded = await cli(['userscript', 'unload', id, '--yes', ...connection])
    okay(unloaded)
    assert(unloaded.data.cleanupConfirmed)
    assert.equal((await probeValue()).present, false)
    record('real-game-managed-install-unload', 'passed', {
      originalPropertyAbsenceRestored: true,
      cleanupConfirmed: true,
    })
    const watching = cli(['userscript', 'watch', id, '--file', file, '--seconds', '12', '--yes', ...connection])
    await wait(1)
    fs.writeFileSync(file, source(2), { mode: 0o600 })
    await wait(2)
    const watched = await watching
    okay(watched)
    assert(watched.data.reloads >= 1 && watched.data.cleanupConfirmed)
    const after = await probeValue()
    assert(!after.present && !after.scriptPresent)
    record('real-game-managed-file-hot-reload', 'passed', {
      reloads: watched.data.reloads,
      cleanupConfirmed: true,
      originalPropertyAbsenceRestored: true,
    })
    const observed = await cli(['cdp', 'console', '--reconnect', '--seconds', '1', ...connection])
    okay(observed)
    assert(observed.data.cleanupConfirmed && !observed.data.mutationsReplayed)
    record('real-game-readonly-reconnect-option', 'passed', {
      segments: observed.data.segments.length,
      targetRebuildTested: false,
      mutationsReplayed: false,
    })
    if (!(await evaluate('typeof getCurrentPages==="function"')))
      record('real-game-route-map', 'not-applicable', {
        reason: 'game-has-no-page-routing-model',
        mockReplacementUsed: false,
      })
    else {
      const map = await cli(['route', 'map', '--seconds', '1', '--yes', ...connection])
      okay(map)
      assert(map.data.cleanupConfirmed)
      record('real-game-route-map', 'passed', {
        observedEdges: map.data.edges.length,
        activeNavigationTested: false,
        cleanupConfirmed: true,
      })
    }
  } finally {
    const unloaded = await cli(['userscript', 'unload', id, '--yes', ...connection])
    okay(unloaded)
    assert(unloaded.data.cleanupConfirmed)
    okay(await cli(['userscript', 'remove', id, '--yes', '--json']))
  }
}
;(phase === 'progress' ? progress() : native()).catch(() => {
  record('real-test-incomplete', 'failed', { reason: 'command-or-real-assertion-failed' })
  process.exitCode = 1
})
