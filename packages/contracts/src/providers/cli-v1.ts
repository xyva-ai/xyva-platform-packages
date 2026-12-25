/** Transport-safe contract for the separately authorized local CLI gateway. */

/**
 * Official CLIs that the transport can describe. Listing a provider here is
 * not an execution grant: calls still need product capability, a local grant,
 * and the explicit test-mode gate.
 */
export const CLI_PROVIDER_IDS_V1 = ['codex', 'claude', 'agy'] as const
export type CliProviderIdV1 = (typeof CLI_PROVIDER_IDS_V1)[number]
export const CLI_EXECUTION_MODES_V1 = ['read_only'] as const
export type CliExecutionModeV1 = (typeof CLI_EXECUTION_MODES_V1)[number]
export const CLI_FAILURE_CODES_V1 = [
  'invalid_request', 'unsupported_provider', 'product_not_authorized',
  'feature_disabled', 'cli_not_installed', 'cli_not_authenticated',
  'provider_unavailable', 'process_start_failed', 'timeout', 'cancelled',
  'busy', 'conflict', 'adapter_error',
] as const
export type CliFailureCodeV1 = (typeof CLI_FAILURE_CODES_V1)[number]

export interface ProviderCliCapabilitiesRequestV1 { schemaVersion: 1; requestId: string; capabilityRevision?: 2 | 3 }
export interface ProviderCliRequestBindingV1 { requestId: string; providerId: CliProviderIdV1; mode: CliExecutionModeV1; prompt: string; modelId?: string }
export function providerCliRequestBindingInputV1(request: ProviderCliRequestBindingV1): string {
  return JSON.stringify({ schemaVersion: 1, requestId: request.requestId, providerId: request.providerId, mode: request.mode, prompt: request.prompt, modelId: request.modelId ?? null })
}
export interface ProviderCliGrantRequestV1 { schemaVersion: 1; requestId: string; providerId: CliProviderIdV1; enabled: false }
export interface ProviderCliLoginRequestV1 { schemaVersion: 1; requestId: string; providerId: CliProviderIdV1 }
export type ProviderCliLoginOutcomeV1 =
  | { schemaVersion: 1; status: 'started'; requestId: string; providerId: CliProviderIdV1 }
  | { schemaVersion: 1; status: 'failed'; requestId: string; code: CliFailureCodeV1; retryable: boolean }
export type ProviderCliGrantOutcomeV1 =
  | { schemaVersion: 1; status: 'completed'; requestId: string; providerId: CliProviderIdV1; enabled: false }
  | { schemaVersion: 1; status: 'failed'; requestId: string; code: 'invalid_request' | 'product_not_authorized'; retryable: false }
export interface ProviderCliCapabilityV1 {
  schemaVersion: 1
  providerId: CliProviderIdV1
  installed: boolean
  authenticated: boolean | null
  enabled: boolean
  modes: CliExecutionModeV1[]
  modelSelectionAvailable?: boolean
  locallyGranted?: boolean
  loginAvailable?: boolean
  inferenceAvailable?: boolean
  streamingAvailable?: boolean
  structuredOutputAvailable?: boolean
  cancellationAvailable?: boolean
  authenticationCheckAvailable?: boolean
  sandboxModeSupported?: boolean
  modelIds?: string[]
  authorizationGrantRequired?: boolean
}
export type ProviderCliCapabilitiesOutcomeV1 =
  | { schemaVersion: 1; status: 'completed'; requestId: string; capabilities: ProviderCliCapabilityV1[]; sessionBinding?: string }
  | { schemaVersion: 1; status: 'failed'; requestId: string; code: CliFailureCodeV1; retryable: boolean }

export interface ProviderCliInferenceRequestV1 {
  schemaVersion: 1
  requestId: string
  providerId: CliProviderIdV1
  mode: CliExecutionModeV1
  prompt: string
  modelId?: string
  authorizationGrant?: string
}
export type ProviderCliInferenceOutcomeV1 =
  | { schemaVersion: 1; status: 'completed'; requestId: string; providerId: CliProviderIdV1; outputText: string; inputTokens: number | null; outputTokens: number | null }
  | { schemaVersion: 1; status: 'cancelled'; requestId: string }
  | { schemaVersion: 1; status: 'failed'; requestId: string; code: CliFailureCodeV1; retryable: boolean }

export interface ProviderCliCancellationRequestV1 { schemaVersion: 1; requestId: string }
export type ProviderCliCancellationOutcomeV1 =
  | { schemaVersion: 1; status: 'completed'; requestId: string; cancellationRequested: true }
  | { schemaVersion: 1; status: 'failed'; requestId: string; code: 'invalid_request' | 'product_not_authorized' | 'conflict'; retryable: false }

export class ProviderCliContractValidationError extends Error {
  public constructor() { super('Invalid provider CLI contract'); this.name = 'ProviderCliContractValidationError' }
}

type RecordValue = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const MAX_PROMPT_BYTES = 32 * 1024
function fail(): never { throw new ProviderCliContractValidationError() }
function record(value: unknown): RecordValue { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) fail(); return value as RecordValue }
function exact(value: RecordValue, keys: readonly string[]): void { const actual = Object.keys(value).sort(); const wanted = [...keys].sort(); if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) fail() }
function requestId(value: unknown): string { if (typeof value !== 'string' || !ID.test(value)) fail(); return value }
function schema(value: unknown): 1 { if (value !== 1) fail(); return 1 }
function provider(value: unknown): CliProviderIdV1 { if (typeof value !== 'string' || !CLI_PROVIDER_IDS_V1.includes(value as CliProviderIdV1)) fail(); return value as CliProviderIdV1 }
function mode(value: unknown): CliExecutionModeV1 { if (typeof value !== 'string' || !CLI_EXECUTION_MODES_V1.includes(value as CliExecutionModeV1)) fail(); return value as CliExecutionModeV1 }
function prompt(value: unknown, providerId: CliProviderIdV1): string { const limit = providerId === 'agy' ? 8 * 1024 : MAX_PROMPT_BYTES; if (typeof value !== 'string' || !value.trim() || value.includes('\0') || new TextEncoder().encode(value).byteLength > limit) fail(); return value }
function modelId(value: unknown): string { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(value)) fail(); return value }

export function validateProviderCliCapabilitiesRequestV1(value: unknown): ProviderCliCapabilitiesRequestV1 { const input = record(value); const keys = Object.keys(input); if (keys.some((key) => !['schemaVersion', 'requestId', 'capabilityRevision'].includes(key)) || !['schemaVersion', 'requestId'].every((key) => keys.includes(key)) || (input.capabilityRevision !== undefined && input.capabilityRevision !== 2 && input.capabilityRevision !== 3)) fail(); return { schemaVersion: schema(input.schemaVersion), requestId: requestId(input.requestId), ...(input.capabilityRevision === 2 || input.capabilityRevision === 3 ? { capabilityRevision: input.capabilityRevision } : {}) } }
export function validateProviderCliGrantRequestV1(value: unknown): ProviderCliGrantRequestV1 { const input = record(value); exact(input, ['schemaVersion', 'requestId', 'providerId', 'enabled']); if (input.enabled !== false) fail(); return { schemaVersion: schema(input.schemaVersion), requestId: requestId(input.requestId), providerId: provider(input.providerId), enabled: false } }
export function validateProviderCliLoginRequestV1(value: unknown): ProviderCliLoginRequestV1 { const input = record(value); exact(input, ['schemaVersion', 'requestId', 'providerId']); return { schemaVersion: schema(input.schemaVersion), requestId: requestId(input.requestId), providerId: provider(input.providerId) } }
export function validateProviderCliLoginOutcomeV1(value: unknown): ProviderCliLoginOutcomeV1 { const input = record(value); schema(input.schemaVersion); if (input.status === 'started') { exact(input, ['schemaVersion', 'status', 'requestId', 'providerId']); return { schemaVersion: 1, status: 'started', requestId: requestId(input.requestId), providerId: provider(input.providerId) } } if (input.status === 'failed') { exact(input, ['schemaVersion', 'status', 'requestId', 'code', 'retryable']); if (typeof input.retryable !== 'boolean') fail(); return { schemaVersion: 1, status: 'failed', requestId: requestId(input.requestId), code: failureCode(input.code), retryable: input.retryable } } fail() }
export function validateProviderCliGrantOutcomeV1(value: unknown): ProviderCliGrantOutcomeV1 { const input = record(value); schema(input.schemaVersion); if (input.status === 'completed') { exact(input, ['schemaVersion', 'status', 'requestId', 'providerId', 'enabled']); if (input.enabled !== false) fail(); return { schemaVersion: 1, status: 'completed', requestId: requestId(input.requestId), providerId: provider(input.providerId), enabled: false } } if (input.status === 'failed') { exact(input, ['schemaVersion', 'status', 'requestId', 'code', 'retryable']); if ((input.code !== 'invalid_request' && input.code !== 'product_not_authorized') || input.retryable !== false) fail(); return { schemaVersion: 1, status: 'failed', requestId: requestId(input.requestId), code: input.code, retryable: false } } fail() }
export function validateProviderCliInferenceRequestV1(value: unknown): ProviderCliInferenceRequestV1 { const input = record(value); const keys = Object.keys(input); if (keys.some((key) => !['schemaVersion', 'requestId', 'providerId', 'mode', 'prompt', 'modelId', 'authorizationGrant'].includes(key)) || ['schemaVersion', 'requestId', 'providerId', 'mode', 'prompt'].some((key) => !keys.includes(key))) fail(); const providerId = provider(input.providerId); if (input.authorizationGrant !== undefined && (typeof input.authorizationGrant !== 'string' || input.authorizationGrant.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(input.authorizationGrant))) fail(); return { schemaVersion: schema(input.schemaVersion), requestId: requestId(input.requestId), providerId, mode: mode(input.mode), prompt: prompt(input.prompt, providerId), ...(input.modelId === undefined ? {} : { modelId: modelId(input.modelId) }), ...(input.authorizationGrant === undefined ? {} : { authorizationGrant: input.authorizationGrant }) } }
export function validateProviderCliCancellationRequestV1(value: unknown): ProviderCliCancellationRequestV1 { const input = record(value); exact(input, ['schemaVersion', 'requestId']); return { schemaVersion: schema(input.schemaVersion), requestId: requestId(input.requestId) } }

function failureCode(value: unknown): CliFailureCodeV1 { if (typeof value !== 'string' || !CLI_FAILURE_CODES_V1.includes(value as CliFailureCodeV1)) fail(); return value as CliFailureCodeV1 }
function nullableTokens(value: unknown): number | null { if (value === null) return null; if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(); return value }
function outcomeText(value: unknown): string { if (typeof value !== 'string' || !value.trim() || new TextEncoder().encode(value).byteLength > 256 * 1024) fail(); return value }

export function validateProviderCliInferenceOutcomeV1(value: unknown): ProviderCliInferenceOutcomeV1 {
  const input = record(value); schema(input.schemaVersion); const status = input.status
  if (status === 'completed') { exact(input, ['schemaVersion', 'status', 'requestId', 'providerId', 'outputText', 'inputTokens', 'outputTokens']); return { schemaVersion: 1, status, requestId: requestId(input.requestId), providerId: provider(input.providerId), outputText: outcomeText(input.outputText), inputTokens: nullableTokens(input.inputTokens), outputTokens: nullableTokens(input.outputTokens) } }
  if (status === 'cancelled') { exact(input, ['schemaVersion', 'status', 'requestId']); return { schemaVersion: 1, status, requestId: requestId(input.requestId) } }
  if (status === 'failed') { exact(input, ['schemaVersion', 'status', 'requestId', 'code', 'retryable']); if (typeof input.retryable !== 'boolean') fail(); return { schemaVersion: 1, status, requestId: requestId(input.requestId), code: failureCode(input.code), retryable: input.retryable } }
  fail()
}

export function validateProviderCliCapabilitiesOutcomeV1(value: unknown): ProviderCliCapabilitiesOutcomeV1 {
  const input = record(value); schema(input.schemaVersion)
  if (input.status === 'failed') { exact(input, ['schemaVersion', 'status', 'requestId', 'code', 'retryable']); if (typeof input.retryable !== 'boolean') fail(); return { schemaVersion: 1, status: 'failed', requestId: requestId(input.requestId), code: failureCode(input.code), retryable: input.retryable } }
  if (input.status !== 'completed') fail(); const outcomeKeys = Object.keys(input); if (outcomeKeys.some((key) => !['schemaVersion', 'status', 'requestId', 'capabilities', 'sessionBinding'].includes(key)) || ['schemaVersion', 'status', 'requestId', 'capabilities'].some((key) => !outcomeKeys.includes(key)) || (input.sessionBinding !== undefined && (typeof input.sessionBinding !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/u.test(input.sessionBinding))) || !Array.isArray(input.capabilities)) fail()
  const capabilities = input.capabilities.flatMap((value) => { const item = record(value); const keys = Object.keys(item); const optional = ['modelSelectionAvailable', 'locallyGranted', 'loginAvailable', 'inferenceAvailable', 'streamingAvailable', 'structuredOutputAvailable', 'cancellationAvailable', 'authenticationCheckAvailable', 'sandboxModeSupported', 'authorizationGrantRequired']; const base = ['schemaVersion', 'providerId', 'installed', 'authenticated', 'enabled', 'modes']; if (keys.some((key) => ![...base, ...optional, 'modelIds'].includes(key)) || base.some((key) => !keys.includes(key))) fail(); if (optional.some((key) => item[key] !== undefined && typeof item[key] !== 'boolean')) fail(); if (item.modelIds !== undefined && (!Array.isArray(item.modelIds) || item.modelIds.length > 64 || item.modelIds.some((candidate) => typeof candidate !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(candidate)))) fail(); if (schema(item.schemaVersion) !== 1 || typeof item.installed !== 'boolean' || (item.authenticated !== null && typeof item.authenticated !== 'boolean') || typeof item.enabled !== 'boolean' || !Array.isArray(item.modes) || item.modes.some((candidate) => !CLI_EXECUTION_MODES_V1.includes(candidate as CliExecutionModeV1))) fail(); if (item.providerId === 'gemini') return []; const providerId = provider(item.providerId); return [{ schemaVersion: 1 as const, providerId, installed: item.installed, authenticated: item.authenticated, enabled: item.enabled, modes: [...item.modes] as CliExecutionModeV1[], ...Object.fromEntries(optional.filter((key) => item[key] !== undefined).map((key) => [key, item[key]])), ...(item.modelIds === undefined ? {} : { modelIds: [...item.modelIds] as string[] }) }] })
  return { schemaVersion: 1, status: 'completed', requestId: requestId(input.requestId), capabilities, ...(input.sessionBinding === undefined ? {} : { sessionBinding: input.sessionBinding as string }) }
}

export function validateProviderCliCancellationOutcomeV1(value: unknown): ProviderCliCancellationOutcomeV1 {
  const input = record(value); schema(input.schemaVersion)
  if (input.status === 'completed') { exact(input, ['schemaVersion', 'status', 'requestId', 'cancellationRequested']); if (input.cancellationRequested !== true) fail(); return { schemaVersion: 1, status: 'completed', requestId: requestId(input.requestId), cancellationRequested: true } }
  if (input.status === 'failed') { exact(input, ['schemaVersion', 'status', 'requestId', 'code', 'retryable']); if ((input.code !== 'invalid_request' && input.code !== 'product_not_authorized' && input.code !== 'conflict') || input.retryable !== false) fail(); return { schemaVersion: 1, status: 'failed', requestId: requestId(input.requestId), code: input.code, retryable: false } }
  fail()
}
