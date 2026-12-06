import { CdpClient, CdpTargetError } from './CdpClient'
import { redact } from '@utils/redact'
import { safeText, safeUrl } from '@utils/publicData'

const sensitiveLabel = /token|secret|password|passwd|cookie|authorization|credential|session.?key|openid|unionid/i
const frames = (stack: any) =>
  Array.isArray(stack?.callFrames)
    ? stack.callFrames.slice(0, 20).map((frame: any) => ({
        functionName: safeText(frame.functionName, 200),
        url: safeUrl(frame.url),
        lineNumber: frame.lineNumber,
        columnNumber: frame.columnNumber,
      }))
    : []

function argumentsSummary(args: any) {
  if (!Array.isArray(args)) return []
  let redactNext = false
  return args.slice(0, 50).map((arg) => {
    const label = typeof arg?.value === 'string' && sensitiveLabel.test(arg.value)
    const privateValue = redactNext
    redactNext = label
    if (privateValue) return { type: arg?.type, value: '[REDACTED]' }
    // Do not copy RemoteObject previews/properties or dereference object IDs:
    // CDP represents secret keys as {name:'token',value:'...'}, not object keys.
    if (arg?.type === 'object')
      return {
        type: 'object',
        subtype: safeText(arg.subtype, 64),
        className: safeText(arg.className, 128),
        ...(arg.subtype === 'error' ? { description: redact(arg.description) } : {}),
        propertiesOmitted: true,
      }
    return { type: safeText(arg?.type, 32), value: redact(arg?.value) }
  })
}

export function consoleSummary(event: { method: string; params: any }) {
  const p = event.params || {}
  if (event.method === 'App.logAdded')
    return {
      method: event.method,
      type: safeText(p.level, 32),
      args: argumentsSummary(
        Array.isArray(p.args)
          ? p.args.map((value: any) =>
              value && typeof value === 'object' && typeof value.type === 'string'
                ? value
                : { type: typeof value, value },
            )
          : [],
      ),
    }
  if (event.method === 'Runtime.consoleAPICalled')
    return {
      method: event.method,
      type: safeText(p.type, 32),
      timestamp: p.timestamp,
      executionContextId: p.executionContextId,
      args: argumentsSummary(p.args),
      stack: frames(p.stackTrace),
    }
  if (event.method === 'Runtime.exceptionThrown') {
    const e = p.exceptionDetails || {}
    return {
      method: event.method,
      timestamp: p.timestamp,
      executionContextId: e.executionContextId,
      text: redact(e.text),
      exception: argumentsSummary([e.exception])[0],
      url: safeUrl(e.url),
      lineNumber: e.lineNumber,
      columnNumber: e.columnNumber,
      stack: frames(e.stackTrace),
    }
  }
  if (event.method === 'Log.entryAdded') {
    const e = p.entry || {}
    return {
      method: event.method,
      source: safeText(e.source, 64),
      level: safeText(e.level, 32),
      text: redact(e.text),
      url: safeUrl(e.url),
      timestamp: e.timestamp,
      lineNumber: e.lineNumber,
      args: argumentsSummary(e.args),
      stack: frames(e.stackTrace),
    }
  }
  return null
}

export async function captureConsole(client: CdpClient, options: any) {
  const events: any[] = []
  let bytes = 0,
    droppedCount = 0,
    runtimeEnabled = false,
    logEnabled = false,
    cleanupConfirmed = true,
    targetLost = false
  const off = client.onEvent((event) => {
    const row = consoleSummary(event)
    if (!row) return
    if (options.context && row.executionContextId && row.executionContextId !== options.context) return
    const size = Buffer.byteLength(JSON.stringify(row))
    if (size > 8 * 1024 * 1024) {
      droppedCount++
      return
    }
    while (events.length && (events.length >= options.limit || bytes + size > 8 * 1024 * 1024)) {
      bytes -= Buffer.byteLength(JSON.stringify(events.shift()))
      droppedCount++
    }
    events.push(row)
    bytes += size
  })
  try {
    await client.call('Runtime.enable')
    runtimeEnabled = true
    try {
      await client.call('Log.enable')
      logEnabled = true
    } catch (error) {
      if (!(error instanceof CdpTargetError && error.category === 'unsupported')) throw error
    }
    await client.wait(options.seconds * 1000)
  } catch (error) {
    if (client.connected) throw error
    targetLost = true
  } finally {
    off()
    for (const method of [logEnabled && 'Log.disable', runtimeEnabled && 'Runtime.disable'].filter(Boolean)) {
      try {
        await client.call(method as string)
      } catch {
        cleanupConfirmed = false
      }
    }
  }
  return {
    ok: cleanupConfirmed && !targetLost,
    events,
    eventCount: events.length,
    droppedCount,
    partial: droppedCount > 0,
    cleanupConfirmed,
    logDomainSupported: logEnabled,
    historyRecovered: false,
    objectPropertiesCollected: false,
    targetLost,
  }
}
