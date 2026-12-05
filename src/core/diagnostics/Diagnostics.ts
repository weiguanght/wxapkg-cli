import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { WxDumpClient } from '@core/downloader/WxDumpClient'
import { listJobs } from '@core/downloader/JobStore'
import { readPrivateJson, writeExclusiveFile } from '@utils/privateStore'
import { diagnosticRedact } from '@utils/redact'

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const table = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})
function crc32(bytes: Buffer) {
  let c = 0xffffffff
  for (const b of bytes) c = table[(c ^ b) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
export function zipStore(files: Array<{ name: string; data: Buffer }>): Buffer {
  const local: Buffer[] = [],
    central: Buffer[] = []
  let offset = 0
  for (const file of files) {
    if (!/^[a-z\d_.-]+$/i.test(file.name) || file.data.length > 16 * 1024 * 1024)
      throw new Error('Invalid diagnostic ZIP entry')
    const name = Buffer.from(file.name),
      crc = crc32(file.data),
      h = Buffer.alloc(30),
      c = Buffer.alloc(46)
    h.writeUInt32LE(0x04034b50)
    h.writeUInt16LE(20, 4)
    h.writeUInt16LE(0x800, 6)
    h.writeUInt16LE(0x21, 12)
    h.writeUInt32LE(crc, 14)
    h.writeUInt32LE(file.data.length, 18)
    h.writeUInt32LE(file.data.length, 22)
    h.writeUInt16LE(name.length, 26)
    c.writeUInt32LE(0x02014b50)
    c.writeUInt16LE(20, 4)
    c.writeUInt16LE(20, 6)
    c.writeUInt16LE(0x800, 8)
    c.writeUInt16LE(0x21, 14)
    c.writeUInt32LE(crc, 16)
    c.writeUInt32LE(file.data.length, 20)
    c.writeUInt32LE(file.data.length, 24)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt32LE(offset, 42)
    local.push(h, name, file.data)
    central.push(c, name)
    offset += h.length + name.length + file.data.length
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  if (offset + directory.length > 64 * 1024 * 1024) throw new Error('Diagnostic bundle exceeds 64 MiB')
  return Buffer.concat([...local, directory, end])
}

export async function exportDiagnostics(client: WxDumpClient, options: any) {
  if (!options.output?.endsWith('.zip')) throw new Error('Diagnostics requires --output with a .zip extension')
  const output = path.resolve(options.output)
  if (fs.existsSync(output)) throw new Error('Diagnostic output already exists')
  const files: Array<{ name: string; data: Buffer }> = []
  const add = (name: string, data: unknown) =>
    files.push({ name, data: Buffer.from(JSON.stringify(diagnosticRedact(data), null, 2) + '\n') })
  let capabilities: any = null
  try {
    capabilities = await client.capabilities()
  } catch {
    /* Missing optional component is evidence, not an export failure. */
  }
  let accountStatus: any = null
  if (options.account) {
    try {
      const status = await client.status()
      accountStatus = { status: status.account?.state || status.account?.status || 'not-signed-in' }
    } catch {
      accountStatus = { status: 'unavailable' }
    }
  }
  add('environment.json', {
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    node: process.version,
    pureCli: true,
    capabilities,
    account: accountStatus,
    environmentVariablesIncluded: false,
  })
  let jobs: any[] = [],
    jobsError: string | null = null
  try {
    jobs = listJobs(20)
  } catch {
    jobsError = 'Local job summaries unavailable or invalid'
  }
  add('jobs.json', { jobs, error: jobsError })
  const binary = client.executableIdentity()
  if (fs.existsSync(binary) && fs.lstatSync(binary).isFile() && fs.statSync(binary).size <= 128 * 1024 * 1024)
    add('component.json', { bytes: fs.statSync(binary).size, sha256: digest(fs.readFileSync(binary)) })
  if (options.report) {
    const report = readPrivateJson(options.report, undefined, 16 * 1024 * 1024)
    if (
      report?.schemaVersion !== 1 ||
      !['download', 'resources', 'download-batch', 'network-capture', 'capture'].includes(report.command)
    )
      throw new Error('Diagnostics accepts only supported CLI reports, not account files or arbitrary raw logs')
    const summary: any = {}
    for (const key of [
      'command',
      'ok',
      'appid',
      'complete',
      'outputDir',
      'packageCount',
      'failedCount',
      'reusedCount',
      'missingSubpackages',
      'codeComplete',
      'platformComplete',
      'resourcesComplete',
      'projectComplete',
      'requestedCount',
      'processedCount',
      'eventCount',
      'droppedCount',
    ])
      if (report[key] !== undefined) summary[key] = report[key]
    add('report-summary.json', summary)
  }
  files.push({
    name: 'README.txt',
    data: Buffer.from(
      'CLI diagnostic snapshot. No chat databases, account identifiers, credentials, raw backend logs, request headers or bodies are collected. Hashes cover payload files; manifest itself is excluded.\n',
    ),
  })
  add('manifest.json', {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    hashScope: 'payload files excluding manifest.json',
    files: files.map((file) => ({ name: file.name, bytes: file.data.length, sha256: digest(file.data) })),
  })
  const zip = zipStore(files)
  writeExclusiveFile(output, zip)
  return {
    schemaVersion: 1,
    command: 'diagnostics',
    ok: true,
    output,
    fileCount: files.length,
    bytes: zip.length,
    sha256: digest(zip),
  }
}
