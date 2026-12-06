import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Argument, Command, Option } from 'commander'
import { outputConfig } from '@/cli/outputConfig'
import { parseDepth } from '@/cli/depth'
import { cacheAppId, discoverCacheInputs, warnSkipped } from '@utils/cacheInputs'
import { readGameCache } from '@core/extractor/GameCacheExtractor'
import { indexPackageType } from '@utils/wxapkgIndex'
import { WxapkgType } from '@/enum'

type ScanItem = {
  path: string
  appid: string | null
  package: 'main' | 'sub' | 'other'
  size: number
  modified: string
}

const MAIN_PACKAGE_NAMES = new Set(['__app__.wxapkg', 'app.wxapkg', '__without_multi_plugincode__.wxapkg'])

export function defaultScanRoot(): string {
  const home = os.homedir()
  switch (process.platform) {
    case 'darwin':
      return path.join(home, 'Library', 'Containers')
    case 'win32':
      return path.join(home, 'Documents')
    case 'linux':
      return path.join(home, '.config', 'WeChat')
    default:
      return home
  }
}

function toItem(filePath: string): ScanItem {
  const stat = fs.statSync(filePath)
  const name = path.basename(filePath).toLowerCase()
  const type = /^wx[a-f\d]{16}(?:_.+)?\.wxapkg$/i.test(name) ? indexPackageType(filePath) : null
  const main = [WxapkgType.GAME, WxapkgType.APP_V1, WxapkgType.APP_V2, WxapkgType.APP_V3, WxapkgType.APP_V4]
  const sub = [WxapkgType.GAME_SUBPACKAGE, WxapkgType.APP_SUBPACKAGE_V1, WxapkgType.APP_SUBPACKAGE_V2]
  const classification = type
    ? main.includes(type)
      ? 'main'
      : sub.includes(type)
      ? 'sub'
      : 'other'
    : MAIN_PACKAGE_NAMES.has(name) || /(?:^|_)__app__(?:_t\d+)?\.wxapkg$/i.test(name)
    ? 'main'
    : name.includes('sub')
    ? 'sub'
    : 'other'
  return {
    path: path.resolve(filePath),
    appid: cacheAppId(filePath),
    package: classification,
    size: stat.size,
    modified: new Date(stat.mtimeMs).toISOString(),
  }
}

export const scanCommand = new Command('scan')
  .description('Scan local WeChat directories for wxapkg packages and gamecaches resources')
  .addArgument(new Argument('[directory]', 'Directory to scan; defaults to the platform cache directory'))
  .addOption(new Option('-d, --depth <depth>', 'Maximum directory depth').default(12).argParser(parseDepth))
  .addOption(new Option('--main-only', 'Show only main packages'))
  .addOption(new Option('--json', 'Print machine-readable JSON'))
  .configureOutput(outputConfig)
  .action((directory: string | undefined, options: { depth: number; mainOnly?: boolean; json?: boolean }) => {
    const root = path.resolve(directory ?? defaultScanRoot())
    const discovered = discoverCacheInputs(root, options.depth, directory !== undefined)
    const items = discovered.packages
      .flatMap((file) => {
        try {
          return [toItem(file)]
        } catch (error) {
          warnSkipped(file, error)
          return []
        }
      })
      .filter((item) => !options.mainOnly || item.package === 'main')
      .sort((a, b) => b.modified.localeCompare(a.modified) || a.path.localeCompare(b.path))
    const gameCaches = discovered.gameCaches
      .flatMap((directory) => {
        try {
          const cache = readGameCache(directory)
          return [
            {
              path: cache.path,
              appid: cache.appid,
              indexPath: cache.indexPath,
              entryCount: cache.entryCount,
              fileCount: cache.files.length,
              skippedEntries: cache.skippedEntries,
              size: cache.files.reduce((sum, file) => sum + file.size, 0),
              modified: cache.modified,
            },
          ]
        } catch (error) {
          warnSkipped(directory, error)
          return []
        }
      })
      .sort((a, b) => b.modified.localeCompare(a.modified) || a.path.localeCompare(b.path))
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            schemaVersion: 1,
            ok: true,
            command: 'scan',
            root,
            count: items.length,
            packages: items,
            gameCacheCount: gameCaches.length,
            gameCaches,
          },
          null,
          2,
        )}\n`,
      )
      return
    }
    if (!items.length && !gameCaches.length) {
      process.stdout.write(`No wxapkg files or gamecaches found under ${root}\n`)
      return
    }
    process.stdout.write(`Found ${items.length} wxapkg file(s) and ${gameCaches.length} game cache(s) under ${root}\n`)
    for (const item of items) {
      process.stdout.write(`${item.modified}\t${item.package}\t${item.appid || '-'}\t${item.path}\n`)
    }
    for (const cache of gameCaches) {
      process.stdout.write(
        `${cache.modified}\tgamecache\t${cache.appid || '-'}\t${cache.path}\t${cache.fileCount} file(s)\n`,
      )
    }
  })
