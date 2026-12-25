import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import type { CliCommandResolver, CliProviderId } from './cli-types.js'
import { TrustedCliCommandResolver } from './cli-command-resolver.js'

export interface CliLoginTerminalLauncher {
  launch(providerId: CliProviderId, executablePath: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<boolean>
}

function quotePosixArgument(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

function appleScriptString(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')
}

const CODEX_ENVIRONMENT_KEYS = new Set([
  'CODEX_HOME', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
])
const INTERACTIVE_SESSION_KEYS = new Set(['TERM', 'DISPLAY', 'XAUTHORITY'])
const CODEX_LOGIN_ARGS = ['-c', 'cli_auth_credentials_store=file', 'login', '--device-auth'] as const
const CLAUDE_LOGIN_ARGS = ['auth', 'login'] as const
const AGY_LOGIN_ARGS = ['login', '--no-browser'] as const

function nativeAbsolutePath(value: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(value)
  return path.posix.isAbsolute(value)
}

function sameNativePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  return pathApi.resolve(left).toLowerCase() === pathApi.resolve(right).toLowerCase()
}

function containedNativePath(root: string, candidate: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const relative = pathApi.relative(root, candidate).toLowerCase()
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative))
}

function isValidInteractiveValue(key: string, value: string, platform: NodeJS.Platform): boolean {
  if (value.length > 2_048) return false
  if (key === 'TERM') return /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u.test(value)
  if (key === 'DISPLAY') return platform === 'linux' && /^[A-Za-z0-9._:/-]{1,128}$/u.test(value)
  if (key === 'XAUTHORITY') return platform === 'linux' && nativeAbsolutePath(value, platform)
  return false
}

function isApprovedLoginArgs(providerId: CliProviderId, args: readonly string[]): boolean {
  const expected = providerId === 'codex' ? CODEX_LOGIN_ARGS : providerId === 'claude' ? CLAUDE_LOGIN_ARGS : AGY_LOGIN_ARGS
  return args.length === expected.length && args.every((value, index) => value === expected[index])
}

function validatedEnvironment(providerId: CliProviderId, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): [string, string][] | null {
  const entries = Object.entries(env)
  const allowedInteractiveKeys = new Set<string>()
  if (providerId !== 'codex' && platform !== 'win32') allowedInteractiveKeys.add('TERM')
  if (providerId === 'claude' && platform === 'linux') {
    for (const key of ['DISPLAY', 'XAUTHORITY']) allowedInteractiveKeys.add(key)
  }
  if (entries.length === 0 || entries.some(([key, value]) => {
    if ((!CODEX_ENVIRONMENT_KEYS.has(key) && !INTERACTIVE_SESSION_KEYS.has(key)) || typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return true
    return INTERACTIVE_SESSION_KEYS.has(key) && (!allowedInteractiveKeys.has(key) || !isValidInteractiveValue(key, value, platform))
  })) return null
  if (!env.HOME || !nativeAbsolutePath(env.HOME, platform)) return null
  if (providerId === 'codex') {
    if (!env.CODEX_HOME || !nativeAbsolutePath(env.CODEX_HOME, platform) || !sameNativePath(env.HOME, env.CODEX_HOME, platform)) return null
  } else if (env.CODEX_HOME !== undefined) return null
  if (providerId === 'codex' || providerId === 'agy') {
    const profileRoot = providerId === 'codex' ? env.CODEX_HOME! : env.HOME
    if (platform === 'win32' && (!env.USERPROFILE || !sameNativePath(env.USERPROFILE, profileRoot, platform))) return null
    for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME'] as const) {
      const value = env[key]
      if (value && (!nativeAbsolutePath(value, platform) || !containedNativePath(profileRoot, value, platform))) return null
    }
  }
  return entries as [string, string][]
}

function base64Utf8(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

export function encodeWindowsNativeLoginCommand(providerId: CliProviderId, executablePath: string, args: readonly string[], inputEnvironment: NodeJS.ProcessEnv): string | null {
  if (!executablePath || !nativeAbsolutePath(executablePath, 'win32') || /[\u0000-\u001f\u007f-\u009f=]/u.test(executablePath) || !isApprovedLoginArgs(providerId, args)) return null
  const env = validatedEnvironment(providerId, inputEnvironment, 'win32')
  if (env === null) return null
  const setEnvironment = env.map(([key, value]) => `$env:${key}=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64Utf8(value)}'))`)
  const loginArgs = args.map((value) => `'${base64Utf8(value)}'`).join(',')
  const expectedKeys = env.map(([key]) => `'${key}'`).join(',')
  const script = [
    "$ErrorActionPreference='Stop'",
    'Get-ChildItem Env: | ForEach-Object { Remove-Item -LiteralPath ("Env:" + $_.Name) -ErrorAction Stop }',
    ...setEnvironment,
    '$exe=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\'' + base64Utf8(executablePath) + '\'))',
    '$loginArgs=@(' + loginArgs + ') | ForEach-Object { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_)) }',
    `$unexpected=Get-ChildItem Env: | Where-Object { $_.Name -notin @(${expectedKeys}) }`,
    'if ($unexpected) { throw "Unexpected environment remains" }',
    'Set-Location -LiteralPath $env:HOME -ErrorAction Stop',
    '& $exe @loginArgs',
  ].join('; ')
  return Buffer.from(script, 'utf16le').toString('base64')
}

function spawnDetached(command: string, args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (started: boolean) => { if (!settled) { settled = true; resolve(started) } }
    try {
      const child = spawn(command, [...args], { shell: false, detached: true, stdio: 'ignore', windowsHide: true })
      child.once('error', () => finish(false))
      child.once('spawn', () => { child.unref(); finish(true) })
    } catch { finish(false) }
  })
}

/** Starts only an allowlisted provider login in a visible OS terminal. */
export class NativeCliLoginTerminalLauncher implements CliLoginTerminalLauncher {
  public constructor(private readonly resolver: CliCommandResolver = new TrustedCliCommandResolver(), private readonly platform: NodeJS.Platform = process.platform) {}

  public async launch(providerId: CliProviderId, executablePath: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<boolean> {
    if (!isApprovedLoginArgs(providerId, args) || !nativeAbsolutePath(executablePath, this.platform) || executablePath.includes('=')) return false
    const environment = validatedEnvironment(providerId, env, this.platform)
    const workingDirectory = env.HOME || ''
    if (environment === null || /[\u0000-\u001f\u007f-\u009f]/u.test(executablePath) || /[\u0000-\u001f\u007f-\u009f]/u.test(workingDirectory)) return false
    if (this.platform === 'darwin') {
      const osascript = '/usr/bin/osascript'
      try { if (!fs.statSync(osascript).isFile() || !fs.statSync('/usr/bin/env').isFile()) return false } catch { return false }
      const cleanEnvironment = ['/usr/bin/env', '-i', ...environment.map(([key, value]) => quotePosixArgument(`${key}=${value}`)), quotePosixArgument(executablePath), ...args.map(quotePosixArgument)]
      const shellCommand = ['cd', quotePosixArgument(workingDirectory), '&&', 'exec', ...cleanEnvironment].join(' ')
      const encodedScript = Buffer.from(shellCommand, 'utf8').toString('base64')
      const terminalCommand = `/usr/bin/printf %s '${encodedScript}' | /usr/bin/base64 -D | /bin/sh`
      const script = `tell application "Terminal" to activate\ntell application "Terminal" to do script "${appleScriptString(terminalCommand)}"`
      return new Promise((resolve) => {
        execFile(osascript, ['-e', script], { shell: false, timeout: 8_000, windowsHide: true, encoding: 'utf8' }, (error) => resolve(!error))
      })
    }
    if (this.platform === 'win32') {
      const terminal = await this.resolver.resolve('wt')
      if (!terminal.trusted || !terminal.executablePath) return false
      const windowsRoot = process.env.SystemRoot || process.env.WINDIR
      if (!windowsRoot || !nativeAbsolutePath(windowsRoot, 'win32') || /[\u0000-\u001f\u007f-\u009f;]/u.test(windowsRoot)) return false
      const powershell = path.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      try { if (!fs.statSync(powershell).isFile()) return false } catch { return false }
      const encodedCommand = encodeWindowsNativeLoginCommand(providerId, executablePath, args, env)
      if (!encodedCommand) return false
      return spawnDetached(terminal.executablePath, ['-w', '-1', 'new-tab', powershell, '-NoLogo', '-NoProfile', '-NoExit', '-EncodedCommand', encodedCommand])
    }
    if (this.platform === 'linux') {
      const terminals = [
        { command: 'x-terminal-emulator', args: ['-e'] },
        { command: 'gnome-terminal', args: ['--'] },
        { command: 'konsole', args: ['-e'] },
        { command: 'xfce4-terminal', args: ['-x'] },
        { command: 'mate-terminal', args: ['--'] },
        { command: 'tilix', args: ['-e'] },
        { command: 'xterm', args: ['-e'] },
        { command: 'kitty', args: ['-e'] },
        { command: 'alacritty', args: ['-e'] },
        { command: 'foot', args: ['-e'] },
        { command: 'wezterm', args: ['start', '--'] },
      ] as const
      for (const terminal of terminals) {
        const resolved = await this.resolver.resolve(terminal.command)
        if (resolved.trusted && resolved.executablePath) {
          try { if (!fs.statSync('/usr/bin/env').isFile() || !fs.statSync('/bin/sh').isFile()) return false } catch { return false }
          const command = [
            'cd', quotePosixArgument(workingDirectory), '&&', 'exec', '/usr/bin/env', '-i',
            ...environment.map(([key, value]) => quotePosixArgument(`${key}=${value}`)),
            quotePosixArgument(executablePath), ...args.map(quotePosixArgument),
          ].join(' ')
          return spawnDetached(resolved.executablePath, [...terminal.args, '/bin/sh', '-c', command])
        }
      }
      return false
    }
    return false
  }
}
