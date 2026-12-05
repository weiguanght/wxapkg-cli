// This function is serialized into the explicitly selected app execution context.
// It is self-contained and never touches desktop processes, account stores or chat data.
function observer(kind: string, nonce: string, methods: string[], allow: string[]) {
  const g = globalThis as any,
    wx = g.wx || g.GameGlobal?.wx,
    key = '__wxapkg_cli_observer__'
  if (!wx) throw new Error('wx unavailable in selected context')
  if (g[key]) throw new Error('A CLI observer is already installed in this context')
  const owner = kind === 'cloud' ? wx.cloud : wx
  if (!owner) throw new Error('Requested API owner unavailable')
  const state: any = { nonce, kind, records: [], droppedCount: 0, closed: false, hookedMethods: [] }
  const restores: Array<() => void> = []
  const clean = (value: any, depth = 0): any => {
    if (depth > 8) return '[OMITTED:depth]'
    if (typeof value === 'string')
      return value
        .slice(0, 2048)
        .replace(
          /\b(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g,
          '[REDACTED]',
        )
        .replace(/([?&](?:[^=&#]*(?:token|key|secret|sign|auth|code|session)[^=&#]*)=)[^&#]*/gi, '$1[REDACTED]')
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => clean(v, depth + 1))
    if (!value || typeof value !== 'object') return '[OMITTED]'
    const out: any = Object.create(null)
    for (const k of Object.keys(value).slice(0, 50)) {
      if (['__proto__', 'constructor', 'prototype'].includes(k)) continue
      try {
        out[k] =
          /token|secret|password|cookie|header|authorization|credential|session|openid|unionid|uin|phone|email|refer.?msg|login.?buffer/i.test(
            k,
          )
            ? '[REDACTED]'
            : clean(value[k], depth + 1)
      } catch {
        out[k] = '[OMITTED]'
      }
    }
    return out
  }
  const push = (record: any) => {
    if (state.closed) return
    if (state.records.length >= 500) {
      state.records.shift()
      state.droppedCount++
    }
    state.records.push(record)
  }
  state.restore = () => {
    state.closed = true
    for (const restore of restores.reverse()) restore()
    if (g[key] === state) delete g[key]
  }
  try {
    for (const name of methods) {
      const original = owner[name]
      if (typeof original !== 'function') continue
      const wrapper = function (this: any, ...args: any[]) {
        if (kind === 'guard') {
          const route = String(args[0]?.url || '')
            .split('?')[0]
            .replace(/^\//, '')
          if (!allow.some((p) => route === p || route.startsWith(p + '/'))) {
            push({ method: name, action: 'blocked', route })
            const failure = { errMsg: `${name}:fail blocked by explicit CLI route guard` }
            for (const callback of ['fail', 'complete'])
              if (typeof args[0]?.[callback] === 'function') args[0][callback](failure)
            return undefined
          }
          return Reflect.apply(original, this, args)
        }
        const started = Date.now(),
          record: any = { method: kind === 'cloud' ? 'cloud.' + name : name, args: clean(args), state: 'pending' }
        push(record)
        let done = false
        const finish = (status: string, value: any) => {
          if (!done && !state.closed) {
            done = true
            record.state = status
            record.elapsedMs = Date.now() - started
            record.result = clean(value)
          }
        }
        if (args[0] && typeof args[0] === 'object') {
          const options = { ...args[0] }
          for (const callback of ['success', 'fail']) {
            const fn = options[callback]
            options[callback] = function (this: any, ...values: any[]) {
              finish(callback, values[0])
              if (typeof fn === 'function') return Reflect.apply(fn, this, values)
            }
          }
          args[0] = options
        }
        try {
          const result: any = Reflect.apply(original, this, args)
          if (result && typeof result.then === 'function')
            result.then(
              (value: any) => finish('success', value),
              (error: any) => finish('fail', error),
            )
          return result
        } catch (error) {
          finish('fail', { message: 'API threw synchronously' })
          throw error
        }
      }
      if (!Reflect.set(owner, name, wrapper) || owner[name] !== wrapper) throw new Error('API is not writable')
      restores.push(() => {
        if (owner[name] === wrapper) Reflect.set(owner, name, original)
      })
      state.hookedMethods.push(name)
    }
    if (!restores.length) throw new Error('No supported API could be observed')
    g[key] = state
    return { installed: true, hookedMethods: state.hookedMethods }
  } catch (error) {
    state.restore()
    throw error
  }
}

export function installObserver(kind: string, nonce: string, allow: string[] = []) {
  const methods =
    kind === 'cloud'
      ? ['callFunction']
      : kind === 'guard'
      ? ['navigateTo', 'redirectTo', 'switchTab', 'reLaunch']
      : [
          'request',
          'downloadFile',
          'uploadFile',
          'connectSocket',
          'navigateTo',
          'redirectTo',
          'switchTab',
          'reLaunch',
          'navigateBack',
          'navigateToMiniProgram',
        ]
  return `(()=>{const __name=(fn)=>fn;return (${observer.toString()})(${JSON.stringify(kind)},${JSON.stringify(
    nonce,
  )},${JSON.stringify(methods)},${JSON.stringify(allow)});})()`
}
export function collectObserver(nonce: string) {
  return `(()=>{const s=globalThis.__wxapkg_cli_observer__;if(!s||s.nonce!==${JSON.stringify(
    nonce,
  )})throw Error('Observer missing');return {records:s.records,droppedCount:s.droppedCount,hookedMethods:s.hookedMethods}})()`
}
export function removeObserver(nonce: string) {
  return `(()=>{const s=globalThis.__wxapkg_cli_observer__;if(!s||s.nonce!==${JSON.stringify(
    nonce,
  )})return false;s.restore();return true})()`
}

export function wxCall(method: string, args: any) {
  if (
    ![
      'request',
      'downloadFile',
      'uploadFile',
      'connectSocket',
      'navigateTo',
      'redirectTo',
      'switchTab',
      'reLaunch',
      'navigateBack',
      'navigateToMiniProgram',
      'cloud.callFunction',
    ].includes(method)
  )
    throw new Error('Unsupported wx API replay method')
  return `new Promise((resolve,reject)=>{const w=globalThis.wx||globalThis.GameGlobal?.wx;if(!w)throw Error('wx unavailable');
    const owner=${method.startsWith('cloud.') ? 'w.cloud' : 'w'},name=${JSON.stringify(method.replace(/^cloud\./, ''))};
    if(!owner||typeof owner[name]!=='function')throw Error('API unavailable');
    const options=${JSON.stringify(args)};options.success=resolve;options.fail=()=>reject(Error('API failed'));
    const result=owner[name](options);if(result&&typeof result.then==='function')result.then(resolve,()=>reject(Error('API failed')));})`
}
