import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { assertOutputFile } from '@utils/outputPaths'

export function publicUrl(input: string): URL {
  const url = new URL(input)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Only HTTP(S) URLs without embedded credentials are supported')
  }
  return url
}

export function redactUrl(input: string): string {
  try {
    const url = publicUrl(input)
    url.search = ''
    url.hash = ''
    return url.href
  } catch {
    return '[invalid URL]'
  }
}

export async function requestBytes(
  input: string,
  options: {
    timeout: number
    maxBytes: number
    origins: Set<string>
    attempts?: number
  },
): Promise<Buffer> {
  const initial = publicUrl(input)
  const attempts = options.attempts ?? 3
  let last = 'request failed'
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeout)
    try {
      let url = initial
      for (let redirect = 0; redirect <= 5; redirect++) {
        if (!options.origins.has(url.origin)) throw new Error('Download origin is not allowed')
        const response = await fetch(url, { signal: controller.signal, redirect: 'manual' })
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel()
          const location = response.headers.get('location')
          if (!location || redirect === 5) throw new Error('Invalid or excessive redirects')
          const next = publicUrl(new URL(location, url).href)
          if (url.protocol === 'https:' && next.protocol !== 'https:')
            throw new Error('HTTPS downgrade redirect is not allowed')
          url = next
          continue
        }
        if (!response.ok) {
          await response.body?.cancel()
          throw new Error(`HTTP ${response.status}`)
        }
        const length = Number(response.headers.get('content-length'))
        if (length > options.maxBytes) {
          await response.body?.cancel()
          throw new Error('Response exceeds the file size limit')
        }
        const chunks: Buffer[] = []
        let size = 0
        const reader = response.body?.getReader()
        if (!reader) throw new Error('Empty HTTP response')
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.length
          if (size > options.maxBytes) {
            await reader.cancel()
            throw new Error('Response exceeds the file size limit')
          }
          chunks.push(Buffer.from(value))
        }
        return Buffer.concat(chunks)
      }
    } catch (error) {
      // Do not include URLs, query tokens or remote response bodies in errors.
      last =
        error.name === 'AbortError'
          ? 'Request timed out'
          : /^(HTTP \d+|Download origin|HTTPS downgrade|Invalid or excessive|Response exceeds|Empty HTTP)/.test(
              error.message,
            )
          ? error.message
          : 'Network request failed'
    } finally {
      clearTimeout(timer)
    }
    if (/HTTP 4\d\d|origin|size limit|redirects|downgrade/.test(last)) break
    if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)))
  }
  throw new Error(last)
}

export function writeAtomic(root: string, target: string, data: Buffer): void {
  assertOutputFile(root, target)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temporary = `${target}.${randomBytes(8).toString('hex')}.tmp`
  try {
    fs.writeFileSync(temporary, data, { flag: 'wx' })
    assertOutputFile(root, target)
    fs.renameSync(temporary, target)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

export async function parallel<T>(items: T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const index = next++
        if (index >= items.length) return
        await run(items[index])
      }
    }),
  )
}
