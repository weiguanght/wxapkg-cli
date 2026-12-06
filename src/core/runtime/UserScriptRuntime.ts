import { randomUUID, createHash } from 'node:crypto'
import { CdpClient, evaluate } from './CdpClient'
import { readSource, scripts } from './ScriptStore'

function mount(id: string, nonce: string, hash: string, setup: (api: any) => Promise<any>) {
  const g = globalThis as any,
    key = '__wxapkg_cli_userscripts__'
  if (!g[key]) Object.defineProperty(g, key, { value: Object.create(null), configurable: true })
  const registry = g[key]
  if (registry[id]) throw Error('Script already installed; unload it before replacement')
  let disposed = false
  const live = () => {
    if (disposed) throw Error('Script has been unloaded')
  }
  const cleanups: Array<() => any> = [],
    entry = {
      marker: 'wxapkg-script-v1',
      nonce,
      hash,
      cleanup: async () => {
        disposed = true
        let failed = false
        for (let i = cleanups.length - 1; i >= 0; i--) {
          try {
            await cleanups[i]()
            cleanups.splice(i, 1)
          } catch {
            failed = true
          }
        }
        if (failed) throw Error('Some managed changes could not be restored')
        if (registry[id] === entry) delete registry[id]
        if (!Object.keys(registry).length && g[key] === registry) delete g[key]
        return true
      },
    }
  registry[id] = entry
  const api = Object.freeze({
    onCleanup(fn: () => any) {
      live()
      if (typeof fn !== 'function') throw Error('Cleanup must be a function')
      cleanups.push(fn)
    },
    set(object: any, name: string, value: any) {
      live()
      if (!object || ['__proto__', 'constructor', 'prototype'].includes(name)) throw Error('Unsafe managed property')
      const before = Object.getOwnPropertyDescriptor(object, name)
      if (before && !before.configurable) throw Error('Managed property must be configurable')
      const installed = {
        value,
        configurable: true,
        writable: true,
        enumerable: before?.enumerable ?? true,
      }
      Object.defineProperty(object, name, installed)
      cleanups.push(() => {
        const now = Object.getOwnPropertyDescriptor(object, name)
        if (
          !now ||
          !Object.is(now.value, value) ||
          now.configurable !== installed.configurable ||
          now.writable !== installed.writable ||
          now.enumerable !== installed.enumerable ||
          now.get ||
          now.set
        )
          throw Error('Application changed managed property; refusing overwrite')
        if (before) Object.defineProperty(object, name, before)
        else if (!Reflect.deleteProperty(object, name)) throw Error('Cannot restore managed property')
      })
      return value
    },
    interval(fn: () => void, ms: number) {
      live()
      const h = setInterval(fn, ms)
      cleanups.push(() => clearInterval(h))
      return h
    },
    timeout(fn: () => void, ms: number) {
      live()
      const h = setTimeout(fn, ms)
      cleanups.push(() => clearTimeout(h))
      return h
    },
    listen(object: any, name: string, fn: any, options?: any) {
      live()
      object.addEventListener(name, fn, options)
      cleanups.push(() => object.removeEventListener(name, fn, options))
    },
  })
  return (async () => {
    try {
      const cleanup = await setup(api)
      if (typeof cleanup === 'function') api.onCleanup(cleanup)
      return { installed: true, id, sha256: hash, managedCleanupCount: cleanups.length }
    } catch {
      try {
        await entry.cleanup()
      } catch {
        throw Error('Script setup and rollback failed; explicit unload is required')
      }
      throw Error('Script setup failed; managed changes rolled back')
    }
  })()
}

export function installScript(id: string, source: string, nonce: string = randomUUID()) {
  const hash = createHash('sha256').update(source).digest('hex')
  return {
    nonce,
    hash,
    expression: `(()=>{const __name=(fn)=>fn;return (${mount.toString()})(${JSON.stringify(id)},${JSON.stringify(
      nonce,
    )},${JSON.stringify(hash)},async function(api){${source}\n})})()`,
  }
}
export function unloadScript(id: string, nonce?: string) {
  return `(async()=>{const registry=globalThis.__wxapkg_cli_userscripts__,entry=registry?.[${JSON.stringify(id)}];
    if(!entry)return {cleanupConfirmed:true,installed:false};
    if(entry.marker!=='wxapkg-script-v1'||${
      nonce ? `entry.nonce!==${JSON.stringify(nonce)}` : 'false'
    })throw Error('Script ownership mismatch');
    try{await entry.cleanup();return {cleanupConfirmed:true,installed:false}}catch{return {cleanupConfirmed:false,installed:true}}})()`
}

export async function watchScript(client: CdpClient, id: string, options: any) {
  let mounted = false,
    nonce: string,
    hash: string,
    reloads = 0,
    cleanupConfirmed = false,
    stopReason = 'lifetime-ended'
  const deadline = Date.now() + options.seconds * 1000
  try {
    while (Date.now() < deadline) {
      const stored = scripts().find((s) => s.id === id)
      if (!stored?.enabled) {
        stopReason = stored ? 'disabled' : 'removed'
        break
      }
      const source = options.file ? readSource(options.file) : stored.source,
        next = installScript(id, source)
      if (next.hash !== hash) {
        if (mounted) {
          const removed = await evaluate(client, unloadScript(id, nonce), options.context)
          if (!removed?.cleanupConfirmed) throw new Error('Old script cleanup failed; new source was not installed')
          mounted = false
        }
        nonce = next.nonce
        // Set ownership before awaiting, so setup timeout still attempts rollback.
        mounted = true
        await evaluate(client, next.expression, options.context)
        if (hash) reloads++
        hash = next.hash
      }
      await client.wait(Math.min(options.pollMs || 250, Math.max(1, deadline - Date.now())))
    }
  } finally {
    if (mounted) {
      try {
        cleanupConfirmed = (await evaluate(client, unloadScript(id, nonce), options.context))?.cleanupConfirmed === true
      } catch {}
    } else cleanupConfirmed = true
  }
  return {
    ok: cleanupConfirmed,
    id,
    sha256: hash,
    reloads,
    cleanupConfirmed,
    stopReason,
    source: options.file ? 'explicit-file' : 'script-store',
    arbitrarySideEffectsRestored: false,
  }
}
