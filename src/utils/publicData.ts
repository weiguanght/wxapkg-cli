export const APP_ID = /^wx[a-f\d]{16}$/i
export const USERNAME = /^gh_[a-z\d]{1,64}(?:@app)?$/i

export function targetId(input: string): string {
  if (!APP_ID.test(input) && !USERNAME.test(input)) throw new Error('Target must be an AppID or gh_ original ID')
  return input
}

export function safeText(input: unknown, limit = 512): string {
  return (typeof input === 'string' ? input : '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g,
      '[REDACTED]',
    )
    .replace(/https?:\/\/[^\s<>"']+/gi, (url) => safeUrl(url))
    .slice(0, limit)
}

export function safeUrl(input: unknown): string {
  if (typeof input !== 'string' || input.length > 8192) return ''
  try {
    const url = new URL(String(input))
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return ''
    url.username = ''
    url.password = ''
    url.hash = ''
    for (const key of Array.from(url.searchParams.keys())) {
      if (/token|secret|sign|auth|key|pass|cookie|session|credential|jwt|code/i.test(key))
        url.searchParams.set(key, '[REDACTED]')
    }
    return url.toString()
  } catch {
    return ''
  }
}

export function publicApp(raw: any) {
  if (!raw || !APP_ID.test(String(raw.appid))) throw new Error('Backend returned an invalid application identity')
  return {
    appid: String(raw.appid),
    username: USERNAME.test(String(raw.username)) ? String(raw.username) : null,
    name: safeText(raw.name || raw.nick_name || raw.nickName, 200),
    kind: ['mini_game', 'mini_program'].includes(raw.kind) ? raw.kind : 'unknown',
    version: Number.isSafeInteger(raw.version) && raw.version >= 0 ? raw.version : null,
    signature: safeText(raw.signature || raw.desc),
    avatar: safeUrl(raw.avatar || raw.icon_url || raw.icon),
  }
}
