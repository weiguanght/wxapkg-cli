import { randomUUID } from 'node:crypto'
import { CdpClient, evaluate, getTargets, localEndpoint } from '@core/runtime/CdpClient'
import { discoverRuntime } from '@core/runtime/Discovery'
import { runDevtoolsCli, requireFreePort, waitForFreePort, devtoolsProject } from '@core/runtime/DevTools'
import { captureNetwork, interceptNetwork, replayNetwork } from '@core/runtime/Network'
import { captureConsole } from '@core/runtime/Console'
import { captureEvents } from '@core/runtime/Events'
import { launchNativeDevtools } from '@core/runtime/NativeDevTools'
import { reconnectObservation, selectTarget } from '@core/runtime/TargetSession'
import { installScript, unloadScript, watchScript } from '@core/runtime/UserScriptRuntime'
import { captureRouteMap } from '@core/runtime/RouteMap'
import { safeText, safeUrl } from '@utils/publicData'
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
    if (command === 'runtime' && action === 'discover')
      result = await discoverRuntime(options.probe, options.includeDevtools)
    else if (command === 'runtime' && action === 'launch' && options.devtoolsLauncher === 'native')
      result = await launchNativeDevtools(op)
    else if (options.reconnect) {
      if (
        !(
          (command === 'cdp' && ['console', 'events', 'scripts'].includes(action)) ||
          (command === 'network' && action === 'capture')
        )
      )
        throw new Error(
          'Reconnect is supported only for read-only console/events/scripts/network capture; mutations are never replayed',
        )
      process.once('SIGINT', interrupt)
      process.once('SIGTERM', interrupt)
      const observe =
        command === 'network'
          ? captureNetwork
          : action === 'console'
          ? captureConsole
          : (c: CdpClient, o: any) => captureEvents(c, o, action)
      result = await reconnectObservation(
        op,
        observe,
        (c) => {
          client = c
        },
        () => interrupted,
      )
    } else if (command === 'userscript' && !['run', 'install', 'unload', 'watch'].includes(action)) {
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
          if (!options.endpoint || !options.protocol.startsWith('devtools'))
            throw new Error(
              'Verified close requires the selected project --endpoint and --protocol devtools or devtools-game',
            )
          const endpoint = localEndpoint(options.endpoint)
          if (!endpoint.port) throw new Error('Verified close requires an explicit automation port')
          client = await CdpClient.connect(
            options.endpoint,
            options.target,
            op.timeout * 1000,
            op.protocol,
            op.devtoolsTarget,
          )
          await client.call('Tool.close')
          client.close()
          await waitForFreePort(Number(endpoint.port), op.timeout * 1000)
          result = { closed: true, project, cleanupConfirmed: true, automationPortReleased: true }
        } else {
          await requireFreePort(options.port)
          // Even a failed official auto command can have opened the selected project.
          launched = project
          await runDevtoolsCli(
            options.devtools,
            [
              ...(options.devtoolsLauncher === 'agent' ? ['agent', 'start'] : ['auto']),
              '--project',
              project,
              '--auto-port',
              String(options.port),
              ...(options.trustProject ? ['--trust-project'] : []),
            ],
            options.timeout * 1000,
          )
          op.endpoint = `ws://127.0.0.1:${options.port}`
          op.protocol =
            readPrivateJson(project + '/project.config.json').compileType === 'game' ? 'devtools-game' : 'devtools'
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
        if (op.targetUrl || op.appId) {
          const selected = await selectTarget(
            op.endpoint,
            { id: op.target, url: op.targetUrl, appid: op.appId },
            op.timeout * 1000,
          )
          if (!selected) throw new Error('Exact target URL/app identity did not match one target')
          op.target = selected.id
        }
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
          if (op.protocol.startsWith('devtools')) {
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
          else if (action === 'console') result = await captureConsole(client, op)
          else if (action === 'contexts') {
            const contexts = new Map<number, any>()
            let droppedCount = 0
            const off = client.onEvent(({ method, params }) => {
              const c = params.context
              if (method === 'Runtime.executionContextCreated' && Number.isSafeInteger(c?.id)) {
                if (contexts.size >= op.limit && !contexts.has(c.id)) droppedCount++
                else
                  contexts.set(c.id, {
                    id: c.id,
                    name: safeText(c.name, 200),
                    origin: safeUrl(c.origin),
                    isDefault: c.auxData?.isDefault === true,
                  })
              } else if (method === 'Runtime.executionContextDestroyed') contexts.delete(params.executionContextId)
              else if (method === 'Runtime.executionContextsCleared') contexts.clear()
            })
            let cleanupConfirmed = false
            try {
              await client.call('Runtime.enable')
              await client.wait(Math.min(op.seconds, 1) * 1000)
              result = {
                contexts: [...contexts.values()],
                source: 'live-target',
                historyRecovered: false,
                droppedCount,
                partial: droppedCount > 0,
              }
            } finally {
              off()
              try {
                await client.call('Runtime.disable')
                cleanupConfirmed = true
              } catch {}
            }
            result.ok = result.cleanupConfirmed = cleanupConfirmed
          } else if (action === 'protocols')
            result = {
              protocols: redact(
                await client.call(op.protocol.startsWith('devtools') ? 'App.CDPListProtocol' : 'Schema.getDomains'),
              ),
            }
          else if (action === 'source') {
            if (!op.scriptId || !op.output) throw new Error('Script source requires --script-id and --output')
            let enabled = false,
              cleanupConfirmed = false
            try {
              await client.call('Debugger.enable')
              enabled = true
              const response = await client.call('Debugger.getScriptSource', { scriptId: op.scriptId })
              if (
                typeof response.scriptSource !== 'string' ||
                Buffer.byteLength(response.scriptSource) > 4 * 1024 * 1024
              )
                throw new Error('Script source missing or exceeds 4 MiB')
              writeExclusiveFile(op.output, response.scriptSource)
              sourceWritten = true
              result = { output: op.output, bytes: Buffer.byteLength(response.scriptSource) }
            } finally {
              if (enabled) {
                try {
                  await client.call('Debugger.disable')
                  cleanupConfirmed = true
                } catch {}
              }
            }
            result.ok = result.cleanupConfirmed = cleanupConfirmed
          } else if (action === 'breakpoint') {
            if (!op.url) throw new Error('Breakpoint requires --url')
            if (op.condition && Buffer.byteLength(op.condition) > 4096)
              throw new Error('Breakpoint condition exceeds 4 KiB')
            let point: any,
              enabled = false,
              cleanupConfirmed = true
            try {
              await client.call('Debugger.enable')
              enabled = true
              point = await client.call('Debugger.setBreakpointByUrl', {
                url: op.url,
                lineNumber: op.line,
                ...(op.condition !== undefined ? { condition: op.condition } : {}),
              })
              await client.wait(op.seconds * 1000)
              result = {
                breakpointId: point.breakpointId,
                temporary: true,
                conditionSupplied: op.condition !== undefined,
                resolvedLocationCount: Array.isArray(point.locations) ? point.locations.length : 0,
              }
            } finally {
              if (point?.breakpointId) {
                try {
                  await client.call('Debugger.removeBreakpoint', { breakpointId: point.breakpointId })
                } catch {
                  cleanupConfirmed = false
                }
              } else cleanupConfirmed = false
              if (enabled) {
                try {
                  await client.call('Debugger.disable')
                } catch {
                  cleanupConfirmed = false
                }
              }
            }
            result.ok = result.cleanupConfirmed = cleanupConfirmed
          } else {
            result = await captureEvents(client, op, action)
          }
        } else if (command === 'userscript') {
          if (!/^[a-z\d][a-z\d_-]{0,63}$/i.test(args[1] || '')) throw new Error('Valid script ID required')
          const script = scripts().find((item) => item.id === args[1])
          if (action === 'unload')
            result = { id: args[1], ...(await evaluate(client, unloadScript(args[1]), op.context)) }
          else if (action === 'watch') result = await watchScript(client, args[1], op)
          else {
            if (!script || !script.enabled) throw new Error('Unknown or disabled userscript')
            if (action === 'install') {
              const next = installScript(script.id, script.source)
              try {
                result = await evaluate(client, next.expression, op.context)
              } catch {
                let cleanup = false
                try {
                  cleanup =
                    (await evaluate(client, unloadScript(script.id, next.nonce), op.context))?.cleanupConfirmed === true
                } catch {}
                throw new Error(
                  cleanup
                    ? 'Script installation failed; managed rollback confirmed'
                    : 'Script installation failed; cleanup unconfirmed',
                )
              }
            } else
              result = {
                id: script.id,
                sha256: script.sha256,
                value: redact(await evaluate(client, `(async()=>{${script.source}\n})()`, op.context)),
                executed: true,
              }
          }
          if (action === 'unload') result.ok = result.cleanupConfirmed
        } else if (command === 'capture' && action === 'replay') {
          const data = parameters(op.paramsFile)
          if (JSON.stringify(data).includes('[REDACTED]'))
            throw new Error('Provide fresh explicit parameters; redacted captures are not replayable')
          result = { method: op.method, value: redact(await evaluate(client, wxCall(op.method, data), op.context)) }
        } else if (command === 'route' && action === 'map') result = await captureRouteMap(client, op)
        else if (command === 'route' && action === 'list') {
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
    try {
      if (launched) {
        // A CLI exit code alone is not cleanup evidence in current official
        // DevTools. Prefer the project connection's acknowledged Tool.close.
        if (client && !interrupted) await client.call('Tool.close')
        else {
          // SIGINT cancels pending calls on the old connection. Reconnect only
          // to the port this launch selected, never to a discovered project.
          let cleanupClient: CdpClient | undefined
          try {
            cleanupClient = await CdpClient.connect(op.endpoint, undefined, Math.min(op.timeout, 5) * 1000, op.protocol)
            await cleanupClient.call('Tool.close')
          } catch {
            await runDevtoolsCli(options.devtools, ['close', '--project', launched], options.timeout * 1000)
          } finally {
            cleanupClient?.close()
          }
        }
        await waitForFreePort(options.port, options.timeout * 1000)
        if (result) result.cleanupConfirmed = result.automationPortReleased = true
      }
    } finally {
      client?.close()
    }
  }
  const report = { schemaVersion: 1, ok: true, command, action, ...redact(result) }
  if (Buffer.byteLength(JSON.stringify(report)) > 16 * 1024 * 1024)
    throw new Error('Runtime report exceeds 16 MiB; reduce the observation limit')
  if (options.output && !sourceWritten) writeExclusiveFile(options.output, JSON.stringify(report, null, 2) + '\n')
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  if (!report.ok) process.exitCode = 1
  return report
}
