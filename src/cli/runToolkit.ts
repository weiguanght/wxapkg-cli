import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { defaultScanRoot } from './commands/scan'
import { buildCatalog, loadCatalog, saveCatalog, searchCatalog } from '@core/catalog/LocalCatalog'
import { WxDumpClient } from '@core/downloader/WxDumpClient'
import { listJobs, readJob } from '@core/downloader/JobStore'
import { manageRules } from '@core/analyzer/ScanRules'
import { analyzeNetLog, discoverNetLogs } from '@core/analyzer/NetLog'
import { cliHome, readPrivateJson, writePrivateJson } from '@utils/privateStore'
import { APP_ID, USERNAME, publicApp, safeText, targetId } from '@utils/publicData'
import { runRuntime } from './runRuntime'
import { exportDiagnostics } from '@core/diagnostics/Diagnostics'

function print(result: any, json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return
  }
  process.stdout.write(`${result.command}: ${result.ok ? 'ok' : 'not ready'}\n`)
  if (['search', 'index'].includes(result.command))
    for (const item of result.items || [])
      process.stdout.write(`${item.appid}\t${item.name}\t${item.packages?.length ?? '-'} package(s)\n`)
  if (result.command === 'app') {
    process.stdout.write(`${result.appid || '-'}\t${result.profile?.name || result.local?.name || '-'}\n`)
    if (result.listing) process.stdout.write(`yyb-listing: ${result.listing.state}\n`)
    for (const item of result.local?.packages || []) process.stdout.write(`${item.version ?? '-'}\t${item.path}\n`)
  }
  if (result.command === 'doctor')
    for (const check of result.checks) process.stdout.write(`${check.state}\t${check.name}\t${check.note || ''}\n`)
  if (result.command === 'index')
    process.stdout.write(`${result.applicationCount} application(s), ${result.packageCount} package(s)\n`)
  if (result.command === 'rules')
    for (const rule of result.rules)
      process.stdout.write(`${rule.enabled ? 'enabled' : 'disabled'}\t${rule.id}\t${rule.severity}\n`)
  if (result.command === 'netlog') {
    process.stdout.write(
      `${result.eventCount ?? '-'} event(s), ${
        result.endpointCount ?? result.files?.length ?? 0
      } endpoint(s)/file(s)\n`,
    )
    if (['search', 'index'].includes(result.command))
      for (const item of result.items || []) process.stdout.write(`${item.methods.join(',')}\t${item.url}\n`)
    for (const item of result.files || []) process.stdout.write(`${item.size}\t${item.path}\n`)
    if (result.partialLog) process.stdout.write('Partial log: only complete events were analyzed\n')
  }
  if (result.command === 'jobs')
    for (const job of result.jobs || [result.job])
      if (job) process.stdout.write(`${job.id}\t${job.command}\t${job.state}\n`)
}

function keyword(input: string): string {
  const value = input.trim()
  if (!value || [...value].length > 200 || /[\x00-\x1f\x7f-\x9f]/.test(value))
    throw new Error('Keyword requires 1..200 characters without control characters')
  return value
}

async function onlineSearch(client: WxDumpClient, query: string, options: any) {
  const source = options.source
  if (options.limit > (source === 'wechat' ? 50 : 100))
    throw new Error(`${source} search limit is ${source === 'wechat' ? 50 : 100}`)
  if (options.hostAppid && !APP_ID.test(options.hostAppid)) throw new Error('Invalid --host-appid')
  const status = await client.status()
  const accountId = status.account?.openid || status.account?.id
  if (!status.account) throw new Error('Online search requires an authorized account; run login first')
  const external = source === 'wechat' ? options.wxSearch || process.env.WXAPKG_SEARCH_BIN : undefined
  const implementation = external ? ['external', path.resolve(external)] : ['native', client.executableIdentity()]
  const cacheKey =
    typeof accountId === 'string' && accountId
      ? createHash('sha256')
          .update(
            JSON.stringify([
              accountId,
              source,
              query,
              options.limit,
              options.hostAppid,
              implementation,
              process.env.WXAPKG_REMOTE_HOME,
            ]),
          )
          .digest('hex')
      : null
  const cacheFile = path.join(cliHome(), 'search-cache.json')
  const cache = readPrivateJson(cacheFile, { schemaVersion: 1, entries: [] })
  if (cache.schemaVersion !== 1 || !Array.isArray(cache.entries) || cache.entries.length > 100)
    throw new Error('Invalid local search cache')
  const hit =
    cacheKey &&
    cache.entries.find(
      (entry: any) =>
        entry.key === cacheKey && Date.now() - entry.createdAt >= 0 && Date.now() - entry.createdAt < 600000,
    )
  if (hit && !options.refresh) {
    if (!Array.isArray(hit.result?.items)) throw new Error('Invalid cached search item list')
    return {
      items: hit.result.items.slice(0, options.limit).map(publicApp),
      total: hit.result.total,
      truncated: hit.result.truncated === true,
      cached: true,
      catalogExhaustive: false,
    }
  }
  const raw =
    source === 'yyb'
      ? await client.catalogSearch(query, options.limit)
      : external
      ? await client.externalWechatSearch(
          external,
          path.resolve(
            process.env.WXAPKG_REMOTE_HOME || path.join(process.env.APPDATA || os.homedir(), 'wxapkg-dump', 'remote'),
          ),
          query,
          options.limit,
          options.hostAppid,
        )
      : await client.wechatSearch(query, options.limit, options.hostAppid)
  if (!Array.isArray(raw.items)) throw new Error('Search component returned no valid item list')
  const seen = new Set<string>()
  const items = raw.items.map(publicApp).filter((item: any) => {
    if (seen.has(item.appid)) return false
    seen.add(item.appid)
    return true
  })
  const result = {
    items: items.slice(0, options.limit),
    total: items.length,
    truncated: Boolean(raw.truncated) || items.length > options.limit,
    catalogExhaustive: false,
    cached: false,
    note: 'Provider results may contain recommendations; this is not an exhaustive application catalogue.',
  }
  if (cacheKey)
    writePrivateJson(cacheFile, {
      schemaVersion: 1,
      entries: [
        { key: cacheKey, createdAt: Date.now(), result },
        ...cache.entries.filter((entry: any) => entry.key !== cacheKey && Date.now() - entry.createdAt < 600000),
      ].slice(0, 100),
    })
  return result
}

export async function runToolkit(command: string, args: string[], options: any): Promise<void> {
  if (['runtime', 'cdp', 'network', 'capture', 'userscript', 'route'].includes(command)) {
    await runRuntime(command, args, options)
    return
  }
  const client = new WxDumpClient({ wxDump: options.wxDump, timeout: (options.timeout || 30) * 1000 })
  let result: any
  if (command === 'diagnostics') {
    result = await exportDiagnostics(client, options)
    print(result, options.json)
    return
  }
  if (command === 'search') {
    const query = keyword(args[0])
    result =
      options.source === 'offline'
        ? searchCatalog(
            options.directory ? buildCatalog(options.directory, options.depth) : loadCatalog(),
            query,
            options.limit,
          )
        : await onlineSearch(client, query, options)
    result = { ...result, keyword: query, source: options.source }
  } else if (command === 'index') {
    const action = args[0] || 'stats'
    if (args[1] && action !== 'rebuild') throw new Error('Directory argument is only valid for index rebuild')
    const catalog =
      action === 'rebuild' ? buildCatalog(args[1] || defaultScanRoot(), options.depth, Boolean(args[1])) : loadCatalog()
    if (action === 'rebuild') saveCatalog(catalog)
    if (action === 'packages' && !APP_ID.test(options.appid || '')) throw new Error('index packages requires --appid')
    result = {
      action,
      generatedAt: catalog.generatedAt,
      root: catalog.root,
      applicationCount: catalog.items.length,
      packageCount: catalog.items.reduce((sum, item) => sum + item.packages.length, 0),
      unassociatedCount: catalog.unassociatedCount,
      ...(action === 'browse'
        ? { items: catalog.items.slice(0, options.limit), truncated: catalog.items.length > options.limit }
        : {}),
      ...(action === 'packages' ? { items: catalog.items.filter((i) => i.appid === options.appid) } : {}),
    }
  } else if (command === 'app') {
    const id = targetId(args[0])
    if (USERNAME.test(id) && !options.remote) throw new Error('Original IDs require --remote to resolve the AppID')
    const profile = options.remote ? publicApp(await client.info(id)) : null
    if (profile && APP_ID.test(id) && profile.appid !== id)
      throw new Error('Backend returned a different application identity')
    const appid = profile?.appid || id
    let listing: any = null
    if (options.listing) {
      const capabilities = await client.capabilities()
      if (!capabilities.catalogDetail)
        throw new Error('Listing check requires the catalog-detail component patch; no search-based fallback')
      const raw = await client.catalogDetail(appid)
      if (
        raw.appid !== appid ||
        !['listed', 'not-listed'].includes(raw.state) ||
        typeof raw.listed !== 'boolean' ||
        raw.listed !== (raw.state === 'listed')
      )
        throw new Error('Invalid listing result; cannot conclude listed or not-listed')
      if (
        typeof raw.catalogPresent !== 'boolean' ||
        (raw.catalogPresent
          ? !Number.isSafeInteger(raw.status) || !Number.isSafeInteger(raw.gameType)
          : raw.status !== null || raw.gameType !== null) ||
        raw.listed !== (raw.catalogPresent && raw.status === 1 && [2, 3].includes(raw.gameType))
      )
        throw new Error('Listing detail does not prove consistent app status/type')
      listing = {
        source: 'yyb-detail',
        state: raw.state,
        listed: raw.listed,
        catalogPresent: raw.catalogPresent === true,
        status: Number.isSafeInteger(raw.status) ? raw.status : null,
        gameType: Number.isSafeInteger(raw.gameType) ? raw.gameType : null,
        checkedAt: new Date().toISOString(),
        runtimeChecked: false,
      }
    }
    let catalog: ReturnType<typeof buildCatalog> | null = null
    if (options.directory) catalog = buildCatalog(options.directory, options.depth)
    else if (fs.existsSync(path.join(cliHome(), 'catalog.json'))) catalog = loadCatalog()
    result = {
      appid,
      profile,
      local: catalog?.items.find((item) => item.appid === appid) || null,
      localIndexChecked: Boolean(catalog),
      remoteChecked: Boolean(options.remote),
      listingChecked: Boolean(listing),
      listing,
      runtimeChecked: false,
      note: 'Package paths and numeric-directory versions are local observations, not completeness, store-listing or runtime validation.',
    }
  } else if (command === 'rules') result = manageRules(args[0] || 'list', options)
  else if (command === 'netlog')
    result = args[0] === 'analyze' ? analyzeNetLog(args[1], options.limit) : discoverNetLogs(args[1], options.depth)
  else if (command === 'jobs')
    result = args[0] === 'status' ? { job: readJob(options.id || '') } : { jobs: listJobs(options.limit) }
  else if (command === 'doctor') {
    const checks: Array<{ name: string; state: string; note?: string }> = [
      {
        name: 'node',
        state: Number(process.versions.node.split('.')[0]) >= 18 ? 'ready' : 'failed',
        note: process.version,
      },
    ]
    let parent = cliHome()
    while (!fs.existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent)
    try {
      fs.accessSync(parent, fs.constants.R_OK | fs.constants.W_OK)
      checks.push({ name: 'local-state-directory', state: 'ready', note: cliHome() })
    } catch {
      checks.push({ name: 'local-state-directory', state: 'failed' })
    }
    let capabilities: any = null
    try {
      capabilities = await client.capabilities()
      checks.push({ name: 'wx-dump', state: 'ready' })
      checks.push({
        name: 'extended-component',
        state: capabilities.accountManagement && capabilities.catalogSearch ? 'ready' : 'warning',
        note: 'Account/search extensions require the bundled native patch',
      })
      checks.push({
        name: 'application-store-listing',
        state: capabilities.catalogDetail ? 'ready' : 'warning',
        note: 'Exact listing check requires the incremental catalog-detail patch; not a login or runtime probe',
      })
      checks.push({
        name: 'native-wechat-search',
        state: capabilities.wechatSearch ? 'ready' : 'warning',
        note: capabilities.wechatSearch
          ? 'Native CLI protocol; no Windows executable or WeChat process required'
          : 'Apply the updated bundled component patch and rebuild for native WeChat search',
      })
    } catch {
      checks.push({
        name: 'wx-dump',
        state: options.requireRemote ? 'failed' : 'optional-missing',
        note: 'Install the CLI or set WXAPKG_DUMP_BIN / --wx-dump',
      })
    }
    let account: any = null
    if (options.account) {
      try {
        const raw = await client.status()
        account = raw.account
          ? {
              nickName: safeText(raw.account.nick_name || raw.account.nickName),
              status: safeText(raw.account.state || raw.account.status, 32),
            }
          : null
        checks.push({
          name: 'stored-account',
          state: ['online', 'valid'].includes(account?.status) ? 'ready' : 'warning',
          note: 'Stored state only; no remote validity probe was made',
        })
      } catch {
        checks.push({ name: 'stored-account', state: 'warning', note: 'Cannot read public account status' })
      }
    }
    result = {
      ok:
        !checks.some((c) => c.state === 'failed') &&
        (!options.requireRemote ||
          Boolean(
            capabilities?.accountManagement &&
              capabilities?.catalogSearch &&
              capabilities?.wechatSearch &&
              (!options.account || ['online', 'valid'].includes(account?.status)),
          )),
      platform: process.platform,
      arch: process.arch,
      pureCli: true,
      checks,
      capabilities,
      account,
    }
  } else throw new Error('Unknown toolkit command')
  result = { schemaVersion: 1, ok: true, ...result, command }
  print(result, options.json)
  if (!result.ok) process.exitCode = 1
}
