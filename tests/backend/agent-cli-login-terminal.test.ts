// @vitest-environment node

import { describe, expect, it } from 'vitest'

import { encodeWindowsNativeLoginCommand } from '../../packages/agent/src/providers/cli-login-terminal.js'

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
  })
})
