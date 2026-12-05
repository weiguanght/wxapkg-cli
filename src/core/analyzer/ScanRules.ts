import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { randomBytes } from 'node:crypto'
import { cliHome, readPrivateJson, writePrivateJson, writePrivateFile } from '@utils/privateStore'
import { SECRET_RULES, sourceFiles } from './SourceAnalyzer'

export type ScanRule = {
  id: string
  pattern: string
  flags: string
  severity: 'high' | 'medium' | 'low' | 'info'
  enabled: boolean
  builtin?: boolean
}
const rulePath = () => path.join(cliHome(), 'scan-rules.json')

export function validateRule(rule: ScanRule): void {
  if (
    !/^[a-z\d_-]{1,80}$/i.test(rule.id) ||
    typeof rule.pattern !== 'string' ||
    rule.pattern.length > 2000 ||
    !rule.pattern ||
    !/^(?:i?m?s?u?)$/.test(rule.flags) ||
    !['high', 'medium', 'low', 'info'].includes(rule.severity) ||
    typeof rule.enabled !== 'boolean'
  )
    throw new Error('Invalid scan rule: check id, pattern, flags, severity and enabled')
  try {
    new RegExp(rule.pattern, rule.flags)
  } catch {
    throw new Error('Invalid scan rule regular expression')
  }
}

export function loadRules(file = rulePath()): ScanRule[] {
  const defaults = SECRET_RULES.map((rule) => ({
    id: rule.name,
    pattern: rule.pattern.source,
    flags: rule.pattern.flags.replace('g', ''),
    severity: rule.severity,
    enabled: true,
    builtin: true,
  }))
  const data = readPrivateJson(file)
  if (!data) return defaults
  if (data.schemaVersion !== 1 || !Array.isArray(data.rules) || data.rules.length > 100)
    throw new Error('Invalid scan rules file')
  const seen = new Set<string>()
  for (const rule of data.rules) {
    validateRule(rule)
    if (seen.has(rule.id)) throw new Error('Duplicate scan rule id')
    seen.add(rule.id)
  }
  return data.rules
}

export function manageRules(action: string, options: any) {
  const file = options.rulesFile || rulePath()
  const rules = loadRules(file)
  if (action === 'list') return { rules }
  if (!['add', 'update', 'enable', 'disable', 'remove'].includes(action)) throw new Error('Unknown rules action')
  if (action === 'add') {
    const rule: ScanRule = {
      id: options.id || `custom-${randomBytes(6).toString('hex')}`,
      pattern: options.pattern || '',
      flags: options.flags || '',
      severity: options.severity || 'medium',
      enabled: true,
    }
    validateRule(rule)
    if (rules.some((r) => r.id === rule.id)) throw new Error('Scan rule id already exists')
    rules.push(rule)
  } else {
    const index = rules.findIndex((r) => r.id === options.id)
    if (index < 0) throw new Error('Unknown scan rule id; pass --id')
    if (action === 'remove') rules.splice(index, 1)
    else {
      const rule = rules[index]
      if (action === 'enable' || action === 'disable') rule.enabled = action === 'enable'
      else
        for (const key of ['pattern', 'flags', 'severity'])
          if (options[key] !== undefined) (rule as any)[key] = options[key]
      rule.builtin = false
      validateRule(rule)
    }
  }
  if (rules.length > 100) throw new Error('At most 100 scan rules are allowed')
  writePrivateJson(file, { schemaVersion: 1, rules })
  return { rules, saved: true }
}

// Custom regular expressions are data, never executable code. A worker deadline
// prevents a pathological regex from freezing the main CLI indefinitely.
export async function scanWithRules(root: string, rules: ScanRule[], limit: number, timeout = 5000): Promise<any> {
  const files = sourceFiles(path.resolve(root))
  const sources: Array<{ file: string; content: string }> = []
  let bytes = 0
  for (const file of files) {
    bytes += fs.statSync(file).size
    if (bytes > 64 * 1024 * 1024) throw new Error('Rule scan exceeds 64 MiB; narrow the source directory')
    sources.push({ file: path.relative(root, file).split(path.sep).join('/'), content: fs.readFileSync(file, 'utf8') })
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `
      const { parentPort, workerData } = require('node:worker_threads');
      const findings = []; let count = 0;
      for (const source of workerData.sources) {
        const offsets = [0]; for (let i=0; i<source.content.length; i++) if (source.content[i]==='\\n') offsets.push(i+1);
        for (const rule of workerData.rules) {
          if (!rule.enabled) continue;
          const regex = new RegExp(rule.pattern, rule.flags+'g');
          for (const match of source.content.matchAll(regex)) {
            if (!match[0].length) continue;
            count++; if (findings.length >= workerData.limit) continue;
            const offset = match.index; let low=0, high=offsets.length;
            while (low<high) {const mid=(low+high)>>>1; if (offsets[mid]<=offset) low=mid+1; else high=mid;}
            const line=Math.max(0,low-1);
            findings.push({rule:rule.id,severity:rule.severity,file:source.file,line:line+1,column:offset-offsets[line]+1,match:'[REDACTED]',matchedLength:match[0].length});
          }
        }
      }
      parentPort.postMessage({count,grade:'candidate',redacted:true,findings,truncated:count>workerData.limit});
    `,
      { eval: true, workerData: { sources, rules, limit }, resourceLimits: { maxOldGenerationSizeMb: 192 } },
    )
    let settled = false
    const finish = (error?: Error, result?: any) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      if (error) reject(error)
      else resolve(result)
    }
    const timer = setTimeout(() => finish(new Error('Scan rules timed out; simplify the regular expression')), timeout)
    worker.once('message', (result) => finish(undefined, result))
    worker.once('error', () => finish(new Error('Scan rule worker failed')))
    worker.once('exit', (code) => {
      if (!settled) finish(new Error(`Scan rule worker exited (${code})`))
    })
  })
}

export function writeScanHtml(file: string, result: any): void {
  if (path.extname(file).toLowerCase() !== '.html') throw new Error('HTML report output must use the .html extension')
  if (fs.existsSync(file)) throw new Error('HTML report already exists; choose a new output path')
  const escape = (text: unknown) =>
    String(text).replace(
      /[&<>"']/g,
      (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!),
    )
  const rows = (result.secrets?.findings || [])
    .map(
      (item: any) =>
        `<tr><td>${escape(item.severity)}</td><td>${escape(item.rule)}</td><td>${escape(item.file)}:${item.line}:${
          item.column
        }</td><td>[REDACTED]</td></tr>`,
    )
    .join('\n')
  writePrivateFile(
    file,
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><title>源码扫描报告</title><h1>源码扫描报告</h1><p>静态候选，匹配内容已脱敏。共 ${
      result.secrets?.count || 0
    } 项；此报告显示 ${
      (result.secrets?.findings || []).length
    } 项。</p><table><thead><tr><th>级别</th><th>规则</th><th>位置</th><th>匹配</th></tr></thead><tbody>${rows}</tbody></table></html>`,
  )
}
