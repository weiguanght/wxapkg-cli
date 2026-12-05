import { randomUUID } from 'node:crypto'
import { CdpClient, evaluate, getTargets, localEndpoint } from '@core/runtime/CdpClient'
import { discoverRuntime } from '@core/runtime/Discovery'
import { runDevtoolsCli, requireFreePort, devtoolsProject } from '@core/runtime/DevTools'
import { captureNetwork, interceptNetwork, replayNetwork } from '@core/runtime/Network'
import { installObserver, collectObserver, removeObserver, wxCall } from '@core/runtime/Hooks'
import { manageScripts, scripts } from '@core/runtime/ScriptStore'
import { staticRoutes, routePath } from '@core/runtime/Routes'
import { readPrivateJson, writeExclusiveFile } from '@utils/privateStore'
import { redact } from '@utils/redact'

const requireYes = (options: any) => {
  if (!options.yes) throw new Error('This operation executes code or changes a runtime; explicit --yes is required')
}
const parameters = (file?: string) => {
  if (!file) throw new Error('An explicit JSON parameters file is required')
  const data = readPrivateJson(file, undefined, 1024 * 1024)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('JSON parameters must be an object')
  return data
}
const matches = (name: string, filter: string[]) =>
  !filter.length || filter.some((v) => (v.endsWith('.*') ? name.startsWith(v.slice(0, -1)) : name === v))

export async function runRuntime(command: string, args: string[], options: any) {
  const action = args[0],
    op = { ...options, seconds: Math.min(options.seconds, command === 'runtime' ? 3600 : 300) }
  let result: any,
    sourceWritten = false,
    client: CdpClient | undefined,
    launched: string | undefined
  let interrupted = false
  const interrupt = () => {
    interrupted = true
    client?.interrupt()
  }
  try {
    if (command === 'runtime' && action === 'discover') result = await discoverRuntime(options.probe)
    else if (command === 'userscript' && action !== 'run') {
      result = { scripts: manageScripts(action, args[1], options.file, options.yes) }
      if (action === 'get' && options.output) {
        const found = scripts().find((item) => item.id === args[1])
        writeExclusiveFile(options.output, found.source)
        sourceWritten = true
        result.output = options.output
      }
    } else if (command === 'route' && action === 'list' && args[1]) result = staticRoutes(args[1])
    else if (command === 'cdp' && action === 'targets') {
      if (!options.endpoint) throw new Error('--endpoint is required')
      result = {
        targets: (await getTargets(options.endpoint, options.timeout * 1000)).map(({ socket, ...target }) => target),
      }
    } else {
      if (command === 'runtime' && ['launch', 'close'].includes(action)) {
        requireYes(options)
        const project = devtoolsProject(options.project)
        if (action === 'close') {
          await runDevtoolsCli(options.devtools, ['close', '--project', project], options.timeout * 1000)
          result = { closed: true, project }
        } else {
          await requireFreePort(options.port)
          // Even a failed official auto command can have opened the selected project.
          launched = project
          await runDevtoolsCli(
            options.devtools,
            [
              'auto',
              '--project',
              project,
              '--auto-port',
              String(options.port),
              ...(options.trustProject ? ['--trust-project'] : []),
            ],
            options.timeout * 1000,
          )
          op.endpoint = `ws://127.0.0.1:${options.port}`
          op.protocol = 'devtools'
          op.target = undefined
        }
      }
      if (!result) {
        if (!op.endpoint)
          throw new Error(
            'Select an existing authorized target with --endpoint; no client debug flags are changed automatically',
          )
        localEndpoint(op.endpoint)
        // Validate actions before connecting to or mutating any runtime.
        if (
          (command === 'cdp' && ['eval', 'send', 'breakpoint'].includes(action)) ||
          command === 'capture' ||
          command === 'userscript' ||
          (command === 'route' && action !== 'list') ||
          (command === 'network' && action !== 'capture')
        )
          requireYes(op)
        if (command === 'cdp' && action === 'eval' && !op.expression) throw new Error('--expression is required')
        process.once('SIGINT', interrupt)
        process.once('SIGTERM', interrupt)
        const deadline = Date.now() + op.timeout * 1000
        while (!client) {
          if (interrupted) throw new Error('Runtime connection interrupted')
          try {
            client = await CdpClient.connect(op.endpoint, op.target, op.timeout * 1000, op.protocol, op.devtoolsTarget)
          } catch (error) {
            if (!launched || Date.now() >= deadline) throw error
            await new Promise((resolve) => setTimeout(resolve, 500))
          }
        }
        if (command === 'runtime') {
          if (op.protocol === 'devtools') {
            const info = await client.call('Tool.getInfo')
            let ready = false,
              failure = 'unavailable'
            do {
              try {
                ready = (await evaluate(client, '({available:true})'))?.available === true
                break
              } catch (error) {
                failure = error.category || 'unavailable'
                if (!launched || interrupted || Date.now() >= deadline || failure === 'unsupported') break
                await new Promise((resolve) => setTimeout(resolve, 500))
              }
            } while (Date.now() < deadline)
            result = {
              ok: ready,
              ready,
              automationConnected: true,
              protocol: op.protocol,
              info: { SDKVersion: info.SDKVersion },
              ...(!ready
                ? { reason: failure, hint: 'Check the selected project compilation and simulator in official DevTools' }
                : {}),
            }
          } else {
            result = {
              ready: true,
              protocol: 'cdp',
              value: await evaluate(client, '({engine:"cdp",available:true})', op.context),
            }
          }
          if (action === 'launch') {
            if (result.ready) await client.wait(op.seconds * 1000)
            result.project = launched
            result.foregroundLifetimeSeconds = op.seconds
          }
        } else if (command === 'network') {
          result =
            action === 'capture'
              ? await captureNetwork(client, op)
              : action === 'intercept'
              ? await interceptNetwork(client, op)
              : { replay: await replayNetwork(client, parameters(op.requestFile), op.context) }
        } else if (command === 'cdp') {
          if (action === 'eval') result = { value: redact(await evaluate(client, op.expression, op.context)) }
          else if (action === 'send')
            result = { value: redact(await client.call(op.method, op.paramsFile ? parameters(op.paramsFile) : {})) }
          else if (action === 'protocols')
            result = {
              protocols: redact(
                await client.call(op.protocol === 'devtools' ? 'App.CDPListProtocol' : 'Schema.getDomains'),
              ),
            }
          else if (action === 'source') {
            if (!op.scriptId || !op.output) throw new Error('Script source requires --script-id and --output')
            await client.call('Debugger.enable')
            const response = await client.call('Debugger.getScriptSource', { scriptId: op.scriptId })
            if (typeof response.scriptSource !== 'string' || Buffer.byteLength(response.scriptSource) > 4 * 1024 * 1024)
              throw new Error('Script source missing or exceeds 4 MiB')
            writeExclusiveFile(op.output, response.scriptSource)
            sourceWritten = true
            result = { output: op.output, bytes: Buffer.byteLength(response.scriptSource) }
          } else if (action === 'breakpoint') {
            if (!op.url) throw new Error('Breakpoint requires --url')
            await client.call('Debugger.enable')
            const point = await client.call('Debugger.setBreakpointByUrl', { url: op.url, lineNumber: op.line })
            try {
              await client.wait(op.seconds * 1000)
              result = { breakpointId: point.breakpointId, temporary: true }
            } finally {
              if (point.breakpointId)
                await client.call('Debugger.removeBreakpoint', { breakpointId: point.breakpointId })
            }
          } else {
            const filter: string[] =
              action === 'console'
                ? ['Runtime.consoleAPICalled', 'App.logAdded']
                : action === 'scripts'
                ? ['Debugger.scriptParsed']
                : op.filter || []
            if (filter.length > 32 || filter.some((v) => !/^\w+\.(?:\w+|\*)$/.test(v)))
              throw new Error('Invalid event filter')
            const events: any[] = []
            let droppedCount = 0
            const off = client.onEvent((event) => {
              if (!matches(event.method, filter)) return
              if (events.length >= op.limit) {
                events.shift()
                droppedCount++
              }
              events.push(redact(event))
            })
            try {
              await client.call('Runtime.enable')
              if (action === 'scripts') await client.call('Debugger.enable')
              await client.wait(op.seconds * 1000)
            } finally {
              off()
            }
            result = {
              events,
              eventCount: events.length,
              droppedCount,
              partial: droppedCount > 0,
              historyRecovered: false,
            }
          }
        } else if (command === 'userscript') {
          const script = scripts().find((item) => item.id === args[1])
          if (!script || !script.enabled) throw new Error('Unknown or disabled userscript')
          result = {
            id: script.id,
            sha256: script.sha256,
            value: redact(await evaluate(client, `(async()=>{${script.source}\n})()`, op.context)),
            executed: true,
          }
        } else if (command === 'capture' && action === 'replay') {
          const data = parameters(op.paramsFile)
          if (JSON.stringify(data).includes('[REDACTED]'))
            throw new Error('Provide fresh explicit parameters; redacted captures are not replayable')
          result = { method: op.method, value: redact(await evaluate(client, wxCall(op.method, data), op.context)) }
        } else if (command === 'route' && action === 'list') {
          result =
            op.protocol === 'devtools'
              ? { source: 'runtime', pages: redact(await client.call('App.getPageStack')) }
              : {
                  source: 'runtime',
                  pages: await evaluate(
                    client,
                    '(()=>{if(typeof getCurrentPages!=="function")throw Error("Page stack unavailable");return getCurrentPages().map(p=>({route:p.route}))})()',
                    op.context,
                  ),
                }
        } else if (command === 'route' && action === 'navigate') {
          const data = op.method === 'navigateBack' ? { delta: 1 } : { url: '/' + routePath(op.url || '') }
          result = { method: op.method, value: redact(await evaluate(client, wxCall(op.method, data), op.context)) }
        } else {
          const kind = command === 'route' ? 'guard' : action,
            nonce = randomUUID()
          const allow = kind === 'guard' ? (op.allow || []).map(routePath) : []
          if (kind === 'guard' && !allow.length) throw new Error('A route guard requires --allow page prefixes')
          await evaluate(client, installObserver(kind, nonce, allow), op.context)
          let cleanupConfirmed = false
          try {
            await client.wait(op.seconds * 1000)
            result = redact(await evaluate(client, collectObserver(nonce), op.context))
          } finally {
            try {
              cleanupConfirmed = (await evaluate(client, removeObserver(nonce), op.context)) === true
            } catch {}
          }
          result = {
            ...result,
            ok: cleanupConfirmed,
            cleanupConfirmed,
            command,
            kind,
            partial: result.droppedCount > 0,
          }
        }
      }
    }
  } finally {
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', interrupt)
    client?.close()
    if (launched) await runDevtoolsCli(options.devtools, ['close', '--project', launched], options.timeout * 1000)
  }
  const report = { schemaVersion: 1, ok: true, command, action, ...redact(result) }
  if (Buffer.byteLength(JSON.stringify(report)) > 16 * 1024 * 1024)
    throw new Error('Runtime report exceeds 16 MiB; reduce the observation limit')
  if (options.output && !sourceWritten) writeExclusiveFile(options.output, JSON.stringify(report, null, 2) + '\n')
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  if (!report.ok) process.exitCode = 1
  return report
}
