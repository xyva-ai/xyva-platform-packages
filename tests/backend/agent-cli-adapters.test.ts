// @vitest-environment node

import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createCliAdapters, isAgyHookPreflightClear } from '../../packages/agent/src/providers/cli-adapters.js'
import { TrustedCliCommandResolver } from '../../packages/agent/src/providers/cli-command-resolver.js'
import { CliProcessManager } from '../../packages/agent/src/providers/cli-process-manager.js'
import { SpawnCliProcessRunner } from '../../packages/agent/src/providers/cli-process-runner.js'
import { CliAdapterRegistry } from '../../packages/agent/src/providers/cli-registry.js'
import type { CliCommandResolver, CliProcessRunner } from '../../packages/agent/src/providers/cli-types.js'

const originalTestMode = process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE
const originalProviderTestMode = process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE
const originalNodeEnv = process.env.NODE_ENV
const originalTerm = process.env.TERM
const originalDisplay = process.env.DISPLAY
const originalXauthority = process.env.XAUTHORITY
const originalWayland = process.env.WAYLAND_DISPLAY
const originalRuntimeDir = process.env.XDG_RUNTIME_DIR
const originalBus = process.env.DBUS_SESSION_BUS_ADDRESS

afterEach(() => {
  if (originalTestMode === undefined) delete process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE
  else process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = originalTestMode
  if (originalProviderTestMode === undefined) delete process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE
  else process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE = originalProviderTestMode
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv
  if (originalTerm === undefined) delete process.env.TERM
  else process.env.TERM = originalTerm
  if (originalDisplay === undefined) delete process.env.DISPLAY
  else process.env.DISPLAY = originalDisplay
  if (originalXauthority === undefined) delete process.env.XAUTHORITY
  else process.env.XAUTHORITY = originalXauthority
  if (originalWayland === undefined) delete process.env.WAYLAND_DISPLAY
  else process.env.WAYLAND_DISPLAY = originalWayland
  if (originalRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR
  else process.env.XDG_RUNTIME_DIR = originalRuntimeDir
  if (originalBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS
  else process.env.DBUS_SESSION_BUS_ADDRESS = originalBus
})

function fakeRunner(handler: (input: Parameters<CliProcessRunner['run']>[0]) => Awaited<ReturnType<CliProcessRunner['run']>>): CliProcessRunner {
  return { run: handler }
}

const trustedResolver: CliCommandResolver = {
  async resolve(command) { return { command, executablePath: command, installationKind: 'npm-global', trusted: true, detail: 'test fixture' } },
}

function adapters(runner: CliProcessRunner, processes = new CliProcessManager()) {
  return createCliAdapters(runner, {
    resolver: trustedResolver,
    processes,
    profileHome: (providerId) => path.join(os.tmpdir(), `xyva-cli-test-profile-${providerId}`),
  })
}

function readyDiscoveryResult(input: Parameters<CliProcessRunner['run']>[0]) {
  if (input.args.join(' ') === 'mcp list --json') {
    return { exitCode: 0, stdout: '[]', stderr: '', timedOut: false, cancelled: false }
  }
  if (input.args.length === 1 && input.args[0] === '--version') {
    return { exitCode: 0, stdout: input.command === 'claude' ? 'claude 2.1.259' : input.command === 'agy' ? '1.6.1' : 'codex-cli 0.162.1', stderr: '', timedOut: false, cancelled: false }
  }
  if (input.args.join(' ') === '-c cli_auth_credentials_store=file login status' || input.args.join(' ') === 'auth status --json' || input.args.join(' ') === 'login --status') {
    return { exitCode: 0, stdout: input.command === 'claude' ? JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) : 'logged in', stderr: '', timedOut: false, cancelled: false }
  }
  if (input.args.join(' ') === 'auth status') {
    return { exitCode: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '', timedOut: false, cancelled: false }
  }
  return null
}

async function waitForRecordedPid(pidFile: string, timeoutMs = 2_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const pid = Number((await fs.readFile(pidFile, 'utf8')).trim())
      if (Number.isSafeInteger(pid) && pid > 0) return pid
    } catch { /* The parent process has not recorded its child yet. */ }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for child PID at ${pidFile}`)
}

async function expectProcessToStop(pid: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { process.kill(pid, 0) } catch { return }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`Process ${pid} remained alive after cleanup deadline`)
}

describe('official CLI adapter discovery', () => {
  it('does not let provider test flags unlock inference in a production process', async () => {
    process.env.NODE_ENV = 'production'
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE = '1'
    let processStarted = false
    const adapter = adapters(fakeRunner(async () => {
      processStarted = true
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false }
    })).get('codex')!
    await expect(adapter.infer({ requestId: 'production-test-flag', prompt: 'synthetic' })).rejects.toThrow('disabled pending compliance approval')
    expect(processStarted).toBe(false)
  })

  it('does not query AGY models when product inference is fail-closed', async () => {
    let processStarted = false
    const adapter = adapters(fakeRunner(async (input) => {
      processStarted = true
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false }
    })).get('agy')!
    await expect(adapter.listModels()).resolves.toEqual([])
    expect(processStarted).toBe(false)
  })

  it('fails closed when global, workspace, or installed-plugin AGY hooks are present', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-agy-hooks-'))
    try {
      expect(isAgyHookPreflightClear(root)).toBe(true)
      const globalConfig = path.join(root, '.gemini', 'config')
      await fs.mkdir(globalConfig, { recursive: true })
      const workspace = path.join(root, 'workspace')
      await fs.mkdir(path.join(workspace, '.agents'), { recursive: true })
      await fs.writeFile(path.join(workspace, '.agents', 'hooks.json'), '{}')
      expect(isAgyHookPreflightClear(root, workspace)).toBe(false)
      await fs.rm(path.join(workspace, '.agents', 'hooks.json'))
      await fs.writeFile(path.join(globalConfig, 'hooks.json'), '{}')
      expect(isAgyHookPreflightClear(root)).toBe(false)
      await fs.rm(path.join(globalConfig, 'hooks.json'))
      const plugin = path.join(globalConfig, 'plugins', 'custom')
      await fs.mkdir(plugin, { recursive: true })
      await fs.writeFile(path.join(plugin, 'hooks.json'), '{}')
      expect(isAgyHookPreflightClear(root)).toBe(false)
      await fs.rm(path.join(globalConfig, 'plugins'), { recursive: true, force: true })
      const pluginTarget = path.join(root, 'plugin-target')
      await fs.mkdir(pluginTarget)
      await fs.symlink(pluginTarget, path.join(globalConfig, 'plugins'), 'dir')
      expect(isAgyHookPreflightClear(root)).toBe(false)
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it('discovers each supported CLI without prompts, model calls, or credential reads', async () => {
    const calls: Parameters<CliProcessRunner['run']>[0][] = []
    const adapterMap = adapters(fakeRunner(async (input) => {
      calls.push(input)
      if (input.command === 'codex' && input.args.join(' ') === '--version') return { exitCode: 0, stdout: 'codex-cli 0.162.1', stderr: '', timedOut: false, cancelled: false }
      if (input.command === 'codex') return { exitCode: 0, stdout: 'Logged in', stderr: '', timedOut: false, cancelled: false }
      if (input.command === 'agy') return { exitCode: 0, stdout: '1.6.1', stderr: '', timedOut: false, cancelled: false }
      return { exitCode: 1, stdout: '', stderr: 'not found', timedOut: false, cancelled: false }
    }))

    const status = await new CliAdapterRegistry(adapterMap).status()
    expect(status).toMatchObject([
      { providerId: 'codex', installed: true, executable: true, version: { installedVersion: '0.162.1', supported: true }, authentication: 'not_checked', readiness: 'authentication_unknown' },
      { providerId: 'claude', installed: false, readiness: 'unavailable' },
      { providerId: 'agy', installed: true, executable: true, version: { installedVersion: '1.6.1', supported: true } },
    ])
    expect(calls.every((call) => call.args.join(' ') === '--version')).toBe(true)
    expect(calls.every((call) => call.stdin === undefined)).toBe(true)
  })

  it('runs authentication checks only when explicitly requested by Doctor/readiness', async () => {
    const calls: Parameters<CliProcessRunner['run']>[0][] = []
    const adapterMap = adapters(fakeRunner(async (input) => {
      calls.push(input)
      return readyDiscoveryResult(input) || { exitCode: 1, stdout: '', stderr: 'not authenticated', timedOut: false, cancelled: false }
    }))
    const status = await new CliAdapterRegistry(adapterMap).status({ checkAuthentication: true })
    expect(status.find((item) => item.providerId === 'codex')).toMatchObject({ authentication: 'authenticated', readiness: 'ready' })
    expect(status.find((item) => item.providerId === 'agy')).toMatchObject({ authentication: 'authenticated', readiness: 'unavailable' })
    expect(calls.some((call) => call.args.join(' ') === '-c cli_auth_credentials_store=file login status')).toBe(true)
    const agyStatus = calls.find((call) => call.command === 'agy' && call.args.join(' ') === 'login --status')
    expect(agyStatus?.env?.HOME).toBe(path.join(os.tmpdir(), 'xyva-cli-test-profile-agy'))
    expect(agyStatus?.env).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS')
    expect(agyStatus?.env).not.toHaveProperty('XDG_RUNTIME_DIR')
  })

  it('starts only the verified official login commands through the injected visible-terminal launcher', async () => {
    process.env.TERM = 'xyva-caller-terminal'
    process.env.DISPLAY = ':94'
    process.env.XDG_RUNTIME_DIR = '/run/user/1000'
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus'
    process.env.XAUTHORITY = '/tmp/xyva-test-xauthority'
    process.env.WAYLAND_DISPLAY = 'wayland-0'
    const launches: Array<{ providerId: string; executable: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = []
    const profileHome = (providerId: 'codex' | 'claude' | 'agy') => path.join(os.tmpdir(), `xyva-login-profile-${providerId}`)
    const adapterMap = createCliAdapters(fakeRunner(async (input) => {
      if (input.args.length === 1 && input.args[0] === '--version') {
        return { exitCode: 0, stdout: input.command === 'claude' ? 'claude 2.1.259' : input.command === 'agy' ? '1.6.1' : 'codex-cli 0.162.1', stderr: '', timedOut: false, cancelled: false }
      }
      return input.command === 'claude'
        ? { exitCode: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }), stderr: '', timedOut: false, cancelled: false }
        : { exitCode: 1, stdout: '', stderr: input.command === 'agy' ? 'Error: not signed in; run agy login' : 'Not logged in', timedOut: false, cancelled: false }
    }), {
      resolver: trustedResolver,
      profileHome,
      loginTerminal: { async launch(providerId, executable, args, env) { launches.push({ providerId, executable, args, env }); return true } },
    })
    for (const providerId of ['codex', 'claude', 'agy'] as const) {
      await expect(adapterMap.get(providerId)!.beginLogin()).resolves.toMatchObject({ started: true })
    }
    expect(launches.map(({ providerId, executable, args }) => ({ providerId, executable, args }))).toEqual([
      { providerId: 'codex', executable: 'codex', args: ['-c', 'cli_auth_credentials_store=file', 'login', '--device-auth'] },
      { providerId: 'claude', executable: 'claude', args: ['auth', 'login'] },
      { providerId: 'agy', executable: 'agy', args: ['login', '--no-browser'] },
    ])
    expect(launches[0].env).toMatchObject({ CODEX_HOME: profileHome('codex'), HOME: profileHome('codex') })
    expect(launches[0].env).not.toHaveProperty('TERM')
    expect(launches[0].env).not.toHaveProperty('DISPLAY')
    expect(launches[0].env).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS')
    expect(launches[0].env).not.toHaveProperty('XDG_RUNTIME_DIR')
    expect(launches[0].env).not.toHaveProperty('XAUTHORITY')
    expect(launches[0].env).not.toHaveProperty('WAYLAND_DISPLAY')
    expect(launches.find(({ providerId }) => providerId === 'agy')?.env).not.toHaveProperty('DISPLAY')
    expect(launches.find(({ providerId }) => providerId === 'agy')?.env).not.toHaveProperty('XAUTHORITY')
    expect(launches.find(({ providerId }) => providerId === 'agy')?.env).not.toHaveProperty('WAYLAND_DISPLAY')
    expect(launches.find(({ providerId }) => providerId === 'agy')?.env).toMatchObject({ HOME: profileHome('agy') })
    expect(launches.find(({ providerId }) => providerId === 'agy')?.env).not.toHaveProperty('CODEX_HOME')
    expect(launches.find(({ providerId }) => providerId === 'agy')?.env).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS')
    expect(launches.find(({ providerId }) => providerId === 'agy')?.env).not.toHaveProperty('XDG_RUNTIME_DIR')
    expect(launches[1].env?.HOME).toBe(os.homedir())
    expect(launches[1].env).not.toHaveProperty('OPENAI_API_KEY')
  })

  it('passes only safe interactive session variables to non-Codex login terminals', async () => {
    const previousTerm = process.env.TERM
    const previousDisplay = process.env.DISPLAY
    const previousXauthority = process.env.XAUTHORITY
    const previousWayland = process.env.WAYLAND_DISPLAY
    const previousApiKey = process.env.ANTHROPIC_API_KEY
    const previousBus = process.env.DBUS_SESSION_BUS_ADDRESS
    const previousRuntimeDir = process.env.XDG_RUNTIME_DIR
    process.env.TERM = 'xyva-test-terminal'
    process.env.DISPLAY = ':95'
    process.env.XAUTHORITY = '/tmp/xyva-test-xauthority'
    process.env.WAYLAND_DISPLAY = 'wayland-0'
    process.env.ANTHROPIC_API_KEY = 'must-not-forward'
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/tmp/session-bus'
    process.env.XDG_RUNTIME_DIR = '/run/user/1000'
    let launchEnvironment: NodeJS.ProcessEnv | undefined
    try {
      const adapterMap = createCliAdapters(fakeRunner(async (input) => input.args.join(' ') === 'auth status'
        ? { exitCode: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: '', timedOut: false, cancelled: false }
        : readyDiscoveryResult(input) || { exitCode: 1, stdout: '', stderr: 'not logged in', timedOut: false, cancelled: false }), {
        resolver: trustedResolver,
        loginTerminal: { async launch(_providerId, _executable, _args, env) { launchEnvironment = env; return true } },
      })
      await expect(adapterMap.get('claude')!.beginLogin()).resolves.toMatchObject({ started: true })
      if (process.platform === 'win32') expect(launchEnvironment).not.toHaveProperty('TERM')
      else expect(launchEnvironment?.TERM).toBe('xyva-test-terminal')
      if (process.platform === 'linux') expect(launchEnvironment?.DISPLAY).toBe(':95')
      else expect(launchEnvironment).not.toHaveProperty('DISPLAY')
      if (process.platform === 'linux') expect(launchEnvironment?.XAUTHORITY).toBe('/tmp/xyva-test-xauthority')
      else expect(launchEnvironment).not.toHaveProperty('XAUTHORITY')
      expect(launchEnvironment).not.toHaveProperty('WAYLAND_DISPLAY')
      expect(launchEnvironment).not.toHaveProperty('CODEX_HOME')
      expect(launchEnvironment).not.toHaveProperty('ANTHROPIC_API_KEY')
      expect(launchEnvironment).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS')
      expect(launchEnvironment).not.toHaveProperty('XDG_RUNTIME_DIR')
    } finally {
      if (previousTerm === undefined) delete process.env.TERM
      else process.env.TERM = previousTerm
      if (previousDisplay === undefined) delete process.env.DISPLAY
      else process.env.DISPLAY = previousDisplay
      if (previousXauthority === undefined) delete process.env.XAUTHORITY
      else process.env.XAUTHORITY = previousXauthority
      if (previousWayland === undefined) delete process.env.WAYLAND_DISPLAY
      else process.env.WAYLAND_DISPLAY = previousWayland
      if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = previousApiKey
      if (previousBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS
      else process.env.DBUS_SESSION_BUS_ADDRESS = previousBus
      if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR
      else process.env.XDG_RUNTIME_DIR = previousRuntimeDir
    }
  })

  it('drops a control-character-poisoned TERM value from login environment', async () => {
    const previousTerm = process.env.TERM
    process.env.TERM = 'xterm\ninjected'
    let launchEnvironment: NodeJS.ProcessEnv | undefined
    try {
      const adapterMap = createCliAdapters(fakeRunner(async (input) => input.args.join(' ') === 'auth status'
        ? { exitCode: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: '', timedOut: false, cancelled: false }
        : readyDiscoveryResult(input) || { exitCode: 1, stdout: '', stderr: 'not logged in', timedOut: false, cancelled: false }), {
        resolver: trustedResolver,
        loginTerminal: { async launch(_providerId, _executable, _args, env) { launchEnvironment = env; return true } },
      })
      await expect(adapterMap.get('claude')!.beginLogin()).resolves.toMatchObject({ started: true })
      expect(launchEnvironment).not.toHaveProperty('TERM')
    } finally {
      if (previousTerm === undefined) delete process.env.TERM
      else process.env.TERM = previousTerm
    }
  })

  it('marks an unreadable or obsolete version unsupported without exposing stderr', async () => {
    const adapter = adapters(fakeRunner(async () => ({
      exitCode: 0, stdout: 'codex-cli dev-build', stderr: 'sensitive-session-value', timedOut: false, cancelled: false,
    }))).get('codex')!
    const status = await adapter.discover(undefined, { checkAuthentication: true })
    expect(status.version.supported).toBe(false)
    expect(JSON.stringify(status)).not.toContain('sensitive-session-value')
  })
})

describe('Codex CLI pilot execution policy', () => {
  it('rejects every inference until the explicit internal test-mode gate is enabled', async () => {
    delete process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE
    const adapter = adapters(fakeRunner(async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false }))).get('codex')!
    await expect(adapter.infer({ prompt: 'hello' })).rejects.toThrow('disabled pending compliance approval')
  })

  it('uses fixed Codex arguments, stdin prompt, deny-root profile and disabled hooks, plugins, tools and network', async () => {
    process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = '1'
    let observed: Parameters<CliProcessRunner['run']>[0] | undefined
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE = '1'
    const adapter = adapters(fakeRunner(async (input) => {
      const discovery = readyDiscoveryResult(input)
      if (discovery) return discovery
      observed = input
      return {
        exitCode: 0,
        stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}\n{"type":"turn.completed","usage":{"input_tokens":2,"output_tokens":1}}\n',
        stderr: 'never surface this', timedOut: false, cancelled: false,
      }
    })).get('codex')!
    await expect(adapter.infer({ requestId: 'safe-request', prompt: '$(do-not-execute) --dangerously-bypass-approvals-and-sandbox' })).resolves.toEqual({ outputText: 'OK', inputTokens: 2, outputTokens: 1 })
    expect(observed).toBeDefined()
    expect(observed!.args).toEqual(['--ask-for-approval', 'never', 'exec', '--ephemeral', '--ignore-user-config', '--disable', 'hooks', '--disable', 'plugins', '--ignore-rules', '--skip-git-repo-check', '--json', '-c', 'cli_auth_credentials_store=file', '-c', 'default_permissions="xyva_cli"', '-c', 'permissions.xyva_cli.extends=":read-only"', '-c', 'permissions.xyva_cli.filesystem.:root="deny"', '-c', 'permissions.xyva_cli.filesystem.:minimal="read"', '-c', 'permissions.xyva_cli.network.enabled=false', '-c', 'web_search="disabled"', '-c', 'agents.enabled=false', '-C', observed!.cwd, '-'])
    expect(observed!.stdin).toBe('$(do-not-execute) --dangerously-bypass-approvals-and-sandbox')
    expect(observed!.env).not.toHaveProperty('OPENAI_API_KEY')
    expect(observed!.env.CODEX_HOME).toBe(path.join(os.tmpdir(), 'xyva-cli-test-profile-codex'))
    expect(observed!.env.HOME).toBe(observed!.env.CODEX_HOME)
  })

  it('blocks Codex inference when its effective MCP registry is non-empty', async () => {
    process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = '1'
    let mcpListCalls = 0
    let inferenceStarted = false
    const adapter = adapters(fakeRunner(async (input) => {
      if (input.args.join(' ') === 'mcp list --json') {
        mcpListCalls += 1
        return { exitCode: 0, stdout: '[{"name":"synthetic-unapproved-server"}]', stderr: '', timedOut: false, cancelled: false }
      }
      const discovery = readyDiscoveryResult(input)
      if (discovery) return discovery
      inferenceStarted = true
      return { exitCode: 0, stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"unexpected"}}', stderr: '', timedOut: false, cancelled: false }
    })).get('codex')!

    await expect(adapter.infer({ requestId: 'mcp-configured', prompt: 'synthetic' })).rejects.toThrow('Codex MCP isolation could not be verified')
    expect(mcpListCalls).toBe(1)
    expect(inferenceStarted).toBe(false)
  })

  it('propagates cancellation to the process runner and normalizes the error', async () => {
    process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = '1'
    const controller = new AbortController()
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE = '1'
    const adapter = adapters(fakeRunner(async (input) => {
      const discovery = readyDiscoveryResult(input)
      if (discovery) return discovery
      controller.abort()
      expect(input.signal?.aborted).toBe(true)
      return { exitCode: 1, stdout: '', stderr: 'sensitive', timedOut: false, cancelled: true }
    })).get('codex')!
    await expect(adapter.infer({ requestId: 'cancel-request', prompt: 'cancel', signal: controller.signal })).rejects.toThrow('CLI inference cancelled')
  })

  it('never starts provider execution when cancellation arrives during discovery', async () => {
    process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = '1'
    let releaseVersion: (() => void) | undefined
    let discoveryStarted: (() => void) | undefined
    let executionCalled = false
    const started = new Promise<void>((resolve) => { discoveryStarted = resolve })
    const adapter = adapters(fakeRunner(async (input) => {
      if (input.args.join(' ') === '--version') {
        discoveryStarted!()
        await new Promise<void>((resolve) => { releaseVersion = resolve })
        return { exitCode: 0, stdout: 'codex-cli 0.162.1', stderr: '', timedOut: false, cancelled: false }
      }
      if (input.args.join(' ') === '-c cli_auth_credentials_store=file login status') return { exitCode: 0, stdout: 'logged in', stderr: '', timedOut: false, cancelled: false }
      executionCalled = true
      return { exitCode: 0, stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"unexpected"}}', stderr: '', timedOut: false, cancelled: false }
    })).get('codex')!
    const pending = adapter.infer({ requestId: 'cancel-during-discovery', prompt: 'synthetic' })
    await started
    expect(adapter.cancel('cancel-during-discovery')).toBe(true)
    releaseVersion!()
    await expect(pending).rejects.toThrow('CLI inference cancelled')
    expect(executionCalled).toBe(false)
  })
})

describe('provider-specific official CLI execution profiles', () => {
  it('runs Claude with fixed no-tool arguments and the native authentication profile', async () => {
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE = '1'
    const calls: Parameters<CliProcessRunner['run']>[0][] = []
    let observed: Parameters<CliProcessRunner['run']>[0] | undefined
    const adapter = adapters(fakeRunner(async (input) => {
      calls.push(input)
      const discovery = readyDiscoveryResult(input)
      if (discovery) return discovery
      observed = input
      return { exitCode: 0, stdout: JSON.stringify({ result: 'Claude OK', usage: { input_tokens: 2, output_tokens: 1 } }), stderr: 'never surface this', timedOut: false, cancelled: false }
    })).get('claude')!
    await expect(adapter.infer({ requestId: 'claude-safe-request', prompt: '$(do-not-execute) never put this in argv' })).resolves.toEqual({ outputText: 'Claude OK', inputTokens: 2, outputTokens: 1 })
    expect(observed).toBeDefined()
    expect(observed!.args).toEqual(['-p', '--output-format', 'json', '--no-session-persistence', '--tools', '', '--disallowedTools', 'mcp__*', '--restricted', '--permission-prompts', 'none'])
    expect(observed!.stdin).toContain('never put this in argv')
    expect(observed!.args.join(' ')).not.toContain('never put this in argv')
    expect(observed!.env.HOME).toBe(os.homedir())
    const authProbe = calls.find((input) => input.args.join(' ') === 'auth status')
    expect(authProbe).toBeDefined()
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) {
      expect(authProbe!.env[key]).toBe(observed!.env[key])
    }
    expect(observed!.env.HOME).not.toBe(observed!.cwd)
    if (process.platform === 'win32') {
      expect(observed!.env.USERPROFILE).toBe(os.homedir())
      expect(observed!.env.APPDATA).toBe(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
      expect(observed!.env.LOCALAPPDATA).toBe(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
    }
    expect(observed!.env).not.toHaveProperty('ANTHROPIC_API_KEY')
  })

  it('rejects AGY inference before invoking a native or fake runner, even in adapter test mode', async () => {
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE = '1'
    let runnerStarted = false
    const adapter = adapters(fakeRunner(async (input) => {
      runnerStarted = true
      return readyDiscoveryResult(input) || { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false }
    })).get('agy')!
    await expect(adapter.infer({ requestId: 'agy-safe-request', prompt: 'synthetic prompt' })).rejects.toThrow('no verified per-invocation lifecycle-hook isolation')
    expect(runnerStarted).toBe(false)
  })

  it('fails closed before AGY prompt validation or process start when hook isolation is unavailable', async () => {
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE = '1'
    let executionStarted = false
    const adapter = adapters(fakeRunner(async (input) => {
      const discovery = readyDiscoveryResult(input)
      if (discovery) return discovery
      executionStarted = true
      return { exitCode: 0, stdout: JSON.stringify({ response: 'unexpected' }), stderr: '', timedOut: false, cancelled: false }
    })).get('agy')!
    await expect(adapter.infer({ requestId: 'agy-long-prompt', prompt: 'x'.repeat(8 * 1024 + 1) })).rejects.toThrow('no verified per-invocation lifecycle-hook isolation')
    expect(executionStarted).toBe(false)
  })

  it('does not start discovery or inference for an already-aborted request', async () => {
    process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = '1'
    const controller = new AbortController()
    controller.abort()
    let started = false
    const adapter = adapters(fakeRunner(async () => {
      started = true
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false }
    })).get('codex')!
    await expect(adapter.infer({ prompt: 'safe', signal: controller.signal })).rejects.toThrow('cancelled')
    expect(started).toBe(false)
  })

  it('does not let AGY model selection bypass the inference isolation gate', async () => {
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE = '1'
    let runnerStarted = false
    const adapter = adapters(fakeRunner(async (input) => {
      runnerStarted = true
      return readyDiscoveryResult(input) || { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false }
    })).get('agy')!
    await expect(adapter.infer({ requestId: 'agy-model-request', prompt: 'synthetic', modelId: 'gemini-4-neon-high' })).rejects.toThrow('no verified per-invocation lifecycle-hook isolation')
    expect(runnerStarted).toBe(false)
  })

  it('keeps an ambiguous Claude login-status failure unknown without reflecting diagnostics', async () => {
    const adapter = adapters(fakeRunner(async (input) => input.args[0] === '--version'
      ? { exitCode: 0, stdout: 'claude 2.1.259', stderr: '', timedOut: false, cancelled: false }
      : { exitCode: 1, stdout: '', stderr: 'credential=/private/value', timedOut: false, cancelled: false }
    )).get('claude')!
    const status = await adapter.discover(undefined, { checkAuthentication: true })
    expect(status).toMatchObject({ authentication: 'unavailable', readiness: 'unavailable' })
    expect(JSON.stringify(status)).not.toContain('/private/value')
  })
})

describe('trusted command and request lifecycle policy', () => {
  it('passes a restricted PATH to discovery instead of inheriting ambient helper directories', async () => {
    const originalPath = process.env.PATH
    const poison = path.join(os.tmpdir(), 'xyva-untrusted-cli-helper-dir')
    const calls: Parameters<CliProcessRunner['run']>[0][] = []
    process.env.PATH = `${poison}${path.delimiter}${originalPath || ''}`
    try {
      const resolver: CliCommandResolver = {
        async resolve(command) { return { command, executablePath: process.execPath, installationKind: 'system', trusted: true, detail: 'test fixture' } },
      }
      const adapterMap = createCliAdapters(fakeRunner(async (input) => {
        calls.push(input)
        return readyDiscoveryResult(input) || { exitCode: 1, stdout: '', stderr: '', timedOut: false, cancelled: false }
      }), { resolver })
      await new CliAdapterRegistry(adapterMap).status()
      expect(calls.length).toBeGreaterThan(0)
      for (const call of calls) {
        expect((call.env.PATH || '').split(path.delimiter)).toContain(path.dirname(process.execPath))
        expect((call.env.PATH || '').split(path.delimiter)).not.toContain(poison)
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  it.skipIf(process.platform === 'win32')('resolves an nvm-style CLI symlink with the agent Node runtime on the restricted PATH', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-cli-nvm-home-'))
    try {
      const versionRoot = path.join(home, '.nvm', 'versions', 'node', 'v22-test')
      const binDir = path.join(versionRoot, 'bin')
      const cli = path.join(versionRoot, 'lib', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
      await fs.mkdir(path.dirname(cli), { recursive: true })
      await fs.mkdir(binDir, { recursive: true })
      await fs.writeFile(cli, '#!/usr/bin/env node\nconsole.log("claude 2.1.259")\n', { mode: 0o755 })
      await fs.symlink(cli, path.join(binDir, 'claude'))
      const resolver = new TrustedCliCommandResolver({ env: { PATH: binDir }, cwd: process.cwd(), homeDir: home, platform: process.platform })
      const status = await new CliAdapterRegistry(createCliAdapters(new SpawnCliProcessRunner(), { resolver })).status()
      expect(status.find((item) => item.providerId === 'claude')).toMatchObject({ installed: true, version: { installedVersion: '2.1.259', supported: true } })
    } finally { await fs.rm(home, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === 'win32')('resolves the official Claude native installer symlink under .local/share/claude', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-cli-claude-native-home-'))
    try {
      const versionRoot = path.join(home, '.local', 'share', 'claude', 'versions')
      const binDir = path.join(home, '.local', 'bin')
      const cli = path.join(versionRoot, '2.1.355')
      await fs.mkdir(versionRoot, { recursive: true })
      await fs.mkdir(binDir, { recursive: true })
      await fs.writeFile(cli, '#!/usr/bin/env node\nconsole.log("2.1.355")\n', { mode: 0o755 })
      await fs.symlink(cli, path.join(binDir, 'claude'))
      const resolver = new TrustedCliCommandResolver({ env: { PATH: binDir }, cwd: process.cwd(), homeDir: home, platform: process.platform })
      const resolution = await resolver.resolve('claude')
      expect(resolution).toMatchObject({ trusted: true, executablePath: await fs.realpath(cli), installationKind: 'user-managed' })
    } finally { await fs.rm(home, { recursive: true, force: true }) }
  })

  it('rejects PATH hijacking from a temporary directory before the runner is called', async () => {
    process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = '1'
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-cli-hijack-'))
    try {
      const fake = path.join(temporary, 'codex')
      await fs.writeFile(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const resolver = new TrustedCliCommandResolver({ env: { PATH: temporary }, cwd: process.cwd(), homeDir: os.homedir(), platform: process.platform })
      const resolution = await resolver.resolve('codex')
      expect(resolution.trusted).toBe(false)
      let called = false
      const adapter = createCliAdapters(fakeRunner(async () => { called = true; return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false } }), { resolver }).get('codex')!
      await expect(adapter.infer({ requestId: 'hijack-request', prompt: 'safe' })).rejects.toThrow('unavailable or untrusted')
      expect(called).toBe(false)
    } finally { await fs.rm(temporary, { recursive: true, force: true }) }
  })

  it('rejects a trusted-root npm .cmd launcher instead of falling back to a shell', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-cli-cmd-'))
    try {
      const npmRoot = path.join(home, 'AppData', 'Roaming', 'npm')
      await fs.mkdir(npmRoot, { recursive: true })
      await fs.writeFile(path.join(npmRoot, 'codex.cmd'), '@echo off\r\necho unsafe\r\n')
      const resolver = new TrustedCliCommandResolver({ env: { PATH: npmRoot }, cwd: process.cwd(), homeDir: home, platform: 'win32' })
      const resolution = await resolver.resolve('codex')
      expect(resolution.trusted).toBe(false)
      expect(resolution.executablePath).toBeNull()
    } finally { await fs.rm(home, { recursive: true, force: true }) }
  })

  it('cancels only the addressed request and cleans up completed leases', async () => {
    process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = '1'
    const manager = new CliProcessManager(2, 2)
    const adapter = adapters(fakeRunner(async (input) => {
      const discovery = readyDiscoveryResult(input)
      if (discovery) return discovery
      return await new Promise((resolve) => {
      if (input.signal?.aborted) { resolve({ exitCode: 1, stdout: '', stderr: 'never expose', timedOut: false, cancelled: true }); return }
      input.signal?.addEventListener('abort', () => resolve({ exitCode: 1, stdout: '', stderr: 'never expose', timedOut: false, cancelled: true }), { once: true })
      if (input.stdin === 'second') setTimeout(() => resolve({ exitCode: 0, stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"second"}}', stderr: '', timedOut: false, cancelled: false }), 5)
      })
    }), manager).get('codex')!
    const first = adapter.infer({ requestId: 'request-one', prompt: 'first' })
    const second = adapter.infer({ requestId: 'request-two', prompt: 'second' })
    expect(adapter.cancel('request-one')).toBe(true)
    expect(adapter.cancel('request-one')).toBe(false)
    await expect(first).rejects.toThrow('cancelled')
    await expect(second).resolves.toMatchObject({ outputText: 'second' })
    expect(manager.hasActiveRequests()).toBe(false)
  })

  it('returns busy without queueing when the provider limit is reached and releases after a crash', async () => {
    process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE = '1'
    let release: (() => void) | undefined
    const manager = new CliProcessManager(1, 2)
    const adapter = adapters(fakeRunner(async (input) => {
      const discovery = readyDiscoveryResult(input)
      if (discovery) return discovery
      return await new Promise((resolve) => { release = () => resolve({ exitCode: 37, stdout: '', stderr: 'secret', timedOut: false, cancelled: false }) })
    }), manager).get('codex')!
    const first = adapter.infer({ requestId: 'crash-one', prompt: 'first' })
    await expect(adapter.infer({ requestId: 'crash-two', prompt: 'second' })).rejects.toThrow('busy')
    release!()
    await expect(first).rejects.toThrow('failed')
    expect(manager.hasActiveRequests('codex')).toBe(false)
  })
})

describe('spawn process boundary', () => {
  it('terminates a timed-out child without invoking a shell', async () => {
    const result = await new SpawnCliProcessRunner().run({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      cwd: process.cwd(), env: { PATH: process.env.PATH }, timeoutMs: 20, maxOutputBytes: 1024,
    })
    expect(result.timedOut).toBe(true)
  })

  it('settles cancellation and releases a child that ignores graceful termination', async () => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-cli-force-settle-'))
    try {
      const readyFile = path.join(temporary, 'ready.pid')
      const childCode = `const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid)); setInterval(() => {}, 10000);`
      const controller = new AbortController()
      const pending = new SpawnCliProcessRunner().run({
        command: process.execPath, args: ['-e', childCode], cwd: temporary,
        env: { PATH: process.env.PATH }, timeoutMs: 10_000, maxOutputBytes: 1024,
        signal: controller.signal,
      })
      const pid = await waitForRecordedPid(readyFile)
      const cancelledAt = Date.now()
      controller.abort()
      const result = await pending
      expect(result.cancelled).toBe(true)
      expect(Date.now() - cancelledAt).toBeLessThan(4_000)
      await expectProcessToStop(pid)
    } finally { await fs.rm(temporary, { recursive: true, force: true }) }
  }, 8_000)

  it.skipIf(process.platform === 'win32')('terminates the POSIX process group created by a timed-out parent', async () => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-cli-process-group-'))
    try {
      const pidFile = path.join(temporary, 'child.pid')
      const childCode = `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)']); fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); setInterval(() => {}, 10000);`
      const result = await new SpawnCliProcessRunner().run({
        command: process.execPath, args: ['-e', childCode], cwd: temporary, env: { PATH: process.env.PATH }, timeoutMs: 250, maxOutputBytes: 1024,
      })
      expect(result.timedOut).toBe(true)
      const pid = await waitForRecordedPid(pidFile)
      await expectProcessToStop(pid)
    } finally { await fs.rm(temporary, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === 'win32')('cleans up a helper left behind by a normally exiting parent', async () => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-cli-normal-exit-group-'))
    try {
      const pidFile = path.join(temporary, 'child.pid')
      const childCode = `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); process.exit(0);`
      const result = await new SpawnCliProcessRunner().run({
        command: process.execPath, args: ['-e', childCode], cwd: temporary, env: { PATH: process.env.PATH }, timeoutMs: 2_000, maxOutputBytes: 1024,
      })
      expect(result.exitCode).toBe(0)
      const pid = await waitForRecordedPid(pidFile)
      await expectProcessToStop(pid)
    } finally { await fs.rm(temporary, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform !== 'win32')('terminates a Windows parent and its test child through taskkill', async () => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'xyva-cli-process-tree-'))
    try {
      const pidFile = path.join(temporary, 'child.pid')
      const childCode = `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)']); fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); setInterval(() => {}, 10000);`
      const result = await new SpawnCliProcessRunner().run({
        command: process.execPath, args: ['-e', childCode], cwd: temporary, env: { PATH: process.env.PATH }, timeoutMs: 250, maxOutputBytes: 1024,
      })
      expect(result.timedOut).toBe(true)
      const pid = await waitForRecordedPid(pidFile)
      await expectProcessToStop(pid)
    } finally { await fs.rm(temporary, { recursive: true, force: true }) }
  })

  it('terminates a child when stdout or stderr exceeds its independent limit', async () => {
    const result = await new SpawnCliProcessRunner().run({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("a".repeat(4096)); process.stderr.write("b".repeat(4096)); setTimeout(() => {}, 5000)'],
      cwd: process.cwd(), env: { PATH: process.env.PATH }, timeoutMs: 2_000, maxStdoutBytes: 128, maxStderrBytes: 128,
    })
    expect(result.outputLimitExceeded).toBe(true)
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(128)
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(128)
  })
})
