import { WxapkgKeyFile, WxapkgType } from '@/enum'
import { WxapkgExtractor } from '@core/extractor/WxapkgExtractor'
import { BaseLogger } from '@utils/logger'
import { PathController, ProduciblePath } from '@core/controller/PathController'
import { WxssParser } from '@core/parser/wxapkg/WxssParser'
import { WxmlParser } from '@core/parser/wxapkg/WxmlParser'
import { ScriptParser } from '@core/parser/wxapkg/ScriptParser'
import { AppConfigParser } from '@core/parser/wxapkg/AppConfigParser'
import { matchScripts } from '@utils/matchScripts'
import { ParserLike, TraverseVisitorKeys, TVSubjectType } from '@core/parser/wxapkg/types'
import { createExposed } from '@core/workers/traverse'
import { Saver } from '@utils/classes/Saver'
import { BaseError } from '@utils/exceptions'
import { getConfig } from '@core/controller/ConfigController'
import { getWccVersion } from '@utils/getWccVersion'
import { Observable } from 'observable-fns'
import { flashDisk, getSaveController, saveAble2String } from '@core/controller/SaveController'
import { info } from '@utils/colors'
import { copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, parse, relative } from 'node:path'
import { assertOutputFile, isWithin, resolveOutputDirectory } from '@utils/outputPaths'
import { GameCache, GameCacheFile } from '@core/extractor/GameCacheExtractor'
import { cacheAppId } from '@utils/cacheInputs'
import { pluginHelperAliases } from '@core/parser/wxapkg/PluginHelpers'
import { ProgressCallback } from '@utils/progress'

export class WxapkgError extends BaseError {}
export type ParsersKey = TraverseVisitorKeys | 'WxmlParserV1'
export type TraverseData = {
  source: string
  visitors: ParsersKey[]
  decompiler?: WxapkgDecompiler
}
export type TraverseExposed = ReturnType<typeof createExposed>
export interface WxapkgControllerOptions {
  wxapkgList: ProduciblePath[]
  wxAppId?: string
  mainSaveDir?: ProduciblePath
  gameCaches?: GameCache[]
  onProgress?: ProgressCallback
}
interface SetAppOptions {
  viewSource?: string
  appConfigSource?: string
  serviceSource?: string
  setAppConfig?: boolean
}

export class WxapkgDecompiler extends BaseLogger {
  // 包路径
  private readonly pathCtrl: PathController
  // 解包器
  private readonly extractor: WxapkgExtractor
  // 解析器
  readonly parsers: Record<ParsersKey, ParserLike<Observable<TVSubjectType>, Promise<void>>>
  // 解析后使用的保存器
  private readonly saver: Saver
  // 遍历列表
  private readonly traverseList: TraverseData[]
  // 是否使用 V1 版本解析器
  get isParserV1() {
    const type = this.extractor.type
    // prettier-ignore
    return (
      type === WxapkgType.APP_V1 ||
      type === WxapkgType.APP_V2 ||
      type === WxapkgType.APP_SUBPACKAGE_V1
    )
  }
  // 是否使用 V3 版本解析器
  get isParserV3() {
    const type = this.extractor.type
    return (
      type === WxapkgType.APP_V3 ||
      type === WxapkgType.APP_V4 ||
      type === WxapkgType.APP_SUBPACKAGE_V2 ||
      type === WxapkgType.APP_PLUGIN_V1
    )
  }
  // 是否是主包
  get isMainPackage() {
    return this.extractor.isMainPackage
  }
  // 是否是子包
  get isSubpackage() {
    return this.extractor.isSubpackage
  }
  get isAppPlugin() {
    return this.extractor.isAppPlugin
  }
  get isFramework() {
    return this.extractor.isFramework
  }
  // 当前包路径
  get path(): PathController {
    return this.pathCtrl
  }
  // 源码目录
  get sourceDir(): PathController {
    return this.extractor.sourceDir
  }
  // 保存的目录
  get saveDir(): PathController {
    return this.saver.saveDirectory
  }
  set saveDir(dir: ProduciblePath) {
    dir = dir || this.path.whitout()
    this.extractor.setSaver(dir)
    this.saver.saveDirectory = dir
  }

  constructor(path: ProduciblePath) {
    super()
    this.pathCtrl = PathController.make(path)
    // 默认保存路径为 path.whitout()
    this.extractor = new WxapkgExtractor({ path: this.path })
    this.saver = new Saver(this.extractor.saveDirectory, true)
    this.parsers = Object.create(null)
    this.traverseList = []
  }
  setExtractorWxAppId(appid: string) {
    this.extractor.setWxAppId(appid)
  }
  extract(rawOnly: boolean, progress?: (completed: number, total: number) => void) {
    this.extractor.extract(false, rawOnly, progress)
  }
  extractorSave(): void {
    this.extractor.save()
  }
  async makeParserTraverse(): Promise<TraverseData[]> {
    if (this.extractor.isFramework) return []
    this.initParsers()
    await this.initTraverseList()
    const list = this.traverseList.filter((item) => item.source)
    if (!list.length) this.logger.warn(`File ${this.path.logpath} no data to parse`)
    return list.map((item) => Object.assign({ decompiler: this }, item))
  }
  initParsers() {
    if (!this.extractor.extracted) return
    this.parsers.ScriptParser = new ScriptParser(this.saver)
    switch (this.extractor.type) {
      case WxapkgType.APP_V1:
      case WxapkgType.APP_V2:
      case WxapkgType.APP_V3:
      case WxapkgType.APP_V4:
      case WxapkgType.APP_SUBPACKAGE_V1:
      case WxapkgType.APP_SUBPACKAGE_V2:
      case WxapkgType.APP_PLUGIN_V1:
        {
          const wxss = new WxssParser(this.saver)
          this.parsers.WxssParser = wxss
          this.parsers.WxssParserCommon = wxss
          this.parsers.WxssParserCommon2 = wxss
          if (!this.isSubpackage) {
            this.parsers.AppConfigService = new AppConfigParser(this.saver)
          }
          if (this.isParserV1) {
            this.parsers.WxmlParserV1 = new WxmlParser(this.saver)
          } else if (this.isParserV3) {
            this.parsers.WxmlParserV3 = new WxmlParser(this.saver)
          }
        }
        break
      case WxapkgType.GAME:
        this.parsers.AppConfigService = new AppConfigParser(this.saver)
        break
      case WxapkgType.GAME_SUBPACKAGE:
      case WxapkgType.GAME_PLUGIN:
        break
    }
  }
  async initTraverseList() {
    if (!this.extractor.extracted) return
    // 源码路径
    const sourceDir = this.sourceDir
    const getSource = (keyFile: WxapkgKeyFile) => {
      const ctrl = sourceDir.join(keyFile)
      return saveAble2String(getSaveController().get(ctrl.abspath))
    }
    const setApp = async (options?: SetAppOptions) => {
      const {
        serviceSource = getSource(WxapkgKeyFile.APP_SERVICE),
        viewSource = getSource(WxapkgKeyFile.APP_WXSS),
        appConfigSource,
        setAppConfig = true,
      } = options || {}
      const wccVersion = getWccVersion(viewSource)
      if (wccVersion) {
        this.logger.info(`The package ${this.pathCtrl.logpath} wcc version is: [${info(wccVersion)}]`)
      }
      if (setAppConfig) {
        const appConfigSource$1 = appConfigSource || getSource(WxapkgKeyFile.APP_CONFIG)
        const ACParser = this.parsers.AppConfigService as AppConfigParser
        ACParser.setSources(appConfigSource$1)
        ACParser.setServiceSource(serviceSource)
        this.traverseList.push({
          source: serviceSource,
          visitors: ['AppConfigService', 'ScriptParser'],
        })
      } else {
        this.traverseList.push({
          source: serviceSource,
          visitors: ['ScriptParser'],
        })
      }
      const styleResource = [viewSource, WxssParser.getHTMLStyleSource(sourceDir)].join(';\n')
      this.traverseList.push({
        source: styleResource,
        visitors: ['WxssParser', 'WxssParserCommon', 'WxssParserCommon2'],
      })
      if (this.isParserV1) {
        this.traverseList.push({
          source: viewSource,
          visitors: ['WxmlParserV1'],
        })
        const wxml = this.parsers.WxmlParserV1 as WxmlParser
        wxml.setSource(viewSource)
      } else if (this.isParserV3) {
        this.traverseList.push({
          source: viewSource,
          visitors: ['WxmlParserV3'],
        })
      }
    }
    const setOtherScript = async (name: WxapkgKeyFile) => {
      this.traverseList.push({
        source: getSource(name),
        visitors: ['ScriptParser'],
      })
    }

    switch (this.extractor.type) {
      case WxapkgType.APP_V1:
      case WxapkgType.APP_V4:
        await setApp({ viewSource: matchScripts(getSource(WxapkgKeyFile.PAGE_FRAME_HTML)) })
        break
      case WxapkgType.APP_V2:
      case WxapkgType.APP_V3:
        await setApp()
        break
      case WxapkgType.APP_SUBPACKAGE_V1:
      case WxapkgType.APP_SUBPACKAGE_V2:
        await setApp({
          viewSource: getSource(WxapkgKeyFile.PAGE_FRAME),
          setAppConfig: false,
        })
        break
      case WxapkgType.APP_PLUGIN_V1:
        await setApp({
          viewSource: getSource(WxapkgKeyFile.PAGEFRAME),
          serviceSource: getSource(WxapkgKeyFile.APPSERVICE),
          setAppConfig: false,
        })
        break
      case WxapkgType.GAME:
        {
          const appConfigSource = getSource(WxapkgKeyFile.APP_CONFIG)
          const gameSource = getSource(WxapkgKeyFile.GAME)
          const subContext = getSource(WxapkgKeyFile.SUBCONTEXT)
          const source = [gameSource, subContext].filter(Boolean).join(';\n')
          const ACParser = this.parsers.AppConfigService as AppConfigParser
          ACParser.setSources(appConfigSource)
          ACParser.setIsGame(true)
          this.traverseList.push({
            source: source,
            visitors: ['AppConfigService'],
          })
          await setOtherScript(WxapkgKeyFile.GAME)
        }
        break
      case WxapkgType.GAME_SUBPACKAGE:
        await setOtherScript(WxapkgKeyFile.GAME)
        break
      case WxapkgType.GAME_PLUGIN:
        await setOtherScript(WxapkgKeyFile.PLUGIN)
        break
    }
  }
  save() {
    if (this.extractor.isFramework) return
    this.saver.merge()
    getConfig('WXClearDecompile') && this.cleanup()
  }
  cleanup() {
    const dirCtrl = this.sourceDir
    this.logger.debug(`Start cleaning ${dirCtrl.logpath}`)
    const unlinks = [
      '.appservice.js',
      'appservice.js',
      'app-config.json',
      'app-service.js',
      'app-wxss.js',
      'appservice.app.js',
      'common.app.js',
      'page-frame.js',
      'page-frame.html',
      'pageframe.js',
      'webview.app.js',
      'subContext.js',
      'plugin.js',
    ]
    const inst = getSaveController()
    unlinks.forEach((p) => inst.delete(dirCtrl.join(p).abspath))
  }
}

export class WxapkgController extends BaseLogger {
  private readonly onProgress?: ProgressCallback
  private readonly decompilers: WxapkgDecompiler[]
  private readonly mainSaveDir: PathController
  private outputs: Array<{ path: string; clear: boolean }>
  private readonly gameCaches: GameCache[]
  private cacheFiles: Array<GameCacheFile & { target: string; root: string }> = []
  readonly gameCacheOutputs: Array<{ path: string; outputDir: string; fileCount: number; skippedEntries: number }> = []

  constructor(wxapkgList: ProduciblePath[])
  constructor(...wxapkgList: ProduciblePath[])
  constructor(options: WxapkgControllerOptions)
  constructor(v: WxapkgControllerOptions | ProduciblePath[] | ProduciblePath) {
    super()
    const options: WxapkgControllerOptions = Object.create(null)
    if (Array.isArray(v)) options.wxapkgList = v
    else if (v && typeof v === 'object' && 'wxapkgList' in v) Object.assign(options, v)
    else options.wxapkgList = [v as ProduciblePath]
    const { wxapkgList, mainSaveDir, wxAppId, gameCaches = [] } = options
    this.onProgress = options.onProgress
    this.gameCaches = gameCaches
    if (mainSaveDir) this.mainSaveDir = PathController.make(mainSaveDir)
    if (!wxapkgList.length && !gameCaches.length) WxapkgError.throw(`No wxapkg or gamecaches available`)
    const appids = new Set(
      [
        ...wxapkgList.map((input) => cacheAppId(PathController.make(input).abspath)),
        ...gameCaches.map((cache) => cache.appid),
        wxAppId,
      ].filter(Boolean),
    )
    if (gameCaches.length && appids.size > 1) WxapkgError.throw('Cannot combine game caches from different AppIDs')
    // 初始化反编译器
    this.decompilers = wxapkgList.map((p) => {
      const decompiler = new WxapkgDecompiler(p)
      wxAppId && decompiler.setExtractorWxAppId(wxAppId)
      return decompiler
    })
  }

  private planOutput() {
    const destinations = new Set<string>()
    const inputs = this.decompilers.flatMap(({ path }) => {
      const input = path.abspath
      return [input, realpathSync.native(input), join(realpathSync.native(dirname(input)), basename(input))]
    })
    inputs.push(...this.gameCaches.map((cache) => cache.path))
    const keep = !getConfig('WXClearSave')
    const allowClear = !keep && getConfig('WxClearOutput')
    this.outputs = []
    const directories = [
      ...this.decompilers.filter((item) => !item.isFramework).map((item) => item.saveDir.abspath),
      ...this.gameCacheOutputs.map((cache) => cache.outputDir),
    ]
    for (const directory of directories) {
      const path = resolveOutputDirectory(directory)
      for (const decompiler of this.decompilers) {
        if (decompiler.saveDir.abspath === directory) decompiler.saveDir = path
      }
      for (const cache of this.gameCacheOutputs) {
        if (cache.outputDir === directory) cache.outputDir = path
      }
      if (destinations.has(path)) continue
      if (inputs.some((input) => isWithin(path, input))) {
        WxapkgError.throw(`Output directory contains an input package: ${path}`)
      }
      if (this.gameCaches.some((cache) => isWithin(cache.path, path))) {
        WxapkgError.throw(`Output directory is inside an input game cache: ${path}`)
      }
      if (Array.from(destinations).some((other) => isWithin(path, other) || isWithin(other, path))) {
        WxapkgError.throw(`Output directories overlap: ${path}`)
      }
      destinations.add(path)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      const nonEmpty = stat && readdirSync(path).length > 0
      if (nonEmpty && !keep && !allowClear) {
        WxapkgError.throw(`Output directory is not empty: ${path}. Use --clear-output or --no-clear-save`)
      }
      const clear = Boolean(nonEmpty && allowClear)
      if (clear && (path === parse(path).root || isWithin(path, realpathSync.native(process.cwd())))) {
        WxapkgError.throw(`Refusing to clear the current working directory or its parent: ${path}`)
      }
      this.outputs.push({ path, clear })
    }
  }

  async invokeTraverseWorker(): Promise<void> {
    const tasks = (await Promise.all(this.decompilers.map((d) => d.makeParserTraverse()))).flat()
    if (!tasks.length) {
      this.logger.warn('No task to traverse')
      return
    }
    let completed = 0
    this.onProgress?.({ phase: 'parse', completed, total: tasks.length })
    for (const { decompiler, visitors, source } of tasks) {
      const exposed = createExposed()
      const parsers = new Set<(typeof decompiler.parsers)[ParsersKey]>()
      const pending: Promise<void>[] = []
      for (const key of visitors) {
        if (key === 'WxmlParserV1') {
          await (decompiler.parsers.WxmlParserV1 as WxmlParser).parseV1()
          continue
        }
        if (key === 'AppConfigService') {
          const appConfig = decompiler.parsers.AppConfigService as AppConfigParser
          if (appConfig.isGame) {
            appConfig.parseGame()
            continue
          }
        }
        exposed.setVisitor(key)
        parsers.add(decompiler.parsers[key])
      }
      for (const parser of parsers) pending.push(parser.parse(exposed.observable()))
      if (parsers.size) await Promise.all([...pending, exposed.startTraverse(source)])
      this.onProgress?.({ phase: 'parse', completed: ++completed, total: tasks.length })
    }
  }

  private prepareOutput() {
    const paths = new Set(getSaveController().keys)
    for (const file of this.cacheFiles) {
      if (paths.has(file.target)) WxapkgError.throw(`Conflicting cache output file: ${file.target}`)
      paths.add(file.target)
    }
    for (const target of paths) {
      const output = this.outputs.find(({ path }) => path !== target && isWithin(path, target))
      if (!output) WxapkgError.throw(`Refusing to save outside output directories: ${target}`)
      for (let parent = dirname(target); relative(output.path, parent); parent = dirname(parent)) {
        if (paths.has(parent)) WxapkgError.throw(`Output path is both a file and a directory: ${parent}`)
      }
      if (!output.clear) assertOutputFile(output.path, target)
    }
    for (const { path, clear } of this.outputs) {
      const directory = PathController.make(path)
      if (clear) directory.rmrfSync()
      directory.reload().mkdir(true)
    }
  }

  async run(): Promise<PathController> {
    const isParse = getConfig('WXParse')
    this.decompilers.forEach((d, index) =>
      d.extract(!isParse, (completed, total) =>
        this.onProgress?.({
          phase: 'extract',
          completed,
          total,
          packageIndex: index + 1,
          packageTotal: this.decompilers.length,
        }),
      ),
    )
    const mains = isParse ? this.decompilers.filter((d) => d.isMainPackage) : []
    if (mains.length > 1) WxapkgError.throw('There can only be one main package')
    const main = mains[0]
    const target = this.mainSaveDir || main?.saveDir
    if (target) {
      for (const decompiler of this.decompilers) {
        if (!main || !decompiler.isAppPlugin) decompiler.saveDir = target
      }
    }
    const cacheTarget = target || this.decompilers.find((item) => !item.isFramework)?.saveDir
    for (const cache of this.gameCaches) {
      this.gameCacheOutputs.push({
        path: cache.path,
        outputDir: cacheTarget?.abspath || join(dirname(cache.path), 'gamecaches-restored'),
        fileCount: cache.files.length,
        skippedEntries: cache.skippedEntries,
      })
    }
    this.planOutput()
    for (const [index, cache] of this.gameCaches.entries()) {
      const root = this.gameCacheOutputs[index].outputDir
      this.cacheFiles.push(...cache.files.map((file) => ({ ...file, root, target: join(root, file.path) })))
    }
    this.decompilers.forEach((d) => d.extractorSave())
    if (isParse) {
      await this.invokeTraverseWorker()
      this.decompilers.forEach((d) => d.save())
      for (const root of new Set(this.decompilers.filter((d) => !d.isFramework).map((d) => d.saveDir.abspath))) {
        const store = getSaveController()
        const files = new Map(
          store.find(root).map((item) => [relative(root, item.key).split('\\').join('/'), item.buffer]),
        )
        for (const [name, buffer] of pluginHelperAliases(files)) store.set(join(root, name), buffer)
      }
    }
    this.prepareOutput()
    await flashDisk(this.onProgress)
    // Copy cached resources verbatim: --format only applies to package source.
    let cached = 0
    this.onProgress?.({ phase: 'cache', completed: cached, total: this.cacheFiles.length })
    for (const file of this.cacheFiles) {
      assertOutputFile(file.root, file.target)
      mkdirSync(dirname(file.target), { recursive: true })
      copyFileSync(file.source, file.target)
      this.onProgress?.({ phase: 'cache', completed: ++cached, total: this.cacheFiles.length })
    }
    if (this.cacheFiles.length) this.logger.info(`Recovered ${this.cacheFiles.length} cached resource file(s)`)
    const result = main || this.decompilers.find((item) => !item.isFramework)
    return (
      result?.saveDir ||
      (this.gameCacheOutputs.length
        ? PathController.make(this.gameCacheOutputs[0].outputDir)
        : this.decompilers[0].saveDir)
    )
  }
}
