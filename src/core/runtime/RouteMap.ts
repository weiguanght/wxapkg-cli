import { randomUUID } from 'node:crypto'
import { CdpClient, evaluate } from './CdpClient'

function routeObserver(nonce: string, limit: number) {
  const g = globalThis as any,
    w = g.wx || g.GameGlobal?.wx,
    key = '__wxapkg_cli_routes__'
  if (!w || typeof g.getCurrentPages !== 'function') throw Error('Page routing is unavailable in this context')
  if (g[key]) throw Error('A route-map observer is already active')
  const safe = (s: any) => {
    if (typeof s !== 'string') return null
    const path = s.split(/[?#]/)[0].replace(/^\//, '')
    return path.length > 0 &&
      path.length <= 2048 &&
      !/[\\\x00-\x1f]/.test(path) &&
      path.split('/').every((p) => p && p !== '.' && p !== '..')
      ? path
      : null
  }
  const stack = () =>
      g
        .getCurrentPages()
        .map((p: any) => safe(p.route))
        .filter(Boolean),
    nodes = new Set<string>(),
    edges: any[] = [],
    requests: any[] = [],
    restores: Array<() => boolean> = []
  let last: string,
    closed = false,
    droppedCount = 0
  const push = (rows: any[], value: any) => {
    if (rows.length >= limit) {
      rows.shift()
      droppedCount++
    }
    rows.push(value)
  }
  const sample = () => {
    if (closed) return
    const pages = stack(),
      top = pages[pages.length - 1]
    for (const route of pages) {
      if (nodes.size < limit) nodes.add(route)
      else if (!nodes.has(route)) droppedCount++
    }
    if (top && last && top !== last) push(edges, { from: last, to: top, evidence: 'observed-page-stack' })
    last = top
  }
  sample()
  try {
    for (const method of ['navigateTo', 'redirectTo', 'switchTab', 'reLaunch', 'navigateBack']) {
      const original = w[method]
      if (typeof original !== 'function') continue
      const wrapper = function (this: any, ...args: any[]) {
        sample()
        const options = args[0] || {},
          started = Date.now(),
          pages = stack(),
          requested =
            method === 'navigateBack' ? pages[Math.max(0, pages.length - 1 - (options.delta || 1))] : safe(options.url),
          record = { method, from: last || null, requested: requested || null, state: 'pending', elapsedMs: 0 }
        push(requests, record)
        let finished = false
        const finish = (state: string) => {
          if (!closed && !finished) {
            finished = true
            record.state = state
            record.elapsedMs = Date.now() - started
            sample()
          }
        }
        const opts = { ...options }
        for (const callback of ['success', 'fail']) {
          const fn = options[callback]
          opts[callback] = function (this: any, ...values: any[]) {
            finish(callback)
            if (typeof fn === 'function') return Reflect.apply(fn, this, values)
          }
        }
        args[0] = opts
        try {
          const result: any = Reflect.apply(original, this, args)
          if (result?.then)
            result.then(
              () => finish('success'),
              () => finish('fail'),
            )
          return result
        } catch (error) {
          finish('threw')
          throw error
        }
      }
      if (!Reflect.set(w, method, wrapper) || w[method] !== wrapper) throw Error('Navigation API is not writable')
      restores.push(() => w[method] === wrapper && Reflect.set(w, method, original) && w[method] === original)
    }
    if (!restores.length) throw Error('No navigation API to observe')
    const timer = setInterval(() => {
      try {
        sample()
      } catch {}
    }, 250)
    g[key] = {
      nonce,
      collect: () => {
        sample()
        return { nodes: [...nodes], edges, requests, droppedCount }
      },
      cleanup: () => {
        closed = true
        clearInterval(timer)
        let okay = true
        for (const restore of restores.reverse()) {
          if (!restore()) okay = false
        }
        if (okay) delete g[key]
        return okay
      },
    }
  } catch (error) {
    for (const restore of restores.reverse()) restore()
    throw error
  }
  return { installed: true }
}

export function installRouteMap(nonce: string, limit: number) {
  return `(()=>{const __name=(fn)=>fn;return (${routeObserver.toString()})(${JSON.stringify(nonce)},${limit})})()`
}
export function removeRouteMap(nonce: string) {
  return `(()=>{const s=globalThis.__wxapkg_cli_routes__;if(!s||s.nonce!==${JSON.stringify(
    nonce,
  )})return false;return s.cleanup()})()`
}
export async function captureRouteMap(client: CdpClient, options: any) {
  const nonce = randomUUID()
  let result: any,
    cleanupConfirmed = false
  try {
    await evaluate(client, installRouteMap(nonce, options.limit), options.context)
    await client.wait(options.seconds * 1000)
    result = await evaluate(
      client,
      `(()=>{const s=globalThis.__wxapkg_cli_routes__;if(s?.nonce!==${JSON.stringify(
        nonce,
      )})throw Error('Route observer lost');return s.collect()})()`,
      options.context,
    )
  } finally {
    try {
      cleanupConfirmed = (await evaluate(client, removeRouteMap(nonce), options.context)) === true
    } catch {}
  }
  return {
    ...result,
    ok: cleanupConfirmed,
    source: 'runtime-observation',
    cleanupConfirmed,
    partial: result?.droppedCount > 0,
    requestedEdgesAreNotConfirmedNavigation: true,
    historyRecovered: false,
  }
}
