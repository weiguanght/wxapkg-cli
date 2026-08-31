import fs from 'node:fs'
import path from 'node:path'
import { Argument, Command, Option } from 'commander'
import { WxapkgType } from '@/enum'
import { checkWxapkg, checkWxapkgType } from '@utils/checkWxapkg'
import { decryptWxapkgBuffer } from '@utils/crypto'
import { outputConfig } from '@/cli/outputConfig'

type PackageInfo = {
  path: string
  encrypted: boolean
  appid: string | null
  size: number
  fileCount: number
  packageType: WxapkgType | null
  files?: string[]
}

const APP_ID_PATTERN = /wx[a-z0-9]{16}/i

function parseFileList(data: Buffer): { names: string[]; type: WxapkgType | null } {
  if (data.length < 18 || !checkWxapkg(data)) throw new Error('invalid wxapkg header')
  const indexLength = data.readUInt32BE(5)
  const indexEnd = 14 + indexLength
  if (indexEnd > data.length || indexEnd < 18) throw new Error('invalid wxapkg index length')
  const fileCount = data.readUInt32BE(14)
  let offset = 18
  const names: string[] = []
  for (let i = 0; i < fileCount; i++) {
    if (offset + 4 > indexEnd) throw new Error('truncated wxapkg file index')
    const nameLength = data.readUInt32BE(offset)
    offset += 4
    if (nameLength > indexEnd - offset) throw new Error('invalid wxapkg filename length')
    const name = data.toString('utf8', offset, offset + nameLength)
    offset += nameLength
    if (offset + 8 > indexEnd) throw new Error('truncated wxapkg file index')
    const start = data.readUInt32BE(offset)
    const size = data.readUInt32BE(offset + 4)
    offset += 8
    if (start > data.length || size > data.length - start) throw new Error(`invalid data range for ${name}`)
    names.push(name)
  }
  return {
    names,
    type: checkWxapkgType(names.map((name) => path.basename(name))),
  }
}

function readPackageInfo(filePath: string, appid?: string, includeFiles = false): PackageInfo {
  const absolutePath = path.resolve(filePath)
  const raw = fs.readFileSync(absolutePath)
  const encrypted = !checkWxapkg(raw)
  let data: Buffer<ArrayBufferLike> = raw
  let resolvedAppId = appid || absolutePath.match(APP_ID_PATTERN)?.[0] || null
  if (encrypted) {
    if (!resolvedAppId) throw new Error('encrypted package requires --appid or an appid in its path')
    data = decryptWxapkgBuffer(resolvedAppId, raw)
  }
  const parsed = parseFileList(data)
  return {
    path: absolutePath,
    encrypted,
    appid: resolvedAppId,
    size: raw.length,
    fileCount: parsed.names.length,
    packageType: parsed.type,
    ...(includeFiles ? { files: parsed.names } : {}),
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
