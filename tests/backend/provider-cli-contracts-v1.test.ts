import { describe, expect, it } from 'vitest'

import {
  ProviderCliContractValidationError,
  validateProviderCliCancellationOutcomeV1,
  validateProviderCliCapabilitiesOutcomeV1,
  validateProviderCliInferenceOutcomeV1,
  validateProviderCliInferenceRequestV1,
  validateProviderCliCapabilitiesRequestV1,
  validateProviderCliGrantRequestV1,
  validateProviderCliGrantOutcomeV1,
  validateProviderCliLoginOutcomeV1,
  validateProviderCliLoginRequestV1,
} from '../../packages/contracts/src/providers/cli-v1.js'

describe('provider CLI contracts v1', () => {
  it('accepts the three official provider identifiers but only read-only, secret-free requests', () => {
    expect(validateProviderCliInferenceRequestV1({
      schemaVersion: 1, requestId: 'cli-1', providerId: 'codex', mode: 'read_only', prompt: 'Summarize this synthetic failure.',
    })).toMatchObject({ providerId: 'codex', mode: 'read_only' })
    expect(validateProviderCliInferenceRequestV1({
      schemaVersion: 1, requestId: 'claude-1', providerId: 'claude', mode: 'read_only', prompt: 'Synthetic only.',
    })).toMatchObject({ providerId: 'claude' })
    expect(validateProviderCliInferenceRequestV1({
      schemaVersion: 1, requestId: 'gemini-1', providerId: 'agy', mode: 'read_only', prompt: 'Synthetic only.',
    })).toMatchObject({ providerId: 'agy' })
    expect(validateProviderCliInferenceOutcomeV1({
      schemaVersion: 1, status: 'completed', requestId: 'cli-1', providerId: 'codex', outputText: 'Synthetic response.', inputTokens: 2, outputTokens: 3,
    })).toMatchObject({ status: 'completed', providerId: 'codex' })
    expect(validateProviderCliCapabilitiesOutcomeV1({
      schemaVersion: 1, status: 'completed', requestId: 'cap-1', capabilities: [{ schemaVersion: 1, providerId: 'codex', installed: true, authenticated: null, enabled: false, modes: ['read_only'] }],
    })).toMatchObject({ status: 'completed' })
    expect(validateProviderCliCancellationOutcomeV1({ schemaVersion: 1, status: 'completed', requestId: 'cli-1', cancellationRequested: true }))
      .toMatchObject({ status: 'completed' })
  })

  it('validates explicit provider-local grant and revocation without extra fields', () => {
    expect(validateProviderCliGrantRequestV1({ schemaVersion: 1, requestId: 'grant-1', providerId: 'agy', enabled: false }))
      .toEqual({ schemaVersion: 1, requestId: 'grant-1', providerId: 'agy', enabled: false })
    expect(validateProviderCliGrantOutcomeV1({ schemaVersion: 1, status: 'completed', requestId: 'grant-1', providerId: 'agy', enabled: false }))
      .toMatchObject({ status: 'completed', enabled: false })
    expect(() => validateProviderCliGrantRequestV1({ schemaVersion: 1, requestId: 'grant-1', providerId: 'agy', enabled: true }))
      .toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliGrantRequestV1({ schemaVersion: 1, requestId: 'grant-1', providerId: 'agy', enabled: true, scope: 'other-user' }))
      .toThrow(ProviderCliContractValidationError)
  })

  it('validates an explicit local terminal login request without accepting commands or credentials', () => {
    const request = { schemaVersion: 1, requestId: 'login-codex', providerId: 'codex' }
    expect(validateProviderCliLoginRequestV1(request)).toEqual(request)
    expect(validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'started', requestId: 'login-codex', providerId: 'codex' }))
      .toMatchObject({ status: 'started', providerId: 'codex' })
    expect(() => validateProviderCliLoginRequestV1({ ...request, command: 'codex login' })).toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliLoginOutcomeV1({ schemaVersion: 1, status: 'started', requestId: 'login-codex', providerId: 'codex', authCode: 'secret' }))
      .toThrow(ProviderCliContractValidationError)
  })

  it('fails closed for an unknown CLI, secret-shaped fields, unsafe modes, and malformed outcomes', () => {
    const request = { schemaVersion: 1, requestId: 'cli-1', providerId: 'codex', mode: 'read_only', prompt: 'safe' }
    expect(() => validateProviderCliInferenceRequestV1({ ...request, providerId: 'unknown-cli' })).toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliInferenceRequestV1({ ...request, mode: 'write' })).toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliInferenceRequestV1({ ...request, apiKey: 'secret' })).toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliInferenceRequestV1({ ...request, workingDirectory: '/tmp' })).toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliInferenceRequestV1({ ...request, prompt: 'unsafe\0prompt' })).toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliInferenceRequestV1({ ...request, modelId: '--dangerous' })).toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliInferenceRequestV1({ ...request, providerId: 'agy', prompt: 'x'.repeat(8 * 1024 + 1) })).toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliInferenceOutcomeV1({ schemaVersion: 1, status: 'completed', requestId: 'cli-1', providerId: 'codex', outputText: 'x', inputTokens: 1, outputTokens: 1, stderr: 'secret' }))
      .toThrow(ProviderCliContractValidationError)
    expect(() => validateProviderCliCancellationOutcomeV1({ schemaVersion: 1, status: 'failed', requestId: 'cli-1', code: 'adapter_error', retryable: false }))
      .toThrow(ProviderCliContractValidationError)
  })

  it('negotiates revisions 2 and 3 while validating explicit provider features', () => {
    expect(validateProviderCliCapabilitiesRequestV1({ schemaVersion: 1, requestId: 'cap-v2', capabilityRevision: 2 }))
      .toEqual({ schemaVersion: 1, requestId: 'cap-v2', capabilityRevision: 2 })
    expect(validateProviderCliCapabilitiesRequestV1({ schemaVersion: 1, requestId: 'cap-v3', capabilityRevision: 3 }))
      .toEqual({ schemaVersion: 1, requestId: 'cap-v3', capabilityRevision: 3 })
    expect(() => validateProviderCliCapabilitiesRequestV1({ schemaVersion: 1, requestId: 'cap-v4', capabilityRevision: 4 }))
      .toThrow(ProviderCliContractValidationError)
    expect(validateProviderCliCapabilitiesOutcomeV1({
      schemaVersion: 1, status: 'completed', requestId: 'cap-v2', capabilities: [{
        schemaVersion: 1, providerId: 'agy', installed: true, authenticated: true, enabled: true, modes: ['read_only'],
        modelSelectionAvailable: true, locallyGranted: true, loginAvailable: true, inferenceAvailable: true, streamingAvailable: false,
        structuredOutputAvailable: false, cancellationAvailable: true,
        authenticationCheckAvailable: true, sandboxModeSupported: true, modelIds: ['gemini-4-neon-high', 'gemini-4-carbon-medium'],
      }],
    })).toMatchObject({ capabilities: [{ providerId: 'agy', locallyGranted: true, loginAvailable: true, inferenceAvailable: true, streamingAvailable: false, sandboxModeSupported: true, modelIds: ['gemini-4-neon-high', 'gemini-4-carbon-medium'] }] })
  })
})
