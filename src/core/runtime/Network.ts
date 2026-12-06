import { CdpClient, evaluate } from './CdpClient'
import { bodySummary, redact } from '@utils/redact'
import { safeUrl, safeText } from '@utils/publicData'

export async function captureNetwork(client: CdpClient, options: any) {
  if (options.bodies && !options.yes) throw new Error('Body capture requires --yes and an authorized target')
  const rows: any[] = [],
    current = new Map<string, any>(),
    frames: any[] = [],
    pending = new Set<Promise<any>>()
  let droppedCount = 0
  const off = client.onEvent(({ method, params: p }) => {
    const id = typeof p.requestId === 'string' ? safeText(p.requestId, 128) : null
    if (!id) return
    if (method === 'Network.requestWillBeSent') {
      if (rows.length >= options.limit) {
        droppedCount++
        return
      }
      const r = p.request || {},
        row: any = { requestId: id, method: safeText(r.method, 32), url: safeUrl(r.url), state: 'pending' }
      if (p.redirectResponse && current.has(id))
        Object.assign(current.get(id), { state: 'redirected', status: p.redirectResponse.status })
      if (options.bodies && typeof r.postData === 'string') row.requestBody = bodySummary(r.postData)
      rows.push(row)
      current.set(id, row)
    } else if (method === 'Network.responseReceived' && current.has(id)) {
      const r = p.response || {}
      Object.assign(current.get(id), {
        status: Number.isInteger(r.status) ? r.status : null,
        mimeType: safeText(r.mimeType, 128),
      })
    } else if (method === 'Network.loadingFailed' && current.has(id)) {
      Object.assign(current.get(id), { state: 'failed', error: 'Target reported network failure' })
    } else if (method === 'Network.loadingFinished' && current.has(id)) {
      const row = current.get(id)
      row.state = 'finished'
      if (options.bodies) {
        if (pending.size >= 16) {
          row.responseBody = { kind: 'omitted', reason: 'body command budget exceeded' }
          return
        }
        const task = client
          .call('Network.getResponseBody', { requestId: p.requestId })
          .then((result) => {
            row.responseBody = bodySummary(String(result.body || ''), result.base64Encoded === true)
          })
          .catch(() => {
            row.responseBody = { kind: 'unavailable' }
          })
          .finally(() => pending.delete(task))
        pending.add(task)
      }
    } else if (/^Network\.webSocketFrame(?:Sent|Received)$/.test(method)) {
      if (frames.length >= options.limit) {
        droppedCount++
        return
      }
      frames.push({
        requestId: id,
        direction: method.endsWith('Sent') ? 'sent' : 'received',
        opcode: p.response?.opcode,
        payload: bodySummary(String(p.response?.payloadData || ''), p.response?.opcode === 2),
      })
    }
  })
  let cleanupConfirmed = false,
    targetLost = false
  try {
    await client.call('Network.enable')
    await client.wait(options.seconds * 1000)
    await Promise.allSettled([...pending])
  } catch (error) {
    if (client.connected) throw error
    targetLost = true
  } finally {
    off()
    try {
      await client.call('Network.disable')
      cleanupConfirmed = true
    } catch {
      /* target may have closed */
    }
  }
  while (Buffer.byteLength(JSON.stringify({ rows, frames })) > 8 * 1024 * 1024 && (rows.length || frames.length)) {
    if (frames.length) frames.shift()
    else rows.shift()
    droppedCount++
  }
  return {
    command: 'network-capture',
    ok: cleanupConfirmed,
    records: rows,
    webSocketFrames: frames,
    eventCount: rows.length + frames.length,
    droppedCount,
    partial: droppedCount > 0,
    cleanupConfirmed,
    headersCollected: false,
    opaqueBodiesOmitted: true,
    targetLost,
  }
}

export async function interceptNetwork(client: CdpClient, options: any) {
  if (!options.yes) throw new Error('Network interception requires --yes')
  const pattern = options.urlPattern || '*'
  if (pattern.length > 2048 || /[\x00-\x1f]/.test(pattern)) throw new Error('Invalid URL pattern')
  const records: any[] = [],
    pending = new Set<Promise<any>>()
  let failedCount = 0,
    droppedCount = 0,
    cleanupConfirmed = false
  const off = client.onEvent(({ method, params }) => {
    if (method !== 'Fetch.requestPaused' || typeof params.requestId !== 'string') return
    if (records.length < options.limit)
      records.push({
        url: safeUrl(params.request?.url),
        method: safeText(params.request?.method, 32),
        action: options.block ? 'blocked' : 'continued',
      })
    else droppedCount++
    const task = client
      .call(options.block ? 'Fetch.failRequest' : 'Fetch.continueRequest', {
        requestId: params.requestId,
        ...(options.block ? { errorReason: 'BlockedByClient' } : {}),
      })
      .catch(() => {
        failedCount++
      })
      .finally(() => pending.delete(task))
    pending.add(task)
  })
  try {
    await client.call('Fetch.enable', { patterns: [{ urlPattern: pattern, requestStage: 'Request' }] })
    await client.wait(options.seconds * 1000)
    await Promise.allSettled([...pending])
  } finally {
    off()
    try {
      await client.call('Fetch.disable')
      cleanupConfirmed = true
    } catch {}
  }
  return {
    command: 'network-intercept',
    ok: !failedCount && cleanupConfirmed,
    records,
    failedCount,
    droppedCount,
    cleanupConfirmed,
  }
}

export async function replayNetwork(client: CdpClient, request: any, context?: number) {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    throw new Error('Replay request requires an explicit URL')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !/^[A-Z]{1,16}$/.test(request.method || 'GET')
  )
    throw new Error('Invalid replay URL or method')
  if (JSON.stringify(request).includes('[REDACTED]'))
    throw new Error('Redacted captures cannot be replayed; supply fresh explicit parameters')
  const response = await evaluate(
    client,
    `(async()=>{const response=await fetch(${JSON.stringify(url.toString())},${JSON.stringify({
      method: request.method || 'GET',
      headers: request.headers || {},
      body: request.body,
      credentials: 'omit',
      redirect: 'error',
    })});return {status:response.status,body:(await response.text()).slice(0,1048576)}})()`,
    context,
  )
  return {
    status: response?.status,
    body: bodySummary(String(response?.body || '')),
    credentials: 'omit',
    request: redact({ method: request.method || 'GET', url: url.toString() }),
  }
}
