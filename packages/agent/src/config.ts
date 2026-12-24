import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type {
  AgentConfigSummary,
  AgentConfigUpdate,
  AgentProviderConfigurationSaveRequest,
  AgentProviderConfigurationStatus,
} from '@xyva/bridge-types'
import { CLI_PROVIDER_IDS_V1, PROVIDER_IDS_V1, type CliProviderIdV1, type ProviderIdV1 } from '@xyva/contracts'

import { getXyvaDir } from './auth.js'
import { ensurePrivateDirectory, isSealedSecret, readPrivateFile, sealSecret, SecureStoreError, unsealSecret, writePrivateFile } from './secure-store.js'

export interface AgentConfig {
  aiProvider: ProviderIdV1 | null
  aiApiKeys: Record<string, string>
  aiDefaultModels: Partial<Record<ProviderIdV1, string>>
  flowProviderGrants: ProviderIdV1[]
  qaCliProviderGrants: CliProviderIdV1[]
  qaCliProviderGrantRevisions: Partial<Record<CliProviderIdV1, string>>
  qaCliProviderCooldownUntil: Partial<Record<CliProviderIdV1, number>>
  gitlabToken: string | null
  githubToken: string | null
  youtrackToken: string | null
  port: number
}

type StoredAgentConfig = {
  aiProvider: ProviderIdV1 | null
  aiApiKeys: Record<string, string>
  aiDefaultModels: Partial<Record<ProviderIdV1, string>>
  flowProviderGrants: ProviderIdV1[]
  qaCliProviderGrants: CliProviderIdV1[]
  qaCliProviderGrantRevisions: Partial<Record<CliProviderIdV1, string>>
  qaCliProviderCooldownUntil: Partial<Record<CliProviderIdV1, number>>
  gitlabToken: string | null
  githubToken: string | null
  youtrackToken: string | null
  port: number
}

const DEFAULT_AGENT_CONFIG: AgentConfig = {
  aiProvider: null,
  aiApiKeys: {},
  aiDefaultModels: {},
  flowProviderGrants: [],
  qaCliProviderGrants: [],
  qaCliProviderGrantRevisions: {},
  qaCliProviderCooldownUntil: {},
  gitlabToken: null,
  githubToken: null,
  youtrackToken: null,
  port: 7900,
}

function defaultAgentConfig(): AgentConfig {
  return { ...DEFAULT_AGENT_CONFIG, aiApiKeys: {}, aiDefaultModels: {}, flowProviderGrants: [], qaCliProviderGrants: [], qaCliProviderGrantRevisions: {}, qaCliProviderCooldownUntil: {} }
}

function getConfigPath() {
  return path.join(getXyvaDir(), 'config.json')
}

function withConfigWriteLock<T>(write: () => T): T {
  const configPath = getConfigPath()
  const lockPath = `${configPath}.lock`
  ensurePrivateDirectory(path.dirname(configPath))
  let descriptor: number
  try { descriptor = fs.openSync(lockPath, 'wx', 0o600) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Agent configuration is busy; retry the update.')
    throw error
  }
  try { return write() }
  finally {
    fs.closeSync(descriptor)
    fs.rmSync(lockPath, { force: true })
  }
}

function withConfigWriteLockRetry<T>(write: () => T): T {
  const waitCell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  let lastError: unknown
  for (let attempt = 0; attempt < 20; attempt++) {
    try { return withConfigWriteLock(write) }
    catch (error) {
      lastError = error
      if (!(error instanceof Error) || error.message !== 'Agent configuration is busy; retry the update.' || attempt === 19) throw error
      Atomics.wait(waitCell, 0, 0, 10)
    }
  }
  throw lastError
}

function configSecretContext(field: string) {
  return `agent-config:${field}`
}

const CLOUD_PROVIDERS = new Set<ProviderIdV1>(['openai', 'claude', 'openrouter'])
const blockedQaCliProviderGrants = new Set<CliProviderIdV1>()
// A failed marker write cannot be reconciled from disk. Keep the process
// denied until an explicit, successful local grant write repairs the state.
const failedQaCliRevocations = new Map<CliProviderIdV1, { revision: string | null; known: boolean }>()
const PROVIDER_ALIASES: Record<string, ProviderIdV1> = {
  openai: 'openai', anthropic: 'claude', claude: 'claude', openrouter: 'openrouter', ollama: 'ollama', lmstudio: 'lmstudio',
}

export type AgentProviderConfigurationStatusWithFlowGrant = AgentProviderConfigurationStatus & {
  flowGranted: boolean
}

export function canonicalProviderId(value: unknown): ProviderIdV1 | null {
  return typeof value === 'string' ? PROVIDER_ALIASES[value.trim().toLowerCase()] || null : null
}

export function isCloudProvider(providerId: ProviderIdV1): boolean {
  return CLOUD_PROVIDERS.has(providerId)
}

function validModel(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9._:/-]{1,200}$/u.test(value) ? value : null
}

function normalizeDefaultModels(value: unknown): Partial<Record<ProviderIdV1, string>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Partial<Record<ProviderIdV1, string>> = {}
  for (const [provider, model] of Object.entries(value as Record<string, unknown>)) {
    const canonical = canonicalProviderId(provider)
    const normalizedModel = validModel(model)
    if (canonical && normalizedModel) result[canonical] = normalizedModel
  }
  return result
}

function normalizeApiKeys(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, string> = {}
  for (const [provider, key] of Object.entries(value as Record<string, unknown>)) {
    const canonical = canonicalProviderId(provider)
    if (canonical && isCloudProvider(canonical) && typeof key === 'string' && key.trim()) result[canonical] = key.trim()
  }
  return result
}

function normalizeProviderGrants(value: unknown): ProviderIdV1[] {
  if (!Array.isArray(value)) return []
  return PROVIDER_IDS_V1.filter((providerId) => value.includes(providerId))
}

function normalizeCliProviderGrants(value: unknown): CliProviderIdV1[] {
  if (!Array.isArray(value)) return []
  return CLI_PROVIDER_IDS_V1.filter((providerId) => value.includes(providerId))
}

function normalizeCliProviderGrantRevisions(value: unknown): Partial<Record<CliProviderIdV1, string>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Partial<Record<CliProviderIdV1, string>> = {}
  for (const providerId of CLI_PROVIDER_IDS_V1) {
    const revision = (value as Record<string, unknown>)[providerId]
    if (typeof revision === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(revision)) result[providerId] = revision
  }
  return result
}

function normalizeCliProviderCooldowns(value: unknown): Partial<Record<CliProviderIdV1, number>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Partial<Record<CliProviderIdV1, number>> = {}
  for (const providerId of CLI_PROVIDER_IDS_V1) {
    const cooldownUntil = (value as Record<string, unknown>)[providerId]
    if (typeof cooldownUntil === 'number' && Number.isSafeInteger(cooldownUntil) && cooldownUntil > 0) result[providerId] = cooldownUntil
  }
  return result
}

function validCliProviderPolicyMap(value: unknown, isValidValue: (value: unknown) => boolean): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.entries(value as Record<string, unknown>).every(([providerId, policyValue]) =>
    CLI_PROVIDER_IDS_V1.includes(providerId as CliProviderIdV1) && isValidValue(policyValue))
}

function validateStoredCliProviderPolicy(config: Partial<StoredAgentConfig>): void {
  if (!validCliProviderPolicyMap(config.qaCliProviderGrantRevisions, (revision) =>
    typeof revision === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(revision))
    || !validCliProviderPolicyMap(config.qaCliProviderCooldownUntil, (cooldownUntil) =>
      typeof cooldownUntil === 'number' && Number.isSafeInteger(cooldownUntil) && cooldownUntil > 0)) throw new Error('invalid')
}

function isRetiredGeminiProvider(value: unknown): value is string {
  return value === 'gemini'
}

function encryptValue(value: string, field: string) {
  return sealSecret(value, configSecretContext(field))
}

function decryptLegacyValue(value: string) {
  const parts = value.slice(4).split('.')
  if (parts.length !== 3) {
    return null
  }

  try {
    const keyMaterial = `${os.hostname()}::${os.userInfo().username}`
    const salt = crypto.createHash('sha256').update(keyMaterial).digest()
    const key = crypto.pbkdf2Sync(keyMaterial, salt, 120_000, 32, 'sha256')
    const [iv, tag, encrypted] = parts
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([
      decipher.update(Buffer.from(encrypted, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    return null
  }
}

function decryptValue(value: string, field: string) {
  if (!isSealedSecret(value)) {
    if (!value.startsWith('aes:')) return value
    const decrypted = decryptLegacyValue(value)
    if (decrypted === null) {
      throw new SecureStoreError('XYVA_SECRET_UNSEAL_FAILED', `Legacy configuration secret ${field} cannot be decrypted.`)
    }
    return decrypted
  }

  return unsealSecret(value, configSecretContext(field))
}

function toStoredConfig(config: AgentConfig): StoredAgentConfig {
  return {
    aiProvider: config.aiProvider,
    aiApiKeys: Object.fromEntries(
      Object.entries(normalizeApiKeys(config.aiApiKeys)).map(([provider, value]) => [provider, encryptValue(value, `ai:${provider}`)]),
    ),
    aiDefaultModels: normalizeDefaultModels(config.aiDefaultModels),
    flowProviderGrants: normalizeProviderGrants(config.flowProviderGrants),
    // Older in-memory callers may not yet carry this non-secret opt-in field.
    // Absence must remain default-deny rather than breaking config persistence.
    qaCliProviderGrants: normalizeCliProviderGrants(config.qaCliProviderGrants),
    qaCliProviderGrantRevisions: normalizeCliProviderGrantRevisions(config.qaCliProviderGrantRevisions),
    qaCliProviderCooldownUntil: normalizeCliProviderCooldowns(config.qaCliProviderCooldownUntil),
    gitlabToken: config.gitlabToken ? encryptValue(config.gitlabToken, 'gitlab') : null,
    githubToken: config.githubToken ? encryptValue(config.githubToken, 'github') : null,
    youtrackToken: config.youtrackToken ? encryptValue(config.youtrackToken, 'youtrack') : null,
    port: Number.isFinite(config.port) ? Math.max(1, Math.min(65535, Math.trunc(config.port))) : 7900,
  }
}

function fromStoredConfig(config: Partial<StoredAgentConfig> | null | undefined): AgentConfig {
  return {
    aiProvider: config?.aiProvider === null
      ? null
      : canonicalProviderId(config?.aiProvider) || DEFAULT_AGENT_CONFIG.aiProvider,
    aiApiKeys: normalizeApiKeys(config?.aiApiKeys && typeof config.aiApiKeys === 'object'
      ? Object.fromEntries(Object.entries(config.aiApiKeys).flatMap(([provider, value]) => {
        const canonical = canonicalProviderId(provider)
        if (!canonical || !isCloudProvider(canonical) || typeof value !== 'string') return []
        const decrypted = decryptValue(value, `ai:${provider}`)
          || (provider === canonical ? null : decryptValue(value, `ai:${canonical}`))
        return decrypted ? [[canonical, decrypted]] : []
      }))
      : {}),
    aiDefaultModels: normalizeDefaultModels(config?.aiDefaultModels),
    flowProviderGrants: normalizeProviderGrants(config?.flowProviderGrants),
    qaCliProviderGrants: normalizeCliProviderGrants(config?.qaCliProviderGrants),
    qaCliProviderGrantRevisions: normalizeCliProviderGrantRevisions(config?.qaCliProviderGrantRevisions),
    qaCliProviderCooldownUntil: normalizeCliProviderCooldowns(config?.qaCliProviderCooldownUntil),
    gitlabToken: typeof config?.gitlabToken === 'string' ? decryptValue(config.gitlabToken, 'gitlab') : null,
    githubToken: typeof config?.githubToken === 'string' ? decryptValue(config.githubToken, 'github') : null,
    youtrackToken: typeof config?.youtrackToken === 'string' ? decryptValue(config.youtrackToken, 'youtrack') : null,
    port:
      typeof config?.port === 'number' && Number.isFinite(config.port)
        ? Math.max(1, Math.min(65535, Math.trunc(config.port)))
        : DEFAULT_AGENT_CONFIG.port,
  }
}

export function loadConfig(): AgentConfig {
  const configPath = getConfigPath()
  const raw = readPrivateFile(configPath)
  if (raw === null) {
    return defaultAgentConfig()
  }

  try {
    const parsed = JSON.parse(raw) as Partial<StoredAgentConfig>
    validateStoredCliProviderPolicy(parsed)
    let config = fromStoredConfig(parsed)
    const containsLegacySecrets = [
      ...Object.values(parsed.aiApiKeys || {}),
      parsed.gitlabToken,
      parsed.githubToken,
      parsed.youtrackToken,
    ].some((value) => typeof value === 'string' && !isSealedSecret(value))

    const containsNonCanonicalProviderKeys = Object.keys(parsed.aiApiKeys || {})
      .some((provider) => canonicalProviderId(provider) !== provider)
    const containsRetiredProviderState = isRetiredGeminiProvider(parsed.aiProvider)
      || Object.keys(parsed.aiDefaultModels || {}).some(isRetiredGeminiProvider)
      || Object.keys(parsed.aiApiKeys || {}).some(isRetiredGeminiProvider)
      || (parsed.flowProviderGrants || []).some(isRetiredGeminiProvider)
      || (parsed.qaCliProviderGrants || []).some(isRetiredGeminiProvider)

    if (containsLegacySecrets || containsNonCanonicalProviderKeys || containsRetiredProviderState) {
      config = withConfigWriteLock(() => {
        const latestRaw = readPrivateFile(configPath)
        let latest: Partial<StoredAgentConfig> = {}
        if (latestRaw !== null) {
          const value: unknown = JSON.parse(latestRaw)
          if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error('invalid')
          latest = value as Partial<StoredAgentConfig>
            validateStoredCliProviderPolicy(latest)
        }
        const normalized = fromStoredConfig(latest)
        writePrivateFile(configPath, JSON.stringify(toStoredConfig(normalized), null, 2))
        return normalized
      })
    }

    return config
  } catch (error) {
    if (error instanceof SecureStoreError) throw error
    throw new SecureStoreError('XYVA_SECRET_INVALID', 'Stored agent configuration is unreadable; refusing to replace it.')
  }
}

function loadConfigForMutation(): AgentConfig {
  const configPath = getConfigPath()
  const raw = readPrivateFile(configPath)
  if (raw === null) return defaultAgentConfig()

  let parsed: Partial<StoredAgentConfig>
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error('invalid')
    }
    parsed = value as Partial<StoredAgentConfig>
    validateStoredCliProviderPolicy(parsed)
    if (parsed.aiProvider !== undefined && parsed.aiProvider !== null && !canonicalProviderId(parsed.aiProvider)
      && !isRetiredGeminiProvider(parsed.aiProvider)) throw new Error('invalid')
    if (parsed.port !== undefined && (typeof parsed.port !== 'number' || !Number.isFinite(parsed.port))) throw new Error('invalid')
    if (parsed.aiDefaultModels !== undefined) {
      if (!parsed.aiDefaultModels || typeof parsed.aiDefaultModels !== 'object' || Array.isArray(parsed.aiDefaultModels)) throw new Error('invalid')
      for (const [provider, model] of Object.entries(parsed.aiDefaultModels)) {
        if ((canonicalProviderId(provider) !== provider && !isRetiredGeminiProvider(provider)) || !validModel(model)) throw new Error('invalid')
      }
    }
    if (parsed.aiApiKeys !== undefined) {
      if (!parsed.aiApiKeys || typeof parsed.aiApiKeys !== 'object' || Array.isArray(parsed.aiApiKeys)) throw new Error('invalid')
      for (const [provider, value] of Object.entries(parsed.aiApiKeys)) {
        if ((canonicalProviderId(provider) !== provider && !isRetiredGeminiProvider(provider))
          || (!isRetiredGeminiProvider(provider) && !isCloudProvider(provider as ProviderIdV1))
          || typeof value !== 'string' || !value || decryptValue(value, `ai:${provider}`) === null) throw new Error('invalid')
      }
    }
    if (parsed.flowProviderGrants !== undefined) {
      if (!Array.isArray(parsed.flowProviderGrants)
        || parsed.flowProviderGrants.some((provider) => typeof provider !== 'string'
          || (!PROVIDER_IDS_V1.includes(provider as ProviderIdV1) && !isRetiredGeminiProvider(provider)))
        || new Set(parsed.flowProviderGrants).size !== parsed.flowProviderGrants.length) throw new Error('invalid')
    }
    if (parsed.qaCliProviderGrants !== undefined && (!Array.isArray(parsed.qaCliProviderGrants)
      || parsed.qaCliProviderGrants.some((provider) => typeof provider !== 'string'
        || (!isRetiredGeminiProvider(provider) && !CLI_PROVIDER_IDS_V1.includes(provider as CliProviderIdV1)))
      || new Set(parsed.qaCliProviderGrants).size !== parsed.qaCliProviderGrants.length)) throw new Error('invalid')
    for (const [field, value] of [
      ['gitlab', parsed.gitlabToken],
      ['github', parsed.githubToken],
      ['youtrack', parsed.youtrackToken],
    ] as const) {
      if (value !== undefined && value !== null
        && (typeof value !== 'string' || decryptValue(value, field) === null)) throw new Error('invalid')
    }
  } catch {
    throw new Error('Stored agent configuration is unreadable; refusing to overwrite it')
  }
  return fromStoredConfig(parsed)
}

export function saveConfig(config: AgentConfig): AgentConfig {
  return withConfigWriteLock(() => {
    const latest = loadConfigForMutation()
    const merged = {
      ...config,
      qaCliProviderGrants: latest.qaCliProviderGrants,
      qaCliProviderGrantRevisions: latest.qaCliProviderGrantRevisions,
      qaCliProviderCooldownUntil: latest.qaCliProviderCooldownUntil,
    }
    writePrivateFile(getConfigPath(), JSON.stringify(toStoredConfig(merged), null, 2))
    return fromStoredConfig(toStoredConfig(merged))
  })
}

export function getConfigValue(key: keyof AgentConfig) {
  return loadConfig()[key]
}

export function setConfigValue(key: keyof AgentConfig, value: AgentConfig[keyof AgentConfig]) {
  const config = loadConfig()
  return saveConfig({
    ...config,
    [key]: value,
  })
}

export function updateConfig(update: AgentConfigUpdate): AgentConfig {
  const current = loadConfig()
  return saveConfig({
    ...current,
    aiProvider:
      update.aiProvider === null
        ? null
        : canonicalProviderId(update.aiProvider)
          ? canonicalProviderId(update.aiProvider)
        : current.aiProvider,
    port:
      typeof update.port === 'number' && Number.isFinite(update.port)
        ? Math.max(1, Math.min(65535, Math.trunc(update.port)))
        : current.port,
  })
}

export function getProviderConfigurationStatuses(): AgentProviderConfigurationStatus[] {
  const config = loadConfig()
  return PROVIDER_IDS_V1.map((providerId) => ({
    providerId,
    selected: config.aiProvider === providerId,
    defaultModel: config.aiDefaultModels[providerId] || null,
    keyConfigured: isCloudProvider(providerId) && Boolean(config.aiApiKeys[providerId]),
    transport: isCloudProvider(providerId) ? 'cloud' : 'local-loopback',
  }))
}

export function getProviderConfigurationStatusesWithFlowGrants(): AgentProviderConfigurationStatusWithFlowGrant[] {
  const config = loadConfig()
  return getProviderConfigurationStatuses().map((status) => ({
    ...status,
    flowGranted: config.flowProviderGrants.includes(status.providerId),
  }))
}

export function isProviderGrantedToFlow(providerId: ProviderIdV1): boolean {
  return loadConfig().flowProviderGrants.includes(providerId)
}

/** Local, non-secret consent for the separate QA Studio CLI bridge. */
export function isQaCliProviderGranted(providerId: unknown): boolean {
  if (typeof providerId !== 'string' || !CLI_PROVIDER_IDS_V1.includes(providerId as CliProviderIdV1)) return false
  const typedProviderId = providerId as CliProviderIdV1
  try {
    const config = loadConfig()
    if (hasUnreconciledQaCliRevocation(typedProviderId, config)) return false
    // The config lock serializes unrelated writes too. Only a provider-specific
    // revocation marker is evidence that this consent was revoked.
    if (getQaCliRevocationMarkerPaths(typedProviderId).length > 0) {
      blockedQaCliProviderGrants.add(typedProviderId)
      return false
    }
    blockedQaCliProviderGrants.delete(typedProviderId)
    if ((config.qaCliProviderCooldownUntil[typedProviderId] ?? 0) > Date.now()) return false
    const granted = config.qaCliProviderGrants.includes(typedProviderId)
    return granted && getQaCliRevocationMarkerPaths(typedProviderId).length === 0
  } catch {
    blockedQaCliProviderGrants.add(typedProviderId)
    return false
  }
}

function hasUnreconciledQaCliRevocation(providerId: CliProviderIdV1, config: AgentConfig): boolean {
  if (!failedQaCliRevocations.has(providerId)) return false
  const failure = failedQaCliRevocations.get(providerId)!
  const currentRevision = config.qaCliProviderGrantRevisions[providerId]
  if (!failure.known || !config.qaCliProviderGrants.includes(providerId) || !currentRevision || currentRevision === failure.revision) return true
  failedQaCliRevocations.delete(providerId)
  blockedQaCliProviderGrants.delete(providerId)
  return false
}

function getQaCliRevocationMarkerPath(providerId: CliProviderIdV1): string {
  return `${getConfigPath()}.qa-cli-revoked-${providerId}`
}

function getQaCliRevocationMarkerPaths(providerId: CliProviderIdV1): string[] {
  const configPath = getConfigPath()
  const directory = path.dirname(configPath)
  const prefix = `${path.basename(configPath)}.qa-cli-revoked-${providerId}`
  try {
    return fs.readdirSync(directory)
      .filter((name) => name === prefix || name.startsWith(`${prefix}-`))
      .map((name) => path.join(directory, name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function persistQaCliRevocationMarker(providerId: CliProviderIdV1, cooldownMs: number): void {
  blockedQaCliProviderGrants.add(providerId)
  const markerPath = `${getQaCliRevocationMarkerPath(providerId)}-${crypto.randomUUID()}`
  const temporaryPath = path.join(path.dirname(markerPath), `.${path.basename(markerPath)}.tmp`)
  try {
    ensurePrivateDirectory(path.dirname(markerPath))
    const blockedUntil = cooldownMs > 0 ? Date.now() + cooldownMs : 0
    fs.writeFileSync(temporaryPath, blockedUntil > 0 ? `revoked ${blockedUntil}\n` : 'revoked\n', { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporaryPath, markerPath)
  } catch (error) {
    try { fs.rmSync(temporaryPath, { force: true }) } catch { /* the deny cache remains authoritative */ }
    throw error
  }
}

/** Linearize the final grant/deadline check with starting the provider process. */
export function withQaCliProviderGrantAtProcessStart<T>(providerId: CliProviderIdV1, deadlineMs: number, start: () => T): T {
  return withConfigWriteLock(() => {
    const current = loadConfigForMutation()
    if (hasUnreconciledQaCliRevocation(providerId, current) || blockedQaCliProviderGrants.has(providerId)
      || (current.qaCliProviderCooldownUntil[providerId] ?? 0) > Date.now()
      || getQaCliRevocationMarkerPaths(providerId).length > 0 || !current.qaCliProviderGrants.includes(providerId)
      || !Number.isFinite(deadlineMs) || deadlineMs <= performance.now()) {
      throw new Error('CLI provider grant was revoked or expired before inference process start')
    }
    return start()
  })
}

export function setQaCliProviderGrant(providerId: unknown, granted: unknown, cooldownMs = 0): boolean {
  if (typeof providerId !== 'string' || !CLI_PROVIDER_IDS_V1.includes(providerId as CliProviderIdV1) || typeof granted !== 'boolean'
    || !Number.isInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > 90_000) throw new Error('Invalid CLI provider grant')
  const typedProviderId = providerId as CliProviderIdV1
  let failedRevision: string | null = null
  let failedRevisionKnown = false
  if (!granted) {
    try { persistQaCliRevocationMarker(typedProviderId, cooldownMs) }
    catch (error) {
      try {
        failedRevision = loadConfig().qaCliProviderGrantRevisions[typedProviderId] ?? null
        failedRevisionKnown = true
      } catch { /* unknown baselines cannot be reconciled automatically */ }
      failedQaCliRevocations.set(typedProviderId, { revision: failedRevision, known: failedRevisionKnown })
      // If the marker cannot be made durable, still remove the durable grant
      // when the config store is writable. The process latch remains the last
      // fail-closed fallback if both persistence paths fail.
      try {
        withConfigWriteLockRetry(() => {
          const current = loadConfigForMutation()
          const grants = current.qaCliProviderGrants.filter((candidate) => candidate !== typedProviderId)
          const cooldowns = { ...current.qaCliProviderCooldownUntil }
          if (cooldownMs > 0) cooldowns[typedProviderId] = Date.now() + cooldownMs
          writePrivateFile(getConfigPath(), JSON.stringify(toStoredConfig({ ...current, qaCliProviderGrants: grants, qaCliProviderCooldownUntil: cooldowns }), null, 2))
        })
      } catch { /* the process-local denial remains authoritative */ }
      throw error
    }
  }
  const markersToClear = granted ? getQaCliRevocationMarkerPaths(typedProviderId) : []
  const result = withConfigWriteLock(() => {
    const activeMarkers = granted ? getQaCliRevocationMarkerPaths(typedProviderId) : []
    if (granted && activeMarkers.some((markerPath) => {
      try {
        const content = fs.readFileSync(markerPath, 'utf8')
        const expiry = /^revoked (\d+)\s*$/u.exec(content)?.[1]
        return expiry !== undefined && Number(expiry) > Date.now()
      } catch { return true }
    })) throw new Error('CLI provider grant cooldown is still active.')
    const current = loadConfigForMutation()
    if (granted && (current.qaCliProviderCooldownUntil[typedProviderId] ?? 0) > Date.now()) {
      throw new Error('CLI provider grant cooldown is still active.')
    }
    const grants = new Set(current.qaCliProviderGrants)
    if (granted) grants.add(typedProviderId)
    else grants.delete(typedProviderId)
    const revisions = { ...current.qaCliProviderGrantRevisions }
    const cooldowns = { ...current.qaCliProviderCooldownUntil }
    if (granted) {
      revisions[typedProviderId] = crypto.randomUUID()
      delete cooldowns[typedProviderId]
    } else if (cooldownMs > 0) cooldowns[typedProviderId] = Date.now() + cooldownMs
    const merged = { ...current, qaCliProviderGrants: CLI_PROVIDER_IDS_V1.filter((candidate) => grants.has(candidate)), qaCliProviderGrantRevisions: revisions, qaCliProviderCooldownUntil: cooldowns }
    writePrivateFile(getConfigPath(), JSON.stringify(toStoredConfig(merged), null, 2))
    for (const markerPath of markersToClear) fs.rmSync(markerPath, { force: true })
    return granted
  })
  if (granted && getQaCliRevocationMarkerPaths(typedProviderId).length === 0) {
    blockedQaCliProviderGrants.delete(typedProviderId)
    failedQaCliRevocations.delete(typedProviderId)
  }
  return result
}

export function setFlowProviderGrant(providerIdValue: unknown, grantedValue: unknown): AgentProviderConfigurationStatusWithFlowGrant {
  const providerId = typeof providerIdValue === 'string' && PROVIDER_IDS_V1.includes(providerIdValue as ProviderIdV1)
    ? providerIdValue as ProviderIdV1
    : null
  if (!providerId || typeof grantedValue !== 'boolean') throw new Error('Invalid provider grant')
  const current = loadConfigForMutation()
  if (grantedValue) {
    const configured = Boolean(current.aiDefaultModels[providerId])
      && (!isCloudProvider(providerId) || Boolean(current.aiApiKeys[providerId]))
    if (!configured) throw new Error('Provider must be configured before it can be granted to Flow')
  }
  const grants = new Set(current.flowProviderGrants)
  if (grantedValue) grants.add(providerId)
  else grants.delete(providerId)
  saveConfig({ ...current, flowProviderGrants: PROVIDER_IDS_V1.filter((candidate) => grants.has(candidate)) })
  return getProviderConfigurationStatusesWithFlowGrants().find((status) => status.providerId === providerId)!
}

function parseProviderConfigurationSaveRequest(value: unknown): AgentProviderConfigurationSaveRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error('Invalid provider configuration')
  }
  const input = value as Record<string, unknown>
  const allowedKeys = new Set(['providerId', 'defaultModel', 'apiKey'])
  if (!Object.hasOwn(input, 'providerId') || Object.keys(input).some((key) => !allowedKeys.has(key))) {
    throw new Error('Invalid provider configuration')
  }
  const providerId = typeof input.providerId === 'string' && PROVIDER_IDS_V1.includes(input.providerId as ProviderIdV1)
    ? input.providerId as ProviderIdV1
    : null
  if (!providerId) throw new Error('Invalid provider configuration')
  if (input.defaultModel !== undefined && input.defaultModel !== null && !validModel(input.defaultModel)) {
    throw new Error('Invalid provider configuration')
  }
  if (input.apiKey !== undefined && input.apiKey !== null && typeof input.apiKey !== 'string') {
    throw new Error('Invalid provider configuration')
  }
  return {
    providerId,
    ...(input.defaultModel !== undefined ? { defaultModel: input.defaultModel as string | null } : {}),
    ...(input.apiKey !== undefined ? { apiKey: input.apiKey as string | null } : {}),
  }
}

export function saveProviderConfiguration(requestValue: unknown): AgentProviderConfigurationStatus {
  const request = parseProviderConfigurationSaveRequest(requestValue)
  const { providerId } = request
  const current = loadConfigForMutation()
  const nextKeys = { ...current.aiApiKeys }
  const nextModels = { ...current.aiDefaultModels }
  let nextFlowProviderGrants = [...current.flowProviderGrants]
  if (request.defaultModel !== undefined) {
    if (request.defaultModel === null) delete nextModels[providerId]
    else {
      const model = validModel(request.defaultModel)
      if (!model) throw new Error('Invalid provider configuration')
      nextModels[providerId] = model
    }
  }
  if (isCloudProvider(providerId)) {
    if (request.apiKey !== undefined) {
      nextFlowProviderGrants = nextFlowProviderGrants.filter((candidate) => candidate !== providerId)
    }
    if (request.apiKey === null) delete nextKeys[providerId]
    else if (request.apiKey !== undefined) {
      if (typeof request.apiKey !== 'string' || !request.apiKey.trim() || request.apiKey.length > 16_384) throw new Error('Invalid provider configuration')
      nextKeys[providerId] = request.apiKey.trim()
    }
  } else {
    if (request.apiKey !== undefined && request.apiKey !== null) throw new Error('Invalid provider configuration')
    delete nextKeys[providerId]
  }
  saveConfig({
    ...current,
    aiProvider: providerId,
    aiApiKeys: nextKeys,
    aiDefaultModels: nextModels,
    flowProviderGrants: nextFlowProviderGrants,
  })
  return getProviderConfigurationStatuses().find((status) => status.providerId === providerId)!
}

export function deleteProviderConfiguration(providerIdValue: unknown): AgentProviderConfigurationStatus {
  const providerId = canonicalProviderId(providerIdValue)
  if (!providerId) throw new Error('Invalid provider configuration')
  const current = loadConfigForMutation()
  const nextKeys = { ...current.aiApiKeys }
  const nextModels = { ...current.aiDefaultModels }
  const nextFlowProviderGrants = current.flowProviderGrants.filter((candidate) => candidate !== providerId)
  delete nextKeys[providerId]
  delete nextModels[providerId]
  saveConfig({
    ...current,
    aiProvider: current.aiProvider === providerId ? null : current.aiProvider,
    aiApiKeys: nextKeys,
    aiDefaultModels: nextModels,
    flowProviderGrants: nextFlowProviderGrants,
  })
  return getProviderConfigurationStatuses().find((status) => status.providerId === providerId)!
}

export function resolveProviderConnection(providerValue: unknown): { providerId: ProviderIdV1; key?: string } | null {
  const config = loadConfig()
  const providerId = providerValue === undefined || providerValue === null
    ? config.aiProvider
    : canonicalProviderId(providerValue)
  if (!providerId) return null
  const key = config.aiApiKeys[providerId]
  if (isCloudProvider(providerId) && !key) return null
  return { providerId, ...(key ? { key } : {}) }
}

export function resolveProviderRuntime(providerValue: unknown): { providerId: ProviderIdV1; model: string; key?: string } | null {
  const connection = resolveProviderConnection(providerValue)
  if (!connection) return null
  const model = loadConfig().aiDefaultModels[connection.providerId]
  return model ? { ...connection, model } : null
}

export function getConfigSummary(): AgentConfigSummary {
  const config = loadConfig()
  const selectedProvider = config.aiProvider
  const selectedModel = selectedProvider ? config.aiDefaultModels[selectedProvider] : null
  const selectedCredentialReady = selectedProvider
    ? !isCloudProvider(selectedProvider) || Boolean(config.aiApiKeys[selectedProvider])
    : false
  return {
    aiProvider: config.aiProvider,
    aiConfigured: Boolean(selectedProvider && selectedModel && selectedCredentialReady),
    integrations: {
      gitlab: Boolean(config.gitlabToken),
      github: Boolean(config.githubToken),
      youtrack: Boolean(config.youtrackToken),
    },
    port: config.port,
  }
}
