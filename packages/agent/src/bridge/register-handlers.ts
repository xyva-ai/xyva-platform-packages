import type { WebSocket } from 'ws'
import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import {
  PROVIDER_IDS_V1,
  CLI_PROVIDER_IDS_V1,
  listProviderDescriptorsV1,
  supportsProviderCapabilitiesV1,
  validateProviderInferenceOutcomeV1,
  validateProviderInferenceRequestV1,
  validateProviderModelListOutcomeV1,
  validateProviderModelListRequestV1,
  type ProviderFailureCodeV1,
  type ProviderIdV1,
  validateProviderCliCancellationRequestV1,
  validateProviderCliCapabilitiesRequestV1,
  providerCliRequestBindingInputV1,
  validateProviderCliGrantRequestV1,
  validateProviderCliInferenceRequestV1,
  validateProviderCliCancellationOutcomeV1,
  validateProviderCliCapabilitiesOutcomeV1,
  validateProviderCliGrantOutcomeV1,
  validateProviderCliInferenceOutcomeV1,
  validateProviderCliLoginOutcomeV1,
  validateProviderCliLoginRequestV1,
  type CliFailureCodeV1,
  type CliProviderIdV1,
} from '@xyva/contracts'
import type { AgentCredentials } from '../auth.js'
import { installPlaywrightChromium } from '../bootstrap.js'
import { getAgentModePolicy } from '../utils/agent-policy.js'
import { SecurityGuard } from '../utils/SecurityGuard.js'
import {
  deleteProviderConfiguration,
  getConfigSummary,
  getProviderConfigurationStatuses,
  isProviderGrantedToFlow,
  isQaCliProviderGranted,
  setQaCliProviderGrant,
  resolveProviderConnection,
  resolveProviderRuntime,
  saveProviderConfiguration,
  updateConfig,
} from '../config.js'
import { CliAdapterRegistry } from '../providers/cli-registry.js'
import { inferAuthorizedCli, isCliProviderExecutionSupported } from '../providers/cli-adapters.js'
import { validateProviderCliGrant } from '../providers/cli-entitlement.js'
import type { CliProviderAdapter } from '../providers/cli-types.js'
import { checkLicenseGuard, getLicenseStatus } from '../license.js'
import { getAgentReadiness } from '../readiness.js'
import { AgentAiFacade, type AgentAiConfig, type AgentAiListModelsRequest, type AgentAiMessage } from '../services/ai-facade.js'
import { AgentFsService } from '../services/fs-service.js'
import { AgentGitService } from '../services/git-service.js'
import { ProjectContextService } from '../services/project-context-service.js'
import { AgentProjectRegistryService } from '../services/project-registry-service.js'
import { AgentReconService } from '../services/recon-service.js'
import { AgentReportService } from '../services/report-service.js'
import { AgentRunHistoryService } from '../services/run-history-service.js'
import { AgentRunnerService } from '../services/runner-service.js'
import { AgentSwarmService } from '../services/swarm/service.js'
import {
  getBridgeConnectionContext,
  registerHandler,
  registerStreamingHandler,
  resetHandlers,
  sendEvent,
} from './ws-handler.js'

interface HandlerRegistrationOptions {
  projectPath?: string
  credentials?: AgentCredentials
  cliRegistry?: Pick<CliAdapterRegistry, 'get' | 'status'>
  cliGrantValidator?: (grant: string, context: { providerId: CliProviderIdV1; requestId: string; sessionBinding: string; requestHash: string }, signal?: AbortSignal) => Promise<number | null>
}

interface AiSocketState {
  scopeId: string
  requests: Map<string, AbortController>
}

interface CliSocketState { scopeId: string; requests: Map<string, { controller: AbortController; providerId: CliProviderIdV1; internalRequestId: string }> }

interface ActiveCliRequest {
  state: CliSocketState
  requestId: string
  controller: AbortController
  providerId: CliProviderIdV1
  internalRequestId: string
}

const FLOW_PROVIDER_PREVIEW_MAX_OUTPUT_TOKENS = 32

function bridgeAiRequestId(value: unknown): string | null {
  if (value === undefined) return ''
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return null
  const input = value as Record<string, unknown>
  if (Object.keys(input).length !== 1 || !Object.hasOwn(input, 'requestId')) return null
  return typeof input.requestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.requestId)
    ? input.requestId
    : null
}

function bridgeProviderId(value: unknown): ProviderIdV1 | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return null
  const input = value as Record<string, unknown>
  return Object.keys(input).length === 1 && Object.hasOwn(input, 'providerId')
    && typeof input.providerId === 'string' && PROVIDER_IDS_V1.includes(input.providerId as ProviderIdV1)
    ? input.providerId as ProviderIdV1
    : null
}

function bridgeRequestId(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid-request'
  const requestId = (value as { requestId?: unknown }).requestId
  return typeof requestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(requestId)
    ? requestId
    : 'invalid-request'
}

function providerFailureCode(value: unknown): ProviderFailureCodeV1 {
  return value === 'busy' || value === 'conflict' || value === 'rate_limited'
    ? value
    : 'provider_error'
}

function retryableProviderFailure(code: ProviderFailureCodeV1): boolean {
  return ['busy', 'rate_limited', 'provider_unavailable', 'timeout', 'provider_error'].includes(code)
}

function isProviderAllowedForSocket(ws: WebSocket, providerId: ProviderIdV1): boolean {
  return getBridgeConnectionContext(ws)?.capability !== 'provider-bridge.v1'
    || isProviderGrantedToFlow(providerId)
}

function isFlowProviderPreviewSocket(ws: WebSocket): boolean {
  return getBridgeConnectionContext(ws)?.capability === 'provider-bridge.v1'
}

export function registerAllHandlers(_options: HandlerRegistrationOptions = {}): void {
  resetHandlers()

  const aiService = new AgentAiFacade()
  const cliRegistry = _options.cliRegistry || new CliAdapterRegistry()
  type CliDiscoverySnapshot = Awaited<ReturnType<CliAdapterRegistry['status']>>
  let cliDiscoveryCache: { expiresAt: number; statuses: CliDiscoverySnapshot } | null = null
  let cliDiscoveryPending: Promise<CliDiscoverySnapshot> | null = null
  const discoverCliStatuses = async (): Promise<CliDiscoverySnapshot> => {
    if (cliDiscoveryCache && cliDiscoveryCache.expiresAt > Date.now()) return cliDiscoveryCache.statuses
    if (cliDiscoveryPending) return cliDiscoveryPending
    const pending = Promise.all(CLI_PROVIDER_IDS_V1.map(async (providerId) => {
      const adapter = cliRegistry.get(providerId)
      return adapter ? adapter.discover(undefined, { checkAuthentication: true }) : undefined
    })).then((results) => results.filter((status) => status !== undefined)).then((statuses) => {
      cliDiscoveryCache = { expiresAt: Date.now() + 5_000, statuses }
      return statuses
    })
    cliDiscoveryPending = pending
    try { return await pending }
    finally { if (cliDiscoveryPending === pending) cliDiscoveryPending = null }
  }
  const activeCliRequests = new Set<ActiveCliRequest>()
  const cliGrantValidator = _options.cliGrantValidator
    ?? (_options.credentials
      ? (grant: string, context: { providerId: CliProviderIdV1; requestId: string; sessionBinding: string; requestHash: string }, signal?: AbortSignal) => validateProviderCliGrant(_options.credentials!, grant, context, signal)
      : async () => null)
  const configuredAiClient = {
    chat: (messages: AgentAiMessage[], unsafeConfig: Record<string, unknown>) => {
      const runtime = resolveProviderRuntime(undefined)
      if (!runtime) return Promise.resolve({ ok: false as const, error: 'AI provider request failed.', message: undefined })
      return aiService.chat(messages, {
        provider: runtime.providerId,
        model: runtime.model,
        ...(runtime.key ? { key: runtime.key } : {}),
        systemInstructions: typeof unsafeConfig.systemInstructions === 'string' ? unsafeConfig.systemInstructions : undefined,
      })
    },
  }
  const fsService = new AgentFsService()
  const gitService = new AgentGitService({ aiClient: configuredAiClient })
  const projectContextService = new ProjectContextService()
  const projectRegistryService = new AgentProjectRegistryService()
  const reconService = new AgentReconService()
  const reportService = new AgentReportService()
  const runHistoryService = new AgentRunHistoryService()
  const runnerService = new AgentRunnerService()
  const swarmService = new AgentSwarmService()
  const aiStateBySocket = new WeakMap<WebSocket, AiSocketState>()
  const cliStateBySocket = new WeakMap<WebSocket, CliSocketState>()
  let nextCliSocketScope = 0
  let nextAiSocketScope = 0
  const getAiSocketState = (ws: WebSocket): AiSocketState => {
    const existing = aiStateBySocket.get(ws)
    if (existing) return existing
    const authenticatedScope = getBridgeConnectionContext(ws)?.sessionFamilyId
    const created = {
      scopeId: authenticatedScope || `socket-${++nextAiSocketScope}`,
      requests: new Map<string, AbortController>(),
    }
    aiStateBySocket.set(ws, created)
    return created
  }
  const getCliSocketState = (ws: WebSocket): CliSocketState => {
    const existing = cliStateBySocket.get(ws)
    if (existing) return existing
    const created: CliSocketState = { scopeId: `cli-socket-${++nextCliSocketScope}`, requests: new Map<string, { controller: AbortController; providerId: CliProviderIdV1; internalRequestId: string }>() }
    cliStateBySocket.set(ws, created)
    return created
  }
  const cliFailure = (requestId: string, code: CliFailureCodeV1, retryable: boolean) => validateProviderCliInferenceOutcomeV1({ schemaVersion: 1, status: 'failed', requestId, code, retryable })
  const cliFeatureEnabled = (ws: WebSocket): boolean => (
    getBridgeConnectionContext(ws)?.capability === 'qa-studio.full-bridge'
      && process.env.XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE === '1'
  )
  const cliAllowed = (ws: WebSocket, providerId: CliProviderIdV1): boolean => (
    cliFeatureEnabled(ws) && isCliProviderExecutionSupported(providerId) && isQaCliProviderGranted(providerId)
  )
  const cliErrorCode = (error: unknown): CliFailureCodeV1 => {
    const message = error instanceof Error ? error.message : ''
    if (/^CLI inference failed \(exit /u.test(message)) return 'adapter_error'
    if (/cancelled/iu.test(message)) return 'cancelled'
    if (/grant.*expired|grant was revoked|authorization expired/iu.test(message)) return 'product_not_authorized'
    if (/timed out/iu.test(message)) return 'timeout'
    if (/output limit|busy/iu.test(message)) return 'busy'
    if (/unavailable|untrusted|not installed/iu.test(message)) return 'cli_not_installed'
    if (/not authenticated/iu.test(message)) return 'cli_not_authenticated'
    if (/start/iu.test(message)) return 'process_start_failed'
    return 'adapter_error'
  }

  registerHandler('agentGetAuditLog', () => SecurityGuard.getAgentAuditLog())
  registerHandler('agentGetPolicy', () => getAgentModePolicy(SecurityGuard.getAgentMode()))
  registerHandler('agentReadiness', (projectPath) => getAgentReadiness({
    projectPath: typeof projectPath === 'string' && projectPath.trim() ? projectPath : undefined,
  }))
  registerHandler('agentInstallBrowsers', () => installPlaywrightChromium())
  registerHandler('configGet', () => getConfigSummary())
  registerHandler('configSet', (payload) => ({
    ok: true,
    summary: getConfigSummaryForUpdate(payload),
  }))
  registerHandler('aiProviderStatus', () => getProviderConfigurationStatuses())
  registerStreamingHandler('providerCliCapabilitiesV1', async (ws, requestValue) => {
    let request: ReturnType<typeof validateProviderCliCapabilitiesRequestV1>
    try { request = validateProviderCliCapabilitiesRequestV1(requestValue) } catch { return validateProviderCliCapabilitiesOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: bridgeRequestId(requestValue), code: 'invalid_request', retryable: false }) }
    if (getBridgeConnectionContext(ws)?.capability !== 'qa-studio.full-bridge') return validateProviderCliCapabilitiesOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'product_not_authorized', retryable: false })
    try {
      const bridgeEnabled = cliFeatureEnabled(ws)
      const statuses = bridgeEnabled ? await discoverCliStatuses() : await cliRegistry.status()
      const providerIds = request.capabilityRevision === 2 || request.capabilityRevision === 3
        ? CLI_PROVIDER_IDS_V1
        : CLI_PROVIDER_IDS_V1.filter((providerId) => providerId !== 'agy')
      const capabilities = await Promise.all(providerIds.map(async (providerId) => {
        const status = statuses.find((candidate) => candidate.providerId === providerId)
        const enabled = cliAllowed(ws, providerId)
        const capability = {
          schemaVersion: 1 as const,
          providerId,
          installed: Boolean(status?.installed),
          authenticated: status?.authentication === 'authenticated' ? true : status?.authentication === 'not_checked' || status?.authentication === 'unavailable' || !status ? null : false,
          enabled,
          modes: enabled ? ['read_only' as const] : [],
        }
        if (request.capabilityRevision !== 2 && request.capabilityRevision !== 3) return capability
        const modelIds = providerId === 'agy' && isCliProviderExecutionSupported(providerId) && cliFeatureEnabled(ws) && isQaCliProviderGranted(providerId)
          && status?.installed && status.version.supported && status.authentication === 'authenticated'
          ? await cliRegistry.get(providerId)?.listModels()
          : undefined
        return {
          ...capability,
          locallyGranted: isQaCliProviderGranted(providerId),
          loginAvailable: Boolean(cliFeatureEnabled(ws) && status?.installed && status.version.supported),
          modelSelectionAvailable: providerId !== 'agy' || Boolean(modelIds?.length),
          inferenceAvailable: Boolean(request.capabilityRevision === 3 && enabled && isCliProviderExecutionSupported(providerId) && status?.installed && status.version.supported && status.authentication === 'authenticated'),
          streamingAvailable: false,
          structuredOutputAvailable: false,
          cancellationAvailable: true,
          authenticationCheckAvailable: true,
          sandboxModeSupported: providerId === 'codex' && isCliProviderExecutionSupported(providerId),
          authorizationGrantRequired: true,
          ...(modelIds?.length ? { modelIds } : {}),
        }
      }))
      const sessionBinding = request.capabilityRevision === 3 ? getBridgeConnectionContext(ws)?.sessionFamilyId : undefined
      return validateProviderCliCapabilitiesOutcomeV1({ schemaVersion: 1, status: 'completed', requestId: request.requestId, capabilities, ...(sessionBinding ? { sessionBinding } : {}) })
    } catch {
      // Discovery details can contain local process or filesystem diagnostics.
      // The browser receives only the stable, validated bridge failure shape.
      return validateProviderCliCapabilitiesOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'adapter_error', retryable: true })
    }
  })
  registerStreamingHandler('providerCliBeginLoginV1', async (ws, requestValue) => {
    let request: ReturnType<typeof validateProviderCliLoginRequestV1>
    try { request = validateProviderCliLoginRequestV1(requestValue) } catch { return validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: bridgeRequestId(requestValue), code: 'invalid_request', retryable: false }) }
    if (getBridgeConnectionContext(ws)?.capability !== 'qa-studio.full-bridge') return validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'product_not_authorized', retryable: false })
    if (!cliFeatureEnabled(ws)) return validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'product_not_authorized', retryable: false })
    if (!cliFeatureEnabled(ws)) return validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'product_not_authorized', retryable: false })
    const adapter = cliRegistry.get(request.providerId)
    if (!adapter) return validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'cli_not_installed', retryable: false })
    try {
      const login = await adapter.beginLogin()
      if (!login.started) {
        const status = await adapter.discover()
        const code = !status.installed || !status.version.supported ? 'cli_not_installed' : status.authentication === 'authenticated' ? 'conflict' : 'process_start_failed'
        return validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code, retryable: code === 'process_start_failed' })
      }
      return validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'started', requestId: request.requestId, providerId: request.providerId })
    } catch { return validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'process_start_failed', retryable: true }) }
  })
  registerStreamingHandler('providerCliSetGrantV1', async (ws, requestValue) => {
    let request: ReturnType<typeof validateProviderCliGrantRequestV1>
    try { request = validateProviderCliGrantRequestV1(requestValue) } catch { return validateProviderCliGrantOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: bridgeRequestId(requestValue), code: 'invalid_request', retryable: false }) }
    if (getBridgeConnectionContext(ws)?.capability !== 'qa-studio.full-bridge') return validateProviderCliGrantOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'product_not_authorized', retryable: false })
    // Local consent is granted on the Agent machine through its CLI. The
    // connected dashboard can revoke consent but cannot create it remotely.
    if (request.enabled) return validateProviderCliGrantOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'product_not_authorized', retryable: false })
    const adapter = cliRegistry.get(request.providerId) as CliProviderAdapter | undefined
    // Cancel first. Revocation remains fail-closed if the config lock is
    // temporarily busy because setQaCliProviderGrant writes a deny marker
    // before acquiring that lock.
    for (const active of activeCliRequests) if (active.providerId === request.providerId) {
      active.controller.abort()
      try { adapter?.cancel(active.internalRequestId) } catch { /* abort signal and deny marker remain authoritative */ }
    }
    try { adapter?.cancelProvider?.() } catch { /* persisted denial remains authoritative */ }
    try {
      let persisted = false
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          setQaCliProviderGrant(request.providerId, false, 90_000)
          persisted = true
          break
        } catch (error) {
          const busy = error instanceof Error && error.message === 'Agent configuration is busy; retry the update.'
          if (!busy || attempt === 7) throw error
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
      if (!persisted) throw new Error('Agent configuration is busy; retry the update.')
      return validateProviderCliGrantOutcomeV1({ schemaVersion: 1, status: 'completed', requestId: request.requestId, providerId: request.providerId, enabled: request.enabled })
    } catch { return validateProviderCliGrantOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'product_not_authorized', retryable: false }) }
  })
  registerStreamingHandler('providerCliInferV1', async (ws, requestValue) => {
    let request: ReturnType<typeof validateProviderCliInferenceRequestV1>
    try { request = validateProviderCliInferenceRequestV1(requestValue) } catch { return cliFailure(bridgeRequestId(requestValue), 'invalid_request', false) }
    if (getBridgeConnectionContext(ws)?.capability !== 'qa-studio.full-bridge') return cliFailure(request.requestId, 'product_not_authorized', false)
    if (!cliFeatureEnabled(ws)) return cliFailure(request.requestId, 'feature_disabled', false)
    if (!isCliProviderExecutionSupported(request.providerId)) return cliFailure(request.requestId, 'feature_disabled', false)
    try {
      if (!isQaCliProviderGranted(request.providerId)) return cliFailure(request.requestId, 'product_not_authorized', false)
    } catch { return cliFailure(request.requestId, 'product_not_authorized', false) }
    const adapter = cliRegistry.get(request.providerId) as CliProviderAdapter | undefined
    if (!adapter) return cliFailure(request.requestId, 'unsupported_provider', false)
    const state = getCliSocketState(ws)
    if (state.requests.has(request.requestId)) return cliFailure(request.requestId, 'conflict', false)
    const internalRequestId = `${state.scopeId}:${request.requestId}`
    const controller = new AbortController()
    const activeRequest: ActiveCliRequest = { state, requestId: request.requestId, controller, providerId: request.providerId, internalRequestId }
    state.requests.set(request.requestId, activeRequest)
    activeCliRequests.add(activeRequest)
    const abortOnClose = () => controller.abort()
    ws.once('close', abortOnClose)
    try {
      const authorizationDeadlineMs = request.authorizationGrant
        ? await cliGrantValidator(request.authorizationGrant, {
          providerId: request.providerId,
          requestId: request.requestId,
          sessionBinding: getBridgeConnectionContext(ws)!.sessionFamilyId,
          requestHash: createHash('sha256').update(providerCliRequestBindingInputV1(request)).digest('hex'),
        }, controller.signal)
        : null
      if (controller.signal.aborted) return validateProviderCliInferenceOutcomeV1({ schemaVersion: 1, status: 'cancelled', requestId: request.requestId })
      if (!authorizationDeadlineMs || authorizationDeadlineMs <= performance.now()) return cliFailure(request.requestId, 'product_not_authorized', false)
      const result = await inferAuthorizedCli(adapter, { requestId: internalRequestId, prompt: request.prompt, ...(request.modelId ? { modelId: request.modelId } : {}), authorizationDeadlineMs, signal: controller.signal })
      if (controller.signal.aborted) return validateProviderCliInferenceOutcomeV1({ schemaVersion: 1, status: 'cancelled', requestId: request.requestId })
      return validateProviderCliInferenceOutcomeV1({ schemaVersion: 1, status: 'completed', requestId: request.requestId, providerId: request.providerId, outputText: result.outputText, inputTokens: result.inputTokens, outputTokens: result.outputTokens })
    } catch (error) {
      if (controller.signal.aborted || cliErrorCode(error) === 'cancelled') return validateProviderCliInferenceOutcomeV1({ schemaVersion: 1, status: 'cancelled', requestId: request.requestId })
      return cliFailure(request.requestId, cliErrorCode(error), ['timeout', 'busy', 'provider_unavailable', 'adapter_error'].includes(cliErrorCode(error)))
    } finally {
      ws.off('close', abortOnClose)
      state.requests.delete(request.requestId)
      activeCliRequests.delete(activeRequest)
    }
  })
  registerStreamingHandler('providerCliCancelV1', (ws, requestValue) => {
    let request: ReturnType<typeof validateProviderCliCancellationRequestV1>
    try { request = validateProviderCliCancellationRequestV1(requestValue) } catch { return validateProviderCliCancellationOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: bridgeRequestId(requestValue), code: 'invalid_request', retryable: false }) }
    if (getBridgeConnectionContext(ws)?.capability !== 'qa-studio.full-bridge') return validateProviderCliCancellationOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'product_not_authorized', retryable: false })
    const active = getCliSocketState(ws).requests.get(request.requestId)
    if (!active || active.controller.signal.aborted) return validateProviderCliCancellationOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: request.requestId, code: 'conflict', retryable: false })
    active.controller.abort()
    ;(cliRegistry.get(active.providerId) as CliProviderAdapter | undefined)?.cancel(active.internalRequestId)
    return validateProviderCliCancellationOutcomeV1({ schemaVersion: 1, status: 'completed', requestId: request.requestId, cancellationRequested: true })
  })
  registerHandler('aiProviderSave', (payload) => {
    try {
      return { ok: true, status: saveProviderConfiguration(payload) }
    } catch {
      return { ok: false, error: 'AI provider configuration failed.' }
    }
  })
  registerHandler('aiProviderDelete', (request) => {
    try {
      const providerId = bridgeProviderId(request)
      if (!providerId) throw new Error('Invalid provider configuration')
      return { ok: true, status: deleteProviderConfiguration(providerId) }
    } catch {
      return { ok: false, error: 'AI provider configuration failed.' }
    }
  })
  registerHandler('aiProviderVerify', async (request) => {
    const providerId = bridgeProviderId(request)
    if (!providerId) return { ok: false, error: 'AI provider request failed.' }
    const connection = resolveProviderConnection(providerId)
    if (!connection) return { ok: false, error: 'AI provider request failed.' }
    return aiService.listModels({ provider: connection.providerId, ...(connection.key ? { key: connection.key } : {}) })
  })
  registerHandler('licenseStatus', () => getLicenseStatus())
  registerHandler('listProjects', () => projectRegistryService.listProjects())
  registerHandler('addProject', (projectPath) => projectRegistryService.addProject(String(projectPath)))
  registerHandler('getProjectInfo', (projectPath) => projectRegistryService.getProjectInfo(String(projectPath)))

  registerHandler('listTestFiles', (projectPath, engine) => fsService.listTestFiles(String(projectPath), engine as 'playwright'))
  registerHandler('discoverTests', (projectPath, engine) => fsService.discoverTests(String(projectPath), engine as 'playwright'))
  registerHandler('readDir', (dirPath) => fsService.readDir(String(dirPath)))
  registerHandler('readFile', (filePath) => fsService.readFile(String(filePath)))
  registerHandler('writeFile', (filePath, content) => fsService.writeFile(String(filePath), String(content)))
  registerHandler('findFiles', (rootPath, pattern, limit) => fsService.findFiles(String(rootPath), String(pattern), Number(limit || 50)))

  registerHandler('validateGitLabToken', (token, baseUrl) => {
    if (baseUrl !== undefined && baseUrl !== null && String(baseUrl).trim() !== 'https://gitlab.com') {
      return { ok: false, error: 'GitLab token validation failed.' }
    }
    return gitService.validateGitLabToken(String(token))
  })
  registerHandler('gitStatus', (rootPath) => gitService.getStatus(String(rootPath)))
  registerHandler('gitListBranches', (rootPath) => gitService.listBranches(String(rootPath)))
  registerHandler('gitCreateBranch', (rootPath, branchName) => gitService.createBranch(String(rootPath), String(branchName)))
  registerHandler('gitCheckout', (rootPath, branchName) => gitService.checkout(String(rootPath), String(branchName)))
  registerHandler('gitPull', (rootPath, branch) => gitService.pull(String(rootPath), branch ? String(branch) : 'main'))
  registerHandler('gitDiff', (rootPath) => gitService.getDiff(String(rootPath)))
  registerHandler('gitGetConflictingFiles', (rootPath) => gitService.getConflictingFiles(String(rootPath)))
  registerHandler('gitGetFileWithMarkers', (rootPath, filePath) => gitService.getFileWithMarkers(String(rootPath), String(filePath)))
  registerHandler('gitResolveConflictWithAI', (request) => {
    const input = request as { rootPath: string; filePath: string; content: string; config?: Record<string, unknown> }
    return gitService.resolveConflictWithAI({ ...input, config: {} })
  })
  registerHandler('gitApplyResolvedConflict', (rootPath, filePath, resolvedContent) => gitService.applyResolvedConflict(String(rootPath), String(filePath), String(resolvedContent)))
  registerHandler('generateCommitMessage', (request) => {
    const payload = request as { diff: string }
    return gitService.generateCommitMessage(payload.diff, {})
  })
  registerHandler('gitGenerateCommitMessage', (request) => {
    const payload = request as { diff: string }
    return gitService.generateCommitMessage(payload.diff, {})
  })
  registerHandler('commitAndPush', (rootPath, message, branch) => gitService.commitAndPush(String(rootPath), String(message), String(branch)))
  registerHandler('gitCommitAndPush', (rootPath, message, branch) => gitService.commitAndPush(String(rootPath), String(message), String(branch)))

  registerStreamingHandler('scanRepo', async (ws, projectPath, profile) => {
    return reconService.scanRepository(String(projectPath), {
      profile: (profile as 'express' | 'deep' | undefined) || 'deep',
      onUpdate: (update) => sendEvent(ws, 'recon:scan:update', update),
    })
  })
  registerHandler('projectGetStateHash', (projectPath) => projectContextService.getStateHash(String(projectPath)))
  registerHandler('ingestReport', (projectPath, reportPath) => reportService.ingest(String(projectPath), String(reportPath)))
  registerHandler('getReportHistory', () => reportService.getHistory())
  registerHandler('runHistory.load', (projectPath) => runHistoryService.load(String(projectPath)))
  registerHandler('runHistory.append', (projectPath, entry) => runHistoryService.append(String(projectPath), entry as never))
  registerHandler('runHistory.clear', (projectPath) => runHistoryService.clear(String(projectPath)))
  registerHandler('swarmStop', () => swarmService.stop())
  registerHandler('swarmSaveCredentials', (payload) => swarmService.saveCredentials(payload as { projectPath: string; username: string; password: string }))
  registerHandler('swarmHasCredentials', (projectPath) => swarmService.hasCredentials(String(projectPath)))
  registerHandler('swarmClearCredentials', (projectPath) => swarmService.clearCredentials(String(projectPath)))
  registerHandler('swarmRunHistory', (projectPath) => swarmService.runHistory(String(projectPath)))
  registerHandler('swarmGetRunDetail', (projectPath, runId) => swarmService.getRunDetail(String(projectPath), String(runId)))

  registerHandler('aiListModels', (request) => {
    const providerId = bridgeProviderId(request)
    if (!providerId) return { ok: false, error: 'AI provider request failed.' }
    const connection = resolveProviderConnection(providerId)
    if (!connection) return { ok: false, error: 'AI provider request failed.' }
    return aiService.listModels({ provider: connection.providerId, ...(connection.key ? { key: connection.key } : {}) } as AgentAiListModelsRequest)
  })
  registerStreamingHandler('providerListModelsV1', async (ws, requestValue) => {
    const fallbackRequestId = bridgeRequestId(requestValue)
    let request: ReturnType<typeof validateProviderModelListRequestV1>
    try {
      request = validateProviderModelListRequestV1(requestValue)
    } catch {
      return validateProviderModelListOutcomeV1({
        schemaVersion: 1,
        status: 'failed',
        requestId: fallbackRequestId,
        code: 'invalid_request',
        retryable: false,
      })
    }
    try {
      if (!isProviderAllowedForSocket(ws, request.providerId)) {
        return validateProviderModelListOutcomeV1({
          schemaVersion: 1,
          status: 'failed',
          requestId: request.requestId,
          code: 'policy_denied',
          retryable: false,
        })
      }
      const descriptor = listProviderDescriptorsV1().find((candidate) => candidate.providerId === request.providerId)
      const connection = resolveProviderConnection(request.providerId)
      if (!descriptor || !connection) {
        return validateProviderModelListOutcomeV1({
          schemaVersion: 1,
          status: 'failed',
          requestId: request.requestId,
          code: 'policy_denied',
          retryable: false,
        })
      }
      const result = await aiService.listModels({
        provider: connection.providerId,
        ...(connection.key ? { key: connection.key } : {}),
      })
      if (!result.ok) {
        return validateProviderModelListOutcomeV1({
          schemaVersion: 1,
          status: 'failed',
          requestId: request.requestId,
          code: 'provider_unavailable',
          retryable: true,
        })
      }
      return validateProviderModelListOutcomeV1({
        schemaVersion: 1,
        status: 'completed',
        requestId: request.requestId,
        providerId: request.providerId,
        models: result.models.map((modelId) => ({
          schemaVersion: 1,
          providerId: request.providerId,
          modelId,
          displayName: modelId,
          capabilities: descriptor.capabilities,
          maxOutputTokens: isFlowProviderPreviewSocket(ws)
            ? FLOW_PROVIDER_PREVIEW_MAX_OUTPUT_TOKENS
            : null,
          status: 'available',
        })),
      })
    } catch {
      return validateProviderModelListOutcomeV1({
        schemaVersion: 1,
        status: 'failed',
        requestId: request.requestId,
        code: 'provider_error',
        retryable: true,
      })
    }
  })
  registerStreamingHandler('providerInferV1', async (ws, requestValue) => {
    const fallbackRequestId = bridgeRequestId(requestValue)
    let request: ReturnType<typeof validateProviderInferenceRequestV1>
    try {
      request = validateProviderInferenceRequestV1(requestValue)
    } catch {
      return validateProviderInferenceOutcomeV1({
        schemaVersion: 1,
        status: 'failed',
        requestId: fallbackRequestId,
        code: 'invalid_request',
        retryable: false,
      })
    }
    try {
      if (!isProviderAllowedForSocket(ws, request.providerId)) {
        return validateProviderInferenceOutcomeV1({
          schemaVersion: 1,
          status: 'failed',
          requestId: request.requestId,
          code: 'policy_denied',
          retryable: false,
        })
      }
      if (isFlowProviderPreviewSocket(ws)
        && request.maxOutputTokens > FLOW_PROVIDER_PREVIEW_MAX_OUTPUT_TOKENS) {
        return validateProviderInferenceOutcomeV1({
          schemaVersion: 1,
          status: 'failed',
          requestId: request.requestId,
          code: 'policy_denied',
          retryable: false,
        })
      }
      const descriptor = listProviderDescriptorsV1().find((candidate) => candidate.providerId === request.providerId)
      const connection = resolveProviderConnection(request.providerId)
      if (!descriptor || !connection || !supportsProviderCapabilitiesV1(descriptor.capabilities, request.requiredCapabilities)) {
        return validateProviderInferenceOutcomeV1({
          schemaVersion: 1,
          status: 'failed',
          requestId: request.requestId,
          code: 'policy_denied',
          retryable: false,
        })
      }
      const socketState = getAiSocketState(ws)
      if (socketState.requests.has(request.requestId)) {
        return validateProviderInferenceOutcomeV1({
          schemaVersion: 1,
          status: 'failed',
          requestId: request.requestId,
          code: 'conflict',
          retryable: false,
        })
      }
      const controller = new AbortController()
      socketState.requests.set(request.requestId, controller)
      const abortOnClose = () => controller.abort()
      ws.once('close', abortOnClose)
      try {
        const result = await aiService.chat(request.messages, {
          provider: connection.providerId,
          model: request.modelId,
          ...(connection.key ? { key: connection.key } : {}),
          maxOutputTokens: request.maxOutputTokens,
        }, {
          requestId: request.idempotencyKey,
          scopeId: socketState.scopeId,
          signal: controller.signal,
        })
        if (result.ok) {
          const generatedTokens = result.usage.outputTokens + result.usage.reasoningTokens
          if (!Number.isSafeInteger(generatedTokens)
            || generatedTokens > request.maxOutputTokens
            || (isFlowProviderPreviewSocket(ws) && result.usage.source !== 'reported')) {
            return validateProviderInferenceOutcomeV1({
              schemaVersion: 1,
              status: 'failed',
              requestId: request.requestId,
              code: 'provider_error',
              retryable: false,
            })
          }
          return validateProviderInferenceOutcomeV1({
            schemaVersion: 1,
            status: 'completed',
            requestId: request.requestId,
            providerId: request.providerId,
            modelId: request.modelId,
            outputText: result.message,
            usage: result.usage,
          })
        }
        if (result.code === 'cancelled') {
          return validateProviderInferenceOutcomeV1({
            schemaVersion: 1,
            status: 'cancelled',
            requestId: request.requestId,
          })
        }
        const code = providerFailureCode(result.code)
        return validateProviderInferenceOutcomeV1({
          schemaVersion: 1,
          status: 'failed',
          requestId: request.requestId,
          code,
          retryable: retryableProviderFailure(code),
        })
      } finally {
        ws.off('close', abortOnClose)
        socketState.requests.delete(request.requestId)
      }
    } catch {
      return validateProviderInferenceOutcomeV1({
        schemaVersion: 1,
        status: 'failed',
        requestId: request.requestId,
        code: 'provider_error',
        retryable: true,
      })
    }
  })
  registerStreamingHandler('providerCancelV1', (ws, requestValue) => {
    const requestId = bridgeAiRequestId(requestValue)
    const controller = requestId ? aiStateBySocket.get(ws)?.requests.get(requestId) : undefined
    if (!controller) return { ok: false, error: 'AI request not found.' }
    controller.abort()
    return { ok: true, cancellationRequested: true }
  })
  registerStreamingHandler('aiChat', async (ws, configValue, messagesValue, optionsValue) => {
    const requestedProvider = configValue && typeof configValue === 'object'
      ? (configValue as { providerId?: unknown; provider?: unknown }).providerId ?? (configValue as { provider?: unknown }).provider
      : undefined
    const runtime = resolveProviderRuntime(requestedProvider)
    if (!runtime) return { ok: false, error: 'AI provider request failed.' }
    const clientConfig = configValue && typeof configValue === 'object' ? configValue as Record<string, unknown> : {}
    const config: AgentAiConfig = {
      provider: runtime.providerId,
      model: runtime.model,
      ...(runtime.key ? { key: runtime.key } : {}),
      systemInstructions: typeof clientConfig.systemInstructions === 'string' ? clientConfig.systemInstructions : undefined,
      maxOutputTokens: typeof clientConfig.maxOutputTokens === 'number' ? clientConfig.maxOutputTokens : undefined,
    }
    const messages = messagesValue as AgentAiMessage[]
    const requestId = bridgeAiRequestId(optionsValue)
    if (requestId === null) return { ok: false, error: 'AI provider request failed.', code: 'conflict' }
    const controller = new AbortController()
    const socketState = getAiSocketState(ws)
    const { requests } = socketState
    if (requestId && requests.has(requestId)) return { ok: false, error: 'AI provider request failed.', code: 'conflict' }
    if (requestId) requests.set(requestId, controller)
    const abortOnClose = () => controller.abort()
    ws.once('close', abortOnClose)
    try {
      return await aiService.chat(messages, config, {
        requestId: requestId || undefined,
        scopeId: socketState.scopeId,
        signal: controller.signal,
      })
    } finally {
      ws.off('close', abortOnClose)
      if (requestId) requests.delete(requestId)
    }
  })
  registerStreamingHandler('aiCancel', (ws, requestIdValue) => {
    const requestId = typeof requestIdValue === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(requestIdValue)
      ? requestIdValue
      : null
    const controller = requestId ? aiStateBySocket.get(ws)?.requests.get(requestId) : undefined
    if (!controller) return { ok: false, error: 'AI request not found.' }
    controller.abort()
    return { ok: true, cancellationRequested: true }
  })
  registerHandler('getProjectContext', (projectPath, projectType) => aiService.getProjectContext(String(projectPath), (projectType as 'playwright' | 'cypress' | null | undefined) || null))
  registerHandler('auditAccessibility', (request) => aiService.auditAccessibility(request as { content: string; standard: string; config?: never; language?: string }))
  registerHandler('auditFile', (request) => aiService.auditFile(request as { filePath: string; content: string; config?: never; language?: string }))
  registerHandler('fetchLmStudioModels', () => aiService.fetchLmStudioModels())
  registerHandler('checkOAuth', (provider) => aiService.checkLocalOAuth(String(provider)))
  registerHandler('startBrowserAuth', (provider) => aiService.startBrowserAuth(String(provider)))

  registerStreamingHandler('runTests', async (ws, request) => {
    const guard = checkLicenseGuard()
    if (!guard.allowed) {
      return {
        ok: false,
        blocked: true,
        classification: 'invalid-configuration' as const,
        reason: `License required: ${guard.reason || 'premium action blocked'}`,
      }
    }

    const typedRequest = request as { projectPath?: string }
    if (typedRequest.projectPath) {
      await projectRegistryService.touchProject(typedRequest.projectPath)
    }
    sendEvent(ws, 'runner:analyzing', true)
    const result = await runnerService.runTests(request as never, {
      onLog: (line) => sendEvent(ws, 'runner:log', line),
      onFinished: (code) => {
        sendEvent(ws, 'runner:finished', code)
        sendEvent(ws, 'runner:analyzing', false)
      },
    })
    return result
  })

  registerStreamingHandler('runDraft', async (ws, request) => {
    const guard = checkLicenseGuard()
    if (!guard.allowed) {
      return {
        ok: false,
        blocked: true,
        classification: 'invalid-configuration' as const,
        reason: `License required: ${guard.reason || 'premium action blocked'}`,
      }
    }

    const typedRequest = request as { projectPath?: string }
    if (typedRequest.projectPath) {
      await projectRegistryService.touchProject(typedRequest.projectPath)
    }
    sendEvent(ws, 'runner:analyzing', true)
    const result = await runnerService.runTests(request as never, {
      onLog: (line) => sendEvent(ws, 'runner:log', line),
      onFinished: (code) => {
        sendEvent(ws, 'runner:finished', code)
        sendEvent(ws, 'runner:analyzing', false)
      },
    })
    return result
  })

  registerHandler('stopRunner', () => runnerService.stop())
  registerStreamingHandler('swarmStart', async (ws, config, projectPath) => {
    const guard = checkLicenseGuard()
    if (!guard.allowed) {
      return {
        ok: false,
        error: `License required: ${guard.reason || 'premium action blocked'}`,
      }
    }

    return swarmService.start(String(projectPath), config as never, {
      onAgentUpdate: (update) => sendEvent(ws, 'swarm:agent-update', update),
      onFinding: (event) => sendEvent(ws, 'swarm:finding', event),
      onGuardrailSkip: (event) => sendEvent(ws, 'swarm:guardrail-skip', event),
      onError: (message) => sendEvent(ws, 'swarm:error', message),
      onComplete: (payload) => sendEvent(ws, 'swarm:complete', payload),
    })
  })
}

function getConfigSummaryForUpdate(payload: unknown) {
  updateConfig((payload as Parameters<typeof updateConfig>[0]) || {})
  return getConfigSummary()
}
