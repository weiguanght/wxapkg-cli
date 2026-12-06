import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { WxDumpClient } from '@core/downloader/WxDumpClient'
import { downloadCocosResources, validateCdnOptions } from '@core/downloader/CocosDownloader'
import { resolveOutputDirectory } from '@utils/outputPaths'
import { buildDownloadReport, finalizeDownloadReport } from '@core/downloader/DownloadReport'
import { restoreSupplementalArtifacts } from '@core/downloader/PlatformArtifact'
import { readWxapkg } from '@utils/wxapkgArchive'
import { WxapkgType } from '@/enum'
import { startJob, finishJob } from '@core/downloader/JobStore'
import { APP_ID, USERNAME, safeText, targetId } from '@utils/publicData'
import { beginDownload, downloadRequest, validateDownloadOutput } from '@core/downloader/DownloadSession'
import { ProgressCallback, validProgress } from '@utils/progress'

const mainTypes: Array<string | null> = [
  WxapkgType.APP_V1,
  WxapkgType.APP_V2,
  WxapkgType.APP_V3,
  WxapkgType.APP_V4,
  WxapkgType.GAME,
]

function printResult(result: any, json: boolean): void {
  if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else if (result.command === 'login') {
    process.stdout.write(`Login status: ${result.status}\n`)
    if (result.qrUrl)
      process.stdout.write(
        `Open this URL and scan the QR code: ${result.qrUrl}\nPoll with: wxapkg login --session ${result.session}\n`,
      )
  } else if (result.command === 'account' && result.action && result.action !== 'status') {
    for (const account of result.accounts || [])
      process.stdout.write(`${account.selected ? '*' : '-'}\t${account.id}\t${account.nickName}\t${account.status}\n`)
    if (result.id) process.stdout.write(`${result.action}: ${result.id}\n`)
  } else if (result.command === 'account') {
    process.stdout.write(
      `Account: ${result.account?.nickName || '-'}\nStatus: ${result.account?.status || 'not signed in'}\n`,
    )
  } else if (result.command === 'resources') {
    process.stdout.write(
      `${result.dryRun ? 'Planned' : 'Processed'} ${result.fileCount} resource file(s): ${
        result.downloadedCount
      } downloaded, ${result.existingCount} existing, ${result.failedCount} failed, ${
        result.unresolved.length
      } unresolved\n`,
    )
    for (const file of result.files)
      process.stdout.write(`${file.state}\t${file.path}${file.error ? `\t${file.error}` : ''}\n`)
    for (const issue of result.unresolved)
      process.stdout.write(`unresolved\t${issue.bundle}\t${issue.path || '-'}\t${issue.reason}\n`)
    if (result.missingSubpackages.length)
      process.stdout.write(`Missing platform subpackages: ${result.missingSubpackages.join(', ')}\n`)
  } else {
    process.stdout.write(
      `Downloaded ${result.downloadedCount}/${result.packageCount} package(s) into ${result.outputDir}\n`,
    )
    for (const file of result.packages)
      process.stdout.write(
        `${file.error ? 'failed' : file.skipped ? 'skipped' : 'downloaded'}\t${file.module || '(main)'}\t${
          file.path || '-'
        }${file.error ? `\t${file.error}` : ''}\n`,
      )
    if (result.missingSubpackages.length)
      process.stdout.write(`Missing subpackages: ${result.missingSubpackages.join(', ')}\n`)
    if (result.missingMainPackage) process.stdout.write('Missing main code package\n')
    if (result.restoreError) process.stdout.write(`Restore failed: ${result.restoreError}\n`)
    for (const warning of result.warnings || []) process.stdout.write(`Warning: ${warning}\n`)
    if (result.restoredDir) process.stdout.write(`Restored project: ${result.restoredDir}\n`)
    if (result.resources)
      process.stdout.write(
        `Resources: ${result.resources.downloadedCount} downloaded, ${result.resources.failedCount} failed, ${result.resources.unresolved.length} unresolved\n`,
      )
    if (result.supplementalFiles?.length)
      process.stdout.write(`Saved ${result.supplementalFiles.length} supplemental source-map/config file(s)\n`)
    for (const dependency of result.dependencies || [])
      process.stdout.write(
        `Dependency: ${dependency.appid || '(unknown owner)'} v${dependency.version}\t${dependency.state}\n`,
      )
    if (result.completeness)
      process.stdout.write(
        `Completeness: ${Object.entries(result.completeness)
          .map(([key, value]) => `${key}=${value}`)
          .join(', ')}\n`,
      )
  }
}

function unpackChild(
  packages: string[],
  output: string,
  appid: string,
  parse: boolean,
  format: boolean,
  keep: boolean,
  entryPoint = process.argv[1],
  onProgress?: ProgressCallback,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [
      ...process.execArgv,
      entryPoint,
      '--log-level',
      'error',
      'unpack',
      '--json',
      '-o',
      output,
      '-i',
      appid,
    ]
    if (!parse) args.push('--no-parse')
    if (format) args.push('--format')
    if (keep) args.push('--no-clear-save')
    if (onProgress) args.push('--progress')
    args.push(...packages)
    const child = spawn(process.execPath, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '',
      pending = ''
    let stopped = false
    let forceTimer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      stopped = true
      child.kill()
      forceTimer ??= setTimeout(() => child.kill('SIGKILL'), 1000)
    }
    const timer = setTimeout(stop, 10 * 60 * 1000)
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(forceTimer)
      process.removeListener('SIGINT', stop)
      process.removeListener('SIGTERM', stop)
    }
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop()!.slice(-8192)
      for (const line of lines) {
        if (line.length > 4096 || !line.startsWith('{')) continue
        try {
          const e = JSON.parse(line)
          if (e.schemaVersion === 1 && e.event === 'progress' && e.command === 'unpack' && validProgress(e))
            onProgress?.({ phase: e.phase, completed: e.completed, total: e.total })
        } catch {}
      }
    })
    child.on('error', (error) => {
      cleanup()
      reject(error)
    })
    child.on('close', (code) => {
      cleanup()
      if (code !== 0 || stopped) {
        reject(new Error('Unpack process failed; raw child logs omitted'))
        return
      }
      try {
        resolve(JSON.parse(stdout).outputDir)
      } catch {
        reject(new Error('Unpack returned invalid JSON'))
      }
    })
  })
}

// The platform can list thin/full and runtime-specific variants of one main
// package. Preserve every original archive, but restore only one main variant.
export async function restoreDownloadedPackages(
  inputs: string[],
  output: string,
  appid: string,
  options: { parse?: boolean; format?: boolean; entryPoint?: string; onProgress?: ProgressCallback } = {},
) {
  const inspected = [...new Set(inputs)].map((file) => {
    const archive = readWxapkg(fs.readFileSync(file), file, appid)
    const config = archive.entries.find((entry) => entry.path === 'app-config.json')
    return {
      file,
      type: archive.type,
      count: archive.entries.length,
      bytes: archive.data.length,
      configHash: config
        ? createHash('sha256').update(archive.data.subarray(config.start, config.end)).digest('hex')
        : null,
    }
  })
  const mains = inspected
    .filter((item) => mainTypes.includes(item.type))
    .sort((left, right) => right.count - left.count || right.bytes - left.bytes || left.file.localeCompare(right.file))
  const selected = mains[0]
  if (selected?.configHash && mains.some((item) => item.configHash && item.configHash !== selected.configHash))
    throw new Error('Conflicting main package configurations; refusing to merge different platform variants')
  const alternateMains = mains.slice(1).map((item) => item.file)
  const selectedInputs = inspected.filter((item) => !alternateMains.includes(item.file))
  const code = selectedInputs.filter((item) => item.type)
  const assets = selectedInputs.filter((item) => !item.type)
  let restoredDir: string
  if (options.parse === false || !code.length)
    restoredDir = await unpackChild(
      selectedInputs.map((item) => item.file),
      output,
      appid,
      false,
      false,
      false,
      options.entryPoint,
      options.onProgress,
    )
  else {
    restoredDir = await unpackChild(
      code.map((item) => item.file),
      output,
      appid,
      true,
      Boolean(options.format),
      false,
      options.entryPoint,
      options.onProgress,
    )
    if (assets.length)
      await unpackChild(
        assets.map((item) => item.file),
        output,
        appid,
        false,
        false,
        true,
        options.entryPoint,
        options.onProgress,
      )
  }
  return { restoredDir, selectedMainPackage: selected?.file || null, alternateMainPackages: alternateMains }
}

export async function runRemote(command: string, args: string[], options: any): Promise<void> {
  const enabled = Boolean(options.progress || (!options.json && process.stderr.isTTY))
  let last = 0
  const onProgress = enabled
    ? (event: any) => {
        if (Date.now() - last < 100 && event.completed !== event.total) return
        last = Date.now()
        process.stderr.write(
          JSON.stringify({
            schemaVersion: 1,
            event: 'progress',
            phase: event.phase,
            completed: event.completed,
            total: event.total,
          }) + '\n',
        )
      }
    : undefined
  const job =
    ['download', 'download-batch', 'resources'].includes(command) && options.history !== false
      ? startJob(command)
      : null
  try {
    const result = await runRemoteImpl(command, args, { ...options, onProgress, jobId: job?.id })
    if (job) finishJob(job, process.exitCode ? 'failed' : 'done', result)
  } catch (error) {
    if (job) finishJob(job, /interrupted/.test(error.message) ? 'interrupted' : 'failed')
    throw error
  }
}

async function runRemoteImpl(command: string, args: string[], options: any): Promise<any> {
  if (command === 'download' || command === 'download-batch') {
    if (
      !options.resources &&
      (options.cdnManifest ||
        options.mediaManifest ||
        options.cdn === false ||
        options.media === false ||
        options.allowOrigin?.length)
    )
      throw new Error('CDN/audio flags require --resources for download commands')
    validateCdnOptions(options)
  }
  if (command === 'download-batch') {
    const ids = [...new Set((Array.isArray(args[0]) ? args[0] : args).map(targetId))] as string[]
    if (!ids.length || ids.length > 20) throw new Error('Batch download requires 1..20 explicit application IDs')
    const root = resolveOutputDirectory(options.output)
    for (const id of ids) {
      const out = path.join(root, id.replace('@', '_'))
      if (fs.lstatSync(out, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe batch output link')
      validateDownloadOutput(out, downloadRequest(id, options), Boolean(options.resume))
    }
    const items = []
    for (const id of ids) {
      try {
        const report = await runRemoteImpl('download', [id], {
          ...options,
          quiet: true,
          output: path.join(root, id.replace('@', '_')),
          onProgress: options.onProgress
            ? (event: any) => options.onProgress({ ...event, appid: APP_ID.test(id) ? id : undefined })
            : undefined,
        })
        items.push({
          target: id,
          appid: report.appid,
          complete: report.complete,
          outputDir: report.outputDir,
          packageCount: report.packageCount,
          failedCount: report.failedCount,
          reusedCount: report.reusedCount,
        })
      } catch (error) {
        if (/interrupted/.test(error.message)) throw error
        items.push({
          target: id,
          complete: false,
          error: 'Application download failed; inspect its checkpoint and retry individually',
        })
      }
      if (options.failFast && !items[items.length - 1].complete) break
      if (items.length < ids.length)
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            process.removeListener('SIGINT', stop)
            process.removeListener('SIGTERM', stop)
          }
          const stop = () => {
            clearTimeout(timer)
            cleanup()
            reject(new Error('Batch download interrupted'))
          }
          const timer = setTimeout(() => {
            cleanup()
            resolve()
          }, options.delay * 1000)
          process.once('SIGINT', stop)
          process.once('SIGTERM', stop)
        })
    }
    const result = {
      schemaVersion: 1,
      command,
      ok: items.length === ids.length && items.every((item) => item.complete),
      outputDir: root,
      requestedCount: ids.length,
      processedCount: items.length,
      items,
      jobId: options.jobId || null,
    }
    if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    else for (const item of items) process.stdout.write(`${item.complete ? 'complete' : 'failed'}\t${item.target}\n`)
    if (!result.ok) process.exitCode = 1
    return result
  }
  if (command === 'resources') {
    const report = await downloadCocosResources(args[0], options)
    Object.assign(report, { jobId: options.jobId || null })
    printResult(report, options.json)
    if (!options.dryRun && (!report.ok || report.missingSubpackages.length)) process.exitCode = 1
    return report
  }
  const client = new WxDumpClient({
    wxDump: options.wxDump,
    timeout: options.timeout * 1000,
    onProgress: options.onProgress,
  })
  if (command === 'login') {
    const raw = options.session ? await client.checkQr(options.session) : await client.loginQr()
    const result = options.session
      ? { status: String(raw.status), session: options.session, nickName: String(raw.nick_name || raw.nickName || '') }
      : {
          status: 'waiting',
          session: String(raw.session || raw.sessionId || ''),
          qrUrl: String(raw.qr_url || raw.qrContent || ''),
          expiresIn: Number(raw.expires_in || raw.expiresIn || 0),
        }
    if (!result.session || (!options.session && !result.qrUrl))
      throw new Error('wx-dump returned an incomplete QR session')
    if (!['waiting', 'scanned', 'confirmed', 'expired', 'cancelled'].includes(result.status))
      throw new Error('wx-dump returned an invalid QR status')
    printResult(
      { schemaVersion: 1, ok: !['expired', 'cancelled'].includes(result.status), command, ...result },
      options.json,
    )
    if (['expired', 'cancelled'].includes(result.status)) process.exitCode = 1
    return
  }
  if (command === 'account') {
    const action = args[0] || 'status'
    if (action !== 'status') {
      const id = args[1]
      if (action === 'list' && id) throw new Error('account list does not accept an ID')
      if (action !== 'list' && (!id || !/^[a-z\d_-]{1,128}$/i.test(id)))
        throw new Error('Account select/delete requires a public account ID from account list')
      if (action === 'delete' && !options.yes) throw new Error('Account deletion requires --yes')
      const raw = await client.accounts(action, id)
      const accounts = action === 'list' ? raw.accounts : undefined
      if (action === 'list' && !Array.isArray(accounts)) throw new Error('Backend returned no account list')
      const result = {
        schemaVersion: 1,
        ok: true,
        command,
        action,
        ...(id ? { id } : {}),
        ...(accounts
          ? {
              accounts: accounts.map((item: any) => {
                if (typeof item.id !== 'string' || !/^[a-z\d_-]{1,128}$/i.test(item.id))
                  throw new Error('Backend returned an invalid public account ID')
                return {
                  id: item.id,
                  nickName: safeText(item.nickName || item.nick_name),
                  status: safeText(item.status || item.state, 32),
                  selected: item.selected === true,
                }
              }),
            }
          : {}),
      }
      if ((action === 'select' && raw.selected !== true) || (action === 'delete' && raw.deleted !== true))
        throw new Error('Backend did not confirm the requested account action')
      printResult(result, options.json)
      return result
    }
    if (args[1]) throw new Error('account status does not accept an ID')
    const raw = await client.status()
    const source = raw.account
    const account = source
      ? {
          nickName: safeText(source.nick_name || source.nickName),
          status: safeText(source.status || source.state || 'unknown', 32),
          online:
            typeof source.online === 'boolean'
              ? source.online
              : ['online', 'valid'].includes(source.status || source.state),
        }
      : null
    printResult({ schemaVersion: 1, ok: true, command, account }, options.json)
    return
  }
  const id = targetId(args[0])
  const username = USERNAME.test(id) ? id : undefined
  let appid = APP_ID.test(id) ? id : undefined
  const output = resolveOutputDirectory(options.output || path.join('downloads', id.replace('@', '_')))
  const session = beginDownload(output, downloadRequest(id, options), Boolean(options.resume))
  let finished = false
  try {
    const raw = await client.download({
      appid,
      username,
      out: output,
      version: options.version,
      versionType: Number(options.versionType),
      concurrency: options.concurrency,
      allPackages: options.allPackages !== false,
      resume: Boolean(options.resume),
    })
    if (username) {
      if (!APP_ID.test(raw.appid || '')) throw new Error('Backend did not resolve the original ID to an AppID')
      appid = raw.appid
    }
    const { report, artifacts, codeArchives, externalPackages } = buildDownloadReport(raw, output, appid, options)
    Object.assign(report, { jobId: options.jobId || null, ...(username ? { username } : {}) })
    const result: any = report
    if ((options.unpack || options.resources) && codeArchives.length) {
      try {
        const destination =
          options.resume && fs.existsSync(path.join(output, 'project'))
            ? path.join(output, `project-recovery-${Date.now()}-${process.pid}`)
            : path.join(output, 'project')
        Object.assign(
          result,
          await restoreDownloadedPackages(
            codeArchives.map((entry) => entry.path),
            destination,
            appid,
            options,
          ),
        )
        if (result.alternateMainPackages.length)
          result.warnings.push(
            `${result.alternateMainPackages.length} alternate main package(s) kept as original archives; restored the most complete variant`,
          )
        result.supplementalFiles = restoreSupplementalArtifacts(result.restoredDir, artifacts)
        for (const external of externalPackages.filter(
          (entry) => !entry.error && !entry.skipped && entry.integrity.structureValidated,
        )) {
          const dependencyOutput = path.join(result.restoredDir, '.platform/dependencies', external.appid)
          const restored = await restoreDownloadedPackages([external.path], dependencyOutput, external.appid, options)
          Object.assign(external, { restoredDir: restored.restoredDir })
        }
        if (options.resources) {
          result.resources = await downloadCocosResources(result.restoredDir, {
            concurrency: options.concurrency,
            timeout: 60,
            maxFileMib: 128,
            onProgress: options.onProgress,
            cdn: options.cdn,
            cdnManifest: options.cdnManifest,
            media: options.media,
            mediaManifest: options.mediaManifest,
            allowOrigin: options.allowOrigin,
          })
        }
      } catch (error) {
        result.restoreError = error.message
      }
    }
    finalizeDownloadReport(result, options)
    session.finish(report.complete ? 'done' : 'failed', report)
    finished = true
    if (!options.quiet) printResult(report, options.json)
    if (!report.complete && !options.quiet) process.exitCode = 1
    return report
  } catch (error) {
    if (!finished) session.finish(/interrupted/.test(error.message) ? 'interrupted' : 'failed')
    throw error
  }
}
