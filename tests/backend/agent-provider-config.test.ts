// @vitest-environment node

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  deleteProviderConfiguration,
  getConfigSummary,
  getProviderConfigurationStatuses,
  getProviderConfigurationStatusesWithFlowGrants,
  isQaCliProviderGranted,
  loadConfig,
  resolveProviderRuntime,
  saveConfig,
  saveProviderConfiguration,
  setQaCliProviderGrant,
  setFlowProviderGrant,
  withQaCliProviderGrantAtProcessStart,
} from '../../packages/agent/src/config.js'
import { ensurePrivateDirectory } from '../../packages/agent/src/secure-store.js'
import { readPrivateFile, writePrivateFile } from '../../packages/agent/src/secure-store.js'

const stateDirectories: string[] = []
const previousStateDirectory = process.env.XYVA_AGENT_STATE_DIR

function expectPrivateFileProtection(filePath: string): void {
  if (process.platform === 'win32') {
    expect(() => readPrivateFile(filePath)).not.toThrow()
    return
  }
  expect(fs.statSync(filePath).mode & 0o777).toBe(0o600)
}

function useIsolatedState(): string {
  // The native Windows store must create and own the private state root; an
  // already-created Temp child deliberately fails its inherited ACL preflight.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-provider-config-'))
  const directory = path.join(parent, 'state')
  stateDirectories.push(parent)
  process.env.XYVA_AGENT_STATE_DIR = directory
  return directory
}

afterEach(() => {
  process.env.XYVA_AGENT_STATE_DIR = previousStateDirectory
  for (const directory of stateDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('agent provider configuration', () => {
  it('fails closed while any config writer lock exists and allows a deliberate recovery after it is removed', () => {
    const directory = useIsolatedState()
    ensurePrivateDirectory(directory)
    const lockPath = path.join(directory, 'config.json.lock')
    fs.writeFileSync(lockPath, '')
    expect(isQaCliProviderGranted('codex')).toBe(false)
    expect(() => setQaCliProviderGrant('codex', true)).toThrow(/busy/u)
    fs.rmSync(lockPath)
    expect(() => setQaCliProviderGrant('codex', true)).not.toThrow()
    expect(fs.existsSync(lockPath)).toBe(false)
    expect(isQaCliProviderGranted('codex')).toBe(true)
    let started = false
    expect(withQaCliProviderGrantAtProcessStart('codex', performance.now() + 1_000, () => {
      expect(fs.existsSync(lockPath)).toBe(true)
      expect(() => setQaCliProviderGrant('codex', false)).toThrow(/busy/u)
      started = true
      return 'spawned'
    })).toBe('spawned')
    expect(started).toBe(true)
    expect(isQaCliProviderGranted('codex')).toBe(false)
  })

  it('persists denial and blocks immediate regrant when revocation meets a busy config lock', () => {
    const directory = useIsolatedState()
    ensurePrivateDirectory(directory)
    setQaCliProviderGrant('codex', true)
    const lockPath = path.join(directory, 'config.json.lock')
    fs.writeFileSync(lockPath, '')

    expect(() => setQaCliProviderGrant('codex', false, 90_000)).toThrow(/busy/u)
    expect(isQaCliProviderGranted('codex')).toBe(false)
    fs.rmSync(lockPath)
    expect(() => setQaCliProviderGrant('codex', true)).toThrow(/cooldown/u)
    expect(isQaCliProviderGranted('codex')).toBe(false)
  })

  it('keeps a failed durable revocation denied until an explicit successful local grant', async () => {
    const directory = useIsolatedState()
    setQaCliProviderGrant('codex', true)
    const realRenameSync = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(destination).includes('config.json.qa-cli-revoked-codex')) throw new Error('injected marker rename failure')
      return realRenameSync(source, destination)
    })

    expect(() => setQaCliProviderGrant('codex', false, 90_000)).toThrow(/injected marker rename failure/u)
    expect(isQaCliProviderGranted('codex')).toBe(false)
    expect(loadConfig().qaCliProviderGrants).toEqual([])
    const persistedCooldown = loadConfig().qaCliProviderCooldownUntil.codex!
    expect(persistedCooldown).toBeGreaterThan(Date.now())
    expect(() => setQaCliProviderGrant('codex', false)).toThrow(/injected marker rename failure/u)
    expect(loadConfig().qaCliProviderCooldownUntil.codex).toBe(persistedCooldown)
    expect(() => setQaCliProviderGrant('codex', true)).toThrow(/cooldown is still active/u)
    expect(() => withQaCliProviderGrantAtProcessStart('codex', performance.now() + 1_000, () => 'spawned')).toThrow(/revoked/iu)

    vi.restoreAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date(Date.now() + 90_001))
    try {
      vi.resetModules()
      const separateCliProcess = await import('../../packages/agent/src/config.js')
      expect(() => separateCliProcess.setQaCliProviderGrant('codex', true)).not.toThrow()
      expect(isQaCliProviderGranted('codex')).toBe(true)
      expect(withQaCliProviderGrantAtProcessStart('codex', performance.now() + 1_000, () => 'spawned')).toBe('spawned')
    } finally { vi.useRealTimers() }
    expect(fs.readdirSync(directory).some((name) => name.startsWith('config.json.qa-cli-revoked-codex'))).toBe(false)
  })

  it('keeps an in-process denial when marker creation and config fallback both fail', async () => {
    const directory = useIsolatedState()
    setQaCliProviderGrant('codex', true)
    const configPath = path.join(directory, 'config.json')
    const realRenameSync = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(destination).includes('config.json.qa-cli-revoked-codex')) throw new Error('injected marker rename failure')
      return realRenameSync(source, destination)
    })
    const realOpenSync = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation((filePath, flags, mode) => {
      if (filePath === `${configPath}.lock`) throw Object.assign(new Error('busy'), { code: 'EEXIST' })
      return realOpenSync(filePath, flags, mode)
    })

    expect(() => setQaCliProviderGrant('codex', false, 90_000)).toThrow(/injected marker rename failure/u)
    expect(isQaCliProviderGranted('codex')).toBe(false)
    let started = false
    expect(() => withQaCliProviderGrantAtProcessStart('codex', performance.now() + 1_000, () => { started = true })).toThrow(/busy/u)
    expect(started).toBe(false)

    vi.restoreAllMocks()
    expect(isQaCliProviderGranted('codex')).toBe(false)
    vi.resetModules()
    const separateCliProcess = await import('../../packages/agent/src/config.js')
    separateCliProcess.setQaCliProviderGrant('codex', true)
    expect(isQaCliProviderGranted('codex')).toBe(true)
  })

  it('retries the durable config fallback after brief lock contention', () => {
    const directory = useIsolatedState()
    const configPath = path.join(directory, 'config.json')
    setQaCliProviderGrant('codex', true)
    const realRenameSync = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(destination).includes('config.json.qa-cli-revoked-codex')) throw new Error('injected marker rename failure')
      return realRenameSync(source, destination)
    })
    const realOpenSync = fs.openSync
    let lockFailures = 0
    vi.spyOn(fs, 'openSync').mockImplementation((filePath, flags, mode) => {
      if (filePath === `${configPath}.lock` && lockFailures < 2) {
        lockFailures += 1
        throw Object.assign(new Error('busy'), { code: 'EEXIST' })
      }
      return realOpenSync(filePath, flags, mode)
    })

    expect(() => setQaCliProviderGrant('codex', false, 90_000)).toThrow(/injected marker rename failure/u)
    expect(lockFailures).toBe(2)
    expect(loadConfig().qaCliProviderGrants).toEqual([])
    expect(loadConfig().qaCliProviderCooldownUntil.codex).toBeGreaterThan(Date.now())
    expect(isQaCliProviderGranted('codex')).toBe(false)
    vi.restoreAllMocks()
  })

  it('fails closed without exposing local filesystem errors when grant state cannot be read', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-provider-config-unreadable-'))
    stateDirectories.push(parent)
    const statePath = path.join(parent, 'state')
    fs.writeFileSync(statePath, 'not a directory')
    process.env.XYVA_AGENT_STATE_DIR = statePath

    expect(() => isQaCliProviderGranted('codex')).not.toThrow()
    expect(isQaCliProviderGranted('codex')).toBe(false)
  })

  it('does not let a stale general config write restore a revoked CLI grant', () => {
    useIsolatedState()
    setQaCliProviderGrant('codex', true)
    const stale = loadConfig()
    setQaCliProviderGrant('claude', true)
    setQaCliProviderGrant('codex', false)
    saveConfig({ ...stale, port: 7901 })
    expect(loadConfig().qaCliProviderGrants).toEqual(['claude'])
  })


  it('starts without a provider bias and reports readiness only for a complete selection', () => {
    useIsolatedState()
    expect(loadConfig().aiProvider).toBeNull()
    expect(getConfigSummary()).toMatchObject({ aiProvider: null, aiConfigured: false })
    saveProviderConfiguration({ providerId: 'ollama', defaultModel: 'gemma3:4b' })
    expect(getConfigSummary()).toMatchObject({ aiProvider: 'ollama', aiConfigured: true })
  })

  it('canonicalizes cloud aliases, seals keys and never exposes them in status', () => {
    const directory = useIsolatedState()
    const status = saveProviderConfiguration({ providerId: 'openai', defaultModel: 'gpt-5', apiKey: 'openai-secret' })
    expect(status).toMatchObject({ providerId: 'openai', defaultModel: 'gpt-5', keyConfigured: true, transport: 'cloud' })
    expect(status.selected).toBe(true)
    expect(resolveProviderRuntime('codex')).toBeNull()
    expect(JSON.stringify(getProviderConfigurationStatuses())).not.toContain('openai-secret')
    expect(fs.readFileSync(path.join(directory, 'config.json'), 'utf8')).not.toContain('openai-secret')
    expect(getConfigSummary().aiConfigured).toBe(true)
  })

  it('never stores keys for loopback providers and deletes cloud credentials on request', () => {
    useIsolatedState()
    expect(() => saveProviderConfiguration({ providerId: 'ollama', apiKey: 'must-not-store' })).toThrow(/invalid/i)
    saveProviderConfiguration({ providerId: 'openrouter', defaultModel: 'openai/gpt-4.1-mini', apiKey: 'openrouter-secret' })
    const deleted = deleteProviderConfiguration('openrouter')
    expect(deleted).toMatchObject({ providerId: 'openrouter', selected: false, defaultModel: null, keyConfigured: false })
    expect(loadConfig().aiApiKeys.openrouter).toBeUndefined()
    expect(loadConfig().aiProvider).toBeNull()
  })

  it('rejects extra fields at the untrusted provider configuration boundary', () => {
    useIsolatedState()
    expect(() => saveProviderConfiguration({
      providerId: 'openai',
      defaultModel: 'gpt-5',
      apiKey: 'secret',
      baseUrl: 'https://attacker.invalid',
    })).toThrow(/invalid/i)
    expect(loadConfig().aiApiKeys.openai).toBeUndefined()
    expect(resolveProviderRuntime('not-a-provider')).toBeNull()
  })

  it('keeps Flow denied by default and grants only complete canonical providers explicitly', () => {
    useIsolatedState()
    expect(getProviderConfigurationStatusesWithFlowGrants().every((status) => status.flowGranted === false)).toBe(true)
    expect(() => setFlowProviderGrant('ollama', true)).toThrow(/configured before/i)
    expect(() => setFlowProviderGrant('anthropic', true)).toThrow(/invalid provider grant/i)

    saveProviderConfiguration({ providerId: 'ollama', defaultModel: 'gemma3:4b' })
    expect(getProviderConfigurationStatusesWithFlowGrants().find((status) => status.providerId === 'ollama'))
      .toMatchObject({ flowGranted: false })
    expect(setFlowProviderGrant('ollama', true)).toMatchObject({ flowGranted: true })
    expect(setFlowProviderGrant('ollama', false)).toMatchObject({ flowGranted: false })

    saveProviderConfiguration({ providerId: 'openai', defaultModel: 'gpt-5' })
    expect(() => setFlowProviderGrant('openai', true)).toThrow(/configured before/i)
    saveProviderConfiguration({ providerId: 'openai', apiKey: 'openai-secret' })
    expect(setFlowProviderGrant('openai', true)).toMatchObject({ flowGranted: true, keyConfigured: true })
    saveProviderConfiguration({ providerId: 'openai', defaultModel: 'gpt-5.1' })
    expect(getProviderConfigurationStatusesWithFlowGrants().find((status) => status.providerId === 'openai'))
      .toMatchObject({ flowGranted: true, defaultModel: 'gpt-5.1' })
    saveProviderConfiguration({ providerId: 'openai', apiKey: 'replacement-secret' })
    expect(getProviderConfigurationStatusesWithFlowGrants().find((status) => status.providerId === 'openai'))
      .toMatchObject({ flowGranted: false, keyConfigured: true })
  })

  it('atomically clears Flow consent when a provider is deleted and never revives it on reconfigure', () => {
    useIsolatedState()
    saveProviderConfiguration({ providerId: 'openrouter', defaultModel: 'openai/gpt-4.1-mini', apiKey: 'openrouter-secret' })
    setFlowProviderGrant('openrouter', true)
    expect(deleteProviderConfiguration('openrouter')).toMatchObject({ keyConfigured: false })
    expect(getProviderConfigurationStatusesWithFlowGrants().find((status) => status.providerId === 'openrouter'))
      .toMatchObject({ flowGranted: false, keyConfigured: false })
    saveProviderConfiguration({ providerId: 'openrouter', defaultModel: 'openai/gpt-4.1-mini', apiKey: 'replacement-secret' })
    expect(getProviderConfigurationStatusesWithFlowGrants().find((status) => status.providerId === 'openrouter'))
      .toMatchObject({ flowGranted: false, keyConfigured: true })
  })

  it('migrates retired Gemini API and CLI state without blocking provider settings', () => {
    const directory = useIsolatedState()
    ensurePrivateDirectory(directory)
    const configPath = path.join(directory, 'config.json')
    writePrivateFile(configPath, JSON.stringify({
      aiProvider: 'gemini',
      aiApiKeys: { gemini: 'legacy-gemini-secret' },
      aiDefaultModels: { gemini: 'gemini-2.5-flash' },
      flowProviderGrants: ['gemini'],
      qaCliProviderGrants: ['gemini'],
      port: 7900,
    }))

    expect(() => saveProviderConfiguration({ providerId: 'ollama', defaultModel: 'gemma3:4b' })).not.toThrow()
    expect(loadConfig()).toMatchObject({ aiApiKeys: {}, flowProviderGrants: [], qaCliProviderGrants: [] })
    expect(fs.readFileSync(configPath, 'utf8')).not.toContain('legacy-gemini-secret')
    expect(fs.readFileSync(configPath, 'utf8')).not.toContain('gemini')
  })

  it('migrates a legacy anthropic alias while preserving the latest config fields', () => {
    const directory = useIsolatedState()
    ensurePrivateDirectory(directory)
    const configPath = path.join(directory, 'config.json')
    writePrivateFile(configPath, JSON.stringify({
      aiProvider: 'anthropic',
      aiApiKeys: { anthropic: 'legacy-anthropic-secret' },
      aiDefaultModels: { anthropic: 'claude-sonnet-4' },
      flowProviderGrants: [],
      qaCliProviderGrants: ['codex'],
      port: 7907,
    }))

    expect(loadConfig()).toMatchObject({
      aiProvider: 'claude', aiApiKeys: { claude: 'legacy-anthropic-secret' },
      aiDefaultModels: { claude: 'claude-sonnet-4' }, qaCliProviderGrants: ['codex'], port: 7907,
    })
    expect(fs.readFileSync(configPath, 'utf8')).not.toContain('anthropic')
  })

  it('refuses every provider mutation without changing malformed stored configuration', () => {
    const directory = useIsolatedState()
    const configPath = path.join(directory, 'config.json')
    const malformed = JSON.stringify({
      aiProvider: 'openai',
      aiApiKeys: {},
      aiDefaultModels: { openai: 'gpt-5' },
      flowProviderGrants: ['anthropic'],
      gitlabToken: null,
      githubToken: null,
      youtrackToken: null,
      port: 7900,
    })
    writePrivateFile(configPath, malformed)

    expect(() => saveProviderConfiguration({ providerId: 'ollama', defaultModel: 'gemma3:4b' })).toThrow(/refusing to overwrite/i)
    expect(() => setFlowProviderGrant('openai', true)).toThrow(/refusing to overwrite/i)
    expect(() => setFlowProviderGrant('openai', false)).toThrow(/refusing to overwrite/i)
    expect(() => deleteProviderConfiguration('openai')).toThrow(/refusing to overwrite/i)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(malformed)
    expectPrivateFileProtection(configPath)
  })

  it('migrates a legacy Gemini CLI grant without granting AGY during the next config mutation', () => {
    const directory = useIsolatedState()
    const configPath = path.join(directory, 'config.json')
    writePrivateFile(configPath, JSON.stringify({ qaCliProviderGrants: ['gemini'] }))

    expect(loadConfig().qaCliProviderGrants).toEqual([])
    setQaCliProviderGrant('codex', true)
    expect(loadConfig().qaCliProviderGrants).toEqual(['codex'])
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).qaCliProviderGrants).toEqual(['codex'])
  })
})
