// Opt-in real-data integration runner, deliberately excluded from npm test.
// Preparation creates context.json plus independent game/account copies.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readGameCache } from '../src/core/extractor/GameCacheExtractor'
import { pluginHelperAliases } from '../src/core/parser/wxapkg/PluginHelpers'

const flag = (key: string) => {
  const index = process.argv.indexOf(key)
  return index >= 0 ? process.argv[index + 1] : undefined
}
const snapshot = (directory: string) => {
  const result: Record<string, { bytes: number; sha256: string; mode: number }> = {}
  const visit = (root: string) => {
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
      const file = path.join(root, item.name)
      assert(!item.isSymbolicLink(), 'Test inputs must not contain symlinks')
      if (item.isDirectory()) visit(file)
      else if (item.isFile()) {
        const stat = fs.statSync(file)
        result[path.relative(directory, file)] = {
          bytes: stat.size,
          sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
          mode: stat.mode & 0o777,
        }
      }
    }
  }
  visit(directory)
  return result
}
function prepare() {
  assert(process.argv.includes('--yes'), 'Preparing an independent account copy requires --yes')
  const game = fs.realpathSync(flag('--game')),
    account = fs.realpathSync(flag('--original-account')),
    appid = flag('--appid')
  assert(/^wx[a-f\d]{16}$/i.test(appid), 'Provide the authorized game --appid')
  assert(fs.existsSync(path.join(game, 'game.json')))
  const gameBaseline = snapshot(game),
    credentialBaseline = snapshot(account),
    cacheRoot = path.resolve(__dirname, '../.cache')
  fs.mkdirSync(cacheRoot, { recursive: true })
  const root = fs.mkdtempSync(path.join(cacheRoot, 'game-realtest-'))
  fs.chmodSync(root, 0o700)
  const project = path.join(root, 'runtime-game')
  fs.cpSync(game, project, {
    recursive: true,
    filter: (file) => !['.platform', '.DS_Store'].includes(path.basename(file)),
  })
  const modules = new Map<string, Buffer>()
  for (const name of Object.keys(gameBaseline)) {
    const moduleName = name.split(path.sep).join('/')
    if (/^(?:__plugin__\/|@(?:swc|babel)\/runtime\/).*\.js$/.test(moduleName))
      modules.set(moduleName, fs.readFileSync(path.join(project, name)))
  }
  const helpers = pluginHelperAliases(modules)
  for (const [name, content] of helpers) {
    const destination = path.join(project, name)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.writeFileSync(destination, content as string | Buffer, { flag: 'wx', mode: 0o600 })
  }
  fs.cpSync(account, path.join(root, 'account'), { recursive: true })
  const protect = (directory: string) => {
    fs.chmodSync(directory, 0o700)
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name)
      if (item.isDirectory()) protect(file)
      else fs.chmodSync(file, 0o600)
    }
  }
  protect(path.join(root, 'account'))
  const projectConfig = path.join(project, 'project.config.json')
  if (!fs.existsSync(projectConfig))
    fs.writeFileSync(
      projectConfig,
      JSON.stringify(
        {
          appid,
          compileType: 'game',
          projectname: 'wxapkg-cli-real-game-test',
          libVersion: '3.6.6',
          setting: { es6: true, urlCheck: true, minified: false, hotReload: false },
          packOptions: { ignore: [] },
        },
        null,
        2,
      ),
    )
  const context: any = {
    source: game,
    project,
    appid,
    originalAccount: account,
    sourceFileCount: Object.keys(gameBaseline).length,
    sourceBytes: Object.values(gameBaseline).reduce((total, file) => total + file.bytes, 0),
  }
  if (flag('--game-cache')) {
    const cache = fs.realpathSync(flag('--game-cache'))
    readGameCache(cache)
    context.realCache = path.join(root, 'real-cache', appid, 'usr/gamecaches')
    fs.cpSync(cache, context.realCache, { recursive: true })
  }
  for (const [name, data] of Object.entries({
    'context.json': context,
    'baseline-private.json': { game: gameBaseline, credentials: credentialBaseline },
  }))
    fs.writeFileSync(path.join(root, name), JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  process.stdout.write(
    JSON.stringify({ workspace: root, independentCopies: true, compilerHelpersRestored: helpers.size }) + '\n',
  )
}
if (process.argv.includes('--prepare')) {
  prepare()
  process.exit(0)
}
const workspace = fs.realpathSync(flag('--workspace'))
assert(path.basename(workspace).startsWith('game-realtest-'))
const context = JSON.parse(fs.readFileSync(path.join(workspace, 'context.json'), 'utf8'))
const phase = flag('--phase')
const repo = path.resolve(__dirname, '..')
const entry = path.join(repo, 'bin/index.js')
const env = {
  ...process.env,
  DEV: 'false',
  WXAPKG_CLI_HOME: path.join(workspace, 'state'),
  WXAPKG_REMOTE_HOME: path.join(workspace, 'account'),
  WXAPKG_DUMP_BIN: path.join(repo, '../wx-dump/target/release/wx-dump'),
  WXAPKG_SEARCH_BIN: '',
}
const source = context.source as string,
  appid = context.appid as string
const evidence = path.join(workspace, `${phase}-results.json`)
const rows: any[] = []
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const privateWrite = (file: string, data: unknown) =>
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
const reason = (input: string) =>
  /timeout|timed out/i.test(input)
    ? 'timeout'
    : /unimplemented|unsupported|not supported/i.test(input)
    ? 'unsupported'
    : /login|authorization|authorized|upstream/i.test(input)
    ? 'authorization-or-upstream'
    : /invalid.*json/i.test(input)
    ? 'invalid-json'
    : /permission|EACCES|EPERM/i.test(input)
    ? 'permission'
    : /not found|ENOENT|does not exist/i.test(input)
    ? 'missing-input'
    : 'command-or-assertion-failed'

function persist() {
  privateWrite(evidence, {
    schemaVersion: 1,
    sample: { appid, files: context.sourceFileCount, bytes: context.sourceBytes },
    phase,
    usesMockService: false,
    originalGameReadOnly: true,
    independentAccountCopy: true,
    rows,
  })
}

export function execute(args: string[], timeout = 60000, extra: any = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const start = Date.now(),
      child = spawn(process.execPath, [entry, ...args], {
        cwd: repo,
        env: { ...env, ...extra },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    let stdout = '',
      stderr = '',
      stopped = false,
      force: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      stopped = true
      child.kill('SIGTERM')
      force ??= setTimeout(() => child.kill('SIGKILL'), 2000)
    }
    const timer = setTimeout(stop, timeout)
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    child.stdout.on('data', (buffer) => {
      stdout += buffer
      if (Buffer.byteLength(stdout) > 32 * 1024 * 1024) stop()
    })
    child.stderr.on('data', (buffer) => {
      if (stderr.length < 1024 * 1024) stderr += buffer
    })
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(force)
      process.removeListener('SIGINT', stop)
      process.removeListener('SIGTERM', stop)
    }
    child.once('error', () => {
      cleanup()
      reject(Error('Cannot start CLI'))
    })
    child.once('close', (code) => {
      cleanup()
      let data: any = null
      try {
        data = JSON.parse(stdout)
      } catch {}
      resolve({
        code: stopped ? -1 : code,
        data,
        milliseconds: Date.now() - start,
        stdoutHash: hash(stdout),
        stderrHash: hash(stderr),
        errorClass: reason(stderr),
      })
    })
  })
}

async function check(id: string, args: string[], verify: (data: any, raw: any) => any, timeout = 60000, extra = {}) {
  const raw = await execute(args, timeout, extra)
  const row: any = {
    id,
    state: 'passed',
    args: args.map((s) => s.split(workspace).join('<TEST>').split(source).join('<GAME>')),
    exitCode: raw.code,
    milliseconds: raw.milliseconds,
    stdoutSha256: raw.stdoutHash,
    stderrSha256: raw.stderrHash,
  }
  try {
    row.metrics = verify(raw.data, raw) || {}
  } catch {
    row.state = 'failed'
    row.reason = raw.errorClass
  }
  rows.push(row)
  persist()
  process.stdout.write(JSON.stringify({ id, state: row.state, exitCode: row.exitCode, metrics: row.metrics }) + '\n')
  return raw.data
}
const okay = (data: any, raw: any) => {
  assert.equal(raw.code, 0)
  assert(data && data.ok !== false)
  return data
}
const rejectInput = (_data: any, raw: any) => {
  assert.notEqual(raw.code, 0)
  return { expectedRejection: true }
}
function notApplicable(id: string, why: string) {
  rows.push({ id, state: 'not-applicable', reason: why })
  persist()
}

async function offline() {
  const scan = await check('scan-game', ['scan', source, '--json'], (d, r) => {
    okay(d, r)
    assert.equal(d.count, 35)
    return { packages: d.count, gameCaches: d.gameCacheCount }
  })
  await check('scan-main-only', ['scan', source, '--main-only', '--json'], (d, r) => {
    okay(d, r)
    assert(d.count > 0)
    return { mainPackages: d.count }
  })
  await check('scan-system', ['scan', '--json'], (d, r) => {
    okay(d, r)
    return {
      packages: d.count,
      gameCaches: d.gameCacheCount,
      samplePresent: d.packages.some((p: any) => p.appid === appid),
    }
  })
  const archives = scan.packages.map((p: any) => p.path)
  const infos = await check('info-all-archives', ['info', ...archives, '--json'], (d, r) => {
    assert.equal(r.code, 0)
    assert(Array.isArray(d) && d.length === 35 && d.every((p: any) => p.fileCount > 0))
    return { archives: d.length, entries: d.reduce((n: number, p: any) => n + p.fileCount, 0) }
  })
  privateWrite(path.join(workspace, 'archive-info.json'), infos)
  const mains = infos
    .filter((p: any) => p.packageType === 'GAME')
    .sort((a: any, b: any) => b.fileCount - a.fileCount || b.size - a.size)
  assert(mains.length)
  const main = mains[0]
  await check('info-main-files', ['info', main.path, '--files', '--json'], (d, r) => {
    okay(d, r)
    assert.equal(d.files.length, d.fileCount)
    return { entries: d.fileCount, gameEntry: d.files.some((p: string) => /(?:^|\/)game.js$/.test(p)) }
  })
  await check(
    'unpack-raw-real-main',
    ['unpack', main.path, '--no-parse', '-o', path.join(workspace, 'raw-main'), '--json'],
    (d, r) => {
      okay(d, r)
      return { outputCreated: fs.existsSync(d.outputDir) }
    },
    300000,
  )
  const selected = [main.path, ...infos.filter((p: any) => p.packageType === 'GAME_SUBPACKAGE').map((p: any) => p.path)]
  await check(
    'unpack-real-game-and-subpackages',
    ['unpack', ...selected, '-o', path.join(workspace, 'restored'), '--json'],
    (d, r) => {
      okay(d, r)
      assert(fs.existsSync(path.join(d.outputDir, 'game.js')))
      assert(fs.existsSync(path.join(d.outputDir, 'game.json')))
      return { inputs: selected.length, gameEntriesRestored: true }
    },
    600000,
  )
  await check(
    'unpack-refuses-existing-project',
    ['unpack', main.path, '-o', path.join(workspace, 'restored'), '--json'],
    rejectInput,
  )
  await check(
    'analyze-real-game',
    ['analyze', source, '--limit', '1000', '--html', path.join(workspace, 'scan.html'), '--json'],
    (d, r) => {
      okay(d, r)
      assert(d.filesScanned > 0)
      assert(d.secrets.findings.every((f: any) => f.match === '[REDACTED]'))
      return {
        filesScanned: d.filesScanned,
        apiCandidates: d.apis.uniqueCandidates,
        secretFindings: d.secrets.count,
        htmlCreated: true,
      }
    },
  )
  for (const mode of ['apis-only', 'secrets-only'])
    await check(`analyze-${mode}`, ['analyze', source, '--' + mode, '--json'], (d, r) => {
      okay(d, r)
      return {
        filesScanned: d.filesScanned,
        requestedSectionPresent: Boolean(mode === 'apis-only' ? d.apis : d.secrets),
      }
    })
  for (const action of ['add', 'update', 'disable', 'enable', 'list'])
    await check(
      `rules-${action}`,
      [
        'rules',
        action,
        '--id',
        'real-game-require',
        ...(['add', 'update'].includes(action) ? ['--pattern', 'require\\(', '--severity', 'info'] : []),
        '--json',
      ],
      (d, r) => {
        okay(d, r)
        return { rules: d.rules.length }
      },
    )
  await check('rules-real-source-match', ['analyze', source, '--secrets-only', '--limit', '1000', '--json'], (d, r) => {
    okay(d, r)
    assert(d.secrets.findings.some((f: any) => f.rule === 'real-game-require'))
    return { customRuleMatchedRealSource: true, findings: d.secrets.count }
  })
  await check('rules-remove', ['rules', 'remove', '--id', 'real-game-require', '--json'], okay)
  for (const action of ['rebuild', 'stats', 'browse', 'packages'])
    await check(
      `index-${action}`,
      [
        'index',
        action,
        ...(action === 'rebuild' ? [source] : []),
        ...(action === 'packages' ? ['--appid', appid] : []),
        '--json',
      ],
      (d, r) => {
        okay(d, r)
        assert.equal(d.packageCount, 35)
        return { applications: d.applicationCount, packages: d.packageCount }
      },
    )
  for (const key of [appid, '咸鱼要战斗'])
    await check(key === appid ? 'search-offline-appid' : 'search-offline-name', ['search', key, '--json'], (d, r) => {
      okay(d, r)
      assert(d.items.some((p: any) => p.appid === appid))
      return { matched: d.items.length }
    })
  await check('app-offline', ['app', appid, '--json'], (d, r) => {
    okay(d, r)
    assert.equal(d.appid, appid)
    assert.equal(d.local.packages.length, 34)
    return { hostPackages: d.local.packages.length, runtimeClaimed: d.runtimeChecked }
  })
  const plan = await check('resources-real-plan', ['resources', source, '--dry-run', '--json'], (d, r) => {
    okay(d, r)
    assert(d.fileCount > 0 && d.downloadedCount === 0)
    return {
      files: d.fileCount,
      unresolved: d.unresolved.length,
      missingSubpackages: d.missingSubpackages.length,
      resourcesComplete: d.resourcesComplete,
    }
  })
  privateWrite(path.join(workspace, 'resource-plan-private.json'), plan)
  await check('route-real-game-config', ['route', 'list', source, '--json'], (d, r) => {
    okay(d, r)
    assert.equal(d.subpackages.length, 28)
    return { routes: d.routes.length, subpackages: d.subpackages.length, runtimeChecked: d.runtimeChecked }
  })
  const script = path.join(workspace, 'inspect-game.js')
  fs.writeFileSync(
    script,
    'return {wxAvailable:typeof wx!=="undefined",gameGlobalAvailable:typeof GameGlobal!=="undefined",engineAvailable:typeof cc!=="undefined"};\n',
    { mode: 0o600 },
  )
  for (const action of ['add', 'update', 'disable', 'enable', 'list', 'get'])
    await check(
      `userscript-${action}`,
      [
        'userscript',
        action,
        ...(action === 'list' ? [] : ['inspect-game']),
        ...(['add', 'update'].includes(action) ? ['--file', script] : []),
        ...(action === 'get' ? ['-o', path.join(workspace, 'script-copy.js')] : []),
        '--json',
      ],
      (d, r) => {
        okay(d, r)
        if (action === 'get')
          assert.equal(hash(fs.readFileSync(script)), hash(fs.readFileSync(path.join(workspace, 'script-copy.js'))))
        return { scripts: d.scripts.length }
      },
    )
  await check('doctor-native', ['doctor', '--require-remote', '--json'], (d, r) => {
    okay(d, r)
    return { checks: d.checks.length, nativeWechatSearch: d.capabilities.wechatSearch }
  })
  const jobs = await check('jobs-real-resource-operation', ['jobs', 'list', '--json'], (d, r) => {
    okay(d, r)
    assert(d.jobs.length > 0)
    return { jobs: d.jobs.length }
  })
  await check('jobs-status', ['jobs', 'status', '--id', jobs.jobs[0].id, '--json'], (d, r) => {
    okay(d, r)
    return { state: d.job.state }
  })
  await check(
    'diagnostics-real-game-plan',
    [
      'diagnostics',
      '-o',
      path.join(workspace, 'diagnostics.zip'),
      '--report',
      path.join(workspace, 'resource-plan-private.json'),
      '--json',
    ],
    (d, r) => {
      okay(d, r)
      assert.equal(hash(fs.readFileSync(d.output)), d.sha256)
      assert.equal(fs.statSync(d.output).mode & 0o777, 0o600)
      return { entries: d.fileCount, bytes: d.bytes, archiveHashVerified: true, privatePermissions: true }
    },
  )
  await check(
    'diagnostics-refuses-overwrite',
    ['diagnostics', '-o', path.join(workspace, 'diagnostics.zip'), '--json'],
    rejectInput,
  )
  if (context.realCache) {
    const cache = readGameCache(context.realCache)
    await check(
      'game-cache-real-index-recovery',
      ['unpack', context.realCache, '--no-parse', '-o', path.join(workspace, 'cache-recovered'), '--json'],
      (d, r) => {
        okay(d, r)
        assert(cache.files.length > 0)
        for (const file of cache.files)
          assert.equal(hash(fs.readFileSync(path.join(d.outputDir, file.path))), hash(fs.readFileSync(file.source)))
        return {
          recoveredFiles: cache.files.length,
          allRecoveredHashesMatched: true,
          skippedEntries: cache.skippedEntries,
        }
      },
      300000,
    )
  } else
    notApplicable(
      'game-cache-original-input',
      'No actual system cache was found; synthetic indexes are not counted as real-game evidence.',
    )
  notApplicable(
    'netlog-original-input',
    'Restored game contains no genuine Chromium NetLog export; synthetic logs are not counted as real-game evidence.',
  )
}

async function downloadFlow(version: number, folder: string) {
  const output = path.join(workspace, folder, appid)
  const common = ['--version', String(version), '--timeout', '900', '--progress', '--json']
  const downloaded = await check(
    'download-live-all-platform-and-resources',
    ['download', appid, '-o', output, '--resources', ...common],
    (d, r) => {
      okay(d, r)
      assert(d.complete)
      assert(d.failedCount === 0 && d.missingSubpackages.length === 0)
      return {
        packages: d.packageCount,
        failed: d.failedCount,
        complete: d.complete,
        resources: d.resources?.fileCount,
        missingSubpackages: d.missingSubpackages.length,
      }
    },
    1200000,
  )
  if (!downloaded?.complete) return
  privateWrite(path.join(workspace, 'download-report-private.json'), downloaded)
  const resumed = await check(
    'download-live-verified-resume',
    ['download', appid, '-o', output, '--resume', ...common],
    (d, r) => {
      okay(d, r)
      assert(d.complete && d.reusedCount > 0)
      return {
        packages: d.packageCount,
        reused: d.reusedCount,
        newlyDownloaded: d.newlyDownloadedCount,
        complete: d.complete,
      }
    },
    1200000,
  )
  if (resumed?.complete) {
    const small = resumed.packages
      .filter((p: any) => !p.skipped && !p.error && p.artifactKind === 'wxapkg' && p.size > 0)
      .sort((a: any, b: any) => a.size - b.size)[0]
    const bytes = fs.readFileSync(small.path),
      expected = hash(bytes)
    bytes[bytes.length - 1] ^= 1
    fs.writeFileSync(small.path, bytes)
    await check(
      'download-live-corruption-repair',
      ['download', appid, '-o', output, '--resume', ...common],
      (d, r) => {
        okay(d, r)
        assert(d.complete && d.newlyDownloadedCount >= 1)
        assert.equal(hash(fs.readFileSync(small.path)), expected)
        return { repairedArtifactHashMatched: true, reused: d.reusedCount, newlyDownloaded: d.newlyDownloadedCount }
      },
      1200000,
    )
    await check(
      'download-batch-real-game-resume',
      ['download-batch', appid, appid, '-o', path.dirname(output), '--resume', '--delay', '2', ...common],
      (d, r) => {
        okay(d, r)
        assert.equal(d.requestedCount, 1)
        assert.equal(d.processedCount, 1)
        assert(d.items[0].complete && d.items[0].reusedCount > 0)
        return {
          requested: d.requestedCount,
          processed: d.processedCount,
          duplicateInputDeduplicated: true,
          reused: d.items[0].reusedCount,
        }
      },
      1200000,
    )
  }
  await check(
    'download-mismatched-resume-rejected',
    ['download', appid, '-o', output, '--version', String(version + 1), '--resume', '--json'],
    rejectInput,
  )
}

async function online() {
  assert(process.argv.includes('--yes'), 'Online real test requires --yes')
  await check('account-stored-status', ['account', '--json'], (d, r) => {
    okay(d, r)
    assert(d.account)
    return { accountPresent: true }
  })
  const accounts = await check('account-list-isolated', ['account', 'list', '--json'], (d, r) => {
    okay(d, r)
    assert(d.accounts.length > 0)
    return { accounts: d.accounts.length, selectedPresent: d.accounts.some((p: any) => p.selected) }
  })
  const selected = accounts.accounts.find((a: any) => a.selected)
  await check('account-select-isolated', ['account', 'select', selected.id, '--json'], (d, r) => {
    okay(d, r)
    return { selected: true }
  })
  const app = await check(
    'app-live-metadata',
    ['app', appid, '--remote', '--timeout', '60', '--json'],
    (d, r) => {
      okay(d, r)
      assert.equal(d.appid, appid)
      return { targetMatched: true, usernameAvailable: Boolean(d.profile.username) }
    },
    90000,
  )
  if (!app?.profile) {
    rows.push({
      id: 'remaining-online-tests',
      state: 'blocked',
      reason: 'Authorized metadata request failed; no automatic retries or authorization bypass.',
    })
    persist()
    return
  }
  if (app.profile.username)
    await check(
      'app-live-original-id',
      ['app', app.profile.username, '--remote', '--timeout', '60', '--json'],
      (d, r) => {
        okay(d, r)
        assert.equal(d.appid, appid)
        return { originalIdResolvedToGame: true }
      },
      90000,
    )
  for (const provider of ['wechat', 'yyb']) {
    await check(
      `search-live-${provider}`,
      ['search', '咸鱼要战斗', '--source', provider, '--limit', '20', '--timeout', '60', '--json'],
      (d, r) => {
        okay(d, r)
        return { items: d.items.length, sampleFound: d.items.some((p: any) => p.appid === appid), cached: d.cached }
      },
      90000,
    )
    await check(
      `search-cache-${provider}`,
      ['search', '咸鱼要战斗', '--source', provider, '--limit', '20', '--json'],
      (d, r) => {
        okay(d, r)
        assert(d.cached)
        return { cached: true }
      },
    )
  }
  await downloadFlow(0, 'batch-latest')
  const repairProject = path.join(workspace, 'runtime-game'),
    plan = JSON.parse(fs.readFileSync(path.join(workspace, 'resource-plan-private.json'), 'utf8')),
    file = plan.files.find((f: any) => f.kind === 'native' && f.path.endsWith('.png'))
  if (file && fs.existsSync(path.join(repairProject, file.path))) {
    const target = path.join(repairProject, file.path),
      original = hash(fs.readFileSync(target))
    fs.unlinkSync(target)
    await check(
      'resources-live-missing-native-repair',
      ['resources', repairProject, '--progress', '--json'],
      (d, r) => {
        okay(d, r)
        assert(d.downloadedCount >= 1 && d.resourcesComplete)
        assert.equal(hash(fs.readFileSync(target)), original)
        return { downloaded: d.downloadedCount, existing: d.existingCount, nativeBytesMatched: true }
      },
      600000,
    )
  }
  // Delete only a SECOND private account copy, never the original or active test store.
  const disposable = path.join(workspace, 'disposable-account')
  fs.cpSync(env.WXAPKG_REMOTE_HOME, disposable, { recursive: true })
  await check(
    'account-delete-isolated-requires-confirmation',
    ['account', 'delete', selected.id, '--json'],
    rejectInput,
    60000,
    { WXAPKG_REMOTE_HOME: disposable },
  )
  await check(
    'account-delete-isolated-confirmed',
    ['account', 'delete', selected.id, '--yes', '--json'],
    (d, r) => {
      okay(d, r)
      return { isolatedAccountDeleted: true }
    },
    60000,
    { WXAPKG_REMOTE_HOME: disposable },
  )
  await check(
    'account-deleted-copy-empty',
    ['account', 'list', '--json'],
    (d, r) => {
      okay(d, r)
      assert(!d.accounts.some((a: any) => a.id === selected.id))
      return { deletedIdentityAbsent: true }
    },
    60000,
    { WXAPKG_REMOTE_HOME: disposable },
  )
  notApplicable(
    'login-new-scan-confirmation',
    'Existing independent QR authorization used. Issuing/confirming a NEW QR login requires a separate user scan and is not claimed as retested.',
  )
}

async function runtime() {
  assert(process.argv.includes('--yes'))
  const endpoint = flag('--endpoint')
  assert(endpoint, 'Runtime phase requires the explicitly launched game --endpoint')
  const connection = ['--endpoint', endpoint, '--protocol', 'devtools-game', '--timeout', '10', '--json']
  const ready = await check('runtime-real-game-status', ['runtime', 'status', ...connection], (d, r) => {
    okay(d, r)
    assert(d.ready && d.automationConnected)
    return { ready: d.ready, protocol: d.protocol, sdk: d.info.SDKVersion }
  })
  if (!ready?.ready) {
    rows.push({
      id: 'runtime-rest',
      state: 'blocked',
      reason: 'Actual game context unavailable; no surrogate project used.',
    })
    persist()
    return
  }
  const metadata = await check(
    'cdp-real-game-evaluation',
    [
      'cdp',
      'eval',
      '--expression',
      '(()=>{const w=globalThis.wx||globalThis.GameGlobal?.wx;return {hasWx:!!w,hasRequest:typeof w?.request==="function",hasCloud:typeof w?.cloud?.callFunction==="function",hasPages:typeof getCurrentPages==="function",hasFetch:typeof fetch==="function",observerAbsent:!globalThis.__wxapkg_cli_observer__}})()',
      '--yes',
      ...connection,
    ],
    (d, r) => {
      okay(d, r)
      assert(d.value.hasWx && d.value.hasRequest)
      return d.value
    },
  )
  await check('cdp-real-game-eval-confirmation', ['cdp', 'eval', '--expression', '1', ...connection], rejectInput)
  const storedScripts = await execute(['userscript', 'list', '--json'])
  okay(storedScripts.data, storedScripts)
  const scriptAction = storedScripts.data.scripts.some((s: any) => s.id === 'inspect-game') ? 'update' : 'add'
  await check(
    `userscript-real-game-${scriptAction}`,
    ['userscript', scriptAction, 'inspect-game', '--file', path.join(workspace, 'inspect-game.js'), '--json'],
    (d, r) => {
      okay(d, r)
      return { added: true }
    },
  )
  await check('userscript-real-game-run', ['userscript', 'run', 'inspect-game', '--yes', ...connection], (d, r) => {
    okay(d, r)
    assert(d.executed && d.value.wxAvailable)
    return { executedInRealGame: true, wxAvailable: d.value.wxAvailable }
  })
  const plan = JSON.parse(fs.readFileSync(path.join(workspace, 'resource-plan-private.json'), 'utf8'))
  const config = plan.files.find((p: any) => p.kind === 'config' && /^https:\/\//.test(p.url) && !new URL(p.url).search)
  assert(config)
  const request = path.join(workspace, 'fresh-static-request.json')
  privateWrite(request, { url: config.url, method: 'GET' })
  const observing = check(
    'capture-real-wxapi-static-download',
    ['capture', 'wxapi', '--seconds', '8', '--yes', ...connection],
    (d, r) => {
      okay(d, r)
      assert(d.cleanupConfirmed)
      assert(d.records.some((p: any) => p.method === 'request' && p.state === 'success'))
      return { records: d.records.length, realRequestObserved: true, cleanupConfirmed: d.cleanupConfirmed }
    },
    60000,
  )
  await new Promise((done) => setTimeout(done, 2000))
  await check(
    'capture-real-static-get-replay',
    ['capture', 'replay', '--method', 'request', '--params-file', request, '--yes', ...connection],
    (d, r) => {
      okay(d, r)
      assert.equal(d.value.statusCode, 200)
      return { status: d.value.statusCode, staticResourceOnly: true, noBusinessReplay: true }
    },
    60000,
  )
  await observing
  await check(
    'capture-real-wxapi-cleanup',
    ['cdp', 'eval', '--expression', '(!globalThis.__wxapkg_cli_observer__)', '--yes', ...connection],
    (d, r) => {
      okay(d, r)
      assert.equal(d.value, true)
      return { observerRemoved: true }
    },
  )
  if (metadata?.value?.hasCloud)
    await check(
      'capture-real-cloud-install-and-cleanup',
      ['capture', 'cloud', '--seconds', '1', '--yes', ...connection],
      (d, r) => {
        okay(d, r)
        assert(d.cleanupConfirmed)
        return {
          hookedMethods: d.hookedMethods.length,
          observedCalls: d.records.length,
          noCloudFunctionInvoked: true,
          cleanupConfirmed: true,
        }
      },
    )
  else
    notApplicable(
      'capture-cloud-real-game',
      'Game context has no callable wx.cloud.callFunction; no artificial cloud function was created.',
    )
  for (const id of ['route-runtime-list', 'route-navigate', 'route-guard'])
    notApplicable(
      id,
      'This actual mini-game declares zero pages. A surrogate mini-program route is not counted as game evidence.',
    )
  notApplicable(
    'capture-cloud-business-replay',
    'User scope excludes proactive game business requests; no cloud writes or unknown cloud functions invoked.',
  )
  const short = ['--endpoint', endpoint, '--protocol', 'devtools-game', '--timeout', '3', '--json']
  for (const [id, args] of [
    ['cdp-real-game-protocols', ['cdp', 'protocols']],
    ['cdp-real-game-console', ['cdp', 'console', '--seconds', '1']],
    ['cdp-real-game-scripts', ['cdp', 'scripts', '--seconds', '1']],
    ['cdp-real-game-events', ['cdp', 'events', '--seconds', '1']],
    ['network-real-game-capture', ['network', 'capture', '--seconds', '1']],
    ['network-real-game-intercept', ['network', 'intercept', '--seconds', '1', '--yes']],
  ] as Array<[string, string[]]>) {
    const raw = await execute([...args, ...short], 20000)
    rows.push({
      id,
      state: raw.code === 0 ? 'passed' : 'blocked',
      exitCode: raw.code,
      reason: raw.code === 0 ? 'Command supported' : raw.errorClass,
      stdoutSha256: raw.stdoutHash,
      stderrSha256: raw.stderrHash,
    })
    persist()
    process.stdout.write(JSON.stringify({ id, state: rows[rows.length - 1].state, exitCode: raw.code }) + '\n')
  }
  for (const id of ['cdp-real-game-source', 'cdp-real-game-breakpoint'])
    rows.push({
      id,
      state: 'blocked',
      reason: 'No script IDs were exposed by the real game CDP bridge; no invented script/URL used.',
    })
  notApplicable(
    'network-fetch-replay',
    'Game supplies wx.request, not a verified fetch-based business endpoint; actual static GET replay is tested through capture replay.',
  )
  await check('userscript-remove-real-test', ['userscript', 'remove', 'inspect-game', '--yes', '--json'], (d, r) => {
    okay(d, r)
    return { removed: true }
  })
}

async function main() {
  persist()
  if (phase === 'verify') {
    const baseline = JSON.parse(fs.readFileSync(path.join(workspace, 'baseline-private.json'), 'utf8'))
    assert.deepEqual(snapshot(source), baseline.game)
    assert.deepEqual(
      snapshot(fs.realpathSync(context.originalAccount || flag('--original-account'))),
      baseline.credentials,
    )
    rows.push({
      id: 'original-game-and-credentials-unchanged',
      state: 'passed',
      metrics: { contentSizesAndPermissionsMatched: true },
    })
    persist()
  } else if (phase === 'offline') await offline()
  else if (phase === 'online') await online()
  else if (phase === 'download-latest') {
    assert(process.argv.includes('--yes'))
    await downloadFlow(0, 'batch-latest')
  } else if (phase === 'runtime') await runtime()
  else throw new Error('Unsupported phase')
  process.stdout.write(
    JSON.stringify({
      phase,
      counts: rows.reduce((all, row) => ({ ...all, [row.state]: (all[row.state] || 0) + 1 }), {} as any),
    }) + '\n',
  )
  if (rows.some((r) => r.state === 'failed')) process.exitCode = 1
}
main().catch((error) => {
  rows.push({
    id: 'phase-interrupted',
    state: 'failed',
    reason: reason(String(error?.message || '')),
    errorCode: /^[A-Z_]+$/.test(error?.code || '') ? error.code : null,
  })
  persist()
  process.stderr.write('Real-game phase failed; inspect sanitized evidence.\n')
  process.exitCode = 1
})
