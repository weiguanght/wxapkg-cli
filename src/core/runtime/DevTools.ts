import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { readPrivateJson } from '@utils/privateStore'

export const DEFAULT_DEVTOOLS = '/Applications/wechatwebdevtools.app/Contents/MacOS/cli'
export function devtoolsProject(input: string) {
  const project = fs.realpathSync(input)
  if (!fs.statSync(project).isDirectory()) throw new Error('DevTools project must be a directory')
  const config = readPrivateJson(path.join(project, 'project.config.json'), undefined, 1024 * 1024)
  if (!config || !['miniprogram', 'game'].includes(config.compileType) || typeof config.appid !== 'string')
    throw new Error(
      'A supported project.config.json is required; no project configuration is generated or modified automatically',
    )
  return project
}
export function runDevtoolsCli(executable: string, args: string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const adapter = /\.[cm]?js$/i.test(executable)
    const child = spawn(adapter ? process.execPath : executable, adapter ? [path.resolve(executable), ...args] : args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DEBUG: '', NODE_OPTIONS: '' },
    })
    let stopped = false,
      force: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      stopped = true
      child.kill()
      force ??= setTimeout(() => child.kill('SIGKILL'), 1000)
    }
    const timer = setTimeout(stop, timeout)
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(force)
      process.removeListener('SIGINT', stop)
      process.removeListener('SIGTERM', stop)
    }
    // Official CLI text may contain tickets, account data or paths; never forward it.
    child.stdout.resume()
    child.stderr.resume()
    child.on('error', () => {
      cleanup()
      reject(new Error('Cannot execute the configured DevTools CLI'))
    })
    child.on('close', (code) => {
      cleanup()
      code === 0 && !stopped
        ? resolve()
        : reject(
            new Error(
              stopped
                ? 'DevTools CLI interrupted or timed out'
                : 'DevTools CLI failed; check its service-port authorization and selected project',
            ),
          )
    })
  })
}
export async function requireFreePort(port: number) {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.setTimeout(500)
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error('Requested automation port is already in use; select another port'))
    })
    socket.once('error', (error: NodeJS.ErrnoException) =>
      error.code === 'ECONNREFUSED' ? resolve() : reject(new Error('Cannot confirm automation port availability')),
    )
    socket.once('timeout', () => {
      socket.destroy()
      reject(new Error('Cannot confirm automation port availability'))
    })
  })
}

export async function waitForFreePort(port: number, timeout: number) {
  const deadline = Date.now() + timeout
  do {
    try {
      await requireFreePort(port)
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  } while (Date.now() < deadline)
  throw new Error('DevTools cleanup unconfirmed: automation port is still in use; close only the selected project')
}
