import { Argument, Command, Option } from 'commander'
import { boundedInteger } from './remote'
import { parseDepth } from '../depth'
import { outputConfig } from '../outputConfig'
import { runtimeCommands, diagnosticsCommand } from './runtime'

function command(name: string, description: string) {
  return new Command(name)
    .description(description)
    .configureOutput(outputConfig)
    .option('--json', 'Machine-readable JSON')
    .action(() => {})
}
function backend(cmd: Command) {
  return cmd
    .option('--wx-dump <path>', 'Optional native CLI component')
    .addOption(new Option('--timeout <seconds>', 'Component timeout').default(30).argParser(boundedInteger(1, 600)))
}
function limited(cmd: Command, defaultLimit = 100) {
  return cmd.addOption(
    new Option('--limit <number>', 'Maximum returned rows').default(defaultLimit).argParser(boundedInteger(1, 1000)),
  )
}
function local(cmd: Command) {
  return cmd
    .option('--directory <path>', 'Scan this directory instead of the stored index')
    .addOption(new Option('-d, --depth <number>', 'Scan depth').default(12).argParser(parseDepth))
}

export const searchCommand = backend(
  local(limited(command('search', 'Search an offline index or an explicitly selected online provider'), 20)),
)
  .argument('<keyword>', 'Name or AppID keyword')
  .addOption(
    new Option('--source <source>', 'Offline by default; online sources require authorization')
      .choices(['offline', 'yyb', 'wechat'])
      .default('offline'),
  )
  .option('--refresh', 'Bypass the 10-minute online search cache')
  .option('--wx-search <path>', 'Optional wx-search CLI (not automatically installed)')
  .option('--host-appid <appid>', 'Explicit transfer application identity for native or external WeChat search')

export const appCommand = backend(local(command('app', 'Show an application profile and indexed local packages')))
  .argument('<id>', 'AppID or gh_ original ID')
  .option('--remote', 'Explicitly fetch public metadata using the authorized native CLI')
  .option('--listing', 'Explicitly verify YingYongBao listing using its authenticated detail endpoint')

export const indexCommand = limited(command('index', 'Rebuild, browse or inspect the local application index'))
  .addArgument(
    new Argument('[action]', 'Index operation').choices(['rebuild', 'stats', 'browse', 'packages']).default('stats'),
  )
  .argument('[directory]', 'Rebuild source; defaults to the system WeChat cache')
  .option('--appid <appid>', 'Application for packages operation')
  .addOption(new Option('-d, --depth <number>', 'Scan depth').default(12).argParser(parseDepth))

export const rulesCommand = command('rules', 'Manage local sensitive-data scan rules')
  .addArgument(
    new Argument('[action]').choices(['list', 'add', 'update', 'enable', 'disable', 'remove']).default('list'),
  )
  .option('--id <id>', 'Stable rule identity')
  .option('--pattern <regex>', 'Regular expression, evaluated in a deadline-bounded worker')
  .option('--flags <flags>', 'Regex flags in i/m/s/u order')
  .addOption(new Option('--severity <level>').choices(['high', 'medium', 'low', 'info']))
  .option('--rules-file <path>', 'Alternative JSON rule file')

export const doctorCommand = backend(
  command('doctor', 'Check local CLI and optional component readiness without exposing credentials'),
)
  .option('--require-remote', 'Fail when remote download/search components are not ready')
  .option('--account', 'Also show the public, stored account state (not a network login verification)')

export const netlogCommand = limited(command('netlog', 'Analyze or discover existing Chromium NetLog exports, offline'))
  .addArgument(new Argument('<action>').choices(['analyze', 'discover']))
  .argument('<path>', 'Export file or directory')
  .addOption(new Option('-d, --depth <number>', 'Discovery depth').default(6).argParser(parseDepth))

export const jobsCommand = limited(command('jobs', 'Read foreground CLI job history; no background service'))
  .addArgument(new Argument('[action]').choices(['list', 'status']).default('list'))
  .option('--id <id>', 'Job identity for status')

export const toolkitCommands = [
  ...runtimeCommands,
  diagnosticsCommand,
  searchCommand,
  appCommand,
  indexCommand,
  rulesCommand,
  doctorCommand,
  netlogCommand,
  jobsCommand,
]
