import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { makePackage, withWorkspace } from './fixtures'
import { analyzeNetLog } from '../src/core/analyzer/NetLog'
import { writePrivateJson } from '../src/utils/privateStore'

const entry = resolve('bin/index.js')
const appid = 'wx0123456789abcdef'
function cli(root: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      DEV: 'false',
      WXAPKG_CLI_HOME: join(root, 'state'),
      WXAPKG_REMOTE_HOME: join(root, 'remote'),
      WXAPKG_DUMP_BIN: join(root, 'provider.cjs'),
      WXAPKG_SEARCH_BIN: '',
    },
  })
  if (result.error) throw result.error
  return result
}
function json(root: string, ...args: string[]) {
  const result = cli(root, ...args, '--json')
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}
function provider(root: string) {
  const buffer = makePackage([
    { name: '/game.js', data: Buffer.from('module.exports = {}') },
    { name: '/app-config.json', data: Buffer.from('{}') },
  ])
  writeFileSync(
    join(root, 'provider.cjs'),
    `
    const fs=require('node:fs'),path=require('node:path'); const args=process.argv.slice(2);
    fs.appendFileSync(path.join(__dirname,'calls.jsonl'),JSON.stringify(args)+'\\n');
    const out=data=>console.log(JSON.stringify({ok:true,data}));
    const appid='${appid}';
    if(args.includes('--help')){console.log('  accounts  manage\\n  catalog-search  search\\n  wechat-search  native search\\n  remote-info  details');return;}
    if(args.includes('account-status')){out({account:{openid:fs.existsSync(path.join(__dirname,'account-id'))?fs.readFileSync(path.join(__dirname,'account-id'),'utf8'):'tester',nick_name:'Tester',state:'online',session:{token:'NEVER-PRINT-SECRET'}}});return;}
    if(args.includes('accounts')){
      if(args.includes('list'))out({accounts:[{id:'tester',nickName:'Tester',status:'online',selected:true,session:{token:'NEVER-PRINT-SECRET'}}]});
      else if(args.includes('select'))out({selected:true});else out({deleted:true});return;
    }
    if(args.includes('catalog-search')||args.includes('--keyword')){
      const result={items:[{appid,name:'测试游戏',username:'gh_demo@app',kind:'mini_game',avatar:'https://example.com/icon?token=private',session:{token:'NEVER-PRINT-SECRET'}}],token:'NEVER-PRINT-SECRET'};
      out(result);return;
    }
    if(args.includes('remote-info')){out({appid,nick_name:'测试游戏',version:42,username:'gh_demo@app',attrs:{login_buffer:'NEVER-PRINT-SECRET'}});return;}
    if(args.includes('download')){
      if(fs.existsSync(path.join(__dirname,'hang'))){fs.writeFileSync(path.join(__dirname,'backend-pid'),String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);return;}
      const outDir=args[args.indexOf('--out')+1];fs.mkdirSync(outDir,{recursive:true});const file=path.join(outDir,'main.wxapkg');
      fs.writeFileSync(file,Buffer.from('${buffer.toString('base64')}','base64'));
      console.error('opaque login_buffer=NEVER-PRINT-SECRET');
      console.error('WXAPKG_PROGRESS '+JSON.stringify({schemaVersion:1,phase:'packages',completed:1,total:1,url:'NEVER-PRINT-SECRET'}));
      console.error('WXAPKG_PROGRESS '+JSON.stringify({schemaVersion:1,phase:'packages',completed:-1,total:1}));
      out({appid,inventory_complete:true,packages:[{appid,module:'',package_type:4,version:0,saved_path:file}],other_packages:[]});return;
    }
    process.exitCode=2;
  `,
  )
}
function calls(root: string) {
  return readFileSync(join(root, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

test('local index persists application packages, versions and offline keyword search', () =>
  withWorkspace((root) => {
    const directory = join(root, 'cache', appid, '42')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, '__APP__.wxapkg'), makePackage([{ name: '/data.bin', data: Buffer.from('asset') }]))
    writeFileSync(join(root, 'cache', 'unknown.wxapkg'), Buffer.from('bad'))
    const rebuilt = json(root, 'index', 'rebuild', join(root, 'cache'))
    assert.equal(rebuilt.applicationCount, 1)
    assert.equal(rebuilt.unassociatedCount, 1)
    assert.equal(json(root, 'index', 'stats').packageCount, 1)
    const found = json(root, 'search', '012345', '--source', 'offline')
    assert.equal(found.items[0].appid, appid)
    assert.equal(found.items[0].packages[0].version, 42)
    const detail = json(root, 'app', appid)
    assert.equal(detail.local.packages.length, 1)
    assert.equal(detail.remoteChecked, false)
    assert.equal(existsSync(join(root, 'calls.jsonl')), false)
  }))

test('search and remote details whitelist metadata; repeated searches use an account-scoped cache', () =>
  withWorkspace((root) => {
    provider(root)
    const first = json(root, 'search', '测试', '--source', 'yyb')
    assert.equal(first.cached, false)
    assert.equal(first.items[0].name, '测试游戏')
    assert.match(first.items[0].avatar, /REDACTED/)
    assert.equal(json(root, 'search', '测试', '--source', 'yyb').cached, true)
    assert.equal(calls(root).filter((args) => args.includes('catalog-search')).length, 1)
    assert.equal(json(root, 'search', '测试', '--source', 'yyb', '--refresh').cached, false)
    assert.equal(calls(root).filter((args) => args.includes('catalog-search')).length, 2)
    const detail = json(root, 'app', 'gh_demo@app', '--remote')
    assert.equal(detail.appid, appid)
    assert.equal(detail.profile.version, 42)
    assert.doesNotMatch(JSON.stringify([first, detail]), /NEVER-PRINT-SECRET|login_buffer|"session"/)
    assert.doesNotMatch(
      readFileSync(join(root, 'state', 'search-cache.json'), 'utf8'),
      /NEVER-PRINT-SECRET|token=private/,
    )
  }))

test('optional wx-search is a short-lived explicit CLI adapter and receives the account store path', () =>
  withWorkspace((root) => {
    provider(root)
    const found = json(
      root,
      'search',
      '测试',
      '--source',
      'wechat',
      '--wx-search',
      join(root, 'provider.cjs'),
      '--host-appid',
      appid,
    )
    assert.equal(found.items.length, 1)
    const invocation = calls(root).find((args) => args.includes('--keyword'))
    assert.equal(invocation[invocation.indexOf('--store') + 1], join(root, 'remote'))
    assert.equal(invocation[invocation.indexOf('--appid') + 1], appid)
  }))

test('WeChat search defaults to the native CLI and keeps cache implementations and accounts isolated', () =>
  withWorkspace((root) => {
    provider(root)
    const args = ['search', '测试', '--source', 'wechat', '--host-appid', appid]
    const found = json(root, ...args)
    assert.equal(found.source, 'wechat')
    assert.equal(found.cached, false)
    const invocation = calls(root).find((args) => args.includes('wechat-search'))
    assert.deepEqual(invocation, ['--json', 'wechat-search', '--keyword', '测试', '--limit', '20', '--appid', appid])
    assert.equal(
      calls(root).some((args) => args.includes('--store') || args.includes('catalog-search')),
      false,
    )
    assert.equal(json(root, ...args).cached, true)
    assert.equal(calls(root).filter((args) => args.includes('wechat-search')).length, 1)
    const external = json(root, ...args, '--wx-search', join(root, 'provider.cjs'))
    assert.equal(external.cached, false)
    assert.equal(json(root, ...args).cached, true)
    writeFileSync(join(root, 'account-id'), 'another-account')
    assert.equal(json(root, ...args).cached, false)
    assert.equal(calls(root).filter((args) => args.includes('wechat-search')).length, 2)
    assert.doesNotMatch(JSON.stringify(found), /NEVER-PRINT-SECRET|session|login_buffer/)
  }))

test('old components report missing native search capability; search never silently uses another provider', () =>
  withWorkspace((root) => {
    provider(root)
    const file = join(root, 'provider.cjs')
    writeFileSync(
      file,
      readFileSync(file, 'utf8')
        .replace('  wechat-search  native search\\n', '')
        .replace(
          "if(args.includes('catalog-search')||args.includes('--keyword')){",
          "if(args.includes('wechat-search')||args.includes('ilink')){process.exitCode=2;return;} if(args.includes('catalog-search')||args.includes('--keyword')){",
        ),
    )
    const inspected = json(root, 'doctor')
    assert.equal(inspected.capabilities.wechatSearch, false)
    assert.equal(inspected.checks.find((check: any) => check.name === 'native-wechat-search').state, 'warning')
    assert.equal(cli(root, 'doctor', '--require-remote', '--json').status, 1)
    const result = cli(root, 'search', '测试', '--source', 'wechat', '--json')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /component patch and rebuild/)
    assert.equal(
      calls(root).some((args) => args.includes('catalog-search') || args.includes('--store')),
      false,
    )
    assert.equal(existsSync(join(root, 'state', 'search-cache.json')), false)
  }))

test('WeChat upstream failures are sanitized and are not retried or cached', () =>
  withWorkspace((root) => {
    provider(root)
    const file = join(root, 'provider.cjs')
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(
        "if(args.includes('catalog-search')||args.includes('--keyword')){",
        "if(args.includes('wechat-search')){console.log(JSON.stringify({ok:false,error:{code:'upstream_rejected',message:'NEVER-PRINT-SECRET'}}));process.exitCode=1;return;} if(args.includes('catalog-search')||args.includes('--keyword')){",
      ),
    )
    const result = cli(root, 'search', '测试', '--source', 'wechat', '--json')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /upstream_rejected/)
    assert.doesNotMatch(result.stdout + result.stderr, /NEVER-PRINT-SECRET/)
    assert.equal(calls(root).filter((args) => args.includes('wechat-search')).length, 1)
    assert.equal(
      calls(root).some((args) => args.includes('ilink') || args.includes('catalog-search')),
      false,
    )
    assert.equal(existsSync(join(root, 'state', 'search-cache.json')), false)
  }))

test('invalid WeChat search arguments are rejected before any component starts', () =>
  withWorkspace((root) => {
    provider(root)
    for (const args of [
      ['--host-appid', 'invalid'],
      ['--limit', '51'],
    ]) {
      assert.equal(cli(root, 'search', '测试', '--source', 'wechat', ...args, '--json').status, 1)
    }
    assert.equal(existsSync(join(root, 'calls.jsonl')), false)
  }))

test('account list/select/delete are sanitized and deletion requires explicit confirmation', () =>
  withWorkspace((root) => {
    provider(root)
    const listed = json(root, 'account', 'list')
    assert.equal(listed.accounts[0].id, 'tester')
    assert.doesNotMatch(JSON.stringify(listed), /NEVER-PRINT-SECRET|session/)
    assert.equal(json(root, 'account', 'select', 'tester').id, 'tester')
    const count = calls(root).length
    const rejected = cli(root, 'account', 'delete', 'tester', '--json')
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /requires --yes/)
    assert.equal(calls(root).length, count)
    assert.equal(json(root, 'account', 'delete', 'tester', '--yes').action, 'delete')
  }))

test('download accepts original IDs, filters progress and records only a foreground job summary', () =>
  withWorkspace((root) => {
    provider(root)
    const result = cli(root, 'download', 'gh_demo@app', '-o', join(root, 'download'), '--progress', '--json')
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.appid, appid)
    assert.equal(report.username, 'gh_demo@app')
    const progress = result.stderr
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(progress.length, 1)
    assert.equal(progress[0].completed, 1)
    assert.doesNotMatch(result.stdout + result.stderr, /NEVER-PRINT-SECRET|opaque|"url"/)
    assert.ok(calls(root).find((args) => args.includes('--username')))
    const jobs = json(root, 'jobs', 'list')
    assert.equal(jobs.jobs[0].state, 'done')
    assert.equal(json(root, 'jobs', 'status', '--id', report.jobId).job.id, report.jobId)
    assert.doesNotMatch(
      readFileSync(join(root, 'state', 'jobs', report.jobId + '.json'), 'utf8'),
      /session|login_buffer|NEVER-PRINT-SECRET/,
    )
  }))

test('doctor reports optional dependencies, extended capabilities and stored public account state', () =>
  withWorkspace((root) => {
    provider(root)
    const ready = json(root, 'doctor', '--require-remote', '--account')
    assert.equal(ready.capabilities.catalogSearch, true)
    assert.equal(ready.capabilities.wechatSearch, true)
    assert.equal(ready.pureCli, true)
    assert.doesNotMatch(JSON.stringify(ready), /NEVER-PRINT-SECRET/)
    const optional = json(root, 'doctor', '--wx-dump', join(root, 'missing'))
    assert.equal(optional.ok, true)
    const failed = cli(root, 'doctor', '--require-remote', '--wx-dump', join(root, 'missing'), '--json')
    assert.equal(failed.status, 1)
    assert.equal(JSON.parse(failed.stdout).ok, false)
  }))

test('custom scan rules can be managed and HTML reports never expose matched values', () =>
  withWorkspace((root) => {
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'app.js'), 'const value = "my-custom-private-value"')
    json(root, 'rules', 'add', '--id', 'custom', '--pattern', 'my-custom-private-value', '--severity', 'low')
    const html = join(root, 'report.html')
    const report = json(root, 'analyze', source, '--html', html)
    assert.equal(report.secrets.findings[0].rule, 'custom')
    assert.equal(report.secrets.findings[0].match, '[REDACTED]')
    assert.doesNotMatch(readFileSync(html, 'utf8'), /my-custom-private-value/)
    assert.match(readFileSync(html, 'utf8'), /Content-Security-Policy/)
    json(root, 'rules', 'disable', '--id', 'custom')
    assert.equal(json(root, 'analyze', source).secrets.count, 0)
    json(root, 'rules', 'enable', '--id', 'custom')
    assert.equal(json(root, 'analyze', source).secrets.count, 1)
    json(root, 'rules', 'update', '--id', 'custom', '--pattern', 'other-pattern')
    assert.equal(json(root, 'analyze', source).secrets.count, 0)
    json(root, 'rules', 'remove', '--id', 'custom')
    assert.equal(
      json(root, 'rules', 'list').rules.some((rule: any) => rule.id === 'custom'),
      false,
    )
  }))

test('pathological custom regexes are terminated without hanging the main CLI', () =>
  withWorkspace((root) => {
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'app.js'), 'a'.repeat(100000) + '!')
    json(root, 'rules', 'add', '--id', 'pathological', '--pattern', '(a+)+$')
    const report = cli(root, 'analyze', source, '--scan-timeout', '1', '--json')
    assert.equal(report.status, 1)
    assert.equal(report.stdout, '')
    assert.match(report.stderr, /rules timed out/)
  }))

function netlogFixture() {
  return {
    constants: { logEventTypes: { URL_REQUEST_START_JOB: 1, HTTP_TRANSACTION_READ_RESPONSE_HEADERS: 2 } },
    events: [
      {
        type: 1,
        source: { id: 4 },
        params: {
          url: 'https://user:password@example.com/v1?token=secret&limit=1#private',
          method: 'POST',
          headers: ['Authorization: NEVER-PRINT-SECRET'],
        },
      },
      { type: 2, source: { id: 4 }, params: { headers: ['HTTP/1.1 200 OK', 'Set-Cookie: NEVER-PRINT-SECRET'] } },
    ],
  }
}
test('NetLog analysis associates source observations and redacts credentials, headers and fragments', () =>
  withWorkspace((root) => {
    const file = join(root, 'netlog.json')
    writeFileSync(file, JSON.stringify(netlogFixture()))
    const result = json(root, 'netlog', 'analyze', file)
    assert.equal(result.eventCount, 2)
    assert.deepEqual(result.items[0].methods, ['POST'])
    assert.deepEqual(result.items[0].statusCodes, [200])
    assert.doesNotMatch(JSON.stringify(result), /NEVER-PRINT-SECRET|user:password|token=secret|#private/)
    assert.equal(json(root, 'netlog', 'discover', root).files.length, 1)
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'app.js'), 'module.exports=1')
    assert.equal(json(root, 'analyze', source, '--netlog', file).networkEvidence.endpointCount, 1)
  }))

test('interrupted NetLogs use only complete events and malformed logs remain failures', () =>
  withWorkspace((root) => {
    const file = join(root, 'netlog.json')
    const full = JSON.stringify(netlogFixture())
    writeFileSync(file, full.slice(0, full.lastIndexOf('{"type":2')) + '{"type":2,"params":')
    const result = analyzeNetLog(file)
    assert.equal(result.partialLog, true)
    assert.equal(result.eventCount, 1)
    writeFileSync(file, '{"events": [broken}')
    assert.throws(() => analyzeNetLog(file), /Invalid Chromium/)
  }))

test('local state writes refuse symlinks and invalid rule input does not overwrite a configuration', () =>
  withWorkspace((root) => {
    const outside = join(root, 'outside.json')
    writeFileSync(outside, '{}')
    const link = join(root, 'link.json')
    symlinkSync(outside, link)
    assert.throws(() => writePrivateJson(link, { secret: 'unsafe' }), /incompatible/)
    assert.equal(readFileSync(outside, 'utf8'), '{}')
    const invalid = cli(root, 'rules', 'add', '--pattern', '(', '--json')
    assert.equal(invalid.status, 1)
    assert.equal(existsSync(join(root, 'state', 'scan-rules.json')), false)
  }))

test('online search caches are isolated when the selected account changes', () =>
  withWorkspace((root) => {
    provider(root)
    json(root, 'search', '测试', '--source', 'yyb')
    assert.equal(json(root, 'search', '测试', '--source', 'yyb').cached, true)
    writeFileSync(join(root, 'account-id'), 'tester-2')
    assert.equal(json(root, 'search', '测试', '--source', 'yyb').cached, false)
    assert.equal(calls(root).filter((args) => args.includes('catalog-search')).length, 2)
  }))

test('Ctrl+C stops the component and records an interrupted foreground job without a daemon', () =>
  withWorkspace(async (root) => {
    provider(root)
    writeFileSync(join(root, 'hang'), '')
    const child = spawn(process.execPath, [entry, 'download', appid, '-o', join(root, 'download'), '--json'], {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        DEV: 'false',
        WXAPKG_CLI_HOME: join(root, 'state'),
        WXAPKG_DUMP_BIN: join(root, 'provider.cjs'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.stdout.resume()
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('close', resolve)
      child.once('error', reject)
    })
    const deadline = Date.now() + 5000
    while (!existsSync(join(root, 'backend-pid')) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20))
    try {
      assert.ok(existsSync(join(root, 'backend-pid')), 'Component did not start')
      child.kill('SIGINT')
      assert.equal(await closed, 1)
      assert.match(stderr, /interrupted/)
      const pid = Number(readFileSync(join(root, 'backend-pid'), 'utf8'))
      assert.throws(() => process.kill(pid, 0), /ESRCH/)
      assert.equal(json(root, 'jobs', 'list').jobs[0].state, 'interrupted')
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      if (existsSync(join(root, 'backend-pid'))) {
        try {
          process.kill(Number(readFileSync(join(root, 'backend-pid'), 'utf8')), 'SIGKILL')
        } catch {}
      }
    }
  }))

test('history can be disabled and HTML report paths cannot overwrite source or existing output', () =>
  withWorkspace((root) => {
    provider(root)
    const result = json(root, 'download', appid, '-o', join(root, 'download'), '--no-history')
    assert.equal(result.jobId, null)
    assert.deepEqual(json(root, 'jobs', 'list').jobs, [])
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'app.js'), 'module.exports=1')
    const rejected = cli(root, 'analyze', source, '--html', join(source, 'app.js'), '--json')
    assert.equal(rejected.status, 1)
    assert.equal(readFileSync(join(source, 'app.js'), 'utf8'), 'module.exports=1')
    const existing = join(root, 'existing.html')
    writeFileSync(existing, 'keep')
    assert.equal(cli(root, 'analyze', source, '--html', existing, '--json').status, 1)
    assert.equal(readFileSync(existing, 'utf8'), 'keep')
  }))

test('NetLog numeric enum arrays and invalid source identifiers are handled conservatively', () =>
  withWorkspace((root) => {
    const data = netlogFixture()
    data.constants.logEventTypes = ['URL_REQUEST_START_JOB', 'HTTP_TRANSACTION_READ_RESPONSE_HEADERS'] as any
    data.events[0].type = 0
    data.events[1].type = 1
    data.events.push({ type: 1, source: { id: {} }, params: { url: 'https://ignored.example.com' } } as any)
    const file = join(root, 'netlog.json')
    writeFileSync(file, JSON.stringify(data))
    const result = analyzeNetLog(file)
    assert.equal(result.ignoredEvents, 1)
    assert.equal(result.endpointCount, 1)
    assert.deepEqual(result.items[0].statusCodes, [200])
  }))

test('a restored host project name is not assigned to an external plugin archive', () =>
  withWorkspace((root) => {
    const game = join(root, '测试游戏')
    const host = join(game, '.platform', 'original_wxapkg', appid, 'wxapkg')
    const pluginId = 'wxabcdef0123456789'
    const plugin = join(host, 'external', pluginId)
    mkdirSync(plugin, { recursive: true })
    writeFileSync(join(game, 'game.json'), '{}')
    const archive = makePackage([{ name: '/data.bin', data: Buffer.from('asset') }])
    writeFileSync(join(host, appid + '.wxapkg'), archive)
    writeFileSync(join(plugin, pluginId + '_t6.wxapkg'), archive)
    const result = json(root, 'search', '测试游戏', '--directory', game)
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].appid, appid)
  }))
