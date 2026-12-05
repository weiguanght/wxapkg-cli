import { spawn } from 'node:child_process'
import path from 'node:path'

export interface BackendOptions {
  wxDump?: string
  timeout: number
}

// A short-lived CLI process, not a GUI, HTTP server or resident service.
export class WxDumpClient {
  constructor(private readonly options: BackendOptions) {}

  private async call(args: string[], allowPartial = false): Promise<any> {
    let result = await this.execute(['--json', ...args])
    // The current CLI promotes iLink operations to top-level commands. Older
    // releases expose an ilink group; only retry an argument-parser failure.
    if (result.code === 2 && !result.stdout.trim()) {
      const legacy = args[0] === 'account-status' ? ['status', ...args.slice(1)] : args
      result = await this.execute(['--json', 'ilink', ...legacy])
    }
    let envelope: any
    try {
      envelope = JSON.parse(result.stdout)
    } catch {
      throw new Error('wx-dump returned invalid JSON; check its version')
    }
    if (envelope?.ok !== true || !envelope.data || (result.code !== 0 && !allowPartial)) {
      const code =
        typeof envelope?.error?.code === 'string' ? envelope.error.code.replace(/[^a-z0-9_-]/gi, '') : 'failed'
      throw new Error(`wx-dump ${code}; check account status or sign in again`)
    }
    return allowPartial ? { ...envelope.data, backendExitCode: result.code } : envelope.data
  }

  private execute(args: string[]): Promise<{ stdout: string; code: number }> {
    return new Promise((resolve, reject) => {
      const executable = this.options.wxDump || process.env.WXAPKG_DUMP_BIN || 'wx-dump'
      const nodeAdapter = /\.(?:cjs|mjs|js)$/i.test(executable)
      const child = spawn(
        nodeAdapter ? process.execPath : executable,
        nodeAdapter ? [path.resolve(executable), ...args] : args,
        {
          shell: false,
          // clap's boolean NO_COLOR parser rejects the conventional NO_COLOR=1.
          env: { ...process.env, NO_COLOR: 'true' },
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
      // Drain but never forward opaque backend logs: they may contain credentials.
      child.stderr.on('data', () => {})
      child.on('error', () => {
        cleanup()
        reject(new Error('Cannot run wx-dump. Install it in PATH or pass --wx-dump /absolute/path/to/wx-dump'))
      })
      child.on('close', (code, signal) => {
        cleanup()
        if (signal || tooLarge || timedOut || interrupted)
          reject(new Error(tooLarge ? 'wx-dump response is too large' : 'wx-dump timed out or was interrupted'))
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
  download(options: {
    appid: string
    out: string
    version: number
    versionType: number
    concurrency: number
    allPackages: boolean
  }) {
    const args = [
      'download',
      '--appid',
      options.appid,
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
    return this.call(args, true)
  }
}
