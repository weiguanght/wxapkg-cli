import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Argument, Command, Option } from 'commander'
import { outputConfig } from '@/cli/outputConfig'

type ScanItem = {
  path: string
  appid: string | null
  package: 'main' | 'sub' | 'other'
  size: number
  modified: string
}

const MAIN_PACKAGE_NAMES = new Set(['__APP__.wxapkg', 'app.wxapkg'])
const APP_ID_PATTERN = /^wx[a-z0-9]{16}$/i

function defaultScanRoot(): string {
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

function walkWxapkg(root: string, maxDepth: number): string[] {
  const result: string[] = []
  if (!fs.existsSync(root)) return result
  const queue: Array<{ directory: string; depth: number }> = [{ directory: root, depth: 0 }]
  while (queue.length) {
    const current = queue.shift()
    if (!current) continue
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current.directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = path.join(current.directory, entry.name)
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.wxapkg')) {
        result.push(fullPath)
      } else if (entry.isDirectory() && current.depth < maxDepth) {
        queue.push({ directory: fullPath, depth: current.depth + 1 })
      }
    }
  }
  return result
}

function getAppId(filePath: string): string | null {
  return (
    filePath
      .split(path.sep)
      .reverse()
      .find((part) => APP_ID_PATTERN.test(part)) || null
  )
}

function toItem(filePath: string): ScanItem {
  const stat = fs.statSync(filePath)
  const name = path.basename(filePath)
  return {
    path: path.resolve(filePath),
    appid: getAppId(filePath),
    package: MAIN_PACKAGE_NAMES.has(name) ? 'main' : name.toLowerCase().includes('sub') ? 'sub' : 'other',
    size: stat.size,
    modified: new Date(stat.mtimeMs).toISOString(),
  }
}

export const scanCommand = new Command('scan')
  .description('Scan local WeChat cache directories for wxapkg files')
  .addArgument(new Argument('[directory]', 'Directory to scan; defaults to the platform cache directory'))
  .addOption(
    new Option('-d, --depth <depth>', 'Maximum directory depth').default(12).argParser((value) => {
      const depth = Number.parseInt(value, 10)
      if (!Number.isInteger(depth) || depth < 0) throw new Error('depth must be a non-negative integer')
      return depth
    }),
  )
  .addOption(new Option('--main-only', 'Show only main packages'))
  .addOption(new Option('--json', 'Print machine-readable JSON'))
  .configureOutput(outputConfig)
  .action((directory: string | undefined, options: { depth: number; mainOnly?: boolean; json?: boolean }) => {
    const root = path.resolve(directory || defaultScanRoot())
    const items = Array.from(new Set(walkWxapkg(root, options.depth)))
      .map(toItem)
      .filter((item) => !options.mainOnly || item.package === 'main')
      .sort((a, b) => b.modified.localeCompare(a.modified))
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ root, count: items.length, packages: items }, null, 2)}\n`)
      return
    }
    if (!items.length) {
      process.stdout.write(`No wxapkg files found under ${root}\n`)
      return
    }
    process.stdout.write(`Found ${items.length} wxapkg file(s) under ${root}\n`)
    for (const item of items) {
      process.stdout.write(`${item.modified}\t${item.package}\t${item.appid || '-'}\t${item.path}\n`)
    }
  })
