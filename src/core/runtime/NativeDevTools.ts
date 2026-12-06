import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { CdpClient, getBrowserSocket } from './CdpClient'
import { devtoolsProject, requireFreePort, waitForFreePort } from './DevTools'
import { selectTarget } from './TargetSession'
import { readPrivateJson } from '@utils/privateStore'
import { APP_ID } from '@utils/publicData'

export const DEFAULT_NATIVE_DEVTOOLS = '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron'
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Own only the process we spawn, never a PID discovered from another IDE.
export async function launchNativeDevtools(options: any) {
  if (!options.yes) throw new Error('Native IDE launch requires --yes')
  const project = devtoolsProject(options.project),
    config = readPrivateJson(path.join(project, 'project.config.json'))
  if (!APP_ID.test(config.appid)) throw new Error('Native target identity requires the project real AppID')
  if (config.compileType !== 'game' && !options.targetUrl)
    throw new Error('Non-game native projects require an exact --target-url; no IDE window is guessed as the app')
  await requireFreePort(options.port)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wxapkg-native-')),
    profile = path.join(root, 'profile'),
    endpoint = `http://127.0.0.1:${options.port}`
  fs.chmodSync(root, 0o700)
  fs.mkdirSync(profile, { mode: 0o700 })
  const executable = options.nativeDevtools || DEFAULT_NATIVE_DEVTOOLS,
    args = [
      `--user-data-dir=${profile}`,
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${options.port}`,
      '--enable-automation',
      '--project',
      project,
    ],
    adapter = /\.[cm]?js$/i.test(executable),
    child = spawn(adapter ? process.execPath : executable, adapter ? [path.resolve(executable), ...args] : args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_OPTIONS: '', DEBUG: '', ELECTRON_RUN_AS_NODE: '' },
    })
  child.stdout.resume()
  child.stderr.resume() // Never forward IDE logs or login tickets.
  let exited = false,
    failed = false,
    interrupted = false,
    verified = false,
    browser: CdpClient | undefined,
    target: any,
    ready = false,
    targetChanges = 0,
    gaps = 0,
    exitedEarly = false,
    cleanupConfirmed = false
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      exited = true
      resolve()
    })
    child.once('error', () => {
      failed = true
    })
  })
  const stop = () => {
    interrupted = true
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const event = (state: string, extra = {}) =>
    process.stderr.write(
      JSON.stringify({ schemaVersion: 1, event: 'runtime-session', state, endpoint, ...extra }) + '\n',
    )
  try {
    event('awaiting-login-and-local-project', {
      hint: 'Login in this isolated IDE and open the existing local project, not create/upload an app',
    })
    const startup = Date.now() + (options.startupTimeout || 120) * 1000
    while (Date.now() < startup && !interrupted && !exited && !failed) {
      if (!browser) {
        try {
          browser = await CdpClient.connect(await getBrowserSocket(endpoint, 1000), undefined, 2000)
          const command = await browser.call('Browser.getBrowserCommandLine')
          if (!command.arguments?.includes(`--user-data-dir=${profile}`)) throw new Error('Not this isolated profile')
          verified = true
        } catch {
          browser?.close()
          browser = undefined
        }
      }
      if (verified) {
        try {
          target = await selectTarget(endpoint, { url: options.targetUrl, appid: config.appid }, 1000)
        } catch {}
        if (target) {
          ready = true
          break
        }
      }
      await pause(250)
    }
    if (!ready)
      throw new Error(
        interrupted
          ? 'Native session interrupted'
          : 'Native app not ready; login and open the existing authorized local project',
      )
    event('ready', { targetId: target.id, appid: config.appid, identityVerified: true })
    const deadline = Date.now() + options.seconds * 1000
    while (Date.now() < deadline && !interrupted && !exited) {
      let next: any
      try {
        next = await selectTarget(endpoint, { url: options.targetUrl, appid: config.appid }, 1000)
      } catch {}
      if (!next) {
        if (ready) event('target-lost')
        ready = false
        gaps++
      } else {
        if (!ready || next.id !== target.id) {
          targetChanges++
          event('reconnected', { targetId: next.id, identityVerified: true })
        }
        target = next
        ready = true
      }
      await pause(500)
    }
    exitedEarly = exited
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    if (verified && browser?.connected) {
      try {
        await browser.call('Browser.close')
      } catch {}
    }
    browser?.close()
    await Promise.race([closed, pause(500)])
    if (!exited) child.kill('SIGTERM')
    await Promise.race([closed, pause(3000)])
    // SIGKILL only this ChildProcess after a graceful shutdown failed.
    if (!exited) child.kill('SIGKILL')
    await Promise.race([closed, pause(3000)])
    try {
      if (!exited) throw new Error('Owned IDE did not exit')
      await waitForFreePort(options.port, 3000)
      cleanupConfirmed = true
    } catch {}
    if (cleanupConfirmed) fs.rmSync(root, { recursive: true, force: true })
    if (!cleanupConfirmed) throw new Error('Native IDE cleanup unconfirmed; its private temporary profile was retained')
    event('closed', { cleanupConfirmed, profileRemoved: true })
  }
  return {
    ok: ready && !interrupted && !failed && !exitedEarly,
    ready,
    endpoint,
    targetId: target?.id,
    protocol: 'cdp',
    appid: config.appid,
    identityVerified: verified,
    targetChanges,
    partial: gaps > 0,
    foregroundLifetimeSeconds: options.seconds,
    cleanupConfirmed,
    nativePortReleased: true,
    profileRemoved: true,
    existingProfileReused: false,
    interrupted,
  }
}
