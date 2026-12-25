// @vitest-environment node

import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { validateProviderCliCapabilitiesOutcomeV1 } from '../../packages/contracts/src/providers/cli-v1.js'

vi.mock('../../packages/agent/src/license.js', () => ({
  checkLicenseGuard: () => ({ allowed: true, tier: 'test' }),
  getLicenseStatus: () => ({ allowed: true, tier: 'test' }),
}))

import { registerAllHandlers } from '../../packages/agent/src/bridge/register-handlers.js'
import { handleWsMessage, resetHandlers, setBridgeConnectionContext } from '../../packages/agent/src/bridge/ws-handler.js'
import { setQaCliProviderGrant } from '../../packages/agent/src/config.js'
import { createCliAdapters, inferAuthorizedCli, isCliProviderExecutionSupported } from '../../packages/agent/src/providers/cli-adapters.js'
import type { CliCommandResolver, CliProcessRunner, CliProviderAdapter } from '../../packages/agent/src/providers/cli-types.js'

class FakeWebSocket extends EventEmitter {
  readonly OPEN = 1
  readonly sent: string[] = []
  readyState = this.OPEN
  send(value: string): void { this.sent.push(value) }
}

const previousStateDirectory = process.env.XYVA_AGENT_STATE_DIR
const previousFeature = process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE
const previousTestFeature = process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE_TEST_MODE
const stateDirectories: string[] = []

afterEach(() => {
  resetHandlers()
  vi.restoreAllMocks()
  if (previousStateDirectory === undefined) delete process.env.XYVA_AGENT_STATE_DIR
  else process.env.XYVA_AGENT_STATE_DIR = previousStateDirectory
  if (previousFeature === undefined) delete process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE
  else process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE = previousFeature
  if (previousTestFeature === undefined) delete process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE_TEST_MODE
  else process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE_TEST_MODE = previousTestFeature
  for (const directory of stateDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function response(socket: FakeWebSocket, id: string): Record<string, unknown> | undefined {
  return socket.sent.map((entry) => JSON.parse(entry) as Record<string, unknown>).find((entry) => entry.id === id)
}

function authorizeQa(socket: FakeWebSocket): void {
  setBridgeConnectionContext(socket as unknown as WebSocket, { capability: 'qa-studio.full-bridge', sessionFamilyId: 'A'.repeat(43) })
}

function authorizeFlow(socket: FakeWebSocket): void {
  setBridgeConnectionContext(socket as unknown as WebSocket, { capability: 'provider-bridge.v1', sessionFamilyId: 'B'.repeat(43) })
}

function grantCli(provider = 'codex'): void {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-provider-cli-bridge-'))
  stateDirectories.push(parent)
  process.env.XYVA_AGENT_STATE_DIR = path.join(parent, 'state')
  setQaCliProviderGrant(provider, true)
  process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE = '1'
}

function discovery(providerId: 'codex' | 'claude' | 'agy' = 'codex') {
  return {
    providerId, displayName: providerId, command: providerId, installed: true, executable: true,
    installationKind: 'system' as const, authentication: 'authenticated' as const, readiness: 'ready' as const,
    version: { installedVersion: '0.1.0', supported: true, minimumVersion: '0.1.0', updateStatus: 'current' as const, updateCommand: null },
    loginCommand: null, installCommand: 'not-used', detail: 'synthetic',
  }
}

function fakeRegistry(adapter: Partial<CliProviderAdapter>) {
  const fullAdapter = {
    providerId: 'codex' as const,
    discover: async () => discovery(), getReadiness: async () => discovery(), beginLogin: async () => ({ started: false, detail: 'disabled' }),
    listModels: async () => [], getVersionStatus: async () => discovery().version,
    cancel: () => false, infer: async () => ({ outputText: 'synthetic', inputTokens: 1, outputTokens: 1 }),
    ...adapter,
  } as CliProviderAdapter
  return { get: (providerId: string) => providerId === 'codex' ? fullAdapter : undefined, status: async () => [discovery()] }
}

function registerTestHandlers(options: Parameters<typeof registerAllHandlers>[0] = {}): void {
  registerAllHandlers({ cliGrantValidator: async () => Number.MAX_SAFE_INTEGER, ...options })
}

async function call(socket: FakeWebSocket, id: string, method: string, args: unknown[]): Promise<void> {
  await handleWsMessage(socket as unknown as WebSocket, { type: 'call', id, method, protocolVersion: 1, args })
}

describe('provider CLI bridge v1', () => {
  it('is unavailable without a product context and unavailable to Flow', async () => {
    registerTestHandlers({ cliRegistry: fakeRegistry({}) })
    const unpaired = new FakeWebSocket()
    await call(unpaired, 'unpaired', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-1' }])
    expect(response(unpaired, 'unpaired')).toMatchObject({ ok: false, error: 'Bridge method unavailable' })

    const flow = new FakeWebSocket()
    authorizeFlow(flow)
    await call(flow, 'flow', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-2' }])
    expect(response(flow, 'flow')).toMatchObject({ ok: false, error: 'Bridge method unavailable' })
  })

  it('lets the QA bridge revoke local CLI consent but not create it remotely', async () => {
    grantCli('codex')
    const socket = new FakeWebSocket(); authorizeQa(socket)
    const cancelProvider = vi.fn(() => 1)
    registerTestHandlers({ cliRegistry: fakeRegistry({ cancelProvider }) })
    await call(socket, 'revoke-codex', 'providerCliSetGrantV1', [{ schemaVersion: 1, requestId: 'grant-1', providerId: 'codex', enabled: false }])
    expect(response(socket, 'revoke-codex')).toMatchObject({ ok: true, data: { status: 'completed', providerId: 'codex', enabled: false } })
    expect(cancelProvider).toHaveBeenCalledOnce()
    await call(socket, 'grant-agy', 'providerCliSetGrantV1', [{ schemaVersion: 1, requestId: 'grant-2', providerId: 'agy', enabled: true }])
    expect(response(socket, 'grant-agy')).toMatchObject({ ok: true, data: { status: 'failed', code: 'invalid_request' } })

    const flow = new FakeWebSocket(); authorizeFlow(flow)
    await call(flow, 'unauthorized-grant', 'providerCliSetGrantV1', [{ schemaVersion: 1, requestId: 'grant-3', providerId: 'codex', enabled: true }])
    expect(response(flow, 'unauthorized-grant')).toMatchObject({ ok: false, error: 'Bridge method unavailable' })
  })

  it('lets an authenticated QA bridge user explicitly start the installed provider login without a use grant', async () => {
    grantCli('codex')
    setQaCliProviderGrant('codex', false)
    const beginLogin = vi.fn(async () => ({ started: true, detail: 'generic local-terminal status' }))
    registerTestHandlers({ cliRegistry: fakeRegistry({ beginLogin }) })
    const socket = new FakeWebSocket(); authorizeQa(socket)
    await call(socket, 'login', 'providerCliBeginLoginV1', [{ schemaVersion: 1, requestId: 'login-codex', providerId: 'codex' }])
    expect(response(socket, 'login')).toEqual({ type: 'result', id: 'login', protocolVersion: 1, ok: true, data: { schemaVersion: 1, status: 'started', requestId: 'login-codex', providerId: 'codex' } })
    expect(beginLogin).toHaveBeenCalledOnce()

    const flow = new FakeWebSocket(); authorizeFlow(flow)
    await call(flow, 'unauthorized-login', 'providerCliBeginLoginV1', [{ schemaVersion: 1, requestId: 'login-claude', providerId: 'claude' }])
    expect(response(flow, 'unauthorized-login')).toMatchObject({ ok: false, error: 'Bridge method unavailable' })
    expect(beginLogin).toHaveBeenCalledOnce()
  })

  it('reports persisted local consent separately so the dashboard can revoke it while execution is disabled', async () => {
    grantCli('codex')
    delete process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE
    registerTestHandlers({ cliRegistry: fakeRegistry({}) })
    const socket = new FakeWebSocket(); authorizeQa(socket)
    await call(socket, 'cap-disabled', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-disabled-1', capabilityRevision: 2 }])
    const codex = response(socket, 'cap-disabled').data.capabilities.find((entry: { providerId: string }) => entry.providerId === 'codex')
    expect(codex).toMatchObject({ enabled: false, locallyGranted: true })
    await call(socket, 'revoke-disabled', 'providerCliSetGrantV1', [{ schemaVersion: 1, requestId: 'revoke-disabled-1', providerId: 'codex', enabled: false }])
    expect(response(socket, 'revoke-disabled')).toMatchObject({ data: { status: 'completed', enabled: false } })
  })

  it('keeps revision 2 strict-client compatible and binds revision 3 to the bridge session', async () => {
    grantCli('codex')
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE = '1'
    registerTestHandlers({ cliRegistry: fakeRegistry({}) })
    const socket = new FakeWebSocket(); authorizeQa(socket)
    await call(socket, 'cap-v2', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-v2', capabilityRevision: 2 }])
    await call(socket, 'cap-v3', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-v3', capabilityRevision: 3 }])
    const revision2 = response(socket, 'cap-v2')?.data
    const revision3 = response(socket, 'cap-v3')?.data
    expect(revision2).not.toHaveProperty('sessionBinding')
    expect(revision2).toMatchObject({ capabilities: expect.arrayContaining([expect.objectContaining({ providerId: 'codex', enabled: true, inferenceAvailable: false, loginAvailable: true, locallyGranted: true })]) })
    expect(revision3).toMatchObject({ sessionBinding: 'A'.repeat(43), capabilities: expect.arrayContaining([expect.objectContaining({ providerId: 'codex', inferenceAvailable: true })]) })
  })

  it('does not execute authentication probes before bridge opt-in and performs only one probe after opt-in', async () => {
    const discover = vi.fn(async () => discovery('codex'))
    const socket = new FakeWebSocket(); authorizeQa(socket)
    registerTestHandlers({ cliRegistry: fakeRegistry({ discover }) })
    await call(socket, 'cap-disabled', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-disabled-auth', capabilityRevision: 2 }])
    expect(discover).not.toHaveBeenCalled()

    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE = '1'
    await call(socket, 'cap-enabled', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-enabled-auth', capabilityRevision: 2 }])
    expect(discover).toHaveBeenCalledOnce()
    expect(discover).toHaveBeenCalledWith(undefined, { checkAuthentication: true })
    await call(socket, 'cap-enabled-refresh', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-enabled-auth-2', capabilityRevision: 2 }])
    expect(discover).toHaveBeenCalledOnce()
  })

  it('is default-deny until both local feature activation and QA consent exist', async () => {
    const socket = new FakeWebSocket()
    authorizeQa(socket)
    registerTestHandlers({ cliRegistry: fakeRegistry({}) })
    await call(socket, 'disabled', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'infer-1', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    expect(response(socket, 'disabled')).toMatchObject({ ok: true, data: { status: 'failed', code: 'feature_disabled' } })

    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-provider-cli-bridge-'))
    stateDirectories.push(parent)
    process.env.XYVA_AGENT_STATE_DIR = path.join(parent, 'state')
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE_TEST_MODE = '1'
    await call(socket, 'not-granted', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'infer-2', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    expect(response(socket, 'not-granted')).toMatchObject({ ok: true, data: { status: 'failed', code: 'feature_disabled' } })
    process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE = '1'
    await call(socket, 'not-granted-after-opt-in', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'infer-3', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    expect(response(socket, 'not-granted-after-opt-in')).toMatchObject({ ok: true, data: { status: 'failed', code: 'product_not_authorized' } })
  })

  it('rejects direct Foundation inference without a local provider grant', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-provider-cli-direct-'))
    stateDirectories.push(parent)
    process.env.XYVA_AGENT_STATE_DIR = path.join(parent, 'state')
    const adapter = fakeRegistry({}).get('codex')!
    await expect(inferAuthorizedCli(adapter, { requestId: 'direct-no-grant', prompt: 'synthetic' })).rejects.toThrow('not locally granted')
  })

  it('rechecks local consent immediately before starting an authorized CLI process', async () => {
    grantCli()
    let resolverCalls = 0
    const resolver: CliCommandResolver = {
      async resolve(command) {
        resolverCalls += 1
        if (resolverCalls === 2) setQaCliProviderGrant('codex', false)
        return { command, executablePath: command, installationKind: 'npm-global', trusted: true, detail: 'synthetic' }
      },
    }
    let inferenceStarted = false
    const runner: CliProcessRunner = {
      async run(input) {
        if (input.args.length === 1 && input.args[0] === '--version') return { exitCode: 0, stdout: 'codex-cli 0.162.1', stderr: '', timedOut: false, cancelled: false }
        if (input.args.includes('login') && input.args.includes('status')) return { exitCode: 0, stdout: 'logged in', stderr: '', timedOut: false, cancelled: false }
        if (input.args.join(' ') === 'mcp list --json') return { exitCode: 0, stdout: '[]', stderr: '', timedOut: false, cancelled: false }
        inferenceStarted = true
        return { exitCode: 0, stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"unexpected"}}', stderr: '', timedOut: false, cancelled: false }
      },
    }
    const adapter = createCliAdapters(runner, { resolver, profileHome: (providerId) => path.join(os.tmpdir(), `xyva-revoke-race-${providerId}`) }).get('codex')!
    await expect(inferAuthorizedCli(adapter, { requestId: 'revoke-race', prompt: 'synthetic', authorizationDeadlineMs: Number.MAX_SAFE_INTEGER })).rejects.toThrow('grant was revoked')
    expect(resolverCalls).toBe(2)
    expect(inferenceStarted).toBe(false)
  })

  it('does not start inference when the signed-grant lease expires during readiness', async () => {
    grantCli()
    let authProbeStarted = false
    let inferenceStarted = false
    const runner: CliProcessRunner = {
      async run(input) {
        if (input.args.length === 1 && input.args[0] === '--version') return { exitCode: 0, stdout: 'codex-cli 0.162.1', stderr: '', timedOut: false, cancelled: false }
        if (input.args.includes('login') && input.args.includes('status')) {
          authProbeStarted = true
          await new Promise((resolve) => setTimeout(resolve, 300))
          return { exitCode: 0, stdout: 'logged in', stderr: '', timedOut: false, cancelled: false }
        }
        if (input.args.join(' ') === 'mcp list --json') return { exitCode: 0, stdout: '[]', stderr: '', timedOut: false, cancelled: false }
        inferenceStarted = true
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false }
      },
    }
    const resolver: CliCommandResolver = { async resolve(command) { return { command, executablePath: command, installationKind: 'npm-global', trusted: true, detail: 'synthetic' } } }
    const adapter = createCliAdapters(runner, { resolver, profileHome: (providerId) => path.join(os.tmpdir(), `xyva-expired-lease-${providerId}`) }).get('codex')!
    await expect(inferAuthorizedCli(adapter, { requestId: 'expired-during-readiness', prompt: 'synthetic', authorizationDeadlineMs: performance.now() + 250 })).rejects.toThrow('grant was revoked or expired')
    expect(authProbeStarted).toBe(true)
    expect(inferenceStarted).toBe(false)
  })

  it('fails closed without credentials or an injected grant validator, even in test mode', async () => {
    grantCli()
    const infer = vi.fn(async () => ({ outputText: 'must not run', inputTokens: 0, outputTokens: 0 }))
    registerAllHandlers({ cliRegistry: fakeRegistry({ infer }) })
    const socket = new FakeWebSocket(); authorizeQa(socket)
    await call(socket, 'missing-validator', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'missing-validator', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    expect(response(socket, 'missing-validator')).toMatchObject({ ok: true, data: { status: 'failed', code: 'product_not_authorized' } })
    expect(infer).not.toHaveBeenCalled()
  })

  it('only authorizes AGY inference when native hook isolation is proven', async () => {
    grantCli('agy')
    const infer = vi.fn(async () => ({ outputText: 'AGY synthetic answer', inputTokens: null, outputTokens: null }))
    const adapter = { providerId: 'agy', infer } as unknown as CliProviderAdapter
    expect(isCliProviderExecutionSupported('agy')).toBe(false)
    expect(isCliProviderExecutionSupported('codex', 'win32')).toBe(false)
    expect(isCliProviderExecutionSupported('codex', 'darwin')).toBe(true)
    await expect(inferAuthorizedCli(adapter, { requestId: 'agy-blocked', prompt: 'synthetic' })).rejects.toThrow('not safely supported')
    expect(infer).not.toHaveBeenCalled()
  })

  it('does not advertise AGY model selection or query its model command while inference is disabled', async () => {
    grantCli('agy')
    const listModels = vi.fn(async () => ['gemini-4-neon-high'])
    const agyAdapter = {
      providerId: 'agy',
      discover: async () => discovery('agy'),
      listModels,
    } as unknown as CliProviderAdapter
    registerTestHandlers({ cliRegistry: {
      get: (providerId: string) => providerId === 'agy' ? agyAdapter : undefined,
      status: async () => [discovery('agy')],
    } as never })
    const socket = new FakeWebSocket()
    authorizeQa(socket)
    await call(socket, 'agy-capabilities', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'agy-cap-1', capabilityRevision: 2 }])
    expect(response(socket, 'agy-capabilities')).toMatchObject({ ok: true, data: { capabilities: expect.arrayContaining([
      expect.objectContaining({ providerId: 'agy', modelSelectionAvailable: false, inferenceAvailable: false, sandboxModeSupported: false }),
    ]) } })
    expect(listModels).not.toHaveBeenCalled()
  })

  it('uses a fake adapter, reports capabilities, and excludes caller-controlled process data', async () => {
    grantCli()
    const infer = vi.fn(async () => ({ outputText: 'synthetic answer', inputTokens: 2, outputTokens: 3 }))
    registerTestHandlers({ cliRegistry: fakeRegistry({ infer }) })
    const socket = new FakeWebSocket()
    authorizeQa(socket)
    await call(socket, 'capabilities', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-1', capabilityRevision: 2 }])
    await call(socket, 'infer', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'infer-1', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic prompt' }])
    expect(response(socket, 'capabilities')).toMatchObject({ ok: true, data: { status: 'completed', capabilities: expect.arrayContaining([expect.objectContaining({ providerId: 'codex', enabled: true, inferenceAvailable: false, loginAvailable: true, locallyGranted: true, modes: ['read_only'] }), expect.objectContaining({ providerId: 'claude', enabled: false, modes: [] }), expect.objectContaining({ providerId: 'agy', enabled: false, modes: [] })]) } })
    expect(response(socket, 'infer')).toMatchObject({ ok: true, data: { status: 'completed', outputText: 'synthetic answer' } })
    expect(infer).toHaveBeenCalledWith(expect.objectContaining({ requestId: expect.stringMatching(/^cli-socket-\d+:infer-1$/u), prompt: 'synthetic prompt', signal: expect.any(AbortSignal) }))
    await call(socket, 'unsafe', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'infer-2', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'x', env: { SECRET: 'x' } }])
    expect(response(socket, 'unsafe')).toMatchObject({ ok: true, data: { status: 'failed', code: 'invalid_request' } })
  })

  it('denies inference when the signed user/workspace grant cannot be verified', async () => {
    grantCli()
    const infer = vi.fn(async () => ({ outputText: 'must not run', inputTokens: 0, outputTokens: 0 }))
    registerTestHandlers({ cliRegistry: fakeRegistry({ infer }), cliGrantValidator: async () => null })
    const socket = new FakeWebSocket(); authorizeQa(socket)
    await call(socket, 'invalid-grant', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'denied', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    expect(response(socket, 'invalid-grant')).toMatchObject({ ok: true, data: { status: 'failed', code: 'product_not_authorized' } })
    expect(infer).not.toHaveBeenCalled()
  })

  it('dispatches a separately granted Claude request only to the Claude adapter and preserves provider identity', async () => {
    grantCli('claude')
    const infer = vi.fn(async () => ({ outputText: 'Claude synthetic answer', inputTokens: 4, outputTokens: 2 }))
    const claudeAdapter = {
      providerId: 'claude' as const,
      discover: async () => discovery('claude'), getReadiness: async () => discovery('claude'), beginLogin: async () => ({ started: false, detail: 'disabled' }),
      listModels: async () => [], getVersionStatus: async () => discovery('claude').version,
      cancel: () => false, infer,
    } as CliProviderAdapter
    const codexAdapter = fakeRegistry({}).get('codex')!
    registerTestHandlers({ cliRegistry: { get: (providerId: string) => providerId === 'claude' ? claudeAdapter : providerId === 'codex' ? codexAdapter : undefined, status: async () => [discovery('codex'), discovery('claude'), discovery('agy')] } })
    const socket = new FakeWebSocket(); authorizeQa(socket)
    await call(socket, 'claude-capabilities', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-claude', capabilityRevision: 2 }])
    await call(socket, 'claude-infer', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'infer-claude', providerId: 'claude', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    expect(response(socket, 'claude-capabilities')).toMatchObject({ ok: true, data: { capabilities: expect.arrayContaining([expect.objectContaining({ providerId: 'claude', enabled: false, inferenceAvailable: false, modes: [] }), expect.objectContaining({ providerId: 'codex', enabled: false }), expect.objectContaining({ providerId: 'agy', enabled: false, modes: [] })]) } })
    expect(response(socket, 'claude-infer')).toMatchObject({ ok: true, data: { status: 'failed', code: 'feature_disabled' } })
    expect(infer).not.toHaveBeenCalled()
  })

  it.each([
    ['a synchronous exception', () => { throw new Error('SEC_CLI_CANARY_DO_NOT_LEAK_001 path=/synthetic/private token=synthetic') }],
    ['a rejected status promise', async () => { throw new Error('SEC_CLI_CANARY_DO_NOT_LEAK_001 path=/synthetic/private token=synthetic') }],
  ])('normalizes %s from capability discovery without leaking it to the WebSocket client', async (_label, status) => {
    grantCli()
    const socket = new FakeWebSocket(); authorizeQa(socket)
    const registry = fakeRegistry({ discover: status as CliProviderAdapter['discover'] })
    registerTestHandlers({ cliRegistry: registry })
    await call(socket, 'canary-failure', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-canary' }])

    const failure = response(socket, 'canary-failure')
    expect(failure).toMatchObject({ ok: true, data: { schemaVersion: 1, status: 'failed', requestId: 'cap-canary', code: 'adapter_error', retryable: true } })
    expect(validateProviderCliCapabilitiesOutcomeV1(failure?.data)).toMatchObject({ status: 'failed', code: 'adapter_error' })
    expect(JSON.stringify(failure)).not.toMatch(/SEC_CLI_CANARY|synthetic\/private|token=synthetic|stack/iu)
    expect(failure).not.toHaveProperty('error')

    registerTestHandlers({ cliRegistry: fakeRegistry({}) })
    await call(socket, 'after-canary', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'cap-after' }])
    expect(response(socket, 'after-canary')).toMatchObject({ ok: true, data: { status: 'completed', requestId: 'cap-after' } })
  })

  it('cancels only the request on the owning QA socket and fails closed after completion', async () => {
    grantCli()
    const cancel = vi.fn(() => true)
    const infer = vi.fn((request: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => request.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')))))
    registerTestHandlers({ cliRegistry: fakeRegistry({ infer, cancel }) })
    const owner = new FakeWebSocket(); const other = new FakeWebSocket()
    authorizeQa(owner); authorizeQa(other)
    const pending = call(owner, 'infer', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'shared', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    await vi.waitFor(() => expect(infer).toHaveBeenCalledOnce())
    await call(other, 'cross-cancel', 'providerCliCancelV1', [{ schemaVersion: 1, requestId: 'shared' }])
    expect(response(other, 'cross-cancel')).toMatchObject({ ok: true, data: { status: 'failed', code: 'conflict' } })
    await call(owner, 'cancel', 'providerCliCancelV1', [{ schemaVersion: 1, requestId: 'shared' }])
    await pending
    expect(cancel).toHaveBeenCalledWith(expect.stringMatching(/^cli-socket-\d+:shared$/u))
    expect(response(owner, 'infer')).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    await call(owner, 'after', 'providerCliCancelV1', [{ schemaVersion: 1, requestId: 'shared' }])
    expect(response(owner, 'after')).toMatchObject({ ok: true, data: { status: 'failed', code: 'conflict' } })
  })

  it('revocation from another QA socket aborts pending grant validation and prevents inference', async () => {
    grantCli()
    let validationSignal: AbortSignal | undefined
    const validator = vi.fn((_grant: string, _context: { providerId: 'codex'; requestId: string }, signal?: AbortSignal) => new Promise<number | null>((resolve) => {
      validationSignal = signal
      signal?.addEventListener('abort', () => resolve(null), { once: true })
    }))
    const infer = vi.fn(async () => ({ outputText: 'must not run', inputTokens: 0, outputTokens: 0 }))
    const cancel = vi.fn(() => true)
    registerTestHandlers({ cliRegistry: fakeRegistry({ infer, cancel }), cliGrantValidator: validator })
    const inferenceSocket = new FakeWebSocket(); const revocationSocket = new FakeWebSocket()
    authorizeQa(inferenceSocket); authorizeQa(revocationSocket)
    const pending = call(inferenceSocket, 'pending-infer', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'pending', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    await vi.waitFor(() => expect(validator).toHaveBeenCalledOnce())
    await call(revocationSocket, 'revoke-other-socket', 'providerCliSetGrantV1', [{ schemaVersion: 1, requestId: 'revoke', providerId: 'codex', enabled: false }])
    await pending
    expect(validationSignal?.aborted).toBe(true)
    expect(infer).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledWith(expect.stringMatching(/^cli-socket-\d+:pending$/u))
    expect(response(inferenceSocket, 'pending-infer')).toMatchObject({ ok: true, data: { status: 'cancelled' } })
  })

  it('keeps a revoked request ID reserved until its owner handler settles', async () => {
    grantCli()
    let releaseFirst!: (valid: boolean) => void
    let validationCalls = 0
    const validator = vi.fn(() => {
      validationCalls += 1
      return validationCalls === 1 ? new Promise<number | null>((resolve) => { releaseFirst = (valid) => resolve(valid ? Number.MAX_SAFE_INTEGER : null) }) : Promise.resolve(Number.MAX_SAFE_INTEGER)
    })
    const infer = vi.fn(async () => ({ outputText: 'synthetic retry', inputTokens: 1, outputTokens: 1 }))
    registerTestHandlers({ cliRegistry: fakeRegistry({ infer }), cliGrantValidator: validator })
    const owner = new FakeWebSocket(); const revoker = new FakeWebSocket()
    authorizeQa(owner); authorizeQa(revoker)
    const args = [{ schemaVersion: 1, requestId: 'reused', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }]
    const pending = call(owner, 'old', 'providerCliInferV1', args)
    await vi.waitFor(() => expect(validator).toHaveBeenCalledOnce())
    await call(revoker, 'revoke', 'providerCliSetGrantV1', [{ schemaVersion: 1, requestId: 'revoke', providerId: 'codex', enabled: false }])
    grantCli()
    await call(owner, 'early-retry', 'providerCliInferV1', args)
    expect(response(owner, 'early-retry')).toMatchObject({ ok: true, data: { status: 'failed', code: 'conflict' } })
    releaseFirst(false)
    await pending
    await call(owner, 'retry', 'providerCliInferV1', args)
    expect(response(owner, 'retry')).toMatchObject({ ok: true, data: { status: 'completed', outputText: 'synthetic retry' } })
  })

  it('namespaces identical request IDs across QA sockets before reaching the shared process manager', async () => {
    grantCli()
    const signals: AbortSignal[] = []
    const infer = vi.fn((request: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
      if (!request.signal) return reject(new Error('missing signal'))
      signals.push(request.signal)
      request.signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
    }))
    const cancel = vi.fn(() => true)
    registerTestHandlers({ cliRegistry: fakeRegistry({ infer, cancel }) })
    const owner = new FakeWebSocket(); const other = new FakeWebSocket()
    authorizeQa(owner); authorizeQa(other)
    const ownerPending = call(owner, 'owner-infer', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'same', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'owner' }])
    await vi.waitFor(() => expect(infer).toHaveBeenCalledOnce())
    const otherPending = call(other, 'other-infer', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'same', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'other' }])
    await vi.waitFor(() => expect(infer).toHaveBeenCalledTimes(2))
    await call(other, 'other-cancel', 'providerCliCancelV1', [{ schemaVersion: 1, requestId: 'same' }])
    expect(response(other, 'other-cancel')).toMatchObject({ ok: true, data: { status: 'completed' } })
    expect(signals[0]?.aborted).toBe(false)
    await call(owner, 'owner-cancel', 'providerCliCancelV1', [{ schemaVersion: 1, requestId: 'same' }])
    await Promise.all([ownerPending, otherPending])
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('maps adapter errors to stable secret-free failure codes', async () => {
    grantCli()
    registerTestHandlers({ cliRegistry: fakeRegistry({ infer: async () => { throw new Error('api-key=do-not-reflect') } }) })
    const socket = new FakeWebSocket(); authorizeQa(socket)
    await call(socket, 'failure', 'providerCliInferV1', [{ schemaVersion: 1, requestId: 'infer-1', providerId: 'codex', mode: 'read_only', authorizationGrant: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature', prompt: 'synthetic' }])
    expect(response(socket, 'failure')).toMatchObject({ ok: true, data: { status: 'failed', code: 'adapter_error' } })
    expect(JSON.stringify(socket.sent)).not.toContain('api-key=do-not-reflect')
  })

  it('keeps the legacy capability response shape and provider list for strict V1 clients', async () => {
    grantCli()
    const socket = new FakeWebSocket(); authorizeQa(socket)
    registerTestHandlers({ cliRegistry: fakeRegistry({}) })
    await call(socket, 'legacy-capabilities', 'providerCliCapabilitiesV1', [{ schemaVersion: 1, requestId: 'legacy-cap' }])
    const data = response(socket, 'legacy-capabilities')?.data as { capabilities?: Record<string, unknown>[] } | undefined
    expect(data?.capabilities?.map((entry) => entry.providerId)).toEqual(['codex', 'claude'])
    expect(data?.capabilities?.some((entry) => 'modelSelectionAvailable' in entry)).toBe(false)
  })
})
