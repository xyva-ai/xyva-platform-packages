# @xyva/platform

Typed, dependency-free client contracts for the XYVA platform API.

The package contains typed workspace, product-access, entitlement, integration
grant and workspace-scoped job reads, plus tenant-bound job commands. Job and
grant reads require a workspace identifier so Foundation can enforce the same
membership boundary as job creation and cancellation. The package contains no
credentials, product data access, billing webhooks, agent runtime or browser
automation. Product authorization remains server-side.

## Migration from 0.1.2

Version 0.2.0 updates the API types and reads to match the Foundation contract:

- `WorkspaceV1.workspaceId` becomes `WorkspaceV1.id`; `membershipRole` is
  removed from workspaces. Read the role from `ProductAccessV1.membershipRole`.
- `PlatformJobV1.jobId` becomes `PlatformJobV1.id`.
- `getJob(jobId)` becomes `getJob(workspaceId, jobId)` so Foundation can scope
  the lookup to the caller's workspace. `cancelJob(workspaceId, jobId)` keeps
  its existing signature.
- `IntegrationGrantV1.scopes` becomes `capabilities`, and grants now include
  `productId` and `grantedAt`.
- `ProductEntitlementV1.capability` is removed. `validUntil` is optional
  instead of nullable; `subscriptionReference` is optional.
- Entitlement states replace `expired` and `revoked` with `cancelled`.
- `PlatformJobV1.resultReference` and private request metadata are no longer
  part of the public job response. Jobs expose their workspace, product,
  integration, capability, state, attempt, and timestamp metadata, plus
  optional `leaseExpiresAt`. Idempotency keys, correlation IDs, product request
  references, and artifact references remain internal to the Foundation API.

Update call sites before upgrading:

```ts
const job = await platform.getJob(workspaceId, jobId)
await platform.cancelJob(job.workspaceId, job.id)
```

The matching Foundation service must expose the workspace-scoped GET routes
and enforce membership, current product entitlement, and active integration
grant/capability checks. This client package does not provide authorization or
replace server-side checks. Consumers must allow-list `active` and `trialing`
as positive entitlement states, reject unknown or other states, and require
`validUntil` to be absent or in the future. Capability access must come from an
active integration grant's `capabilities`, never from workspace membership
alone. The Foundation change is available in
`xyva-ai/xyva-platform-core` PR #29 and remains an undeployed Draft candidate.

```ts
import { createPlatformClient } from '@xyva/platform'

const platform = createPlatformClient({ baseUrl: 'https://api.xyva.ai' })
const workspaces = await platform.listWorkspaces()
```
