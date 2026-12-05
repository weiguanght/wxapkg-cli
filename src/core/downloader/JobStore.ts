import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { cliHome, readPrivateJson, writePrivateJson } from '@utils/privateStore'
import { APP_ID, safeText } from '@utils/publicData'

const jobDirectory = () => path.join(cliHome(), 'jobs')
const jobPath = (id: string) => {
  if (!/^[a-f\d-]{36}$/i.test(id)) throw new Error('Invalid job ID')
  return path.join(jobDirectory(), `${id}.json`)
}
export function startJob(command: string) {
  const job = {
    schemaVersion: 1,
    id: randomUUID(),
    command,
    pid: process.pid,
    state: 'running',
    startedAt: new Date().toISOString(),
  }
  writePrivateJson(jobPath(job.id), job)
  return job
}
export function finishJob(job: ReturnType<typeof startJob>, state: string, result?: any): void {
  writePrivateJson(jobPath(job.id), {
    ...job,
    state,
    finishedAt: new Date().toISOString(),
    outputDir: result?.outputDir || result?.root || null,
    appid: result?.appid || null,
    complete: result?.complete ?? result?.projectComplete ?? null,
    packageCount: result?.packageCount ?? null,
    failedCount: result?.failedCount ?? null,
  })
}
export function readJob(id: string) {
  const job = readPrivateJson(jobPath(id))
  if (
    !job ||
    job.schemaVersion !== 1 ||
    job.id !== id ||
    !['download', 'download-batch', 'resources'].includes(job.command) ||
    !['running', 'done', 'failed', 'interrupted'].includes(job.state) ||
    !Number.isSafeInteger(job.pid) ||
    job.pid <= 0 ||
    typeof job.startedAt !== 'string' ||
    !Number.isFinite(Date.parse(job.startedAt))
  )
    throw new Error('Unknown or invalid job')
  if (job.state === 'running') {
    try {
      process.kill(job.pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') job.state = 'interrupted'
    }
  }
  return {
    schemaVersion: 1,
    id,
    command: job.command,
    pid: job.pid,
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: typeof job.finishedAt === 'string' ? safeText(job.finishedAt, 32) : null,
    outputDir: typeof job.outputDir === 'string' ? safeText(job.outputDir, 4096) : null,
    appid: APP_ID.test(job.appid || '') ? job.appid : null,
    complete: typeof job.complete === 'boolean' ? job.complete : null,
    packageCount: Number.isSafeInteger(job.packageCount) ? job.packageCount : null,
    failedCount: Number.isSafeInteger(job.failedCount) ? job.failedCount : null,
  }
}
export function listJobs(limit: number) {
  if (!fs.existsSync(jobDirectory())) return []
  return fs
    .readdirSync(jobDirectory())
    .filter((name) => /^[a-f\d-]{36}\.json$/i.test(name))
    .map((name) => readJob(name.slice(0, -5)))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, limit)
}
