// Opt-in authorized resource GET test. Never loads game code or credentials.
// node -r tsx/cjs -r tsconfig-paths/register test/cdn-realgame.ts /absolute/game/path
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { decodeCocosUuid } from '../src/core/downloader/CocosDownloader'
import { assertOutputFile } from '../src/utils/outputPaths'

const game = path.resolve(process.argv[2] || '')
if (!process.argv[2]) throw new Error('Provide an authorized restored game directory')
const cache = path.resolve('.cache')
fs.mkdirSync(cache, { recursive: true })
const temporary = fs.mkdtempSync(path.join(cache, 'cdn-realtest-'))
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
function read(relative: string) {
  const file = path.join(game, relative)
  assertOutputFile(game, file)
  return fs.readFileSync(file)
}
function cli(args: string[]) {
  const run = spawnSync(
    process.execPath,
    [path.resolve('bin/index.js'), 'resources', game, ...args, '--no-history', '--json'],
    {
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
    },
  )
  if (run.error || !run.stdout) throw new Error('Resource CLI test process failed')
  return { code: run.status, report: JSON.parse(run.stdout) }
}
try {
  const settings = JSON.parse(read('src/settings.4a519.json').toString('utf8'))
  const assets = settings.assets || settings
  const server = new URL(assets.server || assets.remoteServerAddress)
  if (server.origin !== 'https://wb.atomgameteam.com' || server.search || server.hash)
    throw new Error('This test requires the previously authorized game resource origin')
  const paths = [
    'remote/subGameCommon/config.71ae8.json',
    'remote/subGameShoot/native/6a/6a1a46e9-5e56-4afb-a53a-7e11f78ae068.8403b.png',
  ]
  const inputs = paths.map((relative) => ({ relative, data: read(relative) }))
  const pngConfig = JSON.parse(read('remote/subGameShoot/config.5fdb3.json').toString('utf8'))
  const version = pngConfig.versions?.native || []
  if (
    !version.some(
      (id: any, i: number) =>
        i % 2 === 0 &&
        decodeCocosUuid(String(typeof id === 'number' ? pngConfig.uuids?.[id] : id)) ===
          '6a1a46e9-5e56-4afb-a53a-7e11f78ae068' &&
        version[i + 1] === '8403b',
    )
  )
    throw new Error('PNG sample is not declared in the local Cocos native version table')
  const file = path.join(temporary, 'manifest.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      files: inputs.map(({ relative, data }) => ({
        url: new URL(relative, server).href,
        sha256: sha(data),
        bytes: data.length,
      })),
    }),
    { mode: 0o600 },
  )
  const args = [
    '--cdn-only',
    '--cdn-manifest',
    file,
    '--allow-origin',
    server.origin,
    '-o',
    path.join(temporary, 'resources'),
    '--timeout',
    '15',
    '--max-file-mib',
    '2',
  ]
  const first = cli(args),
    second = first.code === 0 ? cli(args) : null
  const discovery = cli(['--cdn-only', '--dry-run', '-o', path.join(temporary, 'preview')])
  const unchanged = inputs.every(({ relative, data }) => sha(read(relative)) === sha(data))
  const report = {
    schemaVersion: 1,
    testedAt: new Date().toISOString(),
    game: '咸鱼要战斗',
    originalGameModified: !unchanged,
    credentialsRead: false,
    gameCodeExecuted: false,
    scope: 'two-declared-non-audio-CDN-files-not-full-game-inventory',
    realGet: {
      exitCode: first.code,
      downloadedCount: first.report.downloadedCount,
      failedCount: first.report.failedCount,
      files: first.report.files.map(({ path: p, url, state, assetType, bytes, sha256, validation, error }: any) => ({
        path: p,
        url,
        state,
        assetType,
        bytes,
        sha256,
        validation,
        ...(error ? { error } : {}),
      })),
    },
    revalidation: second
      ? {
          exitCode: second.code,
          existingCount: second.report.existingCount,
          downloadedCount: second.report.downloadedCount,
        }
      : null,
    staticPreview: {
      exitCode: discovery.code,
      dryRun: discovery.report.dryRun,
      scannedFiles: discovery.report.cdn.scannedFiles,
      scannedBytes: discovery.report.cdn.scannedBytes,
      staticCandidateCount: discovery.report.cdn.staticCandidateCount,
      dynamicBaseCount: discovery.report.cdn.dynamicBases.length,
      requiredOriginCount: discovery.report.cdn.requiredOrigins.length,
      unresolvedCount: discovery.report.unresolved.length,
    },
    fullInventoryComplete: null,
    temporaryOutputRemoved: true,
  }
  if (!unchanged) throw new Error('Original resource files unexpectedly changed')
  fs.writeFileSync(path.resolve('docs/CDN-RESOURCES.json'), JSON.stringify(report, null, 2) + '\n')
  process.stdout.write(
    JSON.stringify({
      realGet: {
        exitCode: first.code,
        downloadedCount: first.report.downloadedCount,
        failedCount: first.report.failedCount,
      },
      revalidation: report.revalidation,
      staticPreview: report.staticPreview,
      originalGameModified: report.originalGameModified,
    }) + '\n',
  )
  if (
    first.code !== 0 ||
    second?.code !== 0 ||
    first.report.downloadedCount !== 2 ||
    second?.report.existingCount !== 2
  )
    process.exitCode = 1
} finally {
  fs.rmSync(temporary, { recursive: true, force: true })
}
