import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { CliVersionManager } from './cli-version-manager.js'
import { TrustedCliCommandResolver } from './cli-command-resolver.js'
import { CliProcessManager } from './cli-process-manager.js'
import { SpawnCliProcessRunner } from './cli-process-runner.js'
import { ensureCliProfileHome } from './cli-profile-home.js'
import { NativeCliLoginTerminalLauncher, type CliLoginTerminalLauncher } from './cli-login-terminal.js'
import type {
  CliCommandResolver,
  CliDiscoveryOptions,
  CliDiscoveryStatus,
  CliInferenceRequest,
  CliInferenceResult,
  CliProcessRunner,
  CliProviderAdapter,
  CliProviderId,
  CliVersionStatus,
} from './cli-types.js'
import { isQaCliProviderGranted, withQaCliProviderGrantAtProcessStart } from '../config.js'

const MAX_PROMPT_BYTES = 32 * 1024
const MAX_OUTPUT_BYTES = 256 * 1024
const DISCOVERY_TIMEOUT_MS = 5_000
const INFERENCE_TIMEOUT_MS = 60_000
const AGY_DENIED_TOOL_PERMISSIONS = [
  'command(*)', 'read_file(*)', 'write_file(*)',
  'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)',
  'unsandboxed(*)',
] as const
const AUTHORIZED_REQUEST = Symbol('foundation-authorized-cli-request')
type InternalCliInferenceRequest = CliInferenceRequest & { [AUTHORIZED_REQUEST]?: true }

/** Trusted Foundation entry point. Call only after product, workspace and local grant checks. */
export function inferAuthorizedCli(adapter: CliProviderAdapter, request: CliInferenceRequest): Promise<CliInferenceResult> {
  if (!isCliProviderExecutionSupported(adapter.providerId)) return Promise.reject(new Error('CLI provider execution is not safely supported'))
  if (!isQaCliProviderGranted(adapter.providerId)) return Promise.reject(new Error('CLI provider is not locally granted'))
  if (!Number.isFinite(request.authorizationDeadlineMs) || request.authorizationDeadlineMs! <= performance.now()) return Promise.reject(new Error('CLI provider authorization expired'))
  return adapter.infer(Object.assign({ ...request }, { [AUTHORIZED_REQUEST]: true }) as InternalCliInferenceRequest)
}

type AdapterDefinition = {
  providerId: CliProviderId
  displayName: string
  command: string
  installCommand: string
  loginArgs: readonly string[] | null
  authenticationArgs: readonly string[] | null
  execution: 'codex' | 'claude' | 'agy'
}

const DEFINITIONS: readonly AdapterDefinition[] = [
  { providerId: 'codex', displayName: 'Codex CLI', command: 'codex', installCommand: 'npm install -g @openai/codex', loginArgs: ['-c', 'cli_auth_credentials_store=file', 'login', '--device-auth'], authenticationArgs: ['-c', 'cli_auth_credentials_store=file', 'login', 'status'], execution: 'codex' },
  { providerId: 'claude', displayName: 'Claude Code CLI', command: 'claude', installCommand: 'npm install -g @anthropic-ai/claude-code', loginArgs: ['auth', 'login'], authenticationArgs: ['auth', 'status'], execution: 'claude' },
  { providerId: 'agy', displayName: 'Google Antigravity CLI', command: 'agy', installCommand: 'Install Google Antigravity CLI using its official installer', loginArgs: ['login', '--no-browser'], authenticationArgs: ['login', '--status'], execution: 'agy' },
]

function safeEnvironment(isolatedHome?: string, trustedExecutablePath?: string): NodeJS.ProcessEnv {
  const keys = process.platform === 'win32'
    ? ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG']
    : ['PATH', 'TMPDIR', 'LANG']
  const trustedDirs = trustedExecutablePath
    ? process.platform === 'win32'
      ? [path.dirname(process.execPath), path.dirname(trustedExecutablePath), path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32')]
      : [path.dirname(process.execPath), path.dirname(trustedExecutablePath), '/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']
    : []
  const env = Object.fromEntries(keys.flatMap((key) => key === 'PATH'
    ? [[key, [...new Set(trustedDirs)].join(path.delimiter)]]
    : process.env[key] ? [[key, process.env[key]]] : []))
  if (!isolatedHome) return env
  return process.platform === 'win32'
    ? {
      ...env,
      USERPROFILE: isolatedHome,
      APPDATA: path.resolve(isolatedHome) === path.resolve(os.homedir()) && process.env.APPDATA
        ? process.env.APPDATA
        : path.join(isolatedHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.resolve(isolatedHome) === path.resolve(os.homedir()) && process.env.LOCALAPPDATA
        ? process.env.LOCALAPPDATA
        : path.join(isolatedHome, 'AppData', 'Local'),
      HOME: isolatedHome,
    }
    : {
      ...env,
      HOME: isolatedHome,
      XDG_CONFIG_HOME: path.resolve(isolatedHome) === path.resolve(os.homedir()) && process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME)
        ? process.env.XDG_CONFIG_HOME
        : path.join(isolatedHome, '.config'),
      XDG_CACHE_HOME: path.resolve(isolatedHome) === path.resolve(os.homedir()) && process.env.XDG_CACHE_HOME && path.isAbsolute(process.env.XDG_CACHE_HOME)
        ? process.env.XDG_CACHE_HOME
        : path.join(isolatedHome, '.cache'),
    }
}

function providerEnvironment(providerId: CliProviderId, trustedExecutablePath?: string, profileHome = ensureCliProfileHome): NodeJS.ProcessEnv {
  if (providerId !== 'codex' && providerId !== 'agy') return safeEnvironment(os.homedir(), trustedExecutablePath)
  const home = profileHome(providerId)
  return {
    ...safeEnvironment(home, trustedExecutablePath),
    ...(providerId === 'codex' ? { CODEX_HOME: home } : {}),
  }
}

function providerLoginEnvironment(providerId: CliProviderId, trustedExecutablePath?: string, profileHome = ensureCliProfileHome): NodeJS.ProcessEnv {
  const env = providerEnvironment(providerId, trustedExecutablePath, profileHome)
  if (providerId === 'codex' || process.platform === 'win32') return env
  const keys = providerId === 'claude' && process.platform === 'linux'
    ? ['TERM', 'DISPLAY', 'XAUTHORITY']
    : ['TERM']
  for (const key of keys) {
    const value = process.env[key]
    if (!value || value.length > 2_048 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) continue
    if (key === 'TERM' && !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u.test(value)) continue
    if (key === 'DISPLAY' && !/^[A-Za-z0-9._:/-]{1,128}$/u.test(value)) continue
    if (key === 'XAUTHORITY' && !path.isAbsolute(value)) continue
    env[key] = value
  }
  return env
}

function versionFromOutput(value: string): string | null {
  const match = value.match(/\b\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?\b/u)
  return match?.[0] || null
}

function codeFailure(result: { timedOut: boolean; cancelled: boolean; outputLimitExceeded?: boolean; exitCode: number | null }): string {
  if (result.cancelled) return 'cancelled'
  if (result.timedOut) return 'timed out'
  if (result.outputLimitExceeded) return 'exceeded output limit'
  return result.exitCode === null ? 'unavailable' : 'failed'
}

function safeDiagnostic(value: string): string {
  return value.replace(/(?:sk-[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+|Bearer\s+\S+)/giu, '[redacted]')
    .replace(/[\r\n\t]+/gu, ' ').slice(0, 240)
}

function hookPathPresentOrUnreadable(target: string): boolean {
  try {
    fs.lstatSync(target)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/** Fail closed when a documented AGY hook location exists or cannot be inspected. */
export function isAgyHookPreflightClear(homeDirectory = os.homedir(), workspaceDirectory?: string): boolean {
  try {
    if (hookPathPresentOrUnreadable(path.join(homeDirectory, '.gemini', 'config', 'hooks.json'))) return false
    if (workspaceDirectory && hookPathPresentOrUnreadable(path.join(workspaceDirectory, '.agents', 'hooks.json'))) return false
    const pluginRoot = path.join(homeDirectory, '.gemini', 'config', 'plugins')
    let entries: fs.Dirent[]
    try {
      const pluginRootStat = fs.lstatSync(pluginRoot)
      if (!pluginRootStat.isDirectory() || pluginRootStat.isSymbolicLink()) return false
      entries = fs.readdirSync(pluginRoot, { withFileTypes: true })
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
    return entries.every((entry) => !entry.isSymbolicLink() && (!entry.isDirectory() || !hookPathPresentOrUnreadable(path.join(pluginRoot, entry.name, 'hooks.json'))))
  } catch { return false }
}

export class GenericCliAdapter implements CliProviderAdapter {
  private lastLoginLaunchAt = 0
  private loginLaunchInFlight = false
  public constructor(
    private readonly definition: AdapterDefinition,
    private readonly runner: CliProcessRunner = new SpawnCliProcessRunner(),
    private readonly versions: CliVersionManager = new CliVersionManager(),
    private readonly resolver: CliCommandResolver = new TrustedCliCommandResolver(),
    private readonly processes: CliProcessManager = new CliProcessManager(),
    private readonly loginTerminal: CliLoginTerminalLauncher = new NativeCliLoginTerminalLauncher(),
    private readonly profileHome: typeof ensureCliProfileHome = ensureCliProfileHome,
  ) {}

  public get providerId(): CliProviderId { return this.definition.providerId }

  public async discover(signal?: AbortSignal, options: CliDiscoveryOptions = {}): Promise<CliDiscoveryStatus> {
    const resolved = await this.resolver.resolve(this.definition.command)
    if (!resolved.trusted || !resolved.executablePath) {
      return this.status(this.versions.status(this.providerId, null), false, 'unavailable', resolved.detail, null)
    }
    const result = await this.runner.run({
      command: resolved.executablePath,
      args: ['--version'], cwd: os.tmpdir(), env: safeEnvironment(undefined, resolved.executablePath), signal, timeoutMs: DISCOVERY_TIMEOUT_MS, maxOutputBytes: 4_096,
    })
    const installedVersion = result.exitCode === 0 && !result.timedOut && !result.cancelled
      ? versionFromOutput(`${result.stdout}\n${result.stderr}`)
      : null
    const version = this.versions.status(this.providerId, installedVersion)
    if (!installedVersion) return this.status(version, false, 'unavailable', 'Trusted CLI could not be executed.', resolved.installationKind)
    if (!version.supported) return this.status(version, true, 'unsupported_version', 'Installed CLI version is outside the supported matrix.', resolved.installationKind)
    if (options.checkAuthentication !== true) {
      return this.status(version, true, 'authentication_unknown', 'CLI is installed; authentication was not checked.', resolved.installationKind)
    }
    const authentication = await this.authenticationStatus(resolved.executablePath, signal)
    const executionBlocked = !isCliProviderExecutionSupported(this.providerId)
    const readiness = executionBlocked
      ? 'unavailable'
      : authentication === 'authenticated'
      ? 'ready'
      : authentication === 'not_authenticated'
        ? 'login_required'
        : 'authentication_unknown'
    return {
      ...this.status(version, true, readiness, executionBlocked
        ? `${this.definition.displayName} is installed, but product inference is unavailable until process, hook, and credential isolation are verified.`
        : authentication === 'authenticated' ? 'CLI is installed and authenticated.' : authentication === 'not_authenticated' ? 'CLI is installed; login is required.' : 'CLI is installed; authentication was not confirmed.', resolved.installationKind),
      authentication,
    }
  }

  public async getReadiness(): Promise<CliDiscoveryStatus> { return this.discover(undefined, { checkAuthentication: true }) }

  public async beginLogin(): Promise<{ started: boolean; detail: string }> {
    if (!this.definition.loginArgs) return { started: false, detail: 'This provider does not expose a verified login command.' }
    if (this.loginLaunchInFlight) return { started: false, detail: 'A provider login launch is already in progress.' }
    if (Date.now() - this.lastLoginLaunchAt < 30_000) return { started: false, detail: 'A provider login was opened recently; wait before starting another.' }
    this.loginLaunchInFlight = true
    try {
      const status = await this.discover(undefined, { checkAuthentication: true })
      if (!status.installed || !status.version.supported) return { started: false, detail: 'The provider CLI is unavailable or unsupported.' }
      if (status.authentication === 'authenticated') return { started: false, detail: 'The provider CLI is already authenticated.' }
      const resolved = await this.resolver.resolve(this.definition.command)
      if (!resolved.trusted || !resolved.executablePath) return { started: false, detail: 'The provider CLI executable is not trusted.' }
      const loginEnvironment = providerLoginEnvironment(this.providerId, resolved.executablePath, this.profileHome)
      const started = await this.loginTerminal.launch(this.providerId, resolved.executablePath, this.definition.loginArgs, loginEnvironment)
      if (started) this.lastLoginLaunchAt = Date.now()
      return started
        ? { started: true, detail: 'The official provider CLI login was opened in the local terminal.' }
        : { started: false, detail: 'No supported local terminal could be opened.' }
    } finally { this.loginLaunchInFlight = false }
  }

  public async listModels(): Promise<string[]> {
    if (this.definition.execution !== 'agy' || !isCliProviderExecutionSupported(this.providerId)) return []
    const resolved = await this.resolver.resolve(this.definition.command)
    if (!resolved.trusted || !resolved.executablePath) return []
    const result = await this.runner.run({
      command: resolved.executablePath, args: ['models'], cwd: os.tmpdir(),
      env: providerEnvironment(this.providerId, resolved.executablePath, this.profileHome),
      timeoutMs: DISCOVERY_TIMEOUT_MS, maxOutputBytes: 16_384,
    })
    if (result.exitCode !== 0 || result.timedOut || result.cancelled || result.outputLimitExceeded) return []
    return [...new Set(result.stdout.split(/\r?\n/u).map((line) => line.trim().split(/\s+/u)[0]).filter((model) => /^(?:gemini|claude)-[A-Za-z0-9._:-]{1,120}$/u.test(model)))].slice(0, 64)
  }

  public async infer(request: CliInferenceRequest): Promise<CliInferenceResult> {
    if (this.providerId === 'agy' && !isCliProviderExecutionSupported(this.providerId)) {
      throw new Error('AGY inference is disabled because no verified per-invocation lifecycle-hook isolation is available')
    }
    const adapterTestMode = process.env.NODE_ENV === 'test' && (
      process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_TEST_MODE === '1'
      || (this.providerId === 'codex' && process.env.XYVA_AGENT_ENABLE_CODEX_CLI_TEST_MODE === '1')
    )
    if ((request as InternalCliInferenceRequest)[AUTHORIZED_REQUEST] !== true && !adapterTestMode) {
      throw new Error(`${this.definition.displayName} inference is disabled pending compliance approval`)
    }
    if (typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.includes('\0') || Buffer.byteLength(request.prompt, 'utf8') > (this.definition.execution === 'agy' ? 8 * 1024 : MAX_PROMPT_BYTES)) {
      throw new Error('Invalid CLI inference request')
    }
    if (request.modelId !== undefined && (typeof request.modelId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(request.modelId))) throw new Error('Invalid CLI model ID')
    const lease = this.processes.acquire(this.providerId, request.requestId)
    if (request.signal?.aborted) { lease.release(); throw new Error('CLI inference cancelled') }
    const abort = () => this.processes.cancel(lease.requestId)
    request.signal?.addEventListener('abort', abort, { once: true })
    let taskDirectory: string | undefined
    try {
      const readiness = await this.discover(lease.signal, { checkAuthentication: true })
      if (lease.signal.aborted) throw new Error('CLI inference cancelled')
      if (!readiness.installed) throw new Error('CLI executable is unavailable or untrusted')
      if (!readiness.version.supported) throw new Error('CLI version is unsupported')
      if (readiness.authentication !== 'authenticated') throw new Error('CLI is not authenticated')
      const resolved = await this.resolver.resolve(this.definition.command)
      if (!resolved.trusted || !resolved.executablePath) throw new Error('CLI executable is unavailable or untrusted')
      // Inspect the exact private profile passed to the CLI. Checking the
      // user's ordinary HOME here would miss hooks in the isolated profile
      // and would block on files the child process never loads.
      const executionEnvironment = providerEnvironment(this.providerId, resolved.executablePath, this.profileHome)
      taskDirectory = fs.mkdtempSync(path.join(os.tmpdir(), `xyva-${this.providerId}-task-`))
      if (this.providerId === 'agy' && !isAgyHookPreflightClear(executionEnvironment.HOME, taskDirectory)) {
        throw new Error('AGY inference is disabled because hook preflight found hooks or an unreadable layout')
      }
      const invocation = this.executionInvocation(taskDirectory, request.modelId)
      // Native provider auth remains local in its XYVA-owned private profile;
      // no credentials are copied from another profile or sent to QA Studio.
      if (this.definition.execution === 'codex') {
        // Codex can load MCP entries from managed and system configuration
        // even when its user config is ignored. Inspect the effective registry
        // immediately before inference and block on any entry or uncertainty.
        const mcpResult = await this.runner.run({
          command: resolved.executablePath,
          args: ['mcp', 'list', '--json'],
          cwd: taskDirectory,
          env: executionEnvironment,
          signal: lease.signal,
          timeoutMs: DISCOVERY_TIMEOUT_MS,
          maxOutputBytes: 16_384,
        })
        if (mcpResult.timedOut || mcpResult.cancelled || mcpResult.outputLimitExceeded || mcpResult.exitCode !== 0) {
          throw new Error('Codex MCP isolation could not be verified')
        }
        try {
          const configuredServers: unknown = JSON.parse(mcpResult.stdout)
          if (!Array.isArray(configuredServers) || configuredServers.length > 0) throw new Error('configured MCP servers')
        } catch { throw new Error('Codex MCP isolation could not be verified') }
      }
      const start = () => this.runner.run({
        command: resolved.executablePath!, args: invocation,
        cwd: taskDirectory!, env: executionEnvironment, stdin: this.executionInput(request.prompt), signal: lease.signal, timeoutMs: INFERENCE_TIMEOUT_MS, maxStdoutBytes: MAX_OUTPUT_BYTES, maxStderrBytes: MAX_OUTPUT_BYTES,
      })
      const result = (request as InternalCliInferenceRequest)[AUTHORIZED_REQUEST] === true
        ? await withQaCliProviderGrantAtProcessStart(this.providerId, request.authorizationDeadlineMs!, start)
        : await start()
      if (result.cancelled) throw new Error('CLI inference cancelled')
      if (result.timedOut) throw new Error('CLI inference timed out')
      if (result.outputLimitExceeded) throw new Error('CLI inference exceeded output limit')
      if (result.exitCode !== 0) {
        const diagnostic = safeDiagnostic(result.stderr || result.stdout)
        throw new Error(`CLI inference failed (exit ${result.exitCode ?? 'unknown'}): ${diagnostic || 'no diagnostic output'}`)
      }
      const parsed = this.definition.execution === 'codex'
        ? parseCodexJsonl(result.stdout)
        : this.definition.execution === 'claude'
          ? parseClaudeJson(result.stdout)
          : parseAgyJson(result.stdout)
      if (!parsed.outputText) throw new Error('CLI inference returned no output')
      return parsed
    } finally {
      request.signal?.removeEventListener('abort', abort)
      lease.release()
      if (taskDirectory) fs.rmSync(taskDirectory, { recursive: true, force: true })
    }
  }

  public cancel(requestId: string): boolean {
    return this.processes.cancel(requestId)
  }

  public cancelProvider(): number {
    return this.processes.cancelProvider(this.providerId)
  }

  public async getVersionStatus(): Promise<CliVersionStatus> { return (await this.discover()).version }

  private async authenticationStatus(command: string, signal?: AbortSignal): Promise<CliDiscoveryStatus['authentication']> {
    if (!this.definition.authenticationArgs) return 'not_checked'
    const authEnvironment = providerEnvironment(this.providerId, command, this.profileHome)
    const result = await this.runner.run({
      command, args: this.definition.authenticationArgs, cwd: os.tmpdir(), env: authEnvironment, signal, timeoutMs: DISCOVERY_TIMEOUT_MS, maxOutputBytes: 4_096,
    })
    if (result.timedOut || result.cancelled || result.outputLimitExceeded) return 'unavailable'
    const output = `${result.stdout}\n${result.stderr}`
    if (/not logged|not authenticated|logged out|not signed in/iu.test(output)) return 'not_authenticated'
    if (this.providerId === 'claude') {
      try {
        const status = JSON.parse(result.stdout) as Record<string, unknown>
        if (typeof status.loggedIn === 'boolean') return status.loggedIn ? 'authenticated' : 'not_authenticated'
      } catch { return 'unavailable' }
      return 'unavailable'
    }
    if (result.exitCode === 0) return 'authenticated'
    return 'unavailable'
  }

  private status(version: CliVersionStatus, executable: boolean, readiness: CliDiscoveryStatus['readiness'], detail: string, installationKind: CliDiscoveryStatus['installationKind']): CliDiscoveryStatus {
    return {
      providerId: this.providerId, displayName: this.definition.displayName, command: this.definition.command,
      installed: executable, executable, installationKind: executable ? installationKind : null,
      authentication: executable ? 'not_checked' : 'unavailable', readiness, version,
      loginCommand: this.definition.loginArgs ? `${this.definition.command} ${this.definition.loginArgs.join(' ')}` : null,
      installCommand: this.definition.installCommand, detail,
    }
  }

  private executionInvocation(taskDirectory: string, modelId?: string): readonly string[] {
    if (this.definition.execution === 'codex') {
      return ['--ask-for-approval', 'never', 'exec', '--ephemeral', '--ignore-user-config', '--disable', 'hooks', '--disable', 'plugins', '--ignore-rules', '--skip-git-repo-check', '--json',
        '-c', 'cli_auth_credentials_store=file',
        '-c', 'default_permissions="xyva_cli"',
        '-c', 'permissions.xyva_cli.extends=":read-only"',
        '-c', 'permissions.xyva_cli.filesystem.:root="deny"',
        '-c', 'permissions.xyva_cli.filesystem.:minimal="read"',
        '-c', 'permissions.xyva_cli.network.enabled=false',
        '-c', 'web_search="disabled"',
        '-c', 'agents.enabled=false',
        ...(modelId ? ['--model', modelId] : []), '-C', taskDirectory, '-']
    }
    if (this.definition.execution === 'claude') {
      return ['-p', '--output-format', 'json', '--no-session-persistence', '--tools', '', '--disallowedTools', 'mcp__*', '--restricted', '--permission-prompts', 'none', ...(modelId ? ['--model', modelId] : [])]
    }
    const settings = JSON.stringify({ permissions: { deny: AGY_DENIED_TOOL_PERMISSIONS } })
      return ['--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json', '--sandbox', '--settings', settings, '--no-server', ...(modelId ? ['--model', modelId] : [])]
  }

  private executionInput(prompt: string): string {
    return this.definition.execution === 'agy'
      ? `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
      : prompt
  }
}

/** A provider may be discoverable before its command profile is safe to run. */
export function isCliProviderExecutionSupported(providerId: CliProviderId, platform: NodeJS.Platform = process.platform): boolean {
  // AGY hooks are loaded from independent global, workspace and plugin files.
  // A preflight cannot bind those mutable files to process startup, and AGY
  // exposes no documented session flag that disables every hook source.
  // Keep discovery/login available, but fail closed for product inference.
  // Claude's --restricted mode still permits hooks/plugins and MCP servers
  // supplied through enabled configuration sources. Keep product inference
  // disabled until startup isolation is demonstrated for the supported CLI.
  return providerId === 'codex' && platform !== 'win32'
}

function parseCodexJsonl(stdout: string): CliInferenceResult {
  let outputText = ''
  let inputTokens: number | null = null
  let outputTokens: number | null = null
  for (const line of stdout.split(/\r?\n/u)) {
    try {
      const item = JSON.parse(line) as Record<string, unknown>
      if (item.type === 'item.completed' && item.item && typeof item.item === 'object') {
        const message = item.item as Record<string, unknown>
        if (message.type === 'agent_message' && typeof message.text === 'string') outputText = message.text
      }
      if (item.type === 'turn.completed' && item.usage && typeof item.usage === 'object') {
        const usage = item.usage as Record<string, unknown>
        inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : null
        outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : null
      }
    } catch { /* JSONL may contain harmless CLI notices; they are not surfaced. */ }
  }
  return { outputText, inputTokens, outputTokens }
}

function parseClaudeJson(stdout: string): CliInferenceResult {
  try {
    const value = JSON.parse(stdout) as Record<string, unknown>
    const outputText = typeof value.result === 'string' ? value.result : ''
    const usage = value.usage && typeof value.usage === 'object' ? value.usage as Record<string, unknown> : {}
    return {
      outputText,
      inputTokens: typeof usage.input_tokens === 'number' && Number.isSafeInteger(usage.input_tokens) && usage.input_tokens >= 0 ? usage.input_tokens : null,
      outputTokens: typeof usage.output_tokens === 'number' && Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0 ? usage.output_tokens : null,
    }
  } catch { return { outputText: '', inputTokens: null, outputTokens: null } }
}

function parseAgyJson(stdout: string): CliInferenceResult {
  let finalResult: Record<string, unknown> | null = null
  for (const line of stdout.split(/\r?\n/u)) {
    try {
      const event = JSON.parse(line) as Record<string, unknown>
      if (event.event === 'result' && event.result && typeof event.result === 'object') finalResult = event.result as Record<string, unknown>
    } catch { /* Ignore malformed notices; only the final validated result is surfaced. */ }
  }
  if (!finalResult || finalResult.status !== 'SUCCESS') return { outputText: '', inputTokens: null, outputTokens: null }
  const outputText = typeof finalResult.response === 'string' ? finalResult.response : ''
  const usage = finalResult.usage && typeof finalResult.usage === 'object' ? finalResult.usage as Record<string, unknown> : {}
  return {
    outputText,
    inputTokens: typeof usage.input_tokens === 'number' && Number.isSafeInteger(usage.input_tokens) && usage.input_tokens >= 0 ? usage.input_tokens : null,
    outputTokens: typeof usage.output_tokens === 'number' && Number.isSafeInteger(usage.output_tokens) && usage.output_tokens >= 0 ? usage.output_tokens : null,
  }
}

export function createCliAdapters(
  runner?: CliProcessRunner,
  options: { resolver?: CliCommandResolver; processes?: CliProcessManager; loginTerminal?: CliLoginTerminalLauncher; profileHome?: typeof ensureCliProfileHome } = {},
): Map<CliProviderId, CliProviderAdapter> {
  const processes = options.processes || new CliProcessManager()
  return new Map(DEFINITIONS.map((definition) => [definition.providerId, new GenericCliAdapter(definition, runner, undefined, options.resolver, processes, options.loginTerminal, options.profileHome)]))
}
