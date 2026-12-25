export const CLI_PROVIDER_IDS = ['codex', 'claude', 'agy'] as const
export type CliProviderId = (typeof CLI_PROVIDER_IDS)[number]

export type CliAuthenticationStatus = 'not_checked' | 'authenticated' | 'not_authenticated' | 'unavailable'
export type CliUpdateStatus = 'not_checked' | 'current' | 'update_available' | 'unsupported' | 'unknown'
export type CliIntegrityStatus = 'not_checked' | 'verified' | 'failed' | 'unavailable'

export interface CliVersionStatus {
  installedVersion: string | null
  latestSupportedVersion: string | null
  supported: boolean
  minimumVersion: string | null
  updateStatus: CliUpdateStatus
  updateCommand: string | null
  integrityStatus: CliIntegrityStatus
  rollbackAvailable: boolean
}

export interface CliDiscoveryStatus {
  providerId: CliProviderId
  displayName: string
  command: string
  installed: boolean
  executable: boolean
  installationKind: CliInstallationKind | null
  authentication: CliAuthenticationStatus
  readiness: 'ready' | 'not_installed' | 'unsupported_version' | 'login_required' | 'authentication_unknown' | 'disabled' | 'unavailable'
  version: CliVersionStatus
  loginCommand: string | null
  installCommand: string
  detail: string
}

export interface CliDiscoveryOptions {
  /** Authentication commands are invasive and are only allowed for Doctor/readiness checks. */
  checkAuthentication?: boolean
}

export interface CliInferenceRequest {
  prompt: string
  modelId?: string
  /** Caller-provided ID permits targeted cancellation; adapters generate one for isolated callers. */
  requestId?: string
  signal?: AbortSignal
  /** Monotonic deadline issued by Foundation after one-time grant validation. */
  authorizationDeadlineMs?: number
}

export interface CliInferenceResult {
  outputText: string
  inputTokens: number | null
  outputTokens: number | null
}

export interface CliProcessResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  cancelled: boolean
  outputLimitExceeded?: boolean
}

export interface CliProcessRunner {
  run(input: {
    command: string
    args: readonly string[]
    cwd: string
    env: NodeJS.ProcessEnv
    stdin?: string
    signal?: AbortSignal
    timeoutMs: number
    maxOutputBytes?: number
    maxStdoutBytes?: number
    maxStderrBytes?: number
  }): Promise<CliProcessResult>
}

export type CliInstallationKind = 'npm-global' | 'system' | 'user-managed' | 'path' | 'unknown'

export interface CliCommandResolution {
  command: string
  executablePath: string | null
  installationKind: CliInstallationKind | null
  trusted: boolean
  detail: string
}

export interface CliCommandResolver {
  resolve(command: string): Promise<CliCommandResolution>
}

export interface CliProviderAdapter {
  readonly providerId: CliProviderId
  discover(signal?: AbortSignal, options?: CliDiscoveryOptions): Promise<CliDiscoveryStatus>
  getReadiness(): Promise<CliDiscoveryStatus>
  beginLogin(): Promise<{ started: boolean; detail: string }>
  listModels(): Promise<string[]>
  infer(request: CliInferenceRequest): Promise<CliInferenceResult>
  cancel(requestId: string): boolean
  cancelProvider?(): number
  getVersionStatus(): Promise<CliVersionStatus>
}
