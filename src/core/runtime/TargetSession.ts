import { CdpClient, getTargets, evaluate, localEndpoint } from './CdpClient'
import { APP_ID } from '@utils/publicData'

export type TargetSelector = { id?: string; url?: string; appid?: string }
export async function selectTarget(endpoint: string, selector: TargetSelector, timeout = 1000) {
  const targets = await getTargets(endpoint, timeout)
  const candidates = targets.filter((t) =>
    selector.id
      ? t.id === selector.id
      : selector.url
      ? (t.rawUrl ?? t.url) === selector.url
      : t.type === 'webview' && /\/game\/.*\/gamePage\.html$/.test(new URL(t.url || 'about:blank').pathname),
  )
  if (candidates.length !== 1) return null
  const target = candidates[0]
  if (selector.url && (target.rawUrl ?? target.url) !== selector.url) return null
  if (selector.appid) {
    if (!APP_ID.test(selector.appid)) throw new Error('Invalid selected application identity')
    const c = await CdpClient.connect(target.socket, undefined, timeout)
    try {
      const actual = await evaluate(
        c,
        '(()=>{const w=globalThis.wx||globalThis.GameGlobal?.wx;return w?.getAccountInfoSync?.()?.miniProgram?.appId||null})()',
      )
      if (actual !== selector.appid) return null
    } finally {
      c.close()
    }
  }
  return target
}

// Observation only. Never replay eval/send/breakpoint, business calls or hooks.
export async function reconnectObservation(
  options: any,
  observe: (client: CdpClient, options: any) => Promise<any>,
  onClient: (client: CdpClient | undefined) => void,
  interrupted: () => boolean,
) {
  const endpoint = localEndpoint(options.endpoint)
  if (!['http:', 'https:'].includes(endpoint.protocol) || options.protocol !== 'cdp' || options.context)
    throw new Error('Reconnect needs native CDP HTTP discovery without a fixed execution-context ID')
  const deadline = Date.now() + options.seconds * 1000,
    selector: TargetSelector = { id: options.target, url: options.targetUrl, appid: options.appId },
    segments: any[] = []
  if (!selector.id && !selector.url) throw new Error('Reconnect requires --target or exact --target-url')
  let reconnectCount = 0,
    gaps = 0,
    target: any,
    lastError: unknown,
    droppedCount = 0
  const append = (segment: any) => {
    segments.push(segment)
    while (Buffer.byteLength(JSON.stringify(segments)) > 8 * 1024 * 1024) {
      const arrays = segments.flatMap((s) => [s.events, s.records, s.webSocketFrames]).filter((a) => a?.length)
      if (!arrays.length) throw new Error('Reconnect report metadata exceeds budget')
      arrays[0].shift()
      droppedCount++
    }
  }
  while (Date.now() < deadline && !interrupted()) {
    target = undefined
    try {
      target = await selectTarget(options.endpoint, selector, Math.min(options.timeout * 1000, 1000))
    } catch (error) {
      lastError = error
    }
    if (!target) {
      gaps++
      await new Promise((r) => setTimeout(r, 200))
      continue
    }
    if (!selector.url) selector.url = target.rawUrl ?? target.url
    let client: CdpClient
    try {
      client = await CdpClient.connect(target.socket, undefined, options.timeout * 1000)
    } catch (error) {
      lastError = error
      selector.id = undefined
      gaps++
      await new Promise((r) => setTimeout(r, 200))
      continue
    }
    onClient(client)
    try {
      const report = await observe(client, { ...options, seconds: Math.max(0.001, (deadline - Date.now()) / 1000) })
      append({ targetId: target.id, ...report })
      if (report.targetLost) {
        selector.id = undefined
        reconnectCount++
        if (reconnectCount > 20) throw new Error('Reconnect budget exceeded')
        continue
      }
      break
    } catch (error) {
      if (client.connected || interrupted()) throw error
      // The failed observation has no claim to complete events/history.
      append({ targetId: target.id, ok: false, interruptedByTargetLoss: true })
      selector.id = undefined
      target = undefined
      reconnectCount++
      if (reconnectCount > 20) throw new Error('Reconnect budget exceeded')
      lastError = error
    } finally {
      client.close()
      onClient(undefined)
    }
  }
  if (
    !segments.length ||
    segments[segments.length - 1].interruptedByTargetLoss ||
    segments[segments.length - 1].targetLost ||
    interrupted()
  )
    throw new Error(
      lastError ? 'Observation ended before a replacement target completed' : 'Selected observation target unavailable',
    )
  return {
    ok: segments[segments.length - 1].ok !== false,
    segments,
    reconnectCount,
    droppedCount,
    partial: gaps > 0 || reconnectCount > 0 || droppedCount > 0,
    historyRecovered: false,
    mutationsReplayed: false,
    cleanupConfirmed: segments[segments.length - 1].cleanupConfirmed,
  }
}
