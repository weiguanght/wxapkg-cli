import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readPrivateJson, writePrivateJson } from '@utils/privateStore'
import { assertOutputFile } from '@utils/outputPaths'

export function downloadRequest(id: string, options: any) {
  return {
    target: id,
    version: options.version,
    versionType: Number(options.versionType),
    allPackages: options.allPackages !== false,
  }
}
export function validateDownloadOutput(output: string, request: ReturnType<typeof downloadRequest>, resume: boolean) {
  if (!fs.existsSync(output)) return
  const marker = path.join(output, '.wxapkg-download.json')
  if (fs.readdirSync(output).length && !resume)
    throw new Error('Download output directory must be empty; use --resume only for a tool-created download')
  if (resume) {
    const state = readPrivateJson(marker)
    if (state?.schemaVersion !== 1 || JSON.stringify(state.request) !== JSON.stringify(request))
      throw new Error(
        'Resume requires a matching tool-created checkpoint (target, version, channel and package policy)',
      )
  }
  let count = 0
  const visit = (directory: string, depth: number) => {
    if (depth > 40) throw new Error('Retained download tree is too deep')
    for (const name of fs.readdirSync(directory)) {
      if (++count > 100000) throw new Error('Retained download tree is too large')
      const file = path.join(directory, name),
        stat = fs.lstatSync(file)
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))
        throw new Error('Unsafe link or special file in retained download tree')
      if (stat.isDirectory()) visit(file, depth + 1)
    }
  }
  visit(output, 0)
}

export function beginDownload(output: string, request: ReturnType<typeof downloadRequest>, resume: boolean) {
  validateDownloadOutput(output, request, resume)
  if (resume && !fs.existsSync(output)) throw new Error('Resume checkpoint does not exist')
  fs.mkdirSync(output, { recursive: true, mode: 0o700 })
  const lock = path.join(output, '.wxapkg-download.lock'),
    marker = path.join(output, '.wxapkg-download.json')
  assertOutputFile(output, lock)
  if (fs.existsSync(lock)) {
    const held = readPrivateJson(lock, undefined, 16384)
    if (!Number.isSafeInteger(held?.pid) || held.pid <= 0) throw new Error('Invalid retained download lock')
    try {
      process.kill(held.pid, 0)
      throw new Error('Download output is locked by a running process')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
    fs.unlinkSync(lock)
  }
  const nonce = randomUUID(),
    createdAt = new Date().toISOString()
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce, createdAt }), { flag: 'wx', mode: 0o600 })
  try {
    writePrivateJson(marker, { schemaVersion: 1, request, status: 'running', createdAt })
  } catch (error) {
    fs.unlinkSync(lock)
    throw error
  }
  return {
    finish(status: string, report?: any) {
      try {
        writePrivateJson(marker, {
          schemaVersion: 1,
          request,
          status,
          createdAt,
          finishedAt: new Date().toISOString(),
          appid: report?.appid || null,
          packageCount: report?.packageCount ?? null,
          reusedCount: report?.reusedCount ?? null,
          failedCount: report?.failedCount ?? null,
          complete: report?.complete ?? false,
        })
      } finally {
        if (readPrivateJson(lock)?.nonce === nonce) fs.unlinkSync(lock)
      }
    },
  }
}
