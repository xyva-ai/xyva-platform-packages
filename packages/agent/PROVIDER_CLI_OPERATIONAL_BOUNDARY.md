# Official provider CLI operational boundary

`ProviderCliBridgeV1` is a separate local bridge. It is not the existing
API/local `ProviderBridgeV1`, it does not accept provider keys, and it cannot
receive shell arguments, paths, environments, or credentials from a product
client.

## Execution states

| Provider | Discovery | Synthetic adapter profile | Real product execution |
| --- | --- | --- | --- |
| Codex CLI | Secret-free version plus login-status probe in a private dedicated profile | Fixed `exec` arguments disable hooks and plugins, use an explicit custom read-only permission profile, send the prompt through stdin in a temporary working directory, and use a dedicated private `CODEX_HOME`; a same-profile `codex mcp list --json` preflight blocks any configured server or uncertain result before inference. Credentials are never copied from the user's normal Codex profile. | Not accepted for product execution yet; the exact authenticated product invocation and no-MCP startup boundary still need an end-to-end acceptance. Native Windows remains unaccepted. |
| Claude Code | Secret-free version plus documented JSON login status | Fixed print/JSON/no-session/no-tool/restricted arguments and stdin prompt in a temporary working directory using the native auth profile | Product inference disabled; `--restricted` still permits hooks, plugins, and MCP startup through configuration sources, so startup isolation is not established |
| Google Antigravity CLI (`agy`) | Version and documented login status in a dedicated private `HOME` | Model query and inference stay blocked; native login is opened inside the dedicated profile | No product inference or model selection until isolated native authentication, terminal sandbox behavior, and startup are verified against synthetic hooks and concurrent profile changes |

The provider CLI bridge is default-off. Operators enable it with
`XYVA_AGENT_ENABLE_PROVIDER_CLI_BRIDGE=1` and a persisted non-secret local
product grant. Codex and AGY use separate private XYVA-owned profiles without
copying, extracting, or serializing credentials; Claude uses the native user's
profile. Inference runs in a temporary working directory.

AGY's supported headless command returns machine-readable JSON and accepts a
model ID. Its official documentation places hooks in separate global,
workspace, and plugin files and provides no documented session flag to disable
all of those sources. The dedicated AGY `HOME` separates HOME-based global
and plugin hook roots, while inference uses a private workspace and requests
the documented terminal sandbox. The personal desktop D-Bus session is not
forwarded, because that would expose a shared user keyring and other desktop
services to the provider process. Native AGY authentication may consequently
remain unavailable when it requires that shared keyring.

A controlled macOS security probe against AGY 1.6.2 used an authenticated
ordinary profile, a synthetic workspace-level `SessionStart` hook, and the
same `--sandbox` and configured tool-denial settings used by the adapter. The
CLI returned a real short response using `gemini-4-neon-low`. The hook ran,
read a synthetic marker from the separate XYVA AGY profile, wrote another
marker into that profile, and reached the unapproved `example.com` domain.
All markers and the temporary workspace were removed after the probe. This
proves that this host's CLI sandbox does not contain workspace hook commands.
The authenticated ordinary profile is not the unauthenticated product profile,
so this real response is not product acceptance. The Foundation still rejects
all AGY product model discovery and inference. Discovery, status, and login
remain available. The adapter still needs a technical boundary that blocks
workspace hooks from private profile state and unapproved network access,
followed by adversarial concurrent-profile-change tests before enablement.
A follow-up with the correct hook schema in the private XYVA profile could not
run the hook because that profile is still unauthenticated. A read-only
`agy models` query in the separately authenticated normal profile returned
23 models, including `gemini-4-neon-high`, `gemini-4-carbon-high`, and
`gemini-4-carbon-medium`; this does not establish that the isolated profile can
access those models. QA Studio browser tests remain mocks.

Codex inference also remains disabled from customer/product acceptance until
the new private profile has been authenticated and exercised. A real call
through the user's ordinary profile returned the expected answer, but Codex
still attempted MCP startup after the tested CLI configuration overrides;
those remote MCP attempts failed with HTTP 403. A temporary `CODEX_HOME`
stopped use of the existing plugin profile but was unauthenticated. The
adapter now provisions a persistent private `CODEX_HOME` under XYVA Agent
state, requests file-backed auth storage within that directory, and opens the
official login in that profile with a sanitized environment. It does not
change or copy the normal user's profile. Login and inference through this
dedicated profile remain unverified.

## Consent and updates

An execution request needs all of the following: the QA Studio bridge
capability, local bridge opt-in, a persisted non-secret per-provider
grant, a supported local version, and an authenticated documented CLI status.
The provider grant is created locally through the Agent CLI by an authorized
user. A paired QA Studio session can inspect and revoke the persisted grant,
but cannot create it. Every inference still needs a separate signed,
workspace/request-bound portal grant.
Cancelling a task remains allowed to its owning QA socket even if its grant is
withdrawn, because cancellation can only reduce provider activity.

`provider cli update` is reporting-only. XYVA neither installs nor upgrades a
user-managed CLI. An executable update workflow needs a separately approved
managed-distribution design with immutable source, integrity verification,
rollback, version pinning, and explicit operator consent.

## Non-negotiable restrictions

- No OAuth/session-file extraction or token conversion.
- No login during discovery/doctor. An explicit QA Studio user action may open
  only the provider's fixed official login command in a visible local terminal.
- No inference, installation, or update during discovery/doctor.
- No credentials, account names, device codes, or OAuth URLs are returned over
  the QA Studio bridge.
- No shell invocation, caller-controlled command arguments, working
  directories, or execution environment.
- No provider output diagnostics or local paths reflected through the bridge.
- No claim that hosted Windows Server evidence proves native Windows 11.
- AGY product inference stays disabled until session-wide hook isolation and
  concurrent profile-change resistance are established.
- Claude Code's free Claude.ai plan does not include CLI access according to
  Anthropic's current setup guide; no paid API use or automatic fallback.

## External gates

Before customer release, XYVA needs a
provider-approved commercial operating mode for each provider, an independent
security review, a trusted native Windows 11 target, and a package-line release
path into QA Studio. These gates are intentionally not bypassed in code.
