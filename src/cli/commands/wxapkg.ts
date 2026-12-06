import { Command, Argument, Option } from 'commander'
import { outputConfig } from '@/cli/outputConfig'
import { parseDepth } from '@/cli/depth'

const wxCommand = new Command('unpack')
wxCommand.alias('wx')
// read-depth
const noParseOption = new Option('-p, --no-parse', 'Only extract files, do not parse').implies({
  clearDecompile: false,
})
const depthOptions = new Option('-d, --depth <depth>', 'Set directory scan depth').argParser(parseDepth).default(1)
wxCommand
  .option('-i, --appid <appid>', 'Set wxAppId, not provided will try to fetch from path')
  .option('-f, --format', 'Enable format code')
  .option('--no-clear-decompile', 'Retain decompiling residual files')
  .option('--no-clear-save', 'The path to be saved will not be cleared')
  .option('--no-placeholders', 'Do not create files for pages missing from the package')
  .addOption(noParseOption)
  .addOption(depthOptions)
  .option('-o, --output <path>', 'Set output path; defaults to a sibling directory named after the package')
  .option('--clear-output', 'Empty the specified output folder')
  .option('--json', 'Print a machine-readable result to stdout')
  .option('--progress', 'Emit numeric per-file extraction/write progress as JSON lines to stderr')
  .description('Extract WeChat packages and restore gamecaches resources')
  .addArgument(new Argument('<packages...>', 'Package file, cache directory, gamecaches or cacheList.json'))
  .showHelpAfterError()
  .configureOutput(outputConfig)
  .action(() => {})
export default wxCommand

export interface WxConfigurator {
  appid?: string
  format?: boolean
  clearDecompile: boolean
  clearSave: boolean
  placeholders: boolean
  parse: boolean
  depth: number
  output?: string
  clearOutput?: boolean
  json?: boolean
  progress?: boolean
  packages: string[]
}
