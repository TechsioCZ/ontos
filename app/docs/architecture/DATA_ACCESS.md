# Governed Data Access and Operation Scope

This contract governs every public or business read and write. It complements the entrypoint `tenant`/`system` scope with an independent legal-entity scope and makes CoreSDK the only owner of trusted operation context, transaction creation, and durable access evidence.

## OperationalScope

`OperationalScope` is immutable, server-only Core runtime state. Core constructs it from an
authenticated Shell session or a verified audience-scoped gateway assertion. Browser payloads and
identity headers never establish tenant, principal, auth-binding, legal-entity, or Storefront
identity. The scope contains only revalidated tenant, principal, optional auth binding, optional
legal entity, optional gateway-verified Storefront identity, authentication metadata, correlation
ID, and optional trace ID; it is never persisted as generic JSON or exposed through browser-safe
contracts. Storefront scope requires a selected legal entity and may be used only when it survives
audience-bound assertion verification and redemption (single-use, except a repeatable read within its window); a business payload can name an
authorization target but can never promote that target into trusted Storefront scope.

Every descriptor declares both dimensions explicitly:

- entrypoint scope `tenant` or `system` controls tenant module-state gating;
- legal-entity scope `required`, `optional`, or `forbidden` controls whether a selected legal entity must be present, is validated when present, or must be absent.

Tenant scope does not imply legal-entity scope. Omitted, malformed, stale, inactive, cross-tenant, denied, conditional, or indeterminate context fails closed before module state, permission, Policy, owner service factory, or private handler resolution. Definite authentication/context failures are typed separately from retryable database or authorization unavailability.

Core rechecks the active tenant and principal, verifies an optional auth binding is active and belongs to that tenant/principal, verifies an optional legal entity is active and belongs to the tenant, and checks the principal's legal-entity access. System/background operations must use an explicit system entrypoint and `forbidden` legal-entity scope unless their approved descriptor and runtime contract state otherwise; they are not reachable through business handler capabilities.

Mode-specific trusted context is closed and revalidated: sessions require an active user binding and `better-auth-session:` reference; API keys require the single active key binding and `better-auth-api-key:` reference; support impersonation uses the target as effective principal and binding while retaining the active original administrator plus continuing tenant `impersonate` permission; system work requires a branded registration and `job:{job}:run:{run}` reference with no binding, impersonator, or legal entity. Raw credentials and provider ownership never enter the scope, read evidence, gateway claims, or Core tables.

Identity list endpoints are governed Core reads. Shell may join their authorized binding IDs to Auth-owned non-secret metadata, including terminal revoked bindings for administration, but strips the stable provider key ID before encoding a response. The one-key-one-binding database invariant prevents an API key from selecting another tenant or principal.

Identity operations are tenant-level and use `legalEntityScope = optional`; resolving their trusted session context does not require an unrelated legal-entity selection. When a legal entity is present it remains subject to normal Core revalidation. API-key list responses derive provider cleanup debt from Core binding status versus Auth enabled state rather than hiding a partially completed transition.

## Scoped Owner Services

Core owns the top-level transaction. It installs transaction-local `ontos.tenant_id` and, when present, `ontos.legal_entity_id`, verifies both settings in the same transaction, and only then constructs the owner's private service factory. Action and read handlers receive immutable scope, operation identity, collector/evidence methods, and typed owner-local services. They never receive or import Drizzle, `pg`, a pool, a database executor, transaction creation, commit/rollback, Core evidence repositories, or another owner's schema/repository. A service object built over a global pool is invalid.

## Governed Read Lifecycle

Core runs reads in this exact order:

1. Decode business input.
2. Authenticate and revalidate `OperationalScope`.
3. Acquire one module-state snapshot and gate the structured read entrypoint.
4. Check legal-entity, module, and resource permission as declared.
5. Evaluate immutable Policy references sequentially and fail fast.
6. Open a read transaction and install and verify database scope.
7. Construct owner-local services and resolve and run the private handler.
8. Decode the declared result and build bounded metadata/hash evidence.
9. Commit durable allowed evidence before releasing the result.

Definite authorization or Policy denial runs no handler and writes sanitized denied evidence in a separate Core-owned transaction. Indeterminate context, permission, Policy, or evidence persistence fails closed and retryably. Evidence contains no raw query, result rows, provider diagnostics, authorization internals, or foreign identifiers. Metadata-only is the default; hash-only or an already-supported redacted mode requires an explicit descriptor policy.

`request_evidence` on `core.data_access_events` and `core.action_invocations` describes the HTTP request that caused the row; see [Who asked, and from where](#who-asked-and-from-where). Data Access Events carry no caller correlation identifier. The governed-read HTTP seam therefore logs one operational record per Read that reaches Core, under the request's correlation identifier: the read key as served, or with the tags and codes it did not succeed with. It holds no input, result or reason, and it is not read evidence. A request refused before Core runs, such as at principal authentication, leaves no such record.

The private permission-target resolver derives exact permission targets only from decoded business input and immutable scope; transport metadata never chooses an authorization target. Owner-specific business targets follow the [versioned owner permission contract](./ACTIONS.md#owner-business-permission-targets), while Core retains Current permission enforcement and trusted scope agreement. Grant IDs and Read transport/history projections remain distinct; changing the representation must preserve the original canonical target and query hash. Search providers also declare a private result-target resolver. Core bulk-checks every returned resource reference and releases no result if any reference is denied or indeterminate. Metadata-only reads reject hashes, while hash-only reads accept only bounded SHA-256 values and paired fingerprint metadata.

Every Shell-to-MicroVertical provider attempt acquires a fresh assertion for that provider's app audience. The provider transport receives only the resulting Authorization value and business payload; receiving BFFs verify the Bearer assertion before invoking `ReadRuntime`.

## Who asked, and from where

`request_evidence` holds a server-made request ID, the `deviceId`, addresses (`realIp`, `forwardedFor`, `peerIp`), the user agent, client hints, languages, fetch metadata, a `fingerprint` over the browser details, and the method, path and referring page without their query strings. The global request middleware (`packages/core-runtime/src/http/request-evidence.ts`) captures it for every HTTP request; work that no request caused is marked as below. It never holds cookies, credentials, request bodies or results, and it never enters logs, traces or metrics.

Version 2 adds Accept, encoding, the HTTP version where exposed by the receiving transport, an SDK marker, a client kind and reason, and a digest over sorted header names. The Web Request adapter normalizes order and the relay changes hop headers, so this is not a wire-order fingerprint. The governed writer projects the authenticated method and verified API key ID or OAuth client and grant IDs, never the supplied key or token. Version 1 rows remain readable.

A row keeps only what it does not hold already. On `core.data_access_events` and `core.action_invocations`:

- `{"internal": true, "version": 3}`: a background job did this with no HTTP request behind it. Its system identity proves it; no caller can state one.
- `{"client": "not_recorded", "version": 3}`: nothing says who stood behind this work. Our own processes call each other like this, and most rows are such. An outside request looks the same when a module did not pass on its client, so this is **no proof that nobody outside was involved**. Look at `auth_method`, `auth_context_ref` and the rows around it. A system identity changes nothing here: the Shell also issues one for a read it does while it serves an outside caller.
- Any other row leaves out the fields that were empty and the two its columns hold: the method is `auth_method`, the API key is in `auth_context_ref` (`better-auth-api-key:<id>`). An absent field therefore means "not stated". Nothing known of a person's request is dropped.

Rows of earlier releases spell every field out. `auth.staff_security_events` and `core.audit_events` always do.

OAuth connection observations carry the same restricted data in `core.audit_events.evidence_json.requestEvidence`. MCP 2026-07-28 is stateless: it rejects legacy initialization and receives client information in each request envelope. A tool dispatch records the SDK envelope’s bounded name, version and title, the registered tool and the protocol revision. A supplied MCP session header is represented only by its digest. Neither the client description nor that digest can select a grant.

Shell records credential refusals separately in `auth.staff_security_events` as `access_refused`, even when no governed operation started. The verifier can distinguish an unknown, disabled or expired key; transport refusals use category codes, not provider error text. Ordinary anonymous views do not count. A process samples one refusal per source and reason per minute, with at most 300 buckets and 300 rows (at most 30 per address) in any rolling minute even under source rotation. Behind one proxy the address is paired with the device digest or, absent a device, browser and header fingerprints. Indistinguishable clients share a bucket. The next sample carries `suppressedCount` for that source and reason; `overflowCount` separately totals process-wide capacity drops and pending counts from evicted buckets; counts still pending at restart are lost. Failure to write a refusal cannot turn it into an admission.

Read it as evidence, not identity:

- `realIp` is the address that connected to the balancer, which overwrites anything the client sent. It can be a shared office, VPN or proxy address.
- `deviceId` is the digest of the HttpOnly `ontos-device` cookie that every Shell document gives a browser without one. It follows one browser profile across sessions, accounts and addresses for up to 400 days. Clearing cookies or a private window starts a new one.
- The client states everything else and can forge it. Scripts usually lack `fetchMetadata` and `deviceId`.

`auth.staff_security_events` holds the matching sign-in trail. The application writes `sign_in_succeeded`, `sign_in_failed` with its reason, and `sign_out_requested`. Triggers on `auth.session` and `auth.account` write the rest, so bulk revocations, cascades, operator tools and direct SQL leave it too:

- `session_created`; `session_deleted` when a live session is ended; `session_expired` when a session that had already expired is cleaned up. Expiry itself leaves no event.
- `credential_created`, `credential_changed` and `credential_removed` for a password. No password, hash or token is recorded. Replacing a password, through an invitation link or the operator tool, ends every session of that account and every impersonation it opened, in the same transaction: if a session cannot be ended, the old password stays. A sign-in checks the password it verified again in the transaction that creates its session, and is refused as invalid credentials when it was replaced meanwhile. `apps/shell-super-app/api/auth/db/credential-sessions.ts` owns this and the lock order of these tables. The same transaction disconnects every app the person connected: it revokes their OAuth grants with reason `password_changed`, ends the agent connections behind them and deletes their tokens and consents. Each revoked grant leaves an `oauth.connection.revoked` event with the same request evidence in `core.audit_events`. MCP, `userinfo` and token refresh check the grant on every call, so an access token issued earlier is refused at once. API keys stay.
- `sessions_truncated` and `credentials_truncated`, one row for the whole `TRUNCATE`.

Each trigger row says who caused it, in two independent ways:

- `initiator_user_id` and `request_evidence` are what the application stated, through the transaction-local settings `ontos.initiator_user_id` and `ontos.request_evidence` (`apps/shell-super-app/api/auth/db/write-attribution.ts`). A null initiator means unknown. It is null for an invitation link, where nobody is signed in; the address and browser are still there. Never set these values for a whole session: a pooled connection would blame the next person. Evidence that is no JSON object is dropped, and the change still goes through.
- `database_role` (the login, also under `SET ROLE`), `database_client` and `database_application` describe the database connection. The application name is stated by the client; `ontos-stage-accounts-bootstrap` marks that operator tool. A change under a login other than `ontos_runtime`, or without request evidence, points to an operator tool, a script or direct SQL.

An attempted login is stored as the keyed digest of `staff_sign_in_limits`, never as the typed address. Join the trail to data access on `auth_context_ref = 'better-auth-session:' || session_id`. The application may only insert into it; reading needs the database administrator or the [security alert worker](./SECURITY_ALERTS.md). When a sign-in or sign-out event cannot be written, the application logs the loss and adds one `audit_evidence_lost` row once the trail takes rows again.

## PostgreSQL Isolation

`DATABASE_ADMIN_URL` is used only for role, schema and migration work, plus one approved operator-only use. The legacy-completion publication observation described in [Deployment](./DEPLOYMENT.md#operator-only-legacy-completion-gate) is a deployment control-plane capability, never a business handler, public read, tenant-scope override, or reusable authorization receipt. A tenant administrator enrolls, replaces and disables Symmy routes through `integration.symmy.manage-symmy-routes` under the runtime role, in the administrator's Tenant scope. RLS confines every write to that Tenant's `symmy_integration.job_routes`, `route_retention_policies` and `route_price_read_sources` rows. The Action takes the enrollment lock of the route's Tenant, principal and source. It changes a route only at the change token the administrator read; the database replaces that token on every change of the row with one its sequence never hands out twice. In the same transaction it appends the administrator, the reason and the route's revision and token before and after the change to `symmy_integration.route_enrollment_records`, a table the runtime role can only insert into and no role can update, delete or truncate. It grants no binding and calls no owner. Each runtime process connects as one checked-in database identity (`packages/core-runtime/src/db/database-identities.ts`), and each identity has its own URL key:

| Identity                 | Role                     | URL key                              | Scope authority         |
| ------------------------ | ------------------------ | ------------------------------------ | ----------------------- |
| `shared_runtime`         | `ontos_runtime`          | `DATABASE_URL`                       | `session_setting`       |
| `shell_gateway_issuer`   | `shell_gateway_issuer`   | `SHELL_GATEWAY_ISSUER_DATABASE_URL`  | none (registers grants) |
| `party_registry_request` | `party_registry_runtime` | `PARTY_REGISTRY_DATABASE_URL`        | `gateway_grant`         |
| `party_registry_worker`  | `party_registry_worker`  | `PARTY_REGISTRY_WORKER_DATABASE_URL` | `session_setting`       |
| `assortment_worker`      | `assortment_worker`      | `ASSORTMENT_WORKER_DATABASE_URL`     | `session_setting`       |

Every runtime role is a non-superuser login without `BYPASSRLS`, memberships, owned objects or `CREATE`. No runtime URL may equal the admin URL. The bootstrap grants each role exactly its grant manifest (`scripts/postgres/database-role-manifest.mts`) and verifies its capabilities.

Owner tenant tables use enabled and forced RLS. The scope authority decides where a policy takes tenant and legal entity from.

- **`gateway_grant`** (the Party request role). Shell registers the SHA-256 digest of every gateway assertion it issues for an enrolled audience. In each scoped transaction, Core calls `trust.establish_gateway_scope($assertion)`. The routine checks that the grant exists, belongs to the role's audience and has not passed its deadline. It then writes the transaction-local seal `ontos_trust.scope`, which binds tenant and legal entity to the top-level transaction ID (`xid8`), `session_user` and a deadline, under an HMAC key that never leaves the database. Policies compare `tenant_id` with `(select trust.current_tenant_id())`, and legal-entity-owned rows additionally require `(trusted legal entity IS NULL OR row legal_entity_id IS NULL OR row legal_entity_id = trusted legal entity)`. Thus a selected seal permits only its entity and tenant-global rows, while an unselected seal remains tenant-wide. This includes Counterparty admin projections, Party Search documents and Core evidence; the role projection inherits its scoped parent. Search queries may narrow a tenant-wide seal to one entity, or select only global documents under a selected seal; they never replace or clear the original assertion-backed scope. The accessors re-verify the seal on every read and fail with 42501 on a forged, copied or expired seal. Plain `ontos.*` settings have no effect on these tables.
- **`session_setting`** (`ontos_runtime` and the Party worker). Tenant-only policies compare `tenant_id` with `current_setting('ontos.tenant_id', true)`. Legal-entity policies also compare `legal_entity_id` with `current_setting('ontos.legal_entity_id', true)`. These roles can set those values themselves, so this path isolates correct code but does not stop a compromised process.

In both paths, missing or malformed context matches no rows and permits no writes, and the context disappears at transaction end. Core installs it with parameterized calls and checks it before owner services exist. Core Search queries carry the `OperationalScope` and install the same context in their own query transaction.

See [Database Trust Boundaries](./DATABASE_TRUST_BOUNDARIES.md) for the full design and its limits.

Core global catalogs, schedulers, delivery state, and checkpoints deliberately remain Core-private instead of becoming a business-handler RLS surface because controlled global scans are required. All Core rows carrying a tenant plus a referenced legal entity, principal, auth binding, Action invocation, audit/data-access/domain event, evidence, media, outbox, or checkpoint use composite same-tenant uniqueness and foreign keys. This database invariant remains effective if application validation is bypassed.

## Public Errors

Transport adapters map declared typed failures only: missing or unusable authentication to `401`, definite permission denial to `403`, semantic Policy denial to its declared `409` or `422`, required context/authorization/evidence unavailability to retryable `503`, and caught unexpected defects to a sanitized declared `500`. No adapter constructs an ad hoc response or exposes database or SpiceDB diagnostics.
