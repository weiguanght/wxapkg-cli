import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { WxDumpClient } from '@core/downloader/WxDumpClient'
import { downloadCocosResources } from '@core/downloader/CocosDownloader'
import { resolveOutputDirectory } from '@utils/outputPaths'
import { buildDownloadReport, finalizeDownloadReport } from '@core/downloader/DownloadReport'
import { restoreSupplementalArtifacts } from '@core/downloader/PlatformArtifact'
import { readWxapkg } from '@utils/wxapkgArchive'
import { WxapkgType } from '@/enum'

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
    args.push(...packages)
    const child = spawn(process.execPath, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '',
      stderr = ''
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
      if (stderr.length < 8192) stderr += chunk
    })
    child.on('error', (error) => {
      cleanup()
      reject(error)
    })
    child.on('close', (code) => {
      cleanup()
      if (code !== 0 || stopped) {
        reject(new Error(stderr.trim() || 'Unpack process failed'))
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
  options: { parse?: boolean; format?: boolean; entryPoint?: string } = {},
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
      )
  }
  return { restoredDir, selectedMainPackage: selected?.file || null, alternateMainPackages: alternateMains }
}

export async function runRemote(command: string, args: string[], options: any): Promise<void> {
  if (command === 'resources') {
    const report = await downloadCocosResources(args[0], options)
    printResult(report, options.json)
    if (!options.dryRun && (!report.ok || report.missingSubpackages.length)) process.exitCode = 1
    return
  }
  const client = new WxDumpClient({ wxDump: options.wxDump, timeout: options.timeout * 1000 })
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
    const raw = await client.status()
    const source = raw.account
    const account = source
      ? {
          nickName: String(source.nick_name || source.nickName || ''),
          status: String(source.status || source.state || 'unknown'),
          online:
            typeof source.online === 'boolean'
              ? source.online
              : ['online', 'valid'].includes(source.status || source.state),
        }
      : null
    printResult({ schemaVersion: 1, ok: true, command, account }, options.json)
    return
  }
  const appid = args[0]
  if (!/^wx[a-f\d]{16}$/i.test(appid)) throw new Error('AppID must be wx followed by 16 hexadecimal characters')
  const output = resolveOutputDirectory(options.output || path.join('downloads', appid))
  if (fs.existsSync(output) && fs.readdirSync(output).length)
    throw new Error('Download output directory must be empty; select a new output directory')
  const raw = await client.download({
    appid,
    out: output,
    version: options.version,
    versionType: Number(options.versionType),
    concurrency: options.concurrency,
    allPackages: options.allPackages !== false,
  })
  const { report, artifacts, codeArchives, externalPackages } = buildDownloadReport(raw, output, appid, options)
  const result: any = report
  if ((options.unpack || options.resources) && codeArchives.length) {
    try {
      const destination = path.join(output, 'project')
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
        })
      }
    } catch (error) {
      result.restoreError = error.message
    }
  }
  finalizeDownloadReport(result, options)
  printResult(report, options.json)
  if (!report.complete) process.exitCode = 1
}
