import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { WxapkgType } from '@/enum'
import { assertOutputFile, isWithin } from '@utils/outputPaths'
import { normalizeWxapkgPath } from '@utils/wxapkgArchive'
import { inspectPlatformArtifact, PlatformArtifact, PluginDependency } from './PlatformArtifact'

const mains = [WxapkgType.GAME, WxapkgType.APP_V1, WxapkgType.APP_V2, WxapkgType.APP_V3, WxapkgType.APP_V4]
const subpackages = [WxapkgType.GAME_SUBPACKAGE, WxapkgType.APP_SUBPACKAGE_V1, WxapkgType.APP_SUBPACKAGE_V2]
const normalizeModule = (module: string) => module.replace(/^\/+|\/+$/g, '').replace(/^__APP__$/i, '')
const hash = (data: Buffer | string, algorithm = 'sha256') => createHash(algorithm).update(data).digest('hex')

export function buildDownloadReport(raw: any, output: string, appid: string, options: any) {
  if (raw.appid && raw.appid !== appid) throw new Error('wx-dump returned a different AppID')
  if (!Array.isArray(raw.packages)) throw new Error('wx-dump returned no package report')
  const artifacts = new Map<string, PlatformArtifact>()
  const archiveTypes = new Map<string, WxapkgType>()
  const mainConfigs: Array<{ config: any; count: number; size: number; plugins: Set<string> }> = []
  const inspect = (entry: any, owner: string, external = false, expected?: string) => {
    const file = String(entry.saved_path || entry.path || '')
    const result = {
      appid: /^wx[a-f\d]{16}$/i.test(owner) ? owner : null,
      module: String(entry.module || ''),
      type: Number(entry.package_type ?? entry.type ?? 0),
      version: Number(entry.version || 0),
      path: file ? path.resolve(file) : null,
      size: 0,
      artifactKind: 'unknown',
      sourceMapCount: 0,
      skipped: Boolean(entry.skipped),
      reused: entry.reused === true,
      error: entry.error && !entry.skipped ? 'Backend could not download this artifact' : '',
      errorCode: entry.error ? 'backend_failed' : (null as string | null),
      integrity: { structureValidated: false, md5Verified: false },
    }
    const knownCodes = [
      'address_missing',
      'external_address_missing',
      'unsupported_artifact',
      'invalid_owner',
      'md5_mismatch',
      'cancelled',
      'network_failed',
      'write_failed',
    ]
    if (knownCodes.includes(entry.error_code)) result.errorCode = entry.error_code
    if (result.skipped || result.error) return result
    try {
      if (!external && entry.appid && entry.appid !== appid)
        throw new Error('Host artifact has a different owner AppID')
      if (external && !/^wx[a-f\d]{16}$/i.test(owner)) throw new Error('External artifact has no verified owner AppID')
      if (!result.path || !isWithin(output, result.path))
        throw new Error('Downloaded artifact is outside the requested output')
      assertOutputFile(output, result.path)
      if (fs.statSync(result.path).size > 512 * 1024 * 1024) throw new Error('Platform artifact exceeds 512 MiB')
      const data = fs.readFileSync(result.path),
        expectedMd5 = entry.expected_md5 || expected
      if (
        expectedMd5 &&
        (typeof expectedMd5 !== 'string' ||
          !/^[a-f\d]{32}$/i.test(expectedMd5) ||
          hash(data, 'md5') !== expectedMd5.toLowerCase())
      )
        throw new Error('Downloaded artifact MD5 mismatch')
      const artifact = inspectPlatformArtifact(data, result.type, result.path, owner || appid, expectedMd5)
      if (external && artifact.kind !== 'wxapkg') throw new Error('External dependency is not a supported code archive')
      result.size = data.length
      result.artifactKind = artifact.kind
      result.sourceMapCount = artifact.sourceMaps?.length || 0
      result.integrity = { structureValidated: true, md5Verified: Boolean(expectedMd5) }
      if (artifact.archive) {
        archiveTypes.set(result.path, artifact.archive.type)
        if (!external && mains.includes(artifact.archive.type)) {
          const configEntry = artifact.archive.entries.find((item) => item.path === 'app-config.json')
          if (configEntry) {
            const config = JSON.parse(
              artifact.archive.data.subarray(configEntry.start, configEntry.end).toString('utf8'),
            )
            if (!config || typeof config !== 'object' || Array.isArray(config))
              throw new Error('Invalid main package configuration')
            const plugins = new Set<string>()
            for (const item of artifact.archive.entries) {
              const match = item.path.match(/^__plugin__\/(wx[a-f\d]{16})(?:\/|$)/i)
              if (match) plugins.add(match[1])
              if (path.posix.basename(item.path) === 'game.js') {
                const source = artifact.archive.data.subarray(item.start, item.end).toString('utf8')
                for (const match of source.matchAll(/define\s*\(\s*["']__plugin__\/(wx[a-f\d]{16})(?:\/|["'])/gi))
                  plugins.add(match[1])
              }
            }
            mainConfigs.push({ config, count: artifact.archive.entries.length, size: data.length, plugins })
          }
        }
      } else if (!external) artifacts.set(result.path, artifact)
    } catch (error) {
      result.error = error instanceof SyntaxError ? 'Invalid platform artifact JSON' : error.message
      result.errorCode = /MD5/.test(result.error) ? 'md5_mismatch' : 'validation_failed'
      result.integrity = { structureValidated: false, md5Verified: false }
      artifacts.delete(result.path)
      archiveTypes.delete(result.path)
    }
    return result
  }
  const packages = raw.packages.map((entry: any) => inspect(entry, appid))
  const successful = packages.filter((entry) => !entry.error && !entry.skipped && entry.integrity.structureValidated)
  const codeArchives = successful.filter((entry) => entry.artifactKind === 'wxapkg')
  const main = mainConfigs.sort((a, b) => b.count - a.count || b.size - a.size)[0]
  const missingMainPackage = !codeArchives.some(
    (entry) => !normalizeModule(entry.module) && mains.includes(archiveTypes.get(entry.path)),
  )
  const missing = new Set<string>((raw.missing_sub_packages || raw.missingSubPackages || []).map(String))
  const modules = new Set(
    codeArchives
      .filter((entry) => subpackages.includes(archiveTypes.get(entry.path)))
      .map((entry) => normalizeModule(entry.module)),
  )
  for (const declaration of main?.config.subPackages || main?.config.subpackages || []) {
    const root = normalizeWxapkgPath(String(declaration.root).replace(/^\/+|\/+$/g, ''))
    if (!modules.has(root)) missing.add(root)
  }
  const declared = new Map<string, PluginDependency>()
  for (const artifact of artifacts.values())
    for (const plugin of artifact.configuration?.plugins || []) {
      const key = `${plugin.appid}:${plugin.version}`,
        previous = declared.get(key)
      if (previous && previous.md5 !== plugin.md5) throw new Error('Conflicting declared plugin hashes')
      declared.set(key, plugin)
    }
  const externalRaw = Array.isArray(raw.other_packages) ? raw.other_packages : []
  const external = new Map<string, any>()
  for (const [index, entry] of externalRaw.entries()) {
    const owner = String(entry.appid || entry.owner_appid || '')
    const key = owner
      ? `${owner}:${normalizeModule(String(entry.module || ''))}:${entry.package_type}:${entry.version}`
      : entry.url
      ? `unknown:${hash(String(entry.url))}:${normalizeModule(String(entry.module || ''))}:${entry.package_type}:${
          entry.version
        }`
      : `unknown-record:${index}`
    const previous = external.get(key)
    if (
      !previous ||
      (!entry.error && entry.saved_path && (previous.error || !previous.saved_path)) ||
      (previous.is_zstd && !entry.is_zstd && !entry.error)
    )
      external.set(key, entry)
  }
  const externalPackages = [...external.values()].map((entry) => {
    const owner = String(entry.appid || entry.owner_appid || '')
    return inspect(
      entry,
      owner,
      true,
      !normalizeModule(String(entry.module || '')) && entry.package_type === 6
        ? declared.get(`${owner}:${Number(entry.version || 0)}`)?.md5
        : undefined,
    )
  })
  const dependencies: Array<{
    appid: string | null
    module: string
    type: number
    version: number
    state: string
    embeddedCandidate: boolean
    artifactPath: string | null
    reason?: string
  }> = externalPackages.map((entry) => ({
    appid: entry.appid,
    module: entry.module,
    type: entry.type,
    version: entry.version,
    state: entry.error
      ? 'failed'
      : entry.skipped
      ? 'skipped'
      : entry.integrity.structureValidated
      ? 'downloaded'
      : 'unresolved',
    embeddedCandidate: Boolean(main?.plugins.has(entry.appid)),
    artifactPath: entry.path,
    ...(entry.error ? { reason: entry.error } : {}),
  }))
  for (const plugin of declared.values())
    if (
      !dependencies.some(
        (entry) =>
          entry.appid === plugin.appid &&
          entry.version === plugin.version &&
          !normalizeModule(entry.module) &&
          entry.type === 6,
      )
    )
      dependencies.push({
        appid: plugin.appid,
        module: '',
        type: 6,
        version: plugin.version,
        state: main?.plugins.has(plugin.appid) ? 'embedded-unverified' : 'unresolved',
        embeddedCandidate: Boolean(main?.plugins.has(plugin.appid)),
        artifactPath: null,
        reason:
          'A matching external archive is unavailable; embedded module presence does not prove full dependency coverage',
      })
  // Do not equate an embedded directory with verified provider/version coverage.
  for (const declaration of Object.values(main?.config.plugins || {}) as any[]) {
    const provider = declaration?.provider || declaration?.appid
    if (typeof provider !== 'string' || !/^wx[a-f\d]{16}$/i.test(provider))
      throw new Error('Invalid main plugin declaration')
    if ([...declared.values()].some((plugin) => plugin.appid === provider)) continue
    dependencies.push({
      appid: provider,
      module: '',
      type: 6,
      version: 0,
      state: 'unresolved-version',
      embeddedCandidate: Boolean(main?.plugins.has(provider)),
      artifactPath: null,
      reason:
        'The main configuration declares a plugin but its exact version is not confirmed by a supported platform descriptor',
    })
  }
  const inventoryComplete =
    options.allPackages === false
      ? true
      : typeof raw.inventory_complete === 'boolean'
      ? raw.inventory_complete
      : options.version === 0 &&
        Number(options.versionType) === 0 &&
        !(Array.isArray(raw.fetch_log) && raw.fetch_log.length)
  const failedCount = packages.filter((entry) => entry.error).length
  const codeComplete =
    !missingMainPackage &&
    Boolean(main) &&
    !missing.size &&
    !packages.some((entry) => [4, 23].includes(entry.type) && (entry.error || entry.skipped))
  const dependenciesComplete =
    options.allPackages === false ? null : dependencies.every((entry) => entry.state === 'downloaded')
  const platformComplete =
    inventoryComplete &&
    raw.backendExitCode === 0 &&
    !failedCount &&
    successful.length > 0 &&
    !packages.some((entry) => entry.skipped && (options.allPackages !== false || [4, 23].includes(entry.type))) &&
    dependenciesComplete !== false
  const report = {
    schemaVersion: 1,
    ok: false,
    command: 'download',
    appid,
    outputDir: output,
    packageCount: packages.length,
    downloadedCount: successful.length,
    reusedCount: successful.filter((entry) => entry.reused).length,
    newlyDownloadedCount: successful.filter((entry) => !entry.reused).length,
    wxapkgCount: codeArchives.length,
    supplementalArtifactCount: successful.length - codeArchives.length,
    failedCount,
    missingMainPackage,
    missingSubpackages: [...missing],
    inventoryComplete,
    backendExitCode: raw.backendExitCode,
    otherPackageCount: externalRaw.length + Number(raw.other_package_duplicates || 0),
    externalPackageCount: externalPackages.length,
    externalDuplicateCount: externalRaw.length - externalPackages.length + Number(raw.other_package_duplicates || 0),
    externalFailedCount: externalPackages.filter((entry) => entry.error).length,
    externalPackages,
    dependencies,
    platformComplete,
    codeComplete,
    dependenciesComplete,
    restorationComplete: null as boolean | null,
    resourcesComplete: null as boolean | null,
    projectComplete: null as boolean | null,
    complete: false,
    warnings: inventoryComplete ? [] : ['The full requested platform inventory could not be confirmed'],
    packages,
  }
  return { report, artifacts, codeArchives, externalPackages }
}

export function finalizeDownloadReport(report: any, options: any) {
  const restoring = Boolean(options.unpack || options.resources)
  report.restorationComplete = restoring ? Boolean(report.restoredDir) && !report.restoreError : null
  report.resourcesComplete = options.resources ? Boolean(report.resources?.resourcesComplete) : null
  report.projectComplete =
    restoring && options.resources
      ? report.codeComplete &&
        (report.dependenciesComplete === true || !report.dependencies.length) &&
        report.restorationComplete &&
        Boolean(report.resources?.projectComplete)
      : null
  report.complete = report.ok =
    report.platformComplete &&
    report.codeComplete &&
    report.dependenciesComplete !== false &&
    (!restoring || report.restorationComplete) &&
    (!options.resources || report.projectComplete)
  const state = (value: boolean | null) => (value === null ? 'not-checked' : value ? 'complete' : 'incomplete')
  report.completeness = {
    platform: state(report.platformComplete),
    code: state(report.codeComplete),
    dependencies: state(report.dependenciesComplete),
    restoration: state(report.restorationComplete),
    remoteResources: state(report.resourcesComplete),
    project: state(report.projectComplete),
  }
  return report
}
