import fs from 'node:fs'
import path from 'node:path'
import { safeUrl } from '@utils/publicData'

// Read only complete JSON values from an interrupted Chromium export. Do not
// invent closing braces or repair a partly written event.
function completeObject(source: string, start: number): { value: any; end: number } | null {
  let depth = 0,
    quoted = false,
    escaped = false
  for (let i = start; i < source.length; i++) {
    const char = source[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '{' || char === '[') {
      if (++depth > 64) throw new Error('NetLog JSON nesting exceeds the safety limit')
    } else if (char === '}' || char === ']') {
      if (--depth === 0) {
        try {
          return { value: JSON.parse(source.slice(start, i + 1)), end: i + 1 }
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function decode(source: string) {
  try {
    const data = JSON.parse(source)
    if (
      !Array.isArray(data?.events) ||
      !data.constants ||
      typeof data.constants !== 'object' ||
      Array.isArray(data.constants)
    )
      throw new Error('Invalid Chromium NetLog shape')
    return { ...data, truncated: false }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  const prefix = source.match(/^\s*\{\s*"constants"\s*:\s*\{/)
  if (!prefix) throw new Error('Invalid Chromium NetLog JSON')
  const constants = completeObject(source, prefix[0].length - 1)
  if (!constants) throw new Error('NetLog constants are incomplete')
  const rest = source.slice(constants.end)
  const eventsStart = rest.match(/^\s*,\s*"events"\s*:\s*\[/)
  if (!eventsStart) throw new Error('Invalid Chromium NetLog events')
  let position = constants.end + eventsStart[0].length
  const events: any[] = []
  while (position < source.length) {
    while (/\s/.test(source[position] || '') && position < source.length) position++
    if (source[position] !== '{') break
    const entry = completeObject(source, position)
    if (!entry) break
    events.push(entry.value)
    if (events.length > 250000) throw new Error('NetLog event count exceeds the safety limit')
    position = entry.end
    while (/\s/.test(source[position] || '') && position < source.length) position++
    if (source[position] !== ',') break
    position++
  }
  if (!events.length) throw new Error('NetLog contains no complete events')
  return { constants: constants.value, events, truncated: true }
}

export function analyzeNetLog(input: string, limit = 100) {
  const file = path.resolve(input)
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('NetLog must be a regular file of at most 64 MiB')
  const decoded = decode(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  if (decoded.events.length > 250000) throw new Error('NetLog event count exceeds the safety limit')
  const types = decoded.constants.logEventTypes || decoded.constants.eventTypes || {}
  const names = new Map(
    Object.entries(types).map(([name, value]) =>
      Array.isArray(types) ? [name, String(value)] : [String(value), name],
    ),
  )
  const sources = new Map<string, { urls: Set<string>; methods: Set<string>; statuses: Set<number>; count: number }>()
  let ignoredEvents = 0
  for (const event of decoded.events) {
    const sourceId = event?.source?.id
    if (
      !event ||
      typeof event !== 'object' ||
      !(
        (Number.isSafeInteger(sourceId) && sourceId >= 0) ||
        (typeof sourceId === 'string' && /^[a-z\d_-]{1,128}$/i.test(sourceId))
      )
    ) {
      ignoredEvents++
      continue
    }
    const id = String(sourceId)
    if (!sources.has(id)) sources.set(id, { urls: new Set(), methods: new Set(), statuses: new Set(), count: 0 })
    const record = sources.get(id)!
    record.count++
    const params = event.params || {}
    const url = safeUrl(params.url)
    if (url) record.urls.add(url)
    if (typeof params.method === 'string' && /^[A-Z]{1,20}$/.test(params.method)) record.methods.add(params.method)
    const status = Number(params.status_code ?? params.response_code)
    if (Number.isInteger(status) && status >= 100 && status <= 599) record.statuses.add(status)
    const type = names.get(String(event.type)) || (typeof event.type === 'string' ? event.type : '')
    const headers = Array.isArray(params.headers)
      ? params.headers
      : typeof params.headers === 'string'
      ? params.headers.split('\n')
      : []
    if (/HEADERS/.test(type))
      for (const line of headers) {
        if (typeof line !== 'string') continue
        const request = line.match(/^([A-Z]{1,20})\s+\S+\s+HTTP\//)
        const response = line.match(/^HTTP\/\S+\s+([1-5]\d{2})\b/)
        if (request) record.methods.add(request[1])
        if (response) record.statuses.add(Number(response[1]))
      }
  }
  const endpoints = new Map<
    string,
    { url: string; methods: string[]; statusCodes: number[]; sourceCount: number; grade: string }
  >()
  for (const source of sources.values())
    for (const url of source.urls) {
      const previous = endpoints.get(url) || { url, methods: [], statusCodes: [], sourceCount: 0, grade: 'observed' }
      previous.methods = [...new Set([...previous.methods, ...source.methods])].sort()
      previous.statusCodes = [...new Set([...previous.statusCodes, ...source.statuses])].sort()
      previous.sourceCount++
      endpoints.set(url, previous)
    }
  const items = [...endpoints.values()].sort((a, b) => a.url.localeCompare(b.url))
  return {
    schemaVersion: 1,
    ok: true,
    command: 'netlog',
    action: 'analyze',
    path: file,
    eventCount: decoded.events.length,
    ignoredEvents,
    partialLog: decoded.truncated,
    endpointCount: items.length,
    items: items.slice(0, limit),
    truncated: items.length > limit,
    redacted: true,
    note: 'Existing network observations only; no traffic is collected and request headers/bodies are never returned.',
  }
}

export function discoverNetLogs(input: string, depth: number) {
  const root = path.resolve(input),
    files: Array<{ path: string; size: number }> = []
  const pending = [{ directory: root, level: 0 }]
  while (pending.length) {
    const { directory, level } = pending.pop()!
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name)
      if (entry.isFile() && /net[-_]?log.*\.json$/i.test(entry.name))
        files.push({ path: file, size: fs.statSync(file).size })
      else if (entry.isDirectory() && level < depth && !['.git', 'node_modules'].includes(entry.name))
        pending.push({ directory: file, level: level + 1 })
    }
  }
  return {
    schemaVersion: 1,
    ok: true,
    command: 'netlog',
    action: 'discover',
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
  }
}
