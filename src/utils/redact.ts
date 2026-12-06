import { createHash } from 'node:crypto'
import os from 'node:os'
import { safeText } from './publicData'

const privateKey =
  /token|secret|password|passwd|cookie|authorization|credential|session|login.?buffer|device.?id|refer.?msg|openid|unionid|uin|(^|_)sign(ature)?($|_)|headers|email|phone|mobile/i
export function redact(value: unknown, depth = 0): any {
  if (depth > 10) return '[OMITTED:depth]'
  if (typeof value === 'string')
    return safeText(value, 4096).replace(
      /\b(token|(?:access|refresh)[_-]?token|secret(?:[_-]?key)?|password|cookie|authorization|session[_-]?key|openid|unionid)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
      '$1=[REDACTED]',
    )
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value === null || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.slice(0, 1000).map((item) => redact(item, depth + 1))
  if (!value || typeof value !== 'object') return null
  const out: Record<string, unknown> = Object.create(null)
  const privateNamedValue = typeof value['name'] === 'string' && privateKey.test(value['name'])
  for (const key of Object.keys(value).slice(0, 100)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) continue
    out[safeText(key, 128)] =
      key === 'headersCollected' && typeof value[key] === 'boolean'
        ? value[key]
        : privateKey.test(key) || (privateNamedValue && key === 'value')
        ? '[REDACTED]'
        : key === 'sourceMapURL' && typeof value[key] === 'string' && /^data:/i.test(value[key])
        ? '[OMITTED:inline-source-map]'
        : typeof value[key] === 'string' && /^(body|postData|payloadData|scriptSource)$/i.test(key)
        ? '[OMITTED:raw-body]'
        : redact(value[key], depth + 1)
  }
  return out
}
export function diagnosticRedact(value: unknown) {
  let text = JSON.stringify(redact(value))
  for (const [root, replacement] of [
    [process.cwd(), '<WORKSPACE>'],
    [os.homedir(), '<USER>'],
    [os.tmpdir(), '<TEMP>'],
  ]) {
    if (root.length > 1) text = text.split(JSON.stringify(root).slice(1, -1)).join(replacement)
  }
  return JSON.parse(text)
}
export function bodySummary(body: string, base64 = false) {
  if (body.length > 2 * 1024 * 1024) return { kind: 'omitted', reason: 'body exceeds limit' }
  const bytes = Buffer.from(body, base64 ? 'base64' : 'utf8')
  const meta = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  try {
    return { ...meta, kind: 'json', value: redact(JSON.parse(bytes.toString('utf8'))) }
  } catch {
    return { ...meta, kind: 'opaque', contentOmitted: true }
  }
}
