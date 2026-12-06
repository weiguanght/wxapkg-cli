import { PathController } from '@core/controller/PathController'
import { WxapkgController } from '@core/controller/WxapkgController'
import { initializeConfig, getConfig } from '@core/controller/ConfigController'
import { getConfigurator } from '@utils/getConfigurator'
import { SaveController } from '@core/controller/SaveController'
import { generateMissingProjectFiles } from '@utils/placeholders'
import { discoverCacheInputs, findCompanionGameCaches } from '@utils/cacheInputs'
import { readGameCache } from '@core/extractor/GameCacheExtractor'
import path from 'node:path'
import { runRemote } from '@/cli/runRemote'
import { runToolkit } from '@/cli/runToolkit'
import { printFileProgress } from '@utils/progress'

export async function main() {
  const config = getConfigurator()
  initializeConfig(config)
  if (config.toolkit) {
    await runToolkit(config.global.command, config.toolkit.args, config.toolkit.options)
    return
  }
  if (config.remote) {
    await runRemote(config.global.command, config.remote.args, config.remote.options)
    return
  }
  if (getConfig('command') !== 'unpack') return
  SaveController.setIsClean(getConfig('WXClearDecompile'))
  SaveController.setIsReFormat(getConfig('WXParse') && getConfig('WXReformat'))
  const packages = getConfig('WXPackages')
  const depth = getConfig('WXDepth')
  const wxapkgList: PathController[] = []
  const gameCachePaths = new Set<string>()
  for (const pack of packages) {
    const ctrl = PathController.make(pack)
    if (ctrl.isDirectory) {
      // Preserve unpack's historical depth convention (0 and 1 mean one level).
      const discovered = discoverCacheInputs(ctrl.abspath, Math.max(0, depth - 1))
      wxapkgList.push(...discovered.packages.map((input) => PathController.make(input)))
      discovered.gameCaches.forEach((input) => gameCachePaths.add(input))
    } else if (ctrl.isFile && path.basename(ctrl.abspath) === 'cacheList.json') {
      gameCachePaths.add(path.dirname(ctrl.abspath))
    } else {
      wxapkgList.push(ctrl)
    }
    findCompanionGameCaches(ctrl.abspath).forEach((input) => gameCachePaths.add(input))
  }
  const packagesToProcess = [...new Map(wxapkgList.map((ctrl) => [ctrl.abspath, ctrl])).values()]
  for (const input of packagesToProcess) {
    findCompanionGameCaches(input.abspath).forEach((cache) => gameCachePaths.add(cache))
  }
  const gameCaches = [...gameCachePaths].map((input) => readGameCache(input))
  const controller = new WxapkgController({
    wxapkgList: packagesToProcess,
    wxAppId: getConfig('WXAppId'),
    mainSaveDir: getConfig('WXOutput'),
    gameCaches,
    onProgress: getConfig('WXProgress') ? printFileProgress : undefined,
  })
  const outputDir = await controller.run()
  let placeholdersCreated = 0
  if (getConfig('WXPlaceholders') && getConfig('WXParse')) {
    placeholdersCreated = generateMissingProjectFiles(outputDir.abspath)
    if (placeholdersCreated > 0) {
      const message = `Generated ${placeholdersCreated} missing project file(s)\n`
      if (getConfig('WXJson')) process.stderr.write(message)
      else process.stdout.write(message)
    }
  }
  if (getConfig('WXJson')) {
    process.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          ok: true,
          command: 'unpack',
          mode: getConfig('WXParse') ? 'restore' : 'extract',
          appid: getConfig('WXAppId') || null,
          outputDir: outputDir.abspath,
          packages: packagesToProcess.map((packagePath) => packagePath.abspath),
          packageCount: packagesToProcess.length,
          formatted: Boolean(getConfig('WXParse') && getConfig('WXReformat')),
          placeholdersCreated,
          gameCacheCount: gameCaches.length,
          gameCaches: controller.gameCacheOutputs,
          cachedFileCount: controller.gameCacheOutputs.reduce((sum, cache) => sum + cache.fileCount, 0),
        },
        null,
        2,
      )}\n`,
    )
  }
  return outputDir
}
main().catch((error: unknown) => {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
