import { Argument, Command, Option } from 'commander'
import { analyzeSource } from '@core/analyzer/SourceAnalyzer'
import { outputConfig } from '@/cli/outputConfig'
import { loadRules, scanWithRules, writeScanHtml } from '@core/analyzer/ScanRules'
import { analyzeNetLog } from '@core/analyzer/NetLog'
import { boundedInteger } from './remote'
import fs from 'node:fs'
import path from 'node:path'

function parseLimit(value: string): number {
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('limit must be an integer between 1 and 1000')
  }
  return limit
}

export const analyzeCommand = new Command('analyze')
  .description('Find static API and sensitive-data candidates in restored source')
  .addArgument(new Argument('<directory>', 'Restored source directory to analyze'))
  .addOption(new Option('--apis-only', 'Only extract API and cloud-function candidates'))
  .addOption(new Option('--secrets-only', 'Only scan for possible secrets; matched values are always redacted'))
  .addOption(
    new Option('-l, --limit <number>', 'Maximum findings returned per section').default(100).argParser(parseLimit),
  )
  .addOption(new Option('--json', 'Print machine-readable JSON'))
  .option('--rules-file <path>', 'Use a specific JSON scan rule file')
  .option('--html <path>', 'Write a redacted, offline HTML report')
  .option('--netlog <path>', 'Add evidence from an existing Chromium NetLog export')
  .addOption(
    new Option('--scan-timeout <seconds>', 'Regex worker deadline').default(5).argParser(boundedInteger(1, 60)),
  )
  .configureOutput(outputConfig)
  .action(async (directory: string, options: any) => {
    try {
      if (options.apisOnly && options.secretsOnly)
        throw new Error('--apis-only and --secrets-only cannot be used together')
      const result = analyzeSource(directory, {
        apis: !options.secretsOnly,
        secrets: false,
        limit: options.limit,
      })
      if (!options.apisOnly) {
        if (options.rulesFile && !fs.existsSync(options.rulesFile)) throw new Error('Scan rules file does not exist')
        result.secrets = await scanWithRules(
          result.root,
          loadRules(options.rulesFile),
          options.limit,
          options.scanTimeout * 1000,
        )
      }
      if (options.html) {
        if (options.apisOnly) throw new Error('--html requires sensitive-data scanning')
        writeScanHtml(options.html, result)
        Object.assign(result, { htmlReport: path.resolve(options.html) })
      }
      if (options.netlog) Object.assign(result, { networkEvidence: analyzeNetLog(options.netlog, options.limit) })
      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        return
      }
      process.stdout.write(`Scanned ${result.filesScanned} source file(s) under ${result.root}\n`)
      if (result.apis) {
        process.stdout.write(`API candidates: ${result.apis.uniqueCandidates}\n`)
        for (const item of result.apis.items) {
          const ref = item.references[0]
          process.stdout.write(`  ${item.kind}\t${item.value}\t${ref ? `${ref.file}:${ref.line}` : ''}\n`)
        }
        if (result.apis.truncated)
          process.stdout.write(`  Results limited to ${options.limit}; increase --limit to see more.\n`)
      }
      if (result.secrets) {
        process.stdout.write(`Possible secrets: ${result.secrets.count} (matched values redacted)\n`)
        for (const item of result.secrets.findings) {
          process.stdout.write(
            `  ${item.severity}\t${item.rule}\t${item.file}:${item.line}:${item.column}\t${item.match}\n`,
          )
        }
        if (result.secrets.truncated)
          process.stdout.write(`  Results limited to ${options.limit}; increase --limit to see more.\n`)
      }
    } catch (error) {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  })
