# Self-hosted Platform Architecture

This document defines the architecture, terminology, security model, and management contract for the self-hosted environment that manages and runs multiple nosrv applications. For task-oriented guidance, see [deployment profiles](../README.md#deployment-profiles) and [operations](operations.md).

## Scope

The **nosrv Platform** is a self-hosted deployment target. It is useful for centrally operating multiple internal applications, but it is not required by the nosrv application contract.

A nosrv App can instead run as a Standalone Server or be deployed to Cloudflare Workers, AWS Lambda, or Google Functions.

## Terms

| Term                  | Meaning                                                                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **nosrv App**         | A portable handler application, static site, or static file collection. `nosrv.yaml` is optional for an `index.html`-only site.         |
| **Deployment Target** | The environment selected to run an app, such as Standalone Server, nosrv Platform, Cloudflare Workers, AWS Lambda, or Google Functions. |
| **Standalone Server** | One nosrv App running as an independent Node.js HTTP server.                                                                            |
| **nosrv Platform**    | The complete self-hosted system for registering, configuring, publishing, and running multiple apps.                                    |
| **Control Plane**     | The management API and UI for apps, versions, deployments, configuration, capabilities, and access policy.                              |
| **Gateway**           | The HTTP entry point that resolves a hostname or path to a deployed app.                                                                |
| **Runtime Host**      | An execution node that starts, monitors, and stops App Instances.                                                                       |
| **App Instance**      | A running operating-system process for one deployed version of an app.                                                                  |
| **Artifact**          | The deterministic, built application bundle supplied to a Deployment Target.                                                            |
| **Deployment**        | An Artifact combined with configuration, supplied capabilities, routing, and the desired runtime state.                                 |

`Runner` is intentionally not used for Runtime Host. A runner commonly implies a finite job, while a Runtime Host supervises long-lived HTTP application processes.

## Proposed topology

```text
nosrv App
      |
      | build and deploy
      v
Deployment Target
  +-- Standalone Server
  +-- Cloudflare Workers
  +-- AWS Lambda
  +-- Google Functions
  `-- nosrv Platform
        +-- Control Plane
        +-- Gateway
        +-- Database
        `-- Runtime Host(s)
              `-- App Instance(s)
```

The initial Platform runs the Control Plane, Gateway, Runtime Host, and management database in one Docker container. The Runtime Host supervises one child process per App Instance without requiring one container per application.

The default development setup combines the Control Plane, Gateway, and Runtime Host in one
`platform` container. Production replicas share PostgreSQL management state and S3 or GCS Artifact
and App storage. A Deployment has a desired replica count, and Runtime Hosts independently lease
its numbered Instance slots. Any Gateway replica balances requests across healthy slots of the
active version. Artifact files extracted
on a Runtime Host are disposable local caches and are never the persistent source of truth.

The filesystem development providers keep isolated data below `/var/lib/nosrv/apps/<APP_ID>/`:

```text
database.sqlite   # ctx.db
kv.sqlite         # ctx.kv
storage/          # ctx.storage
```

This layout is for one-node development only. A horizontally scaled deployment must select
PostgreSQL for `ctx.db`, Redis for `ctx.kv`, and S3 or GCS for `ctx.storage`; it must not
mount the directory as shared application state.

## How a request reaches an App

The Platform does not import deployed Apps into the Control Plane process. Each running App has its own Node.js child process and private loopback port. The Gateway selects that process and proxies HTTP to it.

For example, assume the `hello` App is deployed with the default route prefix `/apps/hello` and a browser requests:

```text
GET http://127.0.0.1:3100/apps/hello/
```

The request follows this path:

```text
Browser
  -> Platform Gateway :8080          GET /apps/hello/
  -> hello App private port          GET /
  -> Web Request + App context
  -> hello.fetch(request, ctx)
  -> Web Response
  -> Platform Gateway
  -> Browser
```

1. Deployment records `/apps/hello` as the App's `routePrefix`; when no route is supplied, the default is `/apps/<APP_NAME>`.
2. The Runtime Host starts the verified Artifact with `nosrv dev` on an available `127.0.0.1` port. Different Apps run in different operating-system processes and normally use different internal ports.
3. The server on port `8080` reserves `/_platform/*` for its built-in Control Plane System App. Other paths go to the Gateway.
4. The Gateway finds Apps whose `routePrefix` matches a complete path segment and chooses the longest matching prefix.
5. It removes the external prefix before proxying. `/apps/hello/` therefore becomes `/` inside the hello App; query parameters, method, headers, and a request body stream are preserved.
6. The Gateway adds `x-forwarded-prefix: /apps/hello`, allowing an App that explicitly needs its external mount point to inspect it without changing the normal internal route contract.
7. The App's Node.js runtime creates a Web Standard `Request`, supplies its configured environment and declared resource capabilities through `ctx`, serves matching static assets first when configured, and otherwise calls `app.fetch(request, ctx)`.
8. The returned Web Standard `Response` is streamed through the App process and Gateway back to the client with its status and headers.

Consequently, the hello handler sees `new URL(request.url).pathname === "/"` for the external `/apps/hello/` request. This prefix removal lets the same App use root-relative server routes when run standalone or under a Platform route. It is HTTP proxying between processes, unlike `router.mount()`, which composes Apps inside one process.

The relevant implementation is split between the [Platform Gateway and Runtime Host](../apps/platform/src/index.ts) in this repository and the Node.js runtime adapter and example Apps in the public `nosrv` repository.

## Platform-wide capability backends

Capability providers are selected by the Platform operator, not by individual Apps. The default remains the zero-dependency local layout:

```yaml
capabilities:
  kv:
    backend: sqlite
  database:
    backend: sqlite
  storage:
    backend: filesystem
```

A shared Redis and PostgreSQL deployment plus S3 or GCS can be selected for every App and for
Platform Artifacts. Identical nodes can run all roles behind an external load balancer. The
`{hostname}` placeholder lets each node advertise its own container hostname to peer Gateways:

```yaml
role: all
runtimeEndpoint: http://{hostname}:8080

capabilities:
  kv:
    backend: redis
    redisUrl: redis://redis:6379
  database:
    backend: postgres
    postgresUrl: postgres://nosrv:secret@postgres:5432/nosrv
  storage:
    backend: s3
    bucket: nosrv-app-data

artifacts:
  backend: s3
  bucket: nosrv-artifacts

analytics:
  enabled: true
  backend: s3
  bucket: nosrv-analytics
  flushIntervalSeconds: 300
  segmentBytes: 1048576
  retentionDays: 180
```

The repository also includes a complete local replica topology using PostgreSQL, Redis, and MinIO:

```bash
docker compose -f compose.scaled.yaml up --build --scale platform=2
```

This starts Caddy as an external load balancer and two identical nosrv nodes. Change
`--scale platform=N` to test a different node count. Docker DNS resolves the scaled `platform`
service for Caddy, while each nosrv node publishes its distinct container hostname for internal
Runtime forwarding. MinIO is configured through `AWS_ENDPOINT_URL` and
`AWS_S3_FORCE_PATH_STYLE`; omit both variables when using AWS S3 so the AWS SDK uses its normal
regional endpoint and task or Pod identity. Set `NOSRV_PLATFORM_PORT` to use a host port other than
`3100`.

On GCP, select `gcs` for both storage backends and configure their bucket names. Run the
Gateway role as a Cloud Run Service or GKE Service and Runtime Hosts as GKE Pods or Cloud Run Worker
Pool instances with VPC addresses:

```yaml
role: gateway
capabilities:
  storage:
    backend: gcs
    bucket: nosrv-app-data
artifacts:
  backend: gcs
  bucket: nosrv-artifacts
```

Every node that runs the Runtime Host role needs an instance-specific internal `runtimeEndpoint` and
a stable unique `hostId` when the scheduler does not provide a stable hostname. The local Compose
profile derives both from the container hostname. A load-balanced Cloud Run Service URL is not an
instance endpoint. On AWS, the equivalent layout uses an ALB in front of ECS/Fargate or EKS nodes
with private task/Pod addresses, RDS PostgreSQL, ElastiCache Redis, and S3. Dedicated `gateway` and
`runtime` roles remain available when an operator needs separately scaled tiers.

Redis keys are automatically prefixed with `nosrv:<APP_ID>:`. PostgreSQL creates and selects a schema named from the App ID. S3 and GCS App objects are isolated by an App-ID prefix. Artifact rows contain immutable object keys rather than host paths. Each Runtime Host downloads and verifies an Artifact into its local cache before execution. The Platform Control Plane store uses the same portable database contract: SQLite is development-only, while PostgreSQL stores Control Plane tables, Instance slot leases, and schedule claims in the isolated `nosrv_platform` schema. Backend URLs are Platform secrets, are never exposed through `ctx.env`, and must not be placed in App configuration.

Access analytics are optional and use dedicated object storage rather than the Platform database.
Gateway nodes buffer request records and write immutable gzip-compressed NDJSON segments every five
minutes or when the uncompressed buffer reaches `segmentBytes`. The App detail page computes metrics
when they are requested. Records contain the internal principal ID when authenticated, but exclude
query strings, request bodies, credentials, IP addresses, and user-agent headers. Configure a
dedicated bucket in replicated installations and apply a matching bucket lifecycle rule as a
defense-in-depth retention limit.

Changing a backend does not migrate existing data. The former path-based Platform schema is not
supported; redeploy its Apps into the object-backed Platform. SQLite/filesystem providers reject
the operational assumption of multiple replicas and are intended only for development.

Process isolation is an implementation choice, not part of the portable application contract. Stronger isolation can later place Runtime Hosts or individual App Instances in containers, virtual machines, or another sandbox without changing application source.

## Responsibility boundaries

### Control Plane

- stores application and deployment metadata;
- manages versions, routes, configuration, and desired state;
- validates required capabilities against available Platform tools;
- records deployment and administrative events;
- instructs Runtime Hosts, but does not execute application handlers itself.

### Gateway

- accepts external HTTP requests;
- resolves each request to a Deployment;
- forwards it to a healthy App Instance;
- applies platform-level request limits and access policy.

### Runtime Host

- obtains and verifies Artifacts;
- starts a separate child process for each App Instance;
- enables the Node.js Permission Model for portable Apps, limiting filesystem writes to App-owned data and generated files and denying child processes, workers, native addons, and WASI;
- injects declared resource capabilities plus `nosrv.yaml` environment defaults, runtime-configured environment, secrets, and identity;
- supervises App processes with bounded crash-restart backoff and supports manual start, stop, and restart;
- reports observed state and logs to the Platform.

Active health checks, process-level resource limits, and stronger OS isolation are future Runtime Host work.

The Node.js Permission Model is a defense-in-depth guard against accidental access, not an isolation boundary for hostile code. It does not limit CPU, memory, execution time, or network access. Apps with permissions: "*" intentionally run without it, and public-cloud deployments use the selected provider's runtime and IAM controls instead.

The Platform is intentionally a lightweight home for trusted small applications, not a general-purpose PaaS or container orchestrator. When an App needs stronger isolation, independent scaling, or specialized operations, its nosrv HTTP and capability boundaries should make migration to a standalone container or another execution environment easier. Provider semantics and operational configuration may still require explicit changes.

## MCP tools

Register remote Streamable HTTP MCP tools in Platform configuration. Fixed provider credentials are grouped by logical tool name in one separately permissioned JSON file and are never stored in an App Artifact:

```yaml
tools:
  drive:
    provider: mcp
    url: https://drivemcp.googleapis.com/mcp/v1
    headers:
      Authorization: Bearer test-token
    timeoutMs: 15000
    allowedTools:
      - search_files
      - read_file_content
    deniedTools:
      - delete_file
```

Platform also accepts the conventional `command`, `args`, and `env` fields for a local stdio MCP server. Exactly one of `url` or `command` is required:

```yaml
tools:
  norikae:
    command: npx
    args: [-y, norikae-mcp@0.1.3]
    allowedTools: [search_route]
```

`provider` selects the tool integration mechanism. It defaults to `mcp`, and `mcp` is the only supported provider at present, so it may be omitted without changing the meaning. Keeping the field optional preserves the same `tools.<name>` structure if additional providers are added later.

The command is configured only by the Platform operator, is started without a shell, and is not exposed to Apps or Studio. It runs with the Platform host identity and environment unless restricted by the deployment, so untrusted stdio servers should run in a dedicated container or isolated Runtime.

Configure `secrets.toolCredentialsFile` beside the independent encryption master key:

```yaml
secrets:
  masterKeyFile: /run/secrets/secrets-master-key
  toolCredentialsFile: /run/secrets/tool-credentials
```

Fixed headers and OAuth `clientId` / `clientSecret` may be written directly in the tool configuration for small or disposable environments. The credentials file groups the same values by logical tool name, for example `{ "slack": { "headers": { "Authorization": "Bearer ..." } }, "drive": { "clientId": "...", "clientSecret": "..." } }`, and overrides matching inline values. Use that separately permissioned file in production or whenever the Platform YAML is version controlled. Neither source is exposed to Apps, Studio, the tool catalog API, or logs. Platform tools give Apps a logical capability name while keeping the provider, connection, credentials, and organization-wide tool policy on the Platform. App code declares that logical group with `requires: { tools: ["drive"] }` and calls `ctx.tools.drive("search_files", arguments)`. `nosrv.yaml` does not repeat the declaration; it remains deployment metadata. Runtime startup fails when the Platform does not provide a required tool group, and calls outside the Platform allow/deny policy are rejected.

For an MCP server that advertises OAuth metadata, register the client in YAML and connect the account from **Tools** in the management UI:

```yaml
tools:
  drive:
    url: https://drivemcp.googleapis.com/mcp/v1
    auth:
      type: oauth
      clientId: test-client.apps.example
      clientSecret: test-client-secret
      scopes:
        - https://www.googleapis.com/auth/drive.readonly
    allowedTools:
      - search_files
      - read_file_content
```

`server.publicUrl` and `secrets.masterKeyFile` are required for OAuth. The Platform discovers the authorization and token endpoints from the MCP OAuth challenge, uses authorization-code flow with PKCE, encrypts the resulting tokens at rest, and refreshes them before expiry. The connection is Platform-wide: every permitted App uses the same connected account. Apps receive only a localhost MCP proxy and never receive the provider URL, client secret, access token, or refresh token.

OAuth client credentials are optional. When the credentials file does not provide a `clientId` for an OAuth tool, Platform uses the authorization server's advertised Dynamic Client Registration endpoint and keeps the issued client credentials with the encrypted connection. This permits a standard DCR server to use the same short tool configuration:

```yaml
tools:
  linear:
    url: https://mcp.linear.app/mcp/readonly
    auth:
      type: oauth
      scopes: [read]
```

Authenticated Platform and Studio users can read `GET /_platform/tools`. The Platform initializes each configured MCP tool provider, follows `tools/list` pagination, applies the Platform tool allow/deny policy, and returns only the logical group name plus permitted tool names, descriptions, and input schemas. Provider details, credentials, headers, and URLs are not returned. Studio exposes this catalog to its AI agent through the read-only `read_available_tools` tool so the agent can select real capabilities and generate matching `requires.tools` and `ctx.tools` calls without guessing tool arguments.

Authenticated development clients can call operations permitted by the same `allowedTools` and `deniedTools` policy through `POST /_platform/tools/:group/:tool/call`. Studio exposes that operation to its AI agent as `call_tool`, limited to ten calls per job and 256 KiB per result, so the agent can inspect a real MCP result instead of inventing an undocumented output shape. Tool results remain untrusted external data. Omitting `allowedTools` permits every MCP tool except those named in `deniedTools`, so configure an allowlist when the server also exposes write or destructive operations.

Per-user OAuth connections and Gateway-side audit logging remain future work.

## App secrets

The Platform can store per-App runtime secrets encrypted with AES-256-GCM. Configure one persistent 32-byte master key before creating secrets:

```bash
sudo install -d -m 0700 /etc/nosrv/secrets
openssl rand -base64 32 | sudo tee /etc/nosrv/secrets/master-key >/dev/null
sudo chmod 600 /etc/nosrv/secrets/master-key
```

Reference it from the Platform configuration:

```yaml
secrets:
  masterKeyFile: /etc/nosrv/secrets/master-key
```

Keep the master key outside the repository and back it up separately from the Platform database. Losing it makes stored secret values unrecoverable. Changing it does not re-encrypt existing values; explicit key rotation is not currently implemented.

Authenticated management API routes are available for each App:

```text
GET    /_platform/apps/<APP_ID>/secrets
PUT    /_platform/apps/<APP_ID>/secrets/<NAME>   { "value": "..." }
DELETE /_platform/apps/<APP_ID>/secrets/<NAME>
```

Secret names use uppercase letters, digits, and underscores and must start with a letter. Listing returns names and update timestamps only. Values are never returned by the management API, App listings, logs, Artifacts, or version metadata. Saving or deleting a secret restarts a running App so the next invocation sees the new set through `ctx.secrets.get(name)`.

The management dashboard provides the same create, replace, and delete operations. The Platform database stores only authenticated ciphertext envelopes. The master key remains runtime configuration and must not be stored in `nosrv.yaml`.

### Shared runtime settings

Apps may declare non-secret string defaults under `env` in `nosrv.yaml`; these values are versioned in the Artifact. Platform operators can also configure environment values and encrypted secrets shared by every App. Runtime and shared environment override App defaults, and App-specific Platform `env` overrides both. Secrets must never be placed in `nosrv.yaml`. Shared settings are useful for broad defaults such as a timezone or provider key; they are not an isolation boundary and should contain only values trusted for every App on the Platform.

```text
GET    /_platform/shared
PUT    /_platform/shared/environment/<NAME>   { "value": "..." }
DELETE /_platform/shared/environment/<NAME>
PUT    /_platform/shared/secrets/<NAME>       { "value": "..." }
DELETE /_platform/shared/secrets/<NAME>
```

The management API and dashboard display shared environment values. Shared secret listings contain names and update timestamps only. Shared secrets use the same configured master key as App secrets. Any shared-setting change restarts running Apps so subsequent invocations receive the new configuration.

Every running App Instance may maintain its declared cron timers. A top-level IANA `timezone` in
`nosrv.yaml` applies to all timers; when omitted, timers use the Platform runtime process or OS
local time zone. Platform operators should keep that environment consistent across scaled hosts.
Before invoking
`scheduled()`, it claims `(App, schedule name, database-minute)` in the shared Platform database.
The primary key permits one winner across every replica, and the claimed database time becomes the
event's `scheduledTime`. Overlapping executions of the same schedule are also suppressed within each
process. This is not an exactly-once completion guarantee: a winner can crash after claiming and
before completing. Scheduled handlers must remain short and idempotent. Durable retries and
long-running job queues are outside the Platform contract.

Studio Preview Instances keep automatic cron execution disabled so previewing an App cannot trigger
scheduled side effects. A manager can explicitly run a declared schedule once; the Platform selects
one ready Instance and invokes `scheduled()` with `trigger: "manual"`:

```text
POST /_platform/apps/<APP_ID>/schedules/<SCHEDULE_NAME>/run
```

Set the desired HTTP replica count through the authenticated Control Plane:

```text
PUT /_platform/apps/<APP_ID>/scale
{ "replicas": 3 }
```

### App Instance

- executes the standard nosrv `Request` to `Response` contract;
- accesses external services only through its supplied Platform tools;
- does not manage platform deployment state.

## Product description

Use this short description when internal component detail is unnecessary:

> nosrv Platform is a self-hosted application platform for registering, configuring, publishing, and running multiple nosrv Apps.

An application can be operated on nosrv Platform or deployed independently as a standalone server or to a supported public FaaS provider.

## MVP usage

For local evaluation, [generate a local master key](../README.md#start-locally), then start the Platform:

```bash
docker compose up --build
```

Open the management dashboard at <http://127.0.0.1:3100/_platform/ui/>. On first startup, choose the
local administrator username and password. The dashboard supports version activation and rollback,
lifecycle operations, route links, and recent persistent instance logs.

The dashboard, management API, and App routes require login through `auth.mode: local` or
`auth.mode: oidc`. App routes additionally require administrator permission, App ownership, or an
explicit viewer policy. For trusted, network-isolated development environments, `auth.mode: none`
disables these login and authorization checks.

After login, open **CLI guide** from the user menu for commands tailored to the current Platform URL. It covers local development, browser-based CLI login, deployment, App inspection and lifecycle operations, versions, secrets, and Linked App registration when linking is configured. It also shows upload limits, capability backend names, and security-mode status. Use `nosrv login` to authenticate an interactive CLI; reserve `NOSRV_TOKEN` for CI automation.

The Control Plane API and dashboard are implemented as a built-in nosrv **System App** using the router in `@nosrv/core` and the same Web Standard `Request` → `Response` contract. Its routes live in [`apps/platform/src/control-app.ts`](../apps/platform/src/control-app.ts), while the Node server only adapts HTTP and proxies managed Apps. The System App is mounted directly under `/_platform/`; it is not registered as a user App, does not depend on the Runtime Host, and cannot be stopped, deleted, or redeployed from its own dashboard. This keeps management access independent from managed App lifecycle while dogfooding the application contract.

### User authentication and authorization

The optional OIDC development stack starts with `docker compose -f compose.oidc.yaml up --build` and includes
a development-only issuer at <http://oidc.localhost:9009>. It provides the account IDs `admin`,
`manager`, and `user`; its development interaction accepts any password. `admin@example.test` is the
bootstrap Platform administrator. This issuer uses in-memory state and development signing keys and
must never be exposed or used in production.

Authentication defaults to `local` when `auth` or `auth.mode` is omitted. A small installation can
use one fixed local administrator explicitly:

```yaml
auth:
  mode: local
```

On the first startup, open the management UI and choose the administrator username and a non-empty
password. The username and scrypt password hash are stored in the Platform database; neither belongs
in YAML. If multiple Gateways race to create the administrator, the first database write wins. Local
login creates the same database-backed browser session and personal CLI token used by OIDC; run
`nosrv login` for CLI access. The single local user is always a Platform administrator. Use OIDC when
multiple human identities or email/domain access policies are needed. Until setup completes, the
first user who can reach the management UI can claim the administrator account, so restrict network
access during initial setup.

To disable authentication in a trusted local or otherwise network-isolated environment:

```yaml
auth:
  mode: none
```

In `none` mode, every request has administrator access to the dashboard, management API, Studio, and
managed Apps. Local/OIDC login and CLI token issuance are disabled because no credentials are
needed. Never expose this mode to an untrusted network.

For production OIDC, configure a generic external provider:

```yaml
server:
  publicUrl: https://nosrv.example.com
auth:
  mode: oidc
  issuer: https://accounts.example.com
  clientId: nosrv-platform
  clientSecretFile: /etc/nosrv/secrets/oidc-client-secret
  adminEmails:
    - owner@example.com
    - operations@example.com
  allowedEmails:
    - contractor@example.net
  allowedDomains:
    - example.com
  providerName: Company account
```

Write the confidential client secret to the referenced file with mode `0600`. The callback URI is always
`${server.publicUrl}/_platform/auth/oidc/callback`.
`auth.providerName` is optional and changes the dashboard button to **Sign in with Company account**;
when omitted, it remains **Sign in with OIDC**.

`auth.allowedEmails` and `auth.allowedDomains` optionally restrict which verified OIDC email
addresses may create a Platform session. A match in either list permits login; a non-matching
account receives `403` and no session is created. When both lists are omitted or empty, every
account with a verified email from the configured provider may log in. Every `adminEmails` entry
must also match the allowlist when one is configured. Use individual `allowedEmails` entries for
consumer domains such as `gmail.com`; allowing that entire domain permits every verified Gmail
account.

The administrator address is compared only with an OIDC `email_verified=true` claim. OIDC identity
is bound to `issuer` and `sub`. The Platform keeps a directory of principals that have signed in so
an owner can add another known user to an App by verified email; App membership itself stores the
stable OIDC principal ID rather than using the email as identity. Sessions and CLI tokens contain
expiring identity snapshots. Do not enable `auth.allowHttpIssuer` outside the localhost development
issuer.

Administrators manage App manager patterns by verified email, email domain, OIDC group, or OIDC
role from **Access policies**:

- `app_manager` creates Apps and manages only Apps it owns;
- `app_viewer` may open one App and is configured from that App's Access dialog.

Platform administrators are defined only by `auth.adminEmails` in Platform configuration. They are
not granted or revoked through access policies.

Any matching deny overrides every matching allow for the same access level. The Platform reads
`groups` and `roles` claims (and the singular `role` claim) from the validated ID token or UserInfo
response. Email and domain matching is case-insensitive; group and role identifiers use exact,
case-sensitive matching. Policies are evaluated on every request against the identity snapshot in
the current session or CLI token. Changed OIDC claims take effect at the next login or token issuance
without synchronizing a user table.

This policy-based schema intentionally does not migrate the earlier persistent-user schema. Remove
the existing Platform database or recreate the Compose volume when upgrading from that development
version.

Creating an App is allowed only for the configured administrator and identities matching an
`app_manager` allow policy. Creation records that principal as the App owner. After creation, App
management is independent of the global `app_manager` policy: owners and editors may manage the App,
while only owners and Platform administrators may change membership or delete it. Owners can add a
previously signed-in user as another owner or editor by verified email. The last owner cannot be
removed, allowing ownership to be transferred without leaving an unmanaged App.

Every newly created App starts `private`, so only Platform administrators and its owners/editors can
discover or open it. An owner may change its visibility from the App's **Members and access** dialog:

- `private`: members only;
- `published`: every user authenticated by the configured OIDC provider;
- `restricted`: users matching an App-specific `app_viewer` policy.

Restricted viewer policies accept a verified email, email domain, OIDC group, or OIDC role, and
viewer access never grants management privileges. The Platform UI lists only Apps the current user
may open; viewers see an App link without management controls or owner information.

OIDC login creates an opaque 12-hour `HttpOnly`, `SameSite=Lax` session backed by the Platform database. Sessions therefore work across replicated Gateways without sticky routing and can be revoked centrally. When Platform authentication is enabled, unauthenticated App API requests receive `401` and HTML navigation redirects to login. The Gateway removes externally supplied identity headers, signs the verified identity for its private Runtime connection, and the Node Runtime exposes it as `ctx.user`. App routes also require explicit Platform authorization through administrator, ownership, or viewer policy.

Management authentication uses the selected local or OIDC mode. Use HTTPS outside local development.

Authenticate the CLI through the same browser login:

```bash
nosrv login --url https://nosrv.example.com
nosrv whoami
nosrv logout
```

For a Platform behind an authentication proxy, pass repeatable headers with `--header` or `-H`.
Login saves their definitions, and they are sent with login, logout, deployment, and every management
API request:

```bash
nosrv login --url https://nosrv.example.com \
  -H 'CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID' \
  -H 'CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET}'
```

An entire value in `$NAME` or `${NAME}` form is resolved from the environment; an unset or empty
variable is an error. Single-quote the argument to avoid shell expansion. Prefix it with another `$`
to send a literal reference (`$$NAME` becomes `$NAME`). Partial values such as `prefix-$NAME` remain
literal. `Authorization`, `Host`, and `Content-Length` are reserved by the CLI or HTTP runtime and
cannot be specified.

The CLI receives a one-time device code, opens the Platform authorization page, and polls until the
user approves it. It stores one current Platform—its URL, returned 90-day personal token, expiry, and
raw header definitions—in `~/.config/nosrv/credentials.json` with mode `0600`. Resolved proxy secrets
are not stored. Later commands use this Platform automatically; logging in to another URL replaces it.
`NOSRV_PLATFORM_URL`, `NOSRV_TOKEN`, `--token`, and explicit `-H` values support CI and take precedence
where supplied. Token values are stored only as hashes by the Platform.

For local Platform debugging, run the same server directly with Node.js:

```bash
npm run dev
```

Platform operational settings live in one YAML file selected by `NOSRV_CONFIG` (default:
`/etc/nosrv/platform.yaml`). This includes listeners, paths, roles, capability backends, Artifact
storage, OIDC public metadata, and policy switches. Unknown keys and incomplete backend settings
fail startup instead of being ignored. Runtime secrets use separately permissioned files referenced
from YAML:

Platform administrators can open **Platform settings → Status** to verify control-plane database
connectivity and review the active authentication mode, capability backends, upload limit, Studio,
Linked Apps, and unrestricted App policy. This view is read-only; operational configuration remains
in the selected YAML file.

- `secrets.internalSecretFile`: trust secret for separated Gateway and Runtime roles;
- `secrets.masterKeyFile`: encryption key for stored App secrets;
- `auth.clientSecret`: inline confidential OIDC client secret for small or disposable environments.
- `auth.clientSecretFile`: confidential OIDC client secret file for production. Do not set it together with `auth.clientSecret`.

`NOSRV_CONFIG` remains the configuration-file selector. Standard AWS and Google SDK credential
variables remain available for their respective provider SDKs.

Backend connection URLs can contain credentials and should be protected with the same file
permissions as secrets when they are stored in `platform.yaml`. Container and orchestration systems
may mount the complete file from a secret/config volume.

### Linux service with systemd

Docker is optional. A Linux host can run the Platform directly as one systemd service; the Platform then supervises its own App child processes. The supplied unit assumes this repository is installed at `/opt/nosrv`, Node.js is `/usr/bin/node`, and dependencies have been installed with `npm ci`.

```bash
sudo useradd --system --home /var/lib/nosrv --shell /usr/sbin/nologin nosrv
sudo mkdir -p /opt/nosrv /etc/nosrv/secrets
sudo cp -a . /opt/nosrv
cd /opt/nosrv
sudo npm ci
sudo cp deploy/platform.yaml /etc/nosrv/platform.yaml
sudo chown root:nosrv /etc/nosrv/platform.yaml /etc/nosrv/secrets
sudo chmod 640 /etc/nosrv/platform.yaml
sudo chmod 750 /etc/nosrv/secrets
sudo cp deploy/systemd/nosrv-platform.service /etc/systemd/system/
```

Create the required secret files under `/etc/nosrv/secrets`, give them ownership `root:nosrv` and mode `0640`, and reference
them from `/etc/nosrv/platform.yaml` before exposing the service to an untrusted network. If Node.js
is installed elsewhere, change `ExecStart` in the copied unit. Then enable the service at boot:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now nosrv-platform
sudo systemctl status nosrv-platform
sudo journalctl -u nosrv-platform -f
```

systemd restarts the Platform itself after an abnormal exit. The Platform Runtime Host separately supervises individual Apps, so Apps do not need their own unit files. `StateDirectory=nosrv` creates `/var/lib/nosrv`; its SQLite state, Artifacts, App capability data, and rotated runtime logs survive service restarts.

To update a Git checkout, stop accepting changes briefly, update the working tree and dependencies, and restart the service:

```bash
sudo systemctl stop nosrv-platform
cd /opt/nosrv
sudo git pull --ff-only
sudo npm ci
sudo systemctl start nosrv-platform
```

The unit applies a modest systemd sandbox and permits writes under `/var/lib/nosrv`. If `paths.apps` points elsewhere for Linked Apps, add that directory to `ReadWritePaths` with a systemd drop-in. Apps with permissions: "*" remain subject to the service-level systemd sandbox even though they have full trust inside the Platform process boundary.

PostgreSQL is not required by the default Platform. A future multi-Control-Plane deployment may add a separate shared database backend without changing the application contract.

Static-only services use the same deploy command. A root `index.html` is detected automatically; alternatively, `public` in `nosrv.yaml` can name a directory containing arbitrary static files such as PDFs or images.

Configure a nosrv App for the Platform:

```yaml
name: hello
app: ./src/app.ts
route: /hello
```

Deploy from the application development machine:

```bash
export NOSRV_PLATFORM_URL="http://127.0.0.1:3100"
nosrv login
nosrv deploy
```

With the standard local Compose defaults, Platform and `http://127.0.0.1:3100` are selected
automatically. After creating the first local administrator in the UI, `nosrv deploy` starts browser
authorization when no saved login exists and continues after authorization. The optional
`compose.oidc.yaml` stack uses the same flow; every authenticated OIDC user may deploy until an App
manager policy rule is configured.

The CLI builds a temporary Artifact, creates a transport-only `tar.gz`, uploads it with Bearer
authentication, and deletes its temporary files. The Platform rejects unsafe archive entries,
enforces an upload-size limit, verifies the manifest digest, and copies the unpacked Artifact into
its own persistent volume. The Artifact's resolved `nosrv.yaml` is its single runtime
configuration; the internal manifest contains only its schema version and digest.

### Studio

Studio is a separately installed, optional service. Platform does not build or start Studio. To expose an existing Studio instance through Platform, configure a private upstream and point both services at the same shared token, supplied through a secret file:

```yaml
studio:
  url: http://127.0.0.1:3200
  tokenFile: /etc/nosrv/secrets/studio-token
```

For container deployments, use a private address reachable from the Platform container instead of loopback, and mount the token file into both services. Do not publish the Studio listener directly. Platform authenticates browser requests, then proxies `/_platform/studio/` and shows a Studio link in its dashboard when configured.

Studio uses the [management API](#management-api-contract) to upload private Preview Artifacts and promote the exact reviewed Artifact without rebuilding it. Preview Apps are omitted from the normal App list and do not execute automatic schedules.

### Linked Apps for local iteration

An operator may link a source directory already visible to the Platform instead of uploading a versioned Artifact. This is intended for local development or a trusted shared workspace, not deployment from another machine.

First mount an App workspace into the Platform container and restrict linking to that root. For example, add a Compose override:

```yaml
services:
  platform:
    volumes:
      - /absolute/host/path/to/apps:/workspace/apps
```

Set `paths.apps: /workspace/apps` in the Platform configuration mounted by that service.

After restarting the Platform, register a directory using a path relative to `paths.apps`:

```bash
export NOSRV_PLATFORM_URL=http://127.0.0.1:3100
nosrv login
nosrv link hello
```

The path is interpreted by the Platform, not by the machine running the CLI. Absolute paths are accepted only when they resolve inside `paths.apps`. A linked directory must contain `nosrv.yaml`; its top-level `name` identifies the App and its optional `route` selects the route. When `route` is omitted, the Platform uses `/apps/<APP_NAME>`.

The Platform watches Linked App source recursively and restarts its child process after a short debounce. Changes under `.git`, `.nosrv`, and `node_modules` are ignored. A manual restart remains available when a tool replaces directories in a way the filesystem watcher cannot observe:

```bash
nosrv restart hello
```

`--url` and `--token` may replace the environment variables, while a saved login provides the
default Platform destination. Linked Apps have no
Artifact digest, deployment versions, or rollback history and are marked **Linked** in the
dashboard. Restarting reloads their current source. Deleting a Linked App removes its Platform
registration and process but does not delete the linked source directory.

### Process recovery and logs

Each running App is supervised by the Platform. An unexpected process exit is restarted with exponential backoff starting at one second and capped at 30 seconds. A process that remains healthy for 30 seconds resets its failure count. Stopping an App, deleting it, or shutting down the Platform cancels pending restarts.

Runtime output is kept in the dashboard's recent 300-line view and persisted under the App data directory as `runtime.log`. Logs rotate at 5 MiB and retain three rotated files (`runtime.log.1` through `runtime.log.3`). With the standard Compose volume these logs survive Platform container replacement. Application data and runtime logs share the App ID directory, but portable Apps still access files only through declared capabilities.

### GitHub Actions deployment

The same command can run in CI without a Platform-specific Action. Store the destination as a
GitHub Actions variable and an issued personal CLI token as an Environment secret. Personal tokens
expire after 90 days and retain the issuing user's current Platform role and App ownership
constraints:

```yaml
name: Deploy to nosrv Platform

on:
  push:
    branches: [main]

permissions:
  contents: read

concurrency:
  group: nosrv-production
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm test
      - name: Deploy
        env:
          NOSRV_PLATFORM_URL: ${{ vars.NOSRV_PLATFORM_URL }}
          NOSRV_TOKEN: ${{ secrets.NOSRV_TOKEN }}
        run: npx github:OWNER/nosrv#v0.1.0 deploy --target platform
```

Replace `OWNER` and the version tag with the repository that distributes nosrv. The application dependencies must also be installable by the workflow before deployment.

Network reachability is separate from nosrv authentication. A GitHub-hosted runner cannot normally reach a Platform available only on a private office or home LAN. Use a self-hosted runner inside the reachable network, a reviewed private-network connection such as a VPN or overlay network, or an HTTPS endpoint with appropriate access controls. Artifact uploads always require authentication. Configure an App manager policy before exposing an OIDC Platform if deployment should be limited to administrators and selected App managers rather than every authenticated OIDC user.

GitHub Environments can restrict deployment branches, require approval, and scope the personal CLI token to the deployment job. The Platform has no separate all-powerful management or recovery token; use a token issued to an appropriately authorized user. See [GitHub deployment environments](https://docs.github.com/en/actions/concepts/workflows-and-actions/deployment-environments) and [GitHub Actions secrets](https://docs.github.com/en/actions/concepts/security/secrets).

### Host permissions

Portable Artifact builds reject direct imports of sensitive Node builtins including `fs`, `child_process`, `net`, `dgram`, `worker_threads`, `vm`, `module`, and `sqlite`. Applications should access persistence and external services through declared nosrv capabilities.

A self-hosted App that must read or write host files can declare absolute paths:

```yaml
permissions:
  filesystem:
    read:
      - /srv/reports
    write:
      - /srv/reports/generated
```

The Platform keeps Node's Permission Model enabled and adds these paths to the App's existing runtime and App-data grants. Filesystem permission does not enable child processes, workers, native addons, WASI, or the inspector. Network access remains available under Node's current permission model. Host permissions are recorded in the Artifact and are supported only by Node.js and nosrv Platform targets.

An administration App that cannot be expressed with narrower permissions may request all host access:

```yaml
permissions: "*"
```

The `allowUnrestrictedApps` Platform setting gates this unrestricted form. The bundled Docker Compose setup enables it for trusted local Apps; direct and systemd installations must opt in explicitly. `permissions: "*"` disables Node's Permission Model for that App and exposes the inherited trusted Platform environment, so it must be reviewed as Platform-equivalent code.

Normal and filesystem-restricted Apps receive a sanitized environment that excludes Platform-internal
runtime values. Public-cloud targets reject all host permissions.

The Platform starts an App Instance and exposes it below its route prefix:

```bash
curl http://127.0.0.1:3100/apps/hello/hello
curl -H "Authorization: Bearer $NOSRV_TOKEN" \
  http://127.0.0.1:3100/_platform/apps
```

Deploying a changed Artifact with the same app name creates or reuses a version identified by its digest and makes that version active. List and activate versions with:

```bash
curl -H "Authorization: Bearer $NOSRV_TOKEN" \
  http://127.0.0.1:3100/_platform/apps/APP_ID/versions
curl -X POST -H "Authorization: Bearer $NOSRV_TOKEN" \
  http://127.0.0.1:3100/_platform/apps/APP_ID/versions/VERSION_ID/activate
```

Gateway path prefixes are stripped before forwarding, and a bare App route redirects to its trailing-slash form. Browser assets and API calls should use document-relative URLs such as `./app.js` and `api/items`, so the same frontend works at local root and below `/apps/<name>/`. Root-absolute URLs such as `/app.js` bypass the App prefix. Frontends must not derive or reconstruct the deployment prefix from `location.pathname`, the App name, or `/apps/...`; the Platform owns the external prefix. Server-side App routes still use paths such as `/api/items` because the Gateway removes that prefix before forwarding. Hostname-based routing is planned but not implemented in this MVP.

Management API calls require an authorized browser session or personal CLI token; application Gateway
routes still use their independent authentication policy. Separated Gateway and Runtime Host processes
must reference the same strong `secrets.internalSecretFile`, used only to derive internal forwarding,
identity-signing, and Runtime control credentials. Production deployment should use HTTPS. Per-App
secrets are encrypted at rest using the key referenced by `secrets.masterKeyFile`; listing APIs return
metadata only, never values. Resource limits and stronger process isolation are not implemented yet.

### CLI management

The management UI operations are also available from the CLI. `platform list` displays both names and full IDs. App references accept either value; when omitted, the top-level `name` is used. Add `--json` for machine-readable output suitable for agents and scripts.

```bash
nosrv list --json
nosrv info todo --json
nosrv start todo
nosrv stop todo
nosrv restart todo
nosrv logs todo --json
nosrv versions todo --json
nosrv activate todo VERSION_ID
nosrv secrets list todo --json
printf '%s' "$API_TOKEN" | nosrv secrets set todo API_TOKEN --stdin
nosrv secrets delete todo API_TOKEN --yes
nosrv shared env list --json
printf '%s' 'Asia/Tokyo' | nosrv shared env set TZ --stdin
printf '%s' "$OPENAI_API_KEY" | nosrv shared secrets set OPENAI_API_KEY --stdin
nosrv shared secrets list --json
nosrv shared secrets delete OPENAI_API_KEY --yes
nosrv delete todo --yes
```

Secret values are never accepted as command arguments or returned by the CLI. `set` prompts without echo in an interactive terminal; agents and scripts should provide the value through `--stdin`. Secret and App deletion require `--yes` even when `--json` is used. Management commands default to `http://127.0.0.1:3100` but require `nosrv login`, `NOSRV_TOKEN`, or `--token`. Deployment also requires authentication and starts interactive login automatically when no saved token is available. If a saved personal token is rejected, deployment removes it, signs in again, and retries the Artifact upload once; explicit `NOSRV_TOKEN` and `--token` values are not replaced automatically.

`nosrv info` and the management UI's App detail dialog show runtime status and start time, execution and authentication modes, public assets and private resources, configured schedule names, cron expressions, and the App timezone or `runtime local`, secret names without values, version count, and recent logs. The detail API is available at `GET /_platform/apps/:id` to authenticated management clients.

### Management API contract

The Platform management API is the integration boundary for Studio and other management clients. Clients should use these HTTP resources instead of importing Platform implementation modules:

```text
GET    /_platform/info
GET    /_platform/apps
GET    /_platform/apps/<APP_ID>
GET    /_platform/apps/<APP_ID>/logs?limit=100
GET    /_platform/apps/<APP_ID>/versions
POST   /_platform/apps/<APP_ID>/start
POST   /_platform/apps/<APP_ID>/stop
POST   /_platform/apps/<APP_ID>/restart
PUT    /_platform/apps/<APP_ID>/scale
POST   /_platform/apps/<APP_ID>/promote
DELETE /_platform/apps/<APP_ID>
```

App list and detail responses expose the same stable runtime fields, including `status`, `envNames`, and an `actions` object. The booleans in `actions` describe currently valid UI operations (`start`, `stop`, `restart`, `scale`, and `delete`), so clients do not need to duplicate Platform state rules. Environment and secret values are never returned.

The logs response is `{ "logs": string[], "truncated": boolean }`. `limit` defaults to 100 and must be between 1 and 300. Logs are returned oldest-to-newest within the selected recent window.

`POST /_platform/apps/<APP_ID>/promote` promotes a preview App to a normal managed App. An optional JSON body `{ "targetAppId": "..." }` replaces an existing managed App while preserving its identity and route. The operation is named independently of Studio so other management clients can use the same lifecycle.
