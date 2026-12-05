import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { assertOutputFile } from './outputPaths'

export function cliHome(): string {
  return path.resolve(process.env.WXAPKG_CLI_HOME || path.join(os.homedir(), '.wxapkg-cli'))
}

export function readPrivateJson(file: string, fallback?: any, maxBytes = 16 * 1024 * 1024): any {
  const absolute = path.resolve(file)
  assertOutputFile(path.parse(absolute).root, absolute)
  const stat = fs.lstatSync(absolute, { throwIfNoEntry: false })
  if (!stat) return fallback
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid or oversized local JSON file')
  try {
    return JSON.parse(fs.readFileSync(absolute, 'utf8'))
  } catch {
    throw new Error('Invalid local JSON file')
  }
}

export function writePrivateJson(file: string, value: unknown): void {
  writePrivateFile(file, JSON.stringify(value, null, 2) + '\n')
}

export function writePrivateFile(file: string, content: string): void {
  const absolute = path.resolve(file)
  assertOutputFile(path.parse(absolute).root, absolute)
  fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 })
  assertOutputFile(path.parse(absolute).root, absolute)
  const temporary = `${absolute}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, absolute)
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary)
  }
}

export function writeExclusiveFile(file: string, content: string | Buffer): void {
  const absolute = path.resolve(file)
  assertOutputFile(path.parse(absolute).root, absolute)
  fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 })
  assertOutputFile(path.parse(absolute).root, absolute)
  fs.writeFileSync(absolute, content, { flag: 'wx', mode: 0o600 })
}
