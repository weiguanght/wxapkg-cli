import { CdpClient } from './CdpClient'
import { redact } from '@utils/redact'
const matches = (name: string, filter: string[]) =>
  !filter.length || filter.some((v) => (v.endsWith('.*') ? name.startsWith(v.slice(0, -1)) : name === v))
export async function captureEvents(client: CdpClient, op: any, action = 'events') {
  const filter: string[] = action === 'scripts' ? ['Debugger.scriptParsed'] : op.filter || []
  if (filter.length > 32 || filter.some((v) => !/^\w+\.(?:\w+|\*)$/.test(v))) throw new Error('Invalid event filter')
  const events: any[] = []
  let droppedCount = 0,
    bytes = 0,
    runtimeEnabled = false,
    debuggerEnabled = false,
    cleanupConfirmed = true,
    targetLost = false
  const off = client.onEvent((event) => {
    if (!matches(event.method, filter)) return
    const row = redact(event),
      size = Buffer.byteLength(JSON.stringify(row))
    if (size > 8 * 1024 * 1024) {
      droppedCount++
      return
    }
    while (events.length && (events.length >= op.limit || bytes + size > 8 * 1024 * 1024)) {
      bytes -= Buffer.byteLength(JSON.stringify(events.shift()))
      droppedCount++
    }
    events.push(row)
    bytes += size
  })
  try {
    await client.call('Runtime.enable')
    runtimeEnabled = true
    if (action === 'scripts') {
      await client.call('Debugger.enable')
      debuggerEnabled = true
    }
    await client.wait(op.seconds * 1000)
  } catch (error) {
    if (client.connected) throw error
    targetLost = true
  } finally {
    off()
    for (const method of [debuggerEnabled && 'Debugger.disable', runtimeEnabled && 'Runtime.disable'].filter(Boolean)) {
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
    historyRecovered: false,
    cleanupConfirmed,
    targetLost,
  }
}
