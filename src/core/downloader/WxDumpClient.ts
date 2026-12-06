import { spawn } from 'node:child_process'
import path from 'node:path'

export interface BackendOptions {
  wxDump?: string
  timeout: number
  onProgress?: (event: { phase: string; completed: number; total: number }) => void
}

// A short-lived CLI process, not a GUI, HTTP server or resident service.
export class WxDumpClient {
  constructor(private readonly options: BackendOptions) {}

  executableIdentity(): string {
    return this.options.wxDump || process.env.WXAPKG_DUMP_BIN || 'wx-dump'
  }

  private async call(args: string[], allowPartial = false): Promise<any> {
    let result = await this.execute(['--json', ...args])
    // The current CLI promotes iLink operations to top-level commands. Older
    // releases expose an ilink group; only retry an argument-parser failure.
    if (result.code === 2 && !result.stdout.trim()) {
      const alias = { 'account-status': 'status', 'remote-info': 'info' }[args[0]]
      const legacy = alias ? [alias, ...args.slice(1)] : args
      result = await this.execute(['--json', 'ilink', ...legacy])
    }
    if (result.code === 2 && !result.stdout.trim())
      throw new Error('wx-dump does not support this command; apply the bundled component patch and rebuild')
    let envelope: any
    try {
      envelope = JSON.parse(result.stdout)
    } catch {
      throw new Error('wx-dump returned invalid JSON; check its version')
    }
    if (envelope?.ok !== true || !envelope.data || (result.code !== 0 && !allowPartial)) {
      const code =
        typeof envelope?.error?.code === 'string'
          ? envelope.error.code.replace(/[^a-z0-9_-]/gi, '').slice(0, 48)
          : 'failed'
      throw new Error(`wx-dump ${code}; check account status or sign in again`)
    }
    return allowPartial ? { ...envelope.data, backendExitCode: result.code } : envelope.data
  }

  private execute(args: string[], override?: string): Promise<{ stdout: string; code: number }> {
    return new Promise((resolve, reject) => {
      const executable = override || this.options.wxDump || process.env.WXAPKG_DUMP_BIN || 'wx-dump'
      const nodeAdapter = /\.(?:cjs|mjs|js)$/i.test(executable)
      const child = spawn(
        nodeAdapter ? process.execPath : executable,
        nodeAdapter ? [path.resolve(executable), ...args] : args,
        {
          shell: false,
          // clap's boolean NO_COLOR parser rejects the conventional NO_COLOR=1.
          env: { ...process.env, NO_COLOR: 'true', WXAPKG_CLI_PROGRESS: this.options.onProgress ? '1' : '0' },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )
      let stdout = ''
      let tooLarge = false
      let timedOut = false
      let interrupted = false
      let forceTimer: ReturnType<typeof setTimeout> | undefined
      const stop = () => {
        child.kill()
        forceTimer ??= setTimeout(() => child.kill('SIGKILL'), 1000)
      }
      const interrupt = () => {
        interrupted = true
        stop()
      }
      const timer = setTimeout(() => {
        timedOut = true
        stop()
      }, this.options.timeout)
      process.once('SIGINT', interrupt)
      process.once('SIGTERM', interrupt)
      const cleanup = () => {
        clearTimeout(timer)
        clearTimeout(forceTimer)
        process.removeListener('SIGINT', interrupt)
        process.removeListener('SIGTERM', interrupt)
      }
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (tooLarge) return
        stdout += chunk
        if (Buffer.byteLength(stdout) > 16 * 1024 * 1024) {
          tooLarge = true
          stop()
        }
      })
      // Only recognize a bounded, versioned numeric progress protocol. Never
      // forward backend text, URLs, module strings or unrecognized JSON fields.
      let pending = ''
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        if (!this.options.onProgress) return
        pending += chunk
        const lines = pending.split('\n')
        pending = lines.pop()!.slice(-8192)
        for (const line of lines) {
          if (line.length > 4096 || !line.startsWith('WXAPKG_PROGRESS ')) continue
          try {
            const event = JSON.parse(line.slice(16))
            if (
              event.schemaVersion === 1 &&
              event.phase === 'packages' &&
              Number.isSafeInteger(event.completed) &&
              Number.isSafeInteger(event.total) &&
              event.total > 0 &&
              event.total <= 1000000 &&
              event.completed >= 0 &&
              event.completed <= event.total
            )
              this.options.onProgress({ phase: 'packages', completed: event.completed, total: event.total })
          } catch {
            /* Opaque or malformed logs are discarded. */
          }
        }
      })
      child.on('error', () => {
        cleanup()
        reject(new Error('Cannot run wx-dump. Install it in PATH or pass --wx-dump /absolute/path/to/wx-dump'))
      })
      child.on('close', (code, signal) => {
        cleanup()
        if (signal || tooLarge || timedOut || interrupted)
          reject(
            new Error(
              tooLarge
                ? 'wx-dump response is too large'
                : interrupted
                ? 'wx-dump was interrupted'
                : timedOut
                ? 'wx-dump timed out'
                : 'wx-dump process stopped unexpectedly',
            ),
          )
        else resolve({ stdout, code: code ?? 1 })
      })
    })
  }

  status() {
    return this.call(['account-status'])
  }
  loginQr() {
    return this.call(['login', 'get-qr'])
  }
  checkQr(session: string) {
    return this.call(['login', 'check-qr', '--session', session, '--wait', '1'])
  }
  info(id: string) {
    return this.call(['remote-info', id])
  }
  accounts(action: string, id?: string) {
    return this.call(['accounts', action, ...(id ? ['--openid', id] : []), ...(action === 'delete' ? ['--yes'] : [])])
  }
  catalogSearch(keyword: string, limit: number) {
    return this.call(['catalog-search', '--keyword', keyword, '--limit', String(limit)])
  }
  catalogDetail(appid: string) {
    return this.call(['catalog-detail', '--appid', appid])
  }
  wechatSearch(keyword: string, limit: number, hostAppid?: string) {
    return this.call([
      'wechat-search',
      '--keyword',
      keyword,
      '--limit',
      String(limit),
      ...(hostAppid ? ['--appid', hostAppid] : []),
    ])
  }
  async externalWechatSearch(executable: string, store: string, keyword: string, limit: number, hostAppid?: string) {
    const result = await this.execute(
      [
        '--store',
        store,
        '--keyword',
        keyword,
        '--limit',
        String(limit),
        '--json',
        ...(hostAppid ? ['--appid', hostAppid] : []),
      ],
      executable,
    )
    let value: any
    try {
      value = JSON.parse(result.stdout)
    } catch {
      throw new Error('wx-search returned invalid JSON')
    }
    if (result.code !== 0 || value?.ok !== true)
      throw new Error('wx-search failed; check component compatibility and authorization')
    return value.data || value
  }
  async capabilities() {
    const result = await this.execute(['--help'])
    if (result.code !== 0) throw new Error('Cannot inspect wx-dump capabilities')
    return {
      accountManagement: /^\s+accounts\s/m.test(result.stdout),
      catalogSearch: /^\s+catalog-search\s/m.test(result.stdout),
      catalogDetail: /^\s+catalog-detail\s/m.test(result.stdout),
      wechatSearch: /^\s+wechat-search\s/m.test(result.stdout),
      remoteInfo: /^\s+remote-info\s/m.test(result.stdout),
    }
  }
  download(options: {
    appid?: string
    username?: string
    out: string
    version: number
    versionType: number
    concurrency: number
    allPackages: boolean
    resume?: boolean
  }) {
    const target = options.username || options.appid
    if (!target) throw new Error('Download requires an AppID or original ID')
    const args = [
      'download',
      options.username ? '--username' : '--appid',
      target,
      '--out',
      options.out,
      '--version',
      String(options.version),
      '--version-type',
      String(options.versionType),
      '--concurrency',
      String(options.concurrency),
    ]
    if (options.allPackages) args.push('--all-packages')
    if (options.resume) args.push('--resume')
    return this.call(args, true)
  }
}
