import { Command, Option } from 'commander'
import wxCommand, { WxConfigurator } from '@/cli/commands/wxapkg'
import { LoggerLevel } from '@utils/logger'
import { outputConfig } from '@/cli/outputConfig'
import { scanCommand } from '@/cli/commands/scan'
import { infoCommand } from '@/cli/commands/info'
import { analyzeCommand } from '@/cli/commands/analyze'
import { remoteCommands } from '@/cli/commands/remote'
import { toolkitCommands } from '@/cli/commands/toolkit'

export interface CliConfigurator {
  global: {
    logLevel: LoggerLevel
    command:
      | 'unpack'
      | 'scan'
      | 'info'
      | 'analyze'
      | 'login'
      | 'account'
      | 'download'
      | 'download-batch'
      | 'resources'
      | 'search'
      | 'app'
      | 'index'
      | 'rules'
      | 'doctor'
      | 'netlog'
      | 'jobs'
      | 'runtime'
      | 'cdp'
      | 'network'
      | 'capture'
      | 'userscript'
      | 'route'
      | 'diagnostics'
  }
  wx: WxConfigurator
  remote?: { args: string[]; options: any }
  toolkit?: { args: string[]; options: any }
}

export function registerCommand(version: string, name: string, _argv?: string[]): CliConfigurator {
  const argv = _argv || process.argv
  let command: CliConfigurator['global']['command'] = 'unpack'
  const logLevel = new Option('-l, --log-level <level>', 'Set log level')
    .choices(['debug', 'info', 'warn', 'error'])
    .default('info')
  const cmd = new Command(name)
  cmd
    .usage('[command] [options]')
    // Do not consume download's --version (or analyze's -l) as a root option.
    .enablePositionalOptions()
    .version(version, '-v, --version')
    .addOption(logLevel)
    .addCommand(wxCommand, { isDefault: true })
    .addCommand(scanCommand)
    .addCommand(infoCommand)
    .addCommand(analyzeCommand)
    .hook('preAction', (_root, action) => {
      const name = action.name()
      command = [
        'scan',
        'info',
        'analyze',
        ...[...remoteCommands, ...toolkitCommands].map((item) => item.name()),
      ].includes(name)
        ? (name as CliConfigurator['global']['command'])
        : 'unpack'
    })
    .addHelpText(
      'after',
      `
Example:
  $ ${name} /path/to/wxapkg/dir/
  $ ${name} 1.wxapkg 2.wxapkg 3.wxapkg ...
  $ ${name} unpack /path/to/wxapkg/dir/      Unpack a package or package directory
  $ ${name} scan                              Scan local WeChat package caches
  $ ${name} info 1.wxapkg                    Inspect package metadata
  $ ${name} analyze ./restored-project --json  Find static API and secret candidates
  $ ${name} login                            Issue an authorized QR login session
  $ ${name} download wx1234567890abcdef --unpack  Download platform packages and restore them
  $ ${name} resources ./restored-project --dry-run --json  Preview Cocos remote resources
`,
    )
    .showHelpAfterError()
    .configureOutput(outputConfig)
  ;[...remoteCommands, ...toolkitCommands].forEach((command) => cmd.addCommand(command))
  for (const subcommand of cmd.commands) {
    subcommand.addOption(
      new Option(
        subcommand === analyzeCommand ? '--log-level <level>' : '-l, --log-level <level>',
        'Set log level',
      ).choices(['debug', 'info', 'warn', 'error']),
    )
  }
  cmd.parse(argv)
  const active = cmd.commands.find((item) => item.name() === command)
  const remote = remoteCommands.find((item) => item.name() === command)
  const toolkit = toolkitCommands.find((item) => item.name() === command)
  return {
    global: { ...cmd.opts(), logLevel: active?.opts().logLevel || cmd.opts().logLevel, command },
    wx: {
      ...wxCommand.opts(),
      packages: wxCommand.args,
    },
    ...(remote ? { remote: { args: remote.args, options: remote.opts() } } : {}),
    ...(toolkit ? { toolkit: { args: toolkit.args, options: toolkit.opts() } } : {}),
  } as CliConfigurator
}
