import http from 'node:http'
import https from 'node:https'
import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import { safeText, safeUrl } from '@utils/publicData'

export class CdpTargetError extends Error {
  readonly category: string
  constructor(error: any) {
    const message = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
    const category = /timeout|timed out/.test(message)
      ? 'timeout'
      : /not open|not ready|connection lost/.test(message)
      ? 'not-ready'
      : error?.code === -32601 || /unimplemented|not supported|method not found|wasn't found/.test(message)
      ? 'unsupported'
      : 'rejected'
    super(`Target command failed (${category}); raw details omitted`)
    this.category = category
  }
}

export function localEndpoint(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error('Invalid CDP endpoint')
  }
  if (
    !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('CDP endpoints must use a numeric loopback address without credentials, query or fragment')
  return url
}
async function debugJson(endpoint: string, route: string, timeout: number) {
  const base = localEndpoint(endpoint)
  if (!['http:', 'https:'].includes(base.protocol) || base.pathname !== '/')
    throw new Error('Target discovery needs a loopback HTTP base URL')
  return await new Promise<any>((resolve, reject) => {
    const request = (base.protocol === 'https:' ? https : http).get(new URL(route, base), { timeout }, (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error('CDP discovery endpoint did not return HTTP 200'))
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      response.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > 4 * 1024 * 1024) request.destroy(new Error('CDP target response too large'))
        else chunks.push(chunk)
      })
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(new Error('Invalid CDP target JSON'))
        }
      })
      response.on('error', () => reject(new Error('CDP discovery read failed')))
    })
    request.on('timeout', () => request.destroy(new Error('CDP discovery timed out')))
    request.on('error', () => reject(new Error('Cannot reach the loopback CDP discovery endpoint')))
  })
}
export async function getBrowserSocket(endpoint: string, timeout = 5000) {
  const base = localEndpoint(endpoint),
    value = await debugJson(endpoint, '/json/version', timeout)
  const socket = localEndpoint(value?.webSocketDebuggerUrl)
  if (
    !['ws:', 'wss:'].includes(socket.protocol) ||
    socket.hostname !== base.hostname ||
    socket.port !== base.port ||
    !socket.pathname.startsWith('/devtools/browser/')
  )
    throw new Error('Browser discovery refers to a different endpoint')
  return socket.toString()
}
export async function getTargets(endpoint: string, timeout = 5000): Promise<any[]> {
  const base = localEndpoint(endpoint),
    data = await debugJson(endpoint, '/json/list', timeout)
  if (!Array.isArray(data) || data.length > 200) throw new Error('Invalid CDP target list')
  return data
    .filter(
      (item) => typeof item?.id === 'string' && item.id.length <= 512 && typeof item.webSocketDebuggerUrl === 'string',
    )
    .map((item) => {
      const ws = localEndpoint(item.webSocketDebuggerUrl)
      if (!['ws:', 'wss:'].includes(ws.protocol) || ws.hostname !== base.hostname || ws.port !== base.port)
        throw new Error('CDP target refers to a different endpoint')
      const target = {
        id: safeText(item.id, 512),
        type: safeText(item.type, 64),
        title: safeText(item.title, 200),
        url: safeUrl(item.url),
        socket: ws.toString(),
      }
      if (typeof item.url !== 'string' || item.url.length > 8192) throw new Error('Invalid CDP target URL')
      // Keep identity exact internally, without serializing the unredacted URL
      // into public discovery reports. Redacted URLs are not identity selectors.
      return Object.defineProperty(target, 'rawUrl', { value: item.url, enumerable: false })
    })
}

export class CdpClient {
  get connected() {
    return !this.closed && this.socket.readyState === WebSocket.OPEN
  }
  private next = 1
  private pending = new Map<
    number | string,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()
  private listeners = new Set<(event: { method: string; params: any }) => void>()
  private waiters = new Set<(error: Error) => void>()
  private closed = false
  private interrupted = false
  private bridgeEnabled = false
  private constructor(
    private socket: WebSocket,
    private timeout: number,
    readonly protocol: string,
    private domain: string,
  ) {
    socket.on('message', (bytes) => {
      let message: any
      try {
        message = JSON.parse(bytes.toString())
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid message')
      } catch {
        this.fail(new Error('Invalid CDP message'))
        socket.terminate()
        return
      }
      if (Number.isSafeInteger(message.id) || typeof message.id === 'string') {
        const entry = this.pending.get(message.id)
        if (!entry) return
        clearTimeout(entry.timer)
        this.pending.delete(message.id)
        if (message.error) entry.reject(new CdpTargetError(message.error))
        else entry.resolve(message.result || {})
      } else if (typeof message.method === 'string' && /^[A-Za-z]+\.[A-Za-z\d]+$/.test(message.method)) {
        if (this.protocol.startsWith('devtools') && message.method === 'App.CDPEvent') {
          message = { method: `${message.params?.domain}.${message.params?.event}`, params: message.params?.params }
          if (!/^[A-Za-z]+\.[A-Za-z\d]+$/.test(message.method)) return
        }
        for (const listener of this.listeners) {
          try {
            listener({ method: message.method, params: message.params || {} })
          } catch {
            /* observers cannot break transport */
          }
        }
      }
    })
    socket.on('close', () => this.fail(new Error('CDP connection closed')))
    socket.on('error', () => this.fail(new Error('CDP transport failed')))
  }
  private fail(error: Error) {
    this.closed = true
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
    for (const reject of this.waiters) reject(error)
  }
  static async connect(endpoint: string, target?: string, timeout = 10000, protocol = 'cdp', domain = 'default') {
    let url = localEndpoint(endpoint)
    if (protocol.startsWith('devtools') && (!['ws:', 'wss:'].includes(url.protocol) || target))
      throw new Error('DevTools automation requires a direct loopback WebSocket endpoint, without --target')
    if (['http:', 'https:'].includes(url.protocol)) {
      const targets = await getTargets(endpoint, timeout)
      const selected = target
        ? targets.find((item) => item.id === target)
        : targets.length === 1
        ? targets[0]
        : undefined
      if (!selected)
        throw new Error('Select exactly one debug target with --target; use cdp targets to inspect available targets')
      url = localEndpoint(selected.socket)
    } else if (target) throw new Error('--target is only used with HTTP endpoint discovery')
    const socket = new WebSocket(url, {
      followRedirects: false,
      handshakeTimeout: timeout,
      maxPayload: 8 * 1024 * 1024,
      perMessageDeflate: false,
    })
    const client = new CdpClient(socket, timeout, protocol, domain)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', () => {
        socket.terminate()
        reject(new Error('Cannot connect to the loopback CDP target'))
      })
      socket.once('close', () => reject(new Error('CDP connection closed during handshake')))
    })
    return client
  }
  async call(method: string, params: any = {}): Promise<any> {
    if (!/^[A-Za-z]+\.[A-Za-z\d]+$/.test(method) || method === 'Page.getFrameTree' || /\.crash$/.test(method))
      return Promise.reject(new Error('Invalid or explicitly unsafe CDP method'))
    if (this.protocol.startsWith('devtools')) {
      if (
        [
          'Tool.getInfo',
          'Tool.invokeGameMethod',
          'Tool.close',
          'App.exit',
          'App.getCurrentPage',
          'App.getPageStack',
          'App.callFunction',
          'App.callWxMethod',
          'App.enableLog',
          'App.CDPListProtocol',
        ].includes(method)
      )
        return this.rpc(method, params)
      if (method === 'Runtime.evaluate') {
        if (params.contextId)
          throw new Error(
            'DevTools automation evaluates in the app context; use CDP domains for context-specific operations',
          )
        if (this.protocol === 'devtools-game') {
          const result = await this.rpc('Tool.invokeGameMethod', {
            method: 'evaluate',
            data: { functionDeclaration: `function(){return (${params.expression})}`, args: [] },
          })
          if (result?.status !== 0) throw new CdpTargetError({ message: 'Game expression rejected' })
          return { result: { value: result.value } }
        }
        const result = await this.rpc('App.callFunction', {
          // Some foundation libraries reconstruct the declaration as a plain
          // Function and lose its async modifier. The host awaits returned
          // promises itself; keep await inside an explicit expression/IIFE.
          functionDeclaration: `function(){return (${params.expression})}`,
          args: [],
        })
        return { result: { value: result?.result } }
      }
      if (!this.bridgeEnabled) {
        await this.rpc('App.CDPEnable', { target: this.domain })
        this.bridgeEnabled = true
      }
      const [cdpDomain, cdpMethod] = method.split('.')
      return this.rpc('App.CDPCommand', { domain: cdpDomain, method: cdpMethod, params, target: this.domain })
    }
    return this.rpc(method, params)
  }
  private rpc(method: string, params: any): Promise<any> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error('CDP connection is not open'))
    if (this.pending.size >= 128) return Promise.reject(new Error('Too many pending CDP commands'))
    const id = this.protocol.startsWith('devtools') ? randomUUID() : this.next++,
      message = JSON.stringify({ id, method, params })
    if (Buffer.byteLength(message) > 2 * 1024 * 1024) return Promise.reject(new Error('CDP command exceeds 2 MiB'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('CDP command timed out'))
      }, this.timeout)
      this.pending.set(id, { resolve, reject, timer })
      this.socket.send(message, (error) => {
        if (error) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(new Error('CDP send failed'))
        }
      })
    })
  }
  onEvent(listener: (event: { method: string; params: any }) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  wait(ms: number): Promise<void> {
    if (this.closed || this.interrupted)
      return Promise.reject(new Error(this.interrupted ? 'CDP operation interrupted' : 'CDP connection closed'))
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer)
        this.waiters.delete(stop)
        error ? reject(error) : resolve()
      }
      const stop = (error: Error) => finish(error)
      const timer = setTimeout(() => finish(), ms)
      this.waiters.add(stop)
    })
  }
  interrupt() {
    this.interrupted = true
    const error = new Error('CDP operation interrupted')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
    for (const reject of this.waiters) reject(error)
  }
  close() {
    this.fail(new Error('CDP connection closed'))
    this.socket.terminate()
  }
}

export async function evaluate(client: CdpClient, expression: string, contextId?: number) {
  const response = await client.call('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    ...(contextId ? { contextId } : {}),
  })
  if (response.exceptionDetails) throw new Error('Target expression failed (exception details omitted)')
  return response.result?.value ?? null
}
