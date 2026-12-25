import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { AgentCredentials } from '../auth.js'
import type { CliProviderIdV1 } from '@xyva/contracts'

const MAX_GRANT_BYTES = 4_096
const ENTITLEMENT_TIMEOUT_MS = 5_000
const MAX_GRANT_LIFETIME_MS = 90_000
const MAX_REDEEMED_GRANTS = 8_192
const redeemedGrants = new Map<string, number>()
const pendingGrants = new Set<string>()

/** Ask the owning portal to verify the user/workspace grant with its signing key. */
export async function validateProviderCliGrant(
  credentials: AgentCredentials,
  grant: string,
  context: { providerId: CliProviderIdV1; requestId: string; sessionBinding: string; requestHash: string },
  signal?: AbortSignal,
): Promise<number | null> {
  if (typeof grant !== 'string' || Buffer.byteLength(grant, 'utf8') > MAX_GRANT_BYTES
    || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(grant)) return null
  let endpoint: URL
  try {
    endpoint = new URL('/api/agent/provider-cli/consume', credentials.portalUrl)
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || (endpoint.protocol !== 'https:' && !(process.env.NODE_ENV === 'test' && ['localhost', '127.0.0.1'].includes(endpoint.hostname)))) return null
  } catch { return null }

  const fingerprint = createHash('sha256').update(grant).digest('hex')
  const now = performance.now()
  for (const [usedFingerprint, expiresAt] of redeemedGrants) if (expiresAt <= now) redeemedGrants.delete(usedFingerprint)
  if (redeemedGrants.has(fingerprint) || pendingGrants.has(fingerprint)
    || redeemedGrants.size + pendingGrants.size >= MAX_REDEEMED_GRANTS) return null
  pendingGrants.add(fingerprint)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), ENTITLEMENT_TIMEOUT_MS)
  timeout.unref?.()
  const abort = () => controller.abort()
  const validationStartedAt = performance.now()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${credentials.token}` },
      body: JSON.stringify({ grant, ...context }),
      signal: controller.signal,
    })
    if (!response.ok || response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return null
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_GRANT_BYTES) return null
    const value = JSON.parse(text) as Record<string, unknown>
    const keys = Object.keys(value).sort()
    if (keys.join(',') !== 'ok,providerId,requestHash,requestId,sessionBinding,validForMs,workspaceId' || value.ok !== true
      || value.providerId !== context.providerId || value.requestId !== context.requestId
      || value.requestHash !== context.requestHash || value.sessionBinding !== context.sessionBinding
      || (value.workspaceId !== null && typeof value.workspaceId !== 'string')
      || typeof value.validForMs !== 'number' || !Number.isSafeInteger(value.validForMs)
      || value.validForMs < 1 || value.validForMs > MAX_GRANT_LIFETIME_MS) return null
    const checkedAt = performance.now()
    const remainingLifetimeMs = value.validForMs - (checkedAt - validationStartedAt)
    if (remainingLifetimeMs <= 0 || remainingLifetimeMs > MAX_GRANT_LIFETIME_MS) return null
    redeemedGrants.set(fingerprint, checkedAt + remainingLifetimeMs)
    return checkedAt + remainingLifetimeMs
  } catch {
    return null
  } finally {
    pendingGrants.delete(fingerprint)
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}
