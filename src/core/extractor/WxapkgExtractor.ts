import { posix } from 'node:path'
import { BaseExtractor, ExtractorError } from './BaseExtractor'
import { readWxapkg } from '@utils/wxapkgArchive'
import { PackageSuffix, WxapkgKeyFile, WxapkgType } from '@/enum'
import { isProduciblePath, PathController, ProduciblePath } from '@core/controller/PathController'
import { Saver } from '@utils/classes/Saver'
import { info } from '@utils/colors'

export { normalizeWxapkgPath } from '@utils/wxapkgArchive'

export interface WxapkgExtractorOptions {
  path: ProduciblePath
  wxAppId?: string
  saveDir?: ProduciblePath
}

export class WxapkgExtractor extends BaseExtractor {
  private wxAppId: string
  private saver: Saver
  private wxapkgType: WxapkgType
  private sourcePath: string
  private isExtracted: boolean

  constructor(path: ProduciblePath)
  constructor(options: WxapkgExtractorOptions)
  constructor(v: WxapkgExtractorOptions | ProduciblePath) {
    if (isProduciblePath(v)) {
      super(v)
      this.setSaver(undefined)
    } else {
      const { path, saveDir, wxAppId } = v
      super(path)
      this.setSaver(saveDir)
      this.wxAppId = wxAppId
    }
    this.isExtracted = false
    this.suffix = PackageSuffix.WXAPKG
  }

  // 是否提取完成
  get extracted() {
    if (!this.isExtracted) ExtractorError.throw(`Need to extract first`)
    return true
  }

  // 包类型
  get type() {
    if (!this.isExtracted) ExtractorError.throw('Need to extract first')
    return this.wxapkgType
  }

  // 是否主包
  get isMainPackage() {
    return (
      this.type === WxapkgType.APP_V1 ||
      this.type === WxapkgType.APP_V2 ||
      this.type === WxapkgType.APP_V3 ||
      this.type === WxapkgType.APP_V4 ||
      this.type === WxapkgType.GAME
    )
  }

  // 是否是分包
  get isSubpackage() {
    return (
      this.type === WxapkgType.APP_SUBPACKAGE_V1 ||
      this.type === WxapkgType.APP_SUBPACKAGE_V2 ||
      this.type === WxapkgType.GAME_SUBPACKAGE
    )
  }

  // 是否是小程序插件
  get isAppPlugin() {
    return this.type === WxapkgType.APP_PLUGIN_V1
  }

  // 是否是游戏插件
  get isGamePlugin() {
    return this.type === WxapkgType.GAME_PLUGIN
  }

  // 是否是插件
  get isPlugin() {
    return this.isAppPlugin || this.isGamePlugin
  }

  // 是否是运行框架
  get isFramework() {
    return this.type === WxapkgType.FRAMEWORK
  }

  // 设置保存的路径
  setSaver(saveDir: ProduciblePath | undefined) {
    saveDir = saveDir || this.pathCtrl.whitout()
    if (!this.saver) {
      this.saver = new Saver(saveDir, true)
      return
    }
    this.saver.saveDirectory = saveDir
  }

  // 设置WxAppId
  setWxAppId(appid: string) {
    this.wxAppId = appid
  }

  save() {
    this.saver.merge()
  }

  get saveDirectory() {
    return this.saver.saveDirectory
  }

  get sourceDir(): PathController {
    return this.saveDirectory.join(this.sourcePath)
  }

  extract(save = false, rawOnly = false, progress?: (completed: number, total: number) => void) {
    super.extract()
    const { data, entries, type } = readWxapkg(this.pathCtrl.readSync(), this.pathCtrl.abspath, this.wxAppId)
    this.wxapkgType = type
    this.logger.info(`The package ${this.pathCtrl.logpath} type is: [${info(type || 'unknown')}]`)

    if (!rawOnly && type !== WxapkgType.FRAMEWORK) {
      if (!type)
        ExtractorError.throw(`Unsupported package type for ${this.pathCtrl.logpath}; use --no-parse to extract files`)
      const isPlugin = type === WxapkgType.APP_PLUGIN_V1 || type === WxapkgType.GAME_PLUGIN
      const sourceFiles = new Set<string>([WxapkgKeyFile.APP_SERVICE, WxapkgKeyFile.APPSERVICE, WxapkgKeyFile.GAME])
      if (isPlugin) sourceFiles.add(WxapkgKeyFile.PLUGIN_JSON)
      let source: string
      for (const { path } of entries) {
        if (!sourceFiles.has(posix.basename(path))) continue
        if (!source || path.split('/').length < source.split('/').length) source = path
      }
      if (!source)
        ExtractorError.throw(
          `File ${this.pathCtrl.logpath} source directory not found; use --no-parse to extract files`,
        )
      this.sourcePath = posix.dirname(source)
    }

    if (type === WxapkgType.FRAMEWORK) {
      this.logger.warn('Running the framework does not require unpacking')
      this.isExtracted = true
      return
    }

    progress?.(0, entries.length)
    for (const [i, { path, start, end }] of entries.entries()) {
      this.saver.add(path, data.subarray(start, end))
      progress?.(i + 1, entries.length)
    }
    this.isExtracted = true
    if (save) this.save()
  }
}
