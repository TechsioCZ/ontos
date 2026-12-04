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
audience-bound assertion verification and single-use redemption; a business payload can name an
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

Core owns the top-level transaction. It installs transaction-local `ontos.tenant_id` and, when present, `ontos.legal_entity_id`, verifies both settings in the same transaction, and only then constructs the owner's private service factory. Action and read handlers receive immutable scope, operation identity, collector/evidence methods, and typed owner-local services.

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

The private permission-target resolver derives exact permission targets only from decoded business input and immutable scope; transport metadata never chooses an authorization target. Owner-specific business targets follow the [versioned owner permission contract](./ACTIONS.md#owner-business-permission-targets), while Core retains Current permission enforcement and trusted scope agreement. Grant IDs and Read transport/history projections remain distinct; changing the representation must preserve the original canonical target and query hash. Search providers also declare a private result-target resolver. Core bulk-checks every returned resource reference and releases no result if any reference is denied or indeterminate. Metadata-only reads reject hashes, while hash-only reads accept only bounded SHA-256 values and paired fingerprint metadata.

Every Shell-to-MicroVertical provider attempt acquires a fresh assertion for that provider's app audience. The provider transport receives only the resulting Authorization value and business payload; receiving BFFs verify the Bearer assertion before invoking `ReadRuntime`.

## PostgreSQL Isolation

`DATABASE_ADMIN_URL` is used only for role, schema and migration work, plus two approved operator-only uses:

- the legacy-completion publication observation described in [Deployment](./DEPLOYMENT.md#operator-only-legacy-completion-gate), a deployment control-plane capability, never a business handler, public read, tenant-scope override, or reusable authorization receipt;
- the Symmy route enrollment (`pnpm --filter @app/symmy-integration ops:route-enrollment dry-run|apply|verify --request <route.json>`), which inserts, replaces, deactivates or verifies exactly one `symmy_integration.job_routes` row at the change token the operator read, and appends who, why and the before/after revision to the append-only `symmy_integration.route_enrollment_records`. It grants no binding and calls no owner.

Each runtime process connects as one checked-in database identity (`packages/core-runtime/src/db/database-identity-manifest.ts`) with its own URL key and scope authority. Owner tenant tables use enabled and forced RLS; the scope authority decides where a policy takes tenant and legal entity from:

- **`gateway_grant`**: policies read only the sealed `trust.current_*` accessors, which Core establishes from a Shell-registered gateway assertion in each scoped transaction. A seal with a selected legal entity permits only that entity and tenant-global rows; an unselected seal remains tenant-wide. Search queries may narrow a tenant-wide seal to one entity, or select only global documents under a selected seal; they never replace or clear the original assertion-backed scope. Plain `ontos.*` settings have no effect on these tables.
- **`session_setting`**: policies compare with `current_setting('ontos.tenant_id', true)` and `ontos.legal_entity_id`. These roles can set those values themselves, so this path isolates correct code but does not stop a compromised process.

In both paths, missing or malformed context matches no rows and permits no writes, and the context disappears at transaction end. Core Search queries carry the `OperationalScope` and install the same context in their own query transaction.

Core global catalogs, schedulers, delivery state, and checkpoints deliberately remain Core-private instead of becoming a business-handler RLS surface because controlled global scans are required.
