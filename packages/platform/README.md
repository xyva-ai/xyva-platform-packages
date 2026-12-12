# @xyva/platform

Typed, dependency-free client contracts for the XYVA platform API.

The package contains typed workspace, product-access, entitlement, integration
grant and workspace-scoped job reads, plus tenant-bound job commands. Job and
grant reads require a workspace identifier so Foundation can enforce the same
membership boundary as job creation and cancellation. The package contains no
credentials, product data access, billing webhooks, agent runtime or browser
automation. Product authorization remains server-side.

```ts
import { createPlatformClient } from '@xyva/platform'

const platform = createPlatformClient({ baseUrl: 'https://api.xyva.ai' })
const workspaces = await platform.listWorkspaces()
```
