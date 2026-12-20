import { describe, expect, it } from 'vitest'

import { PlatformClientError, createPlatformClient, type EntitlementState, type ProductAdapterDescriptorV1, type ProductIntegrationRequestV1 } from '../src/index.js'

describe('@xyva/platform client', () => {
  it('uses the entitlement states defined by platform core', () => {
    const allStates: Record<EntitlementState, true> = {
      active: true,
      trialing: true,
      cancelled: true,
      suspended: true,
    }
    expect(Object.keys(allStates).sort()).toEqual(['active', 'cancelled', 'suspended', 'trialing'])
  })

  it('exposes versioned adapter and integration contracts without runtime credentials', () => {
    const adapter: ProductAdapterDescriptorV1 = {
      schemaVersion: 1,
      productId: 'flow',
      adapterVersion: '0.1.18-rc1',
      capabilities: ['workflow.validate'],
    }
    const request: ProductIntegrationRequestV1 = {
      schemaVersion: 1,
      workspaceId: 'ws_1',
      productId: 'flow',
      adapterVersion: adapter.adapterVersion,
      integrationId: 'qa-studio',
      capability: 'workflow.validate',
      correlationId: 'corr_0001',
      requestId: 'req_0001',
    }
    expect(request.productId).toBe(adapter.productId)
    expect(request.capability).toBe(adapter.capabilities[0])
  })

  it('uses the versioned API root and retains only typed read contracts', async () => {
    const requests: string[] = []
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async (input) => {
        requests.push(String(input))
        return new Response(JSON.stringify([{ id: 'ws_1', name: 'XYVA' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })

    await expect(client.listWorkspaces()).resolves.toEqual([{ id: 'ws_1', name: 'XYVA' }])
    expect(requests).toEqual(['https://api.xyva.ai/v1/workspaces'])
  })

  it('reads only the server-authorized product access list for the switcher', async () => {
    const requests: string[] = []
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async (input) => {
        requests.push(String(input))
        return new Response(JSON.stringify({ products: [{
          workspaceId: 'ws_1', workspaceName: 'XYVA', membershipRole: 'owner',
          productId: 'flow', state: 'active',
        }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    await expect(client.listProductAccess()).resolves.toEqual([{
      workspaceId: 'ws_1', workspaceName: 'XYVA', membershipRole: 'owner',
      productId: 'flow', state: 'active',
    }])
    expect(requests).toEqual(['https://api.xyva.ai/v1/product-access'])
  })

  it('uses tenant-scoped Foundation routes for grant and job reads', async () => {
    const requests: string[] = []
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async (input) => {
        requests.push(String(input))
        return new Response(JSON.stringify({ workspaceId: 'ws_1', productId: 'device-farm', integrationId: 'qa-studio',
          version: 'device-farm-v1', capabilities: ['device:discover'], state: 'active', grantedAt: '2026-10-03T00:00:00.000Z' }),
        { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    await expect(client.getIntegrationGrant('ws_1', 'qa-studio')).resolves.toEqual({
      workspaceId: 'ws_1', productId: 'device-farm', integrationId: 'qa-studio',
      version: 'device-farm-v1', capabilities: ['device:discover'], state: 'active',
      grantedAt: '2026-10-03T00:00:00.000Z',
    })
    expect(requests).toEqual(['https://api.xyva.ai/v1/workspaces/ws_1/integrations/qa-studio'])
  })

  it('rejects unsafe base URLs and identifiers before a request is made', () => {
    expect(() => createPlatformClient({ baseUrl: 'http://api.xyva.ai' })).toThrow('HTTPS')
    expect(() => createPlatformClient({ baseUrl: 'https://user:password@api.xyva.ai' })).toThrow('without credentials')
    expect(() => createPlatformClient({ baseUrl: 'not a url' })).toThrow('absolute HTTPS')
  })

  it('rejects missing runtime identifiers before making a request', async () => {
    let called = false
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async () => { called = true; return new Response('{}', { status: 200 }) },
    })

    await expect((client.getJob as (workspaceId: string, jobId?: string) => Promise<unknown>)('ws_1'))
      .rejects.toThrow('jobId must be a bounded identifier')
    expect(called).toBe(false)
  })

  it('exposes status and correlation ID without parsing error payloads', async () => {
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async () => new Response(null, { status: 403, headers: { 'x-correlation-id': 'corr_1' } }),
    })

    await expect(client.getJob('ws_1', 'job_1')).rejects.toEqual(new PlatformClientError('XYVA platform request failed', 403, 'corr_1'))
  })

  it('sends tenant-bound job commands without leaking workspace routing into the body', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init })
        const job = {
          id: 'job_1', workspaceId: 'ws_1', productId: 'flow', integrationId: 'qa-studio',
          capability: 'quality.read',
          idempotencyKey: 'private-key-123', requestReference: 'private-request-123',
          correlationId: 'private-correlation-123', artifactReference: 'private-artifact-path',
          state: 'queued', attempts: 0, maxAttempts: 3, createdAt: '2026-10-03T00:00:00.000Z', updatedAt: '2026-10-03T00:00:00.000Z',
        }
        const isRead = init?.method === undefined && String(input).endsWith('/jobs/job_1')
        return new Response(JSON.stringify(isRead ? job : { job }), { status: isRead ? 200 : 202, headers: { 'content-type': 'application/json' } })
      },
    })

    await expect(client.startJob({
      workspaceId: 'ws_1', productId: 'flow', integrationId: 'qa-studio',
      capability: 'quality.read', idempotencyKey: 'job-request-1',
    })).resolves.toEqual({
      id: 'job_1', workspaceId: 'ws_1', productId: 'flow', integrationId: 'qa-studio',
      capability: 'quality.read', state: 'queued', attempts: 0, maxAttempts: 3,
      createdAt: '2026-10-03T00:00:00.000Z', updatedAt: '2026-10-03T00:00:00.000Z',
    })
    expect(calls[0]?.url).toBe('https://api.xyva.ai/v1/workspaces/ws_1/jobs')
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      productId: 'flow', integrationId: 'qa-studio', capability: 'quality.read', idempotencyKey: 'job-request-1',
    })

    await expect(client.cancelJob('ws_1', 'job_1')).resolves.toEqual({
      id: 'job_1', workspaceId: 'ws_1', productId: 'flow', integrationId: 'qa-studio',
      capability: 'quality.read', state: 'queued', attempts: 0, maxAttempts: 3,
      createdAt: '2026-10-03T00:00:00.000Z', updatedAt: '2026-10-03T00:00:00.000Z',
    })
    expect(calls[1]?.url).toBe('https://api.xyva.ai/v1/workspaces/ws_1/jobs/job_1/cancel')

    await expect(client.getJob('ws_1', 'job_1')).resolves.toEqual({
      id: 'job_1', workspaceId: 'ws_1', productId: 'flow', integrationId: 'qa-studio',
      capability: 'quality.read', state: 'queued', attempts: 0, maxAttempts: 3,
      createdAt: '2026-10-03T00:00:00.000Z', updatedAt: '2026-10-03T00:00:00.000Z',
    })
    expect(calls[2]?.url).toBe('https://api.xyva.ai/v1/workspaces/ws_1/jobs/job_1')
  })

  it('rejects malformed job fields before returning a typed public response', async () => {
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async () => new Response(JSON.stringify({
        id: 'job_1', workspaceId: 'ws_1', productId: 'flow', integrationId: 'qa-studio',
        capability: 'quality.read', state: ['queued'], attempts: 0, maxAttempts: 3,
        createdAt: '2026-10-03T00:00:00.000Z', updatedAt: '2026-10-03T00:00:00.000Z',
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    await expect(client.getJob('ws_1', 'job_1')).rejects.toThrow('invalid job')
  })

  it('maps the staging-only QA validation contract to a bounded platform job', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init })
        return new Response(JSON.stringify({ job: {
          id: 'job_qa_1', workspaceId: 'ws_1', productId: 'flow', integrationId: 'qa-studio',
          capability: 'qa.validation.run',
          state: 'queued', attempts: 0, maxAttempts: 3, createdAt: '2026-10-03T00:00:00.000Z', updatedAt: '2026-10-03T00:00:00.000Z',
        } }), { status: 202, headers: { 'content-type': 'application/json' } })
      },
    })

    await expect(client.startQaValidation({
      schemaVersion: 1,
      workspaceId: 'ws_1',
      flowRunId: 'flow-run-01',
      testPlanReference: 'plan-2026-01',
      environment: 'staging',
      contractVersion: 'platform-v1',
      capability: 'qa.validation.run',
      correlationId: 'flow-run-01',
      idempotencyKey: 'qa-validation-01',
    })).resolves.toMatchObject({ id: 'job_qa_1' })

    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      productId: 'flow', integrationId: 'qa-studio', capability: 'qa.validation.run',
      idempotencyKey: 'qa-validation-01', requestReference: 'plan-2026-01', correlationId: 'flow-run-01',
    })
  })

  it('rejects production QA validation before network access', async () => {
    let called = false
    const client = createPlatformClient({
      baseUrl: 'https://api.xyva.ai',
      fetch: async () => { called = true; return new Response('{}', { status: 200 }) },
    })
    await expect(client.startQaValidation({
      schemaVersion: 1,
      workspaceId: 'ws_1',
      flowRunId: 'flow-run-01',
      testPlanReference: 'plan-2026-01',
      environment: 'production' as 'staging',
      contractVersion: 'platform-v1',
      capability: 'qa.validation.run',
      correlationId: 'flow-run-01',
      idempotencyKey: 'qa-validation-01',
    })).rejects.toThrow('staging-only')
    expect(called).toBe(false)
  })
})
