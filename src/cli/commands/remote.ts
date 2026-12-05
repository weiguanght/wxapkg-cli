import { Argument, Command, InvalidArgumentError, Option } from 'commander'
import { outputConfig } from '@/cli/outputConfig'

export function boundedInteger(min: number, max: number) {
  return (input: string) => {
    const value = Number(input)
    if (!/^\d+$/.test(input) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new InvalidArgumentError(`value must be an integer between ${min} and ${max}`)
    }
    return value
  }
}

function backendCommand(name: string, description: string): Command {
  return new Command(name)
    .description(description)
    .configureOutput(outputConfig)
    .option('--wx-dump <path>', 'wx-dump executable; defaults to WXAPKG_DUMP_BIN or PATH')
    .addOption(
      new Option('--timeout <seconds>', 'wx-dump process timeout').default(600).argParser(boundedInteger(1, 3600)),
    )
    .option('--json', 'Print a machine-readable result')
    .action(() => {})
}

export const loginCommand = backendCommand('login', 'Authorize wx-dump using a user-confirmed QR login').option(
  '--session <id>',
  'Poll an existing QR session instead of issuing a new one',
)

export const accountCommand = backendCommand(
  'account',
  'Read public wx-dump account status without exposing credentials',
)

export const downloadCommand = backendCommand('download', 'Download authorized platform packages by AppID')
  .addArgument(new Argument('<appid>', 'AppID: wx followed by 16 hexadecimal characters'))
  .option('-o, --output <path>', 'Output directory; defaults to ./downloads/<appid>')
  .addOption(
    new Option('--version <number>', 'Platform package version; 0 means latest')
      .default(0)
      .argParser(boundedInteger(0, 4294967295)),
  )
  .addOption(
    new Option('--version-type <type>', '0 release, 1 trial, 2 development, 999 preview')
      .default('0')
      .choices(['0', '1', '2', '999']),
  )
  .addOption(new Option('--concurrency <number>', 'Parallel downloads').default(3).argParser(boundedInteger(1, 10)))
  .option('--no-all-packages', 'Do not fill additional platform widgets or external plugins')
  .option('--unpack', 'Restore downloaded packages with this tool')
  .option('--resources', 'Also unpack and fill declared Cocos remote resources')
  .option('--no-parse', 'Only extract downloaded files when unpacking')
  .option('--format', 'Format restored package code')

export const resourcesCommand = new Command('resources')
  .description('Fill declared Cocos remote bundle resources in a restored project')
  .configureOutput(outputConfig)
  .addArgument(new Argument('<directory>', 'Restored project containing src/settings*.json'))
  .option('-o, --output <path>', 'Destination; defaults to the project directory')
  .option('--server <url>', 'Override the resource server explicitly')
  .option('--allow-origin <url...>', 'Additional allowed redirect origins')
  .option('--dry-run', 'Preview known files without network requests or writes')
  .option('--overwrite', 'Replace existing resources; otherwise validate and skip them')
  .addOption(new Option('--concurrency <number>', 'Parallel downloads').default(3).argParser(boundedInteger(1, 10)))
  .addOption(new Option('--timeout <seconds>', 'Timeout per file').default(60).argParser(boundedInteger(1, 600)))
  .addOption(new Option('--max-file-mib <size>', 'Maximum file size').default(128).argParser(boundedInteger(1, 1024)))
  .option('--json', 'Print a machine-readable result')
  .action(() => {})

export const remoteCommands = [loginCommand, accountCommand, downloadCommand, resourcesCommand]
