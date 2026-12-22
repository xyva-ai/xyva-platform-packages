// @vitest-environment node

import { describe, expect, it, vi } from 'vitest'

import { encodeWindowsNativeLoginCommand, NativeCliLoginTerminalLauncher } from '../../packages/agent/src/providers/cli-login-terminal.js'

describe('isolated native CLI login command', () => {
  it('encodes Windows paths and arguments as data and starts from the isolated profile', () => {
    const home = "C:\\Users\\XYVA; O'Brien’s\\.xyva\\provider-cli-codex"
    const encoded = encodeWindowsNativeLoginCommand('codex', 'C:\\Program Files\\OpenAI\\codex.exe', ['-c', 'cli_auth_credentials_store=file', 'login', '--device-auth'], {
      CODEX_HOME: home,
      HOME: home,
      USERPROFILE: home,
      PATH: 'C:\\Windows\\System32;C:\\Program Files\\node',
      SystemRoot: 'C:\\Windows',
    })

    expect(encoded).not.toBeNull()
    const script = Buffer.from(encoded!, 'base64').toString('utf16le')
    expect(script).toContain('Set-Location -LiteralPath $env:HOME')
    expect(script).toContain('& $exe @loginArgs')
    expect(script).not.toContain(home)
    expect(script).not.toContain('codex.exe')
    expect(encoded).not.toContain(';')
  })

  it('rejects invalid or mismatched profile environment before command construction', () => {
    expect(encodeWindowsNativeLoginCommand('codex', 'C:\\codex.exe', ['login'], { HOME: 'relative-profile' })).toBeNull()
    expect(encodeWindowsNativeLoginCommand('codex', 'C:\\codex.exe', ['-c', 'cli_auth_credentials_store=file', 'login', '--device-auth'], { HOME: 'C:\\home', CODEX_HOME: 'C:\\other' })).toBeNull()
    expect(encodeWindowsNativeLoginCommand('codex', 'C:\\codex.exe', ['-c', 'cli_auth_credentials_store=file', 'login', '--device-auth'], { HOME: 'C:\\home', CODEX_HOME: 'C:\\home', USERPROFILE: 'C:\\home', PATH: 'C:\\Windows\nmalicious' })).toBeNull()
    expect(encodeWindowsNativeLoginCommand('claude', 'C:\\claude.exe', ['auth', 'login'], { HOME: 'C:\\home', TERM: 'xterm-256color' })).toBeNull()
    expect(encodeWindowsNativeLoginCommand('claude', 'C:\\claude.exe', ['auth', 'login'], { HOME: 'C:\\home', XAUTHORITY: 'relative-auth-file' })).toBeNull()
    expect(encodeWindowsNativeLoginCommand('claude', 'C:\\claude=misparsed.exe', ['auth', 'login'], { HOME: 'C:\\home' })).toBeNull()
  })

  it('rejects invalid Linux session values before terminal discovery', async () => {
    const resolve = async (command: string) => ({ command, executablePath: `/usr/bin/${command}`, installationKind: 'npm-global' as const, trusted: true, detail: 'fixture' })
    const resolver = { resolve: vi.fn(resolve) }
    const launcher = new NativeCliLoginTerminalLauncher(resolver, 'linux')
    await expect(launcher.launch('claude', '/usr/bin/claude', ['auth', 'login'], {
      HOME: '/home/xyva', TERM: 'xterm-256color', XAUTHORITY: 'relative-auth-file',
    })).resolves.toBe(false)
    await expect(launcher.launch('claude', '/usr/bin/claude', ['auth', 'login'], {
      HOME: '/home/xyva', TERM: 'xterm bad',
    })).resolves.toBe(false)
    await expect(launcher.launch('claude', '/usr/bin/claude', ['auth', 'login'], {
      HOME: '/home/xyva', TERM: 'xterm', DISPLAY: 'bad;display',
    })).resolves.toBe(false)
    await expect(launcher.launch('claude', '/usr/bin/claude', ['auth', 'login'], {
      HOME: '/home/xyva', TERM: 'xterm', WAYLAND_DISPLAY: 'wayland-0',
    })).resolves.toBe(false)
    await expect(launcher.launch('agy', '/usr/bin/agy', ['login', '--no-browser'], {
      HOME: '/home/xyva', TERM: 'xterm', DISPLAY: ':0',
    })).resolves.toBe(false)
    await expect(launcher.launch('claude', '/usr/bin/claude=misparsed', ['auth', 'login'], {
      HOME: '/home/xyva', TERM: 'xterm-256color',
    })).resolves.toBe(false)
    const darwinLauncher = new NativeCliLoginTerminalLauncher(resolver, 'darwin')
    await expect(darwinLauncher.launch('claude', '/usr/local/bin/claude', ['auth', 'login'], {
      HOME: '/Users/xyva', TERM: 'xterm', DISPLAY: ':0',
    })).resolves.toBe(false)
    await expect(darwinLauncher.launch('claude', '/usr/local/bin/claude=misparsed', ['auth', 'login'], {
      HOME: '/Users/xyva', TERM: 'xterm',
    })).resolves.toBe(false)
    const windowsLauncher = new NativeCliLoginTerminalLauncher(resolver, 'win32')
    await expect(windowsLauncher.launch('claude', 'C:\\Program Files\\Claude=misparsed.exe', ['auth', 'login'], {
      HOME: 'C:\\Users\\xyva',
    })).resolves.toBe(false)
    await expect(windowsLauncher.launch('claude', 'C:\\Program Files\\claude.exe', ['auth', 'login'], {
      HOME: 'C:\\Users\\xyva', TERM: 'xterm-256color',
    })).resolves.toBe(false)
    await expect(windowsLauncher.launch('agy', 'C:\\Users\\xyva\\AppData\\Local\\agy.exe', ['login', '--no-browser'], {
      HOME: 'C:\\Users\\xyva\\.xyva\\agy', USERPROFILE: 'C:\\Users\\xyva',
      APPDATA: 'C:\\Users\\xyva\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\xyva\\AppData\\Local',
    })).resolves.toBe(false)
    expect(resolver.resolve).not.toHaveBeenCalled()
    await expect(launcher.launch('agy', '/usr/bin/agy', ['login', '--no-browser'], {
      HOME: '/home/xyva', TERM: 'xterm-256color', XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    })).resolves.toBe(false)
    await expect(launcher.launch('agy', '/usr/bin/agy', ['login', '--no-browser'], {
      HOME: '/home/xyva', XDG_CONFIG_HOME: '/home/other/.config',
    })).resolves.toBe(false)
    expect(resolver.resolve).not.toHaveBeenCalled()
  })
})
