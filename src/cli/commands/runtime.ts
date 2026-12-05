import { Command, Argument, Option } from 'commander'
import { boundedInteger } from './remote'
import { outputConfig } from '../outputConfig'
import { DEFAULT_DEVTOOLS } from '@core/runtime/DevTools'

function command(name: string, actions: string[]) {
  return new Command(name)
    .configureOutput(outputConfig)
    .addArgument(new Argument('[action]').choices(actions).default(actions[0]))
    .option('--json', 'Machine-readable result')
    .option('--yes', 'Confirm executing code or changing the selected target')
    .action(() => {})
}
function connection(cmd: Command) {
  return cmd
    .option('--endpoint <url>', 'Explicit numeric-loopback CDP HTTP/WS or DevTools automation WS endpoint')
    .option('--target <id>', 'CDP target ID when using HTTP discovery')
    .addOption(new Option('--protocol <protocol>').choices(['cdp', 'devtools']).default('cdp'))
    .addOption(
      new Option('--devtools-target <target>').choices(['default', 'miniProgram', 'detailPage']).default('default'),
    )
    .addOption(new Option('--timeout <seconds>').default(15).argParser(boundedInteger(1, 120)))
    .addOption(
      new Option('--seconds <seconds>', 'Foreground observation lifetime')
        .default(10)
        .argParser(boundedInteger(1, 3600)),
    )
    .addOption(new Option('--limit <number>').default(200).argParser(boundedInteger(1, 1000)))
    .addOption(new Option('--context <id>', 'CDP execution context').argParser(boundedInteger(1, 2147483647)))
    .option('-o, --output <file>', 'Write an exclusive private report/source file; never overwrite')
}
export const cdpCommand = connection(
  command('cdp', ['targets', 'protocols', 'eval', 'send', 'events', 'console', 'scripts', 'source', 'breakpoint']),
)
  .option('--expression <js>', 'Explicit JavaScript expression; requires --yes')
  .option('--method <method>', 'Explicit CDP method; requires --yes')
  .option('--params-file <file>', 'Explicit JSON command parameters')
  .option('--filter <methods...>', 'Exact event methods or domain.* prefixes')
  .option('--script-id <id>')
  .option('--url <url>')
  .addOption(
    new Option('--line <number>', 'Zero-based breakpoint line').default(0).argParser(boundedInteger(0, 1000000)),
  )

export const runtimeCommand = connection(command('runtime', ['discover', 'status', 'launch', 'close']))
  .option('--probe', 'Probe up to 20 WeChat-owned loopback listening ports for CDP')
  .option('--project <directory>', 'Explicit DevTools project; project configuration is never modified')
  .option('--trust-project', 'Explicitly trust this project in the external developer tool')
  .option('--devtools <path>', 'Installed official DevTools CLI', DEFAULT_DEVTOOLS)
  .addOption(
    new Option('--port <port>', 'DevTools automation port').default(9420).argParser(boundedInteger(1024, 65535)),
  )

export const networkCommand = connection(command('network', ['capture', 'intercept', 'replay']))
  .option('--bodies', 'Include bounded, redacted JSON bodies; requires --yes')
  .option('--url-pattern <pattern>', 'Fetch interception pattern', '*')
  .option('--block', 'Explicitly fail intercepted requests instead of automatically continuing')
  .option('--request-file <file>', 'Fresh explicit replay request; redacted captures are not replayable')

export const captureCommand = connection(command('capture', ['wxapi', 'cloud', 'replay']))
  .option('--method <method>', 'Explicit wx API replay method')
  .option('--params-file <file>', 'Fresh explicit replay parameters')

export const userscriptCommand = connection(
  command('userscript', ['list', 'add', 'update', 'get', 'enable', 'disable', 'remove', 'run']),
)
  .argument('[id]', 'Stable local userscript ID')
  .option('--file <file>', 'Source file for add/update')

export const routeCommand = connection(command('route', ['list', 'navigate', 'guard']))
  .argument('[directory]', 'Offline application project directory for list')
  .option('--url <path>', 'Local page path, without query or fragment')
  .addOption(
    new Option('--method <method>')
      .choices(['navigateTo', 'redirectTo', 'switchTab', 'reLaunch', 'navigateBack'])
      .default('navigateTo'),
  )
  .option('--allow <paths...>', 'Explicit allowed page prefixes for a temporary guard')

export const diagnosticsCommand = new Command('diagnostics')
  .configureOutput(outputConfig)
  .requiredOption('-o, --output <file>', 'Exclusive .zip output; no raw logs or account files included')
  .option('--report <file>', 'Add a supported CLI report summary')
  .option('--account', 'Include stored public account status only')
  .option('--wx-dump <path>')
  .addOption(new Option('--timeout <seconds>').default(15).argParser(boundedInteger(1, 120)))
  .option('--json')
  .action(() => {})

export const runtimeCommands = [
  runtimeCommand,
  cdpCommand,
  networkCommand,
  captureCommand,
  userscriptCommand,
  routeCommand,
]
