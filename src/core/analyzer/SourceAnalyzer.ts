import fs from 'node:fs'
import path from 'node:path'

const TEXT_EXTENSIONS = new Set(['.js', '.ts', '.json', '.wxml', '.wxss', '.wxs', '.html', '.txt'])
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build'])
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_REFERENCES = 10

type Reference = { file: string; line: number }
type Candidate = { grade: 'candidate'; kind: string; value: string; count: number; references: Reference[] }
type SecretFinding = {
  rule: string
  severity: 'high' | 'medium'
  file: string
  line: number
  column: number
  match: '[REDACTED]'
  matchedLength: number
}

export const SECRET_RULES: Array<{ name: string; severity: SecretFinding['severity']; pattern: RegExp }> = [
  { name: 'private-key', severity: 'high', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { name: 'aws-access-key', severity: 'high', pattern: /\b(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}\b/g },
  { name: 'aliyun-access-key', severity: 'high', pattern: /\bLTAI[A-Za-z0-9]{12,}\b/g },
  { name: 'tencent-secret-id', severity: 'high', pattern: /\bAKID[A-Za-z0-9]{13,}\b/g },
  {
    name: 'github-token',
    severity: 'high',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g,
  },
  { name: 'gitlab-token', severity: 'high', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'slack-token', severity: 'high', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'stripe-secret-key', severity: 'high', pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/g },
  { name: 'openai-api-key', severity: 'high', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: 'wechat-app-secret', severity: 'high', pattern: /\bapp_?secret\s*[:=]\s*['"][0-9a-f]{32}['"]/gi },
  { name: 'jwt', severity: 'medium', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: 'bearer-token', severity: 'medium', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/gi },
  {
    name: 'secret-assignment',
    severity: 'medium',
    pattern:
      /(?:api[_-]?key|client[_-]?secret|secret|token|password|passwd|access[_-]?key)\s*[:=]\s*['"][^'"]{8,}['"]/gi,
  },
]

export function sourceFiles(root: string): string[] {
  const result: string[] = []
  const pending = [root]
  while (pending.length) {
    const directory = pending.pop()!
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const fullPath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) pending.push(fullPath)
      } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        const stat = fs.statSync(fullPath)
        if (stat.size <= MAX_FILE_BYTES) result.push(fullPath)
      }
    }
  }
  return result.sort()
}

function lineOffsets(source: string): number[] {
  const offsets = [0]
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) offsets.push(i + 1)
  }
  return offsets
}

function locationAt(offsets: number[], offset: number): { line: number; column: number } {
  let low = 0
  let high = offsets.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (offsets[middle] <= offset) low = middle + 1
    else high = middle
  }
  const lineIndex = Math.max(0, low - 1)
  return { line: lineIndex + 1, column: offset - offsets[lineIndex] + 1 }
}

function safeUrl(value: string): string {
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = ''
      url.password = ''
    }
    for (const key of Array.from(url.searchParams.keys())) {
      if (/token|secret|sign|auth|key|password|passwd|pwd|cookie|session|credential|jwt/i.test(key)) {
        url.searchParams.set(key, '[REDACTED]')
      }
    }
    return url.toString()
  } catch {
    return value
  }
}

function cleanUrl(value: string): string {
  return safeUrl(value.replace(/[\\'"),;\]}]+$/g, ''))
}

function scanApiCandidates(root: string, files: string[]) {
  const grouped = new Map<string, Candidate>()
  const add = (kind: string, rawValue: string, filePath: string, offsets: number[], offset: number) => {
    const value = kind === 'request_url' ? cleanUrl(rawValue) : rawValue.trim()
    if (!value) return
    const key = `${kind}\0${value}`
    let candidate = grouped.get(key)
    if (!candidate) {
      candidate = { grade: 'candidate', kind, value, count: 0, references: [] }
      grouped.set(key, candidate)
    }
    candidate.count++
    const reference = {
      file: path.relative(root, filePath).split(path.sep).join('/'),
      line: locationAt(offsets, offset).line,
    }
    if (
      candidate.references.length < MAX_REFERENCES &&
      !candidate.references.some((item) => item.file === reference.file && item.line === reference.line)
    ) {
      candidate.references.push(reference)
    }
  }

  const rules: Array<{ kind: string; pattern: RegExp; valueIndex?: number }> = [
    { kind: 'request_url', pattern: /https?:\/\/[^\s'"<>`]+/gi },
    { kind: 'wx_api', pattern: /\bwx\.(request|uploadFile|downloadFile|connectSocket)\s*\(/g, valueIndex: 1 },
    {
      kind: 'cloud_function',
      pattern: /\b(?:wx\.)?cloud\.callFunction\s*\(\s*\{[^{}]{0,500}?\bname\s*:\s*(['"])([^'"]{1,120})\1/gs,
      valueIndex: 2,
    },
    { kind: 'cloud_environment', pattern: /\benvironment\s*:\s*(['"])([^'"]{1,120})\1/gi, valueIndex: 2 },
    { kind: 'related_appid', pattern: /\bwx[a-f0-9]{16}\b/gi },
  ]

  for (const filePath of files) {
    const source = fs.readFileSync(filePath, 'utf8')
    const offsets = lineOffsets(source)
    for (const rule of rules) {
      rule.pattern.lastIndex = 0
      for (const match of source.matchAll(rule.pattern)) {
        const value = rule.valueIndex ? match[rule.valueIndex] : match[0]
        const offset = match.index ?? 0
        // For captured values, point at the capture rather than the call prefix.
        const captureOffset = rule.valueIndex ? source.indexOf(value, offset) : offset
        add(rule.kind, value, filePath, offsets, captureOffset < 0 ? offset : captureOffset)
      }
    }
  }

  return Array.from(grouped.values()).sort((a, b) => a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value))
}

function scanSecrets(root: string, files: string[]) {
  const findings: SecretFinding[] = []
  for (const filePath of files) {
    const source = fs.readFileSync(filePath, 'utf8')
    const offsets = lineOffsets(source)
    for (const rule of SECRET_RULES) {
      rule.pattern.lastIndex = 0
      for (const match of source.matchAll(rule.pattern)) {
        const offset = match.index ?? 0
        const location = locationAt(offsets, offset)
        const raw = match[0]
        findings.push({
          rule: rule.name,
          severity: rule.severity,
          file: path.relative(root, filePath).split(path.sep).join('/'),
          line: location.line,
          column: location.column,
          match: '[REDACTED]',
          matchedLength: raw.length,
        })
      }
    }
  }
  return findings.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule),
  )
}

export type AnalyzeOptions = { apis: boolean; secrets: boolean; limit: number }

export function analyzeSource(inputRoot: string, options: AnalyzeOptions) {
  const root = path.resolve(inputRoot)
  const stat = fs.statSync(root)
  if (!stat.isDirectory()) throw new Error(`Source path is not a directory: ${root}`)
  const files = sourceFiles(root)
  const apiCandidates = options.apis ? scanApiCandidates(root, files) : null
  const secretFindings = options.secrets ? scanSecrets(root, files) : null
  const byKind = apiCandidates
    ? Object.fromEntries(
        Array.from(new Set(apiCandidates.map((item) => item.kind)))
          .sort()
          .map((kind) => [kind, apiCandidates.filter((item) => item.kind === kind).length]),
      )
    : null
  return {
    schemaVersion: 1,
    ok: true,
    command: 'analyze',
    root,
    filesScanned: files.length,
    apis: apiCandidates
      ? {
          uniqueCandidates: apiCandidates.length,
          grade: 'candidate',
          note: 'Static source matches are candidates only; they do not prove runtime use.',
          byKind,
          items: apiCandidates.slice(0, options.limit),
          truncated: apiCandidates.length > options.limit,
        }
      : null,
    secrets: secretFindings
      ? {
          count: secretFindings.length,
          grade: 'candidate',
          findings: secretFindings.slice(0, options.limit),
          truncated: secretFindings.length > options.limit,
          redacted: true,
        }
      : null,
  }
}
