import fs from 'node:fs'
import path from 'node:path'
import { Argument, Command, Option } from 'commander'
import { WxapkgType } from '@/enum'
import { readWxapkg } from '@utils/wxapkgArchive'
import { outputConfig } from '@/cli/outputConfig'

type PackageInfo = {
  schemaVersion: 1
  ok: true
  command: 'info'
  path: string
  encrypted: boolean
  appid: string | null
  size: number
  fileCount: number
  packageType: WxapkgType | null
  files?: string[]
}

function readPackageInfo(filePath: string, explicitAppId?: string, includeFiles = false): PackageInfo {
  const absolutePath = path.resolve(filePath)
  const raw = fs.readFileSync(absolutePath)
  const { entries, type, encrypted, appid } = readWxapkg(raw, absolutePath, explicitAppId)
  return {
    schemaVersion: 1,
    ok: true,
    command: 'info',
    path: absolutePath,
    encrypted,
    appid,
    size: raw.length,
    fileCount: entries.length,
    packageType: type,
    ...(includeFiles ? { files: entries.map(({ name }) => name) } : {}),
  }
}

export const infoCommand = new Command('info')
  .description('Inspect wxapkg header, package type and file count')
  .addArgument(new Argument('<packages...>', 'wxapkg files to inspect'))
  .addOption(new Option('-i, --appid <appid>', 'AppID for encrypted packages'))
  .addOption(new Option('--files', 'Include the package file list'))
  .addOption(new Option('--json', 'Print machine-readable JSON'))
  .configureOutput(outputConfig)
  .action((packages: string[], options: { appid?: string; files?: boolean; json?: boolean }) => {
    const results = packages.map((filePath) => readPackageInfo(filePath, options.appid, options.files))
    if (options.json) {
      process.stdout.write(`${JSON.stringify(results.length === 1 ? results[0] : results, null, 2)}\n`)
      return
    }
    for (const result of results) {
      process.stdout.write(`Path: ${result.path}\n`)
      process.stdout.write(`Encrypted: ${result.encrypted ? 'yes' : 'no'}\n`)
      process.stdout.write(`AppID: ${result.appid || '-'}\n`)
      process.stdout.write(`Package type: ${result.packageType || 'unknown'}\n`)
      process.stdout.write(`Files: ${result.fileCount}\n`)
      if (result.files) result.files.forEach((file) => process.stdout.write(`  ${file}\n`))
    }
  })
