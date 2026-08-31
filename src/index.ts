import { PackageSuffix } from '@/enum'
import { registerGlobalException } from '@utils/exceptions'
import { PathController } from '@core/controller/PathController'
import { WxapkgController } from '@core/controller/WxapkgController'
import { initializeConfig, getConfig } from '@core/controller/ConfigController'
import { getConfigurator } from '@utils/getConfigurator'
import { SaveController } from '@core/controller/SaveController'
import { generateMissingProjectFiles } from '@utils/placeholders'

export async function main() {
  initializeConfig(getConfigurator())
  registerGlobalException()
  if (getConfig('command') !== 'unpack') return
  SaveController.setIsClean(getConfig('WXClearDecompile'))
  SaveController.setIsReFormat(getConfig('WXReformat'))
  // SaveController.setIsSafeMode(true)
  const packages = getConfig('WXPackages')
  function filterWxapkg(ctrl: PathController) {
    return ctrl.isFile && ctrl.suffixWithout.toLowerCase() === PackageSuffix.WXAPKG
  }
  const depth = getConfig('WXDepth')
  const wxapkgList: PathController[] = []
  for (const pack of packages) {
    const ctrl = PathController.make(pack)
    if (ctrl.isDirectory) {
      const list = ctrl
        .deepListDir(depth)
        .map((p) => PathController.make(p))
        .filter((p) => filterWxapkg(p))
      wxapkgList.push(...list)
    } else {
      wxapkgList.push(ctrl)
    }
  }
  const outputDir = await new WxapkgController({
    wxapkgList,
    wxAppId: getConfig('WXAppId'),
    mainSaveDir: getConfig('WXOutput'),
  }).exploit()
  if (getConfig('WXPlaceholders') && getConfig('WXParse')) {
    const created = generateMissingProjectFiles(outputDir.abspath)
    created && console.log(`Generated ${created} missing project file(s)`)
  }
  return outputDir
}
main().then()
