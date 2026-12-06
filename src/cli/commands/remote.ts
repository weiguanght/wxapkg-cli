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
  .addArgument(
    new Argument('[action]', 'Account action').choices(['status', 'list', 'select', 'delete']).default('status'),
  )
  .argument('[id]', 'Public account ID for select/delete')
  .option('--yes', 'Explicitly confirm deletion of the selected account record')

export const downloadCommand = backendCommand(
  'download',
  'Download authorized platform packages by AppID or original ID',
)
  .addArgument(new Argument('<id>', 'AppID or gh_ original ID'))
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
  .option('--progress', 'Emit only structured, sanitized progress to stderr')
  .option('--no-history', 'Do not save a local foreground job summary')
  .option('--resume', 'Continue a matching tool-created download; revalidate retained artifacts')
  .option('--media-manifest <file>', 'Explicit independent audio URL/path/SHA256 manifest for --resources')
  .option('--cdn-manifest <file>', 'Explicit general CDN resource manifest for --resources')
  .option('--allow-origin <url...>', 'Explicit additional resource/CDN origins')
  .option('--no-media', 'Skip independent CDN audio during --resources')
  .option('--no-cdn', 'Skip all independent CDN discovery during --resources')

export const batchDownloadCommand = backendCommand(
  'download-batch',
  'Sequentially download an explicit list of authorized applications',
)
  .argument('<ids...>', 'Up to 20 AppIDs or original IDs')
  .requiredOption('-o, --output <path>', 'Parent output directory; each application has its own folder')
  .addOption(new Option('--version <number>').default(0).argParser(boundedInteger(0, 4294967295)))
  .addOption(new Option('--version-type <type>').default('0').choices(['0', '1', '2', '999']))
  .addOption(new Option('--concurrency <number>').default(3).argParser(boundedInteger(1, 10)))
  .addOption(new Option('--delay <seconds>', 'Pause between applications').default(2).argParser(boundedInteger(1, 60)))
  .option('--resume', 'Resume matching per-application checkpoints')
  .option('--fail-fast', 'Stop after the first failed application')
  .option('--no-all-packages', 'Do not fill additional platform widgets or external plugins')
  .option('--unpack')
  .option('--resources')
  .option('--no-parse')
  .option('--format')
  .option('--progress')
  .option('--no-history')
  .option('--allow-origin <url...>', 'Explicit additional resource/CDN origins')
  .option('--no-media', 'Skip independent CDN audio during --resources')
  .option('--no-cdn', 'Skip all independent CDN discovery during --resources')

export const resourcesCommand = new Command('resources')
  .description('Fill Cocos and independent CDN resources without executing game code')
  .configureOutput(outputConfig)
  .addArgument(new Argument('<directory>', 'Restored project; Cocos settings optional with --cdn-only'))
  .option('-o, --output <path>', 'Destination; defaults to the project directory')
  .option('--server <url>', 'Override the resource server explicitly')
  .option('--allow-origin <url...>', 'Additional allowed redirect origins')
  .option('--dry-run', 'Preview known files without network requests or writes')
  .option('--overwrite', 'Replace existing resources; otherwise validate and skip them')
  .addOption(new Option('--concurrency <number>', 'Parallel downloads').default(3).argParser(boundedInteger(1, 10)))
  .addOption(new Option('--timeout <seconds>', 'Timeout per file').default(60).argParser(boundedInteger(1, 600)))
  .addOption(new Option('--max-file-mib <size>', 'Maximum file size').default(128).argParser(boundedInteger(1, 1024)))
  .option('--json', 'Print a machine-readable result')
  .option('--progress', 'Emit structured resource progress to stderr')
  .option('--no-history', 'Do not save a local foreground job summary')
  .option('--media-manifest <file>', 'Explicit schemaVersion:1 audio URL/path/optional SHA256 manifest')
  .option('--media-only', 'Only recover independent audio; no Cocos settings or bundle downloads required')
  .option('--no-media', 'Skip independent CDN audio; other types remain enabled')
  .option('--cdn-manifest <file>', 'Explicit schemaVersion:1 CDN URL/path/type/optional SHA256/bytes manifest')
  .option('--cdn-only', 'Only recover independent CDN files; no Cocos settings or bundles required')
  .option('--no-cdn', 'Skip all independent CDN discovery and only process Cocos bundles')
  .action(() => {})

export const remoteCommands = [loginCommand, accountCommand, downloadCommand, batchDownloadCommand, resourcesCommand]
