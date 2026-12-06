import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { getTargets } from './CdpClient'

export async function discoverRuntime(probe = false, includeDevtools = false) {
  const processes: Array<{ pid: number; executable: string; host: string; loopbackPorts: number[] }> = []
  if (process.platform === 'darwin') {
    // comm deliberately excludes argv: process arguments can contain tickets and private paths.
    const result = spawnSync('/bin/ps', ['-axo', 'pid=,comm='], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    })
    for (const line of result.stdout?.split('\n') || []) {
      const match = line.match(/^\s*(\d+)\s+(.+)$/),
        name = match?.[2].split('/').pop()
      const wechat = ['WeChat', 'WeChatAppEx', 'WeApp', 'WeChatAppEx Helper', 'WeChatAppEx Helper (Renderer)'].includes(
        name,
      )
      const devtools =
        includeDevtools && /\/wechatwebdevtools(?:beta|nightly)?\.app\/Contents\//i.test(match?.[2] || '')
      if (match && (wechat || devtools))
        processes.push({
          pid: Number(match[1]),
          executable: name,
          host: devtools ? 'official-devtools' : 'wechat-client',
          loopbackPorts: [],
        })
    }
    const sockets = spawnSync('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    })
    let pid = 0
    for (const line of sockets.stdout?.split('\n') || []) {
      if (line.startsWith('p')) pid = Number(line.slice(1))
      const match = line.match(/^n(?:127\.0\.0\.1|\[::1\]):(\d+)$/),
        target = processes.find((item) => item.pid === pid)
      if (match && target && !target.loopbackPorts.includes(Number(match[1])))
        target.loopbackPorts.push(Number(match[1]))
    }
  }
  const endpoints: Array<{ pid: number; port: number; cdpReady: boolean; targetCount?: number }> = []
  for (const item of processes)
    for (const port of item.loopbackPorts.slice(0, 10)) {
      if (endpoints.length >= 20) break
      if (!probe) endpoints.push({ pid: item.pid, port, cdpReady: false })
      else {
        try {
          const targets = await getTargets(`http://127.0.0.1:${port}`, 1000)
          endpoints.push({ pid: item.pid, port, cdpReady: true, targetCount: targets.length })
        } catch {
          endpoints.push({ pid: item.pid, port, cdpReady: false })
        }
      }
    }
  return {
    platform: process.platform,
    installed: process.platform === 'darwin' && fs.existsSync('/Applications/WeChat.app'),
    processes,
    endpoints,
    probed: probe,
    standaloneHostImplemented: false,
    note: 'Read-only discovery. Listening ports are not CDP evidence unless probed successfully. Include official DevTools explicitly with --include-devtools. No client flags, binary patches, keys or chat data are read or changed.',
  }
}
