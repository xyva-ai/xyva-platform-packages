export * from './contracts.js'

import type { IntegrationGrantV1, PlatformJobV1, ProductAccessV1, ProductEntitlementV1, QaValidationRequestV1, StartPlatformJobRequestV1, WorkspaceV1 } from './contracts.js'

export interface PlatformFetch {
  (input: string, init?: RequestInit): Promise<Response>
}

export interface PlatformClientOptions {
  readonly baseUrl: string
  readonly fetch?: PlatformFetch
}

export class PlatformClientError extends Error {
  public constructor(
    message: string,
    public readonly status: number | null,
    public readonly correlationId: string | null,
  ) {
    super(message)
    this.name = 'PlatformClientError'
  }
}

function apiBaseUrl(value: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new TypeError('baseUrl must be an absolute HTTPS URL')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TypeError('baseUrl must be an absolute HTTPS URL without credentials, query or fragment')
  }
  parsed.pathname = `${parsed.pathname.replace(/\/$/u, '')}/v1/`
  return parsed
}

function assertIdentifier(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) throw new TypeError(`${name} must be a bounded identifier`)
}

async function responseJson<T>(response: Response): Promise<T> {
  const correlationId = response.headers.get('x-correlation-id')
  if (!response.ok) throw new PlatformClientError('XYVA platform request failed', response.status, correlationId)
  try {
    return await response.json() as T
  } catch {
    throw new PlatformClientError('XYVA platform returned invalid JSON', response.status, correlationId)
  }
}

function publicJob(value: unknown): PlatformJobV1 {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('XYVA platform returned an invalid job')
  const source = value as Record<string, unknown>
  const stringFields = ['id', 'workspaceId', 'productId', 'integrationId', 'capability', 'createdAt', 'updatedAt'] as const
  if (stringFields.some((field) => typeof source[field] !== 'string')) throw new TypeError('XYVA platform returned an invalid job')
  if (typeof source.state !== 'string' || !['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(source.state)) throw new TypeError('XYVA platform returned an invalid job')
  if (!Number.isSafeInteger(source.attempts) || !Number.isSafeInteger(source.maxAttempts)) throw new TypeError('XYVA platform returned an invalid job')
  if (source.leaseExpiresAt !== undefined && typeof source.leaseExpiresAt !== 'string') throw new TypeError('XYVA platform returned an invalid job')
  return {
    id: source.id as string,
    workspaceId: source.workspaceId as string,
    productId: source.productId as string,
    integrationId: source.integrationId as string,
    capability: source.capability as string,
    state: source.state as PlatformJobV1['state'],
    attempts: source.attempts as number,
    maxAttempts: source.maxAttempts as number,
    ...(source.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: source.leaseExpiresAt as string }),
    createdAt: source.createdAt as string,
    updatedAt: source.updatedAt as string,
  }
}

function jobFromEnvelope(value: unknown): PlatformJobV1 {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('XYVA platform returned an invalid job response')
  return publicJob((value as Record<string, unknown>).job)
}

export class PlatformClient {
  readonly #baseUrl: URL
  readonly #fetch: PlatformFetch

  public constructor(options: PlatformClientOptions) {
    this.#baseUrl = apiBaseUrl(options.baseUrl)
    this.#fetch = options.fetch ?? globalThis.fetch
    if (typeof this.#fetch !== 'function') throw new TypeError('A fetch implementation is required')
  }

  public async listWorkspaces(): Promise<readonly WorkspaceV1[]> {
    return responseJson<readonly WorkspaceV1[]>(await this.#fetch(new URL('workspaces', this.#baseUrl).href, { headers: { accept: 'application/json' } }))
  }

  public async listProductAccess(): Promise<readonly ProductAccessV1[]> {
    const payload = await responseJson<{ products: readonly ProductAccessV1[] }>(
      await this.#fetch(new URL('product-access', this.#baseUrl).href, { headers: { accept: 'application/json' } }),
    )
    return payload.products
  }

  public async listEntitlements(workspaceId: string): Promise<readonly ProductEntitlementV1[]> {
    assertIdentifier(workspaceId, 'workspaceId')
    return responseJson<readonly ProductEntitlementV1[]>(await this.#fetch(new URL(`workspaces/${encodeURIComponent(workspaceId)}/entitlements`, this.#baseUrl).href, { headers: { accept: 'application/json' } }))
  }

  public async getIntegrationGrant(workspaceId: string, integrationId: string): Promise<IntegrationGrantV1> {
    assertIdentifier(workspaceId, 'workspaceId')
    assertIdentifier(integrationId, 'integrationId')
    return responseJson<IntegrationGrantV1>(await this.#fetch(new URL(`workspaces/${encodeURIComponent(workspaceId)}/integrations/${encodeURIComponent(integrationId)}`, this.#baseUrl).href, { headers: { accept: 'application/json' } }))
  }

  public async getJob(workspaceId: string, jobId: string): Promise<PlatformJobV1> {
    assertIdentifier(workspaceId, 'workspaceId')
    assertIdentifier(jobId, 'jobId')
    return publicJob(await responseJson<unknown>(await this.#fetch(new URL(`workspaces/${encodeURIComponent(workspaceId)}/jobs/${encodeURIComponent(jobId)}`, this.#baseUrl).href, { headers: { accept: 'application/json' } })))
  }

  public async startJob(request: StartPlatformJobRequestV1): Promise<PlatformJobV1> {
    assertIdentifier(request.workspaceId, 'workspaceId')
    assertIdentifier(request.productId, 'productId')
    assertIdentifier(request.integrationId, 'integrationId')
    assertIdentifier(request.capability, 'capability')
    assertIdentifier(request.idempotencyKey, 'idempotencyKey')
    const response = await this.#fetch(new URL(`workspaces/${encodeURIComponent(request.workspaceId)}/jobs`, this.#baseUrl).href, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, workspaceId: undefined }),
    })
    return jobFromEnvelope(await responseJson<unknown>(response))
  }

  public async startQaValidation(request: QaValidationRequestV1): Promise<PlatformJobV1> {
    if (request.schemaVersion !== 1 || request.environment !== 'staging' || request.capability !== 'qa.validation.run') {
      throw new TypeError('qa validation requests must be schema v1, staging-only, and use qa.validation.run')
    }
    assertIdentifier(request.workspaceId, 'workspaceId')
    assertIdentifier(request.flowRunId, 'flowRunId')
    assertIdentifier(request.testPlanReference, 'testPlanReference')
    assertIdentifier(request.contractVersion, 'contractVersion')
    assertIdentifier(request.correlationId, 'correlationId')
    assertIdentifier(request.idempotencyKey, 'idempotencyKey')
    return this.startJob({
      workspaceId: request.workspaceId,
      productId: 'flow',
      integrationId: 'qa-studio',
      capability: request.capability,
      idempotencyKey: request.idempotencyKey,
      requestReference: request.testPlanReference,
      correlationId: request.correlationId,
    })
  }

  public async cancelJob(workspaceId: string, jobId: string): Promise<PlatformJobV1> {
    assertIdentifier(workspaceId, 'workspaceId')
    assertIdentifier(jobId, 'jobId')
    const response = await this.#fetch(new URL(`workspaces/${encodeURIComponent(workspaceId)}/jobs/${encodeURIComponent(jobId)}/cancel`, this.#baseUrl).href, {
      method: 'POST',
      headers: { accept: 'application/json' },
    })
    return jobFromEnvelope(await responseJson<unknown>(response))
  }
}

export function createPlatformClient(options: PlatformClientOptions): PlatformClient {
  return new PlatformClient(options)
}
