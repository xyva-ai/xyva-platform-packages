import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'

import type { CliCommandResolver, CliProviderId } from './cli-types.js'
import { TrustedCliCommandResolver } from './cli-command-resolver.js'

export interface CliLoginTerminalLauncher {
  launch(providerId: CliProviderId, executablePath: string, args: readonly string[]): Promise<boolean>
}

function quotePosixArgument(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

function appleScriptString(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')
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
  public constructor(private readonly resolver: CliCommandResolver = new TrustedCliCommandResolver()) {}

  public async launch(_providerId: CliProviderId, executablePath: string, args: readonly string[]): Promise<boolean> {
    if (!executablePath || /[\u0000-\u001f]/u.test(executablePath) || /[\u0000-\u001f]/u.test(os.homedir()) || !args.length || args.some((arg) => !/^[a-z0-9-]+$/iu.test(arg))) return false
    if (process.platform === 'darwin') {
      const osascript = '/usr/bin/osascript'
      try { if (!fs.statSync(osascript).isFile()) return false } catch { return false }
      const shellCommand = ['cd', quotePosixArgument(os.homedir()), '&&', 'exec', quotePosixArgument(executablePath), ...args.map(quotePosixArgument)].join(' ')
      const script = `tell application "Terminal" to activate\ntell application "Terminal" to do script "${appleScriptString(shellCommand)}"`
      return new Promise((resolve) => {
        execFile(osascript, ['-e', script], { shell: false, timeout: 8_000, windowsHide: true, encoding: 'utf8' }, (error) => resolve(!error))
      })
    }
    if (process.platform === 'win32') {
      const terminal = await this.resolver.resolve('wt')
      if (!terminal.trusted || !terminal.executablePath) return false
      return spawnDetached(terminal.executablePath, ['-w', '-1', 'new-tab', '-d', os.homedir(), executablePath, ...args])
    }
    if (process.platform === 'linux') {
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
          return spawnDetached(resolved.executablePath, [...terminal.args, executablePath, ...args])
        }
      }
      return false
    }
    return false
  }
}
