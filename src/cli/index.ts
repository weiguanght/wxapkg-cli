import { Command, Option } from 'commander'
import wxCommand, { WxConfigurator } from '@/cli/commands/wxapkg'
import { LoggerLevel } from '@utils/logger'
import { outputConfig } from '@/cli/outputConfig'
import { scanCommand } from '@/cli/commands/scan'
import { infoCommand } from '@/cli/commands/info'

export interface CliConfigurator {
  global: {
    logLevel: LoggerLevel
    command: 'unpack' | 'scan' | 'info'
  }
  wx: WxConfigurator
}

export function registerCommand(version: string, name: string, _argv?: string[]): CliConfigurator {
  const argv = _argv || process.argv
  const requestedCommand = argv[2]
  const command = requestedCommand === 'scan' || requestedCommand === 'info' ? requestedCommand : 'unpack'
  const logLevel = new Option('-l, --log-level <level>', 'Set log level')
    .choices(['debug', 'info', 'warn', 'error'])
    .default('info')
  const cmd = new Command(name)
  cmd
    .usage('[unpack|scan|info] [options]')
    .version(version, '-v, --version')
    .addOption(logLevel)
    .addCommand(wxCommand, { isDefault: true })
    .addCommand(scanCommand)
    .addCommand(infoCommand)
    .addHelpText(
      'after',
      `
Example:
  $ ${name} /path/to/wxapkg/dir/
  $ ${name} 1.wxapkg 2.wxapkg 3.wxapkg ...
  $ ${name} unpack /path/to/wxapkg/dir/      Unpack a package or package directory
  $ ${name} scan                              Scan local WeChat package caches
  $ ${name} info 1.wxapkg                    Inspect package metadata
`,
    )
    .showHelpAfterError()
    .configureOutput(outputConfig)
    .parse(argv)
  if (!argv.length) return cmd.help({ error: true })
  return {
    global: { ...cmd.opts(), command },
    wx: {
      ...wxCommand.opts(),
      packages: wxCommand.args,
    },
  } as CliConfigurator
}
