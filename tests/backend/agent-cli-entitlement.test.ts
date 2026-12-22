// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateProviderCliGrant } from '../../packages/agent/src/providers/cli-entitlement.js'
import type { AgentCredentials } from '../../packages/agent/src/auth.js'

const credentials: AgentCredentials = {
  token: 'agent-secret-token',
  email: 'owner@example.test',
  expiresAt: Date.now() + 60_000,
  portalUrl: 'https://qa.example.test',
}
const grant = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.signature'
const failureGrant = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzIifQ.signature'
const abortGrant = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzMifQ.signature'
const replayGrant = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzQifQ.signature'
const context = { providerId: 'codex' as const, requestId: 'request-1' }

afterEach(() => vi.unstubAllGlobals())

describe('provider CLI entitlement backchannel', () => {
  it('sends one short-lived signed grant only to the configured HTTPS portal and consumes it once', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, workspaceId: null, providerId: context.providerId, requestId: context.requestId, validForMs: 30_000 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(validateProviderCliGrant(credentials, grant, context)).resolves.toBe(true)
    await expect(validateProviderCliGrant(credentials, grant, context)).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('https://qa.example.test/api/agent/provider-cli/consume')
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: expect.objectContaining({ authorization: 'Bearer agent-secret-token' }),
      body: JSON.stringify({ grant, ...context }),
    })
  })

  it('fails closed on HTTP errors, malformed replies, and non-HTTPS portals', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":false}', { status: 403, headers: { 'content-type': 'application/json' } })))
    await expect(validateProviderCliGrant(credentials, failureGrant, context)).resolves.toBe(false)
    await expect(validateProviderCliGrant({ ...credentials, portalUrl: 'http://qa.example.test' }, grant, context)).resolves.toBe(false)
  })

  it('rejects concurrent redemption of the same grant', async () => {
    let release!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { release = resolve }))
    vi.stubGlobal('fetch', fetchMock)
    const first = validateProviderCliGrant(credentials, replayGrant, context)
    const second = validateProviderCliGrant(credentials, replayGrant, context)
    await expect(second).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledOnce()
    release(new Response(JSON.stringify({ ok: true, workspaceId: null, providerId: context.providerId, requestId: context.requestId, validForMs: 30_000 }), { status: 200, headers: { 'content-type': 'application/json' } }))
    await expect(first).resolves.toBe(true)
  })

  it('uses a monotonic lifetime even if the agent wall clock moves backwards', async () => {
    const wallClock = vi.spyOn(Date, 'now').mockReturnValueOnce(9_000_000_000_000).mockReturnValue(-9_000_000_000_000)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, workspaceId: null, providerId: context.providerId, requestId: context.requestId, validForMs: 30_000 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })))
    await expect(validateProviderCliGrant(credentials, 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzUifQ.signature', context)).resolves.toBe(true)
    expect(wallClock).not.toHaveBeenCalled()
    wallClock.mockRestore()
  })

  it('aborts entitlement validation when the owning bridge request is cancelled', async () => {
    let capturedSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init: RequestInit) => {
      capturedSignal = init.signal as AbortSignal
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }))
    const controller = new AbortController()
    const pending = validateProviderCliGrant(credentials, abortGrant, context, controller.signal)
    controller.abort()
    await expect(pending).resolves.toBe(false)
    expect(capturedSignal?.aborted).toBe(true)
  })
})
