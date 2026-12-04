# MicroVertical Architecture

Each MicroVertical is a complete, independently deployable business module. It owns its domain model, database schema and migrations, repositories, Effect services, Backend for Frontend (BFF) contract and implementation, generated BFF client, and feature UI.

The UltraModern topology `appId` identifies that deployment. Its OntOS `moduleId` identifies the business capability and owns Actions, resources, events, Outbox contracts, Policies, and tenant module state. Follow [OntOS Module Manifests](./MODULE_MANIFESTS.md) and [Commerce Application Boundaries](./COMMERCE_APPLICATIONS.md); never infer one identity from the other.

## Seam Model

| Seam       | Location                                     | Meaning                                                                                 |
| ---------- | -------------------------------------------- | --------------------------------------------------------------------------------------- |
| Vertical   | Between MicroVerticals                       | A strict physical deployment seam that must always be preserved.                        |
| Horizontal | Between frontend and backend in one vertical | A virtual seam represented by the generated, Effect-based BFF client—not a domain seam. |

## Vertical Seams: Strict and Independently Deployable

- Every MicroVertical must be deployable to its own server or process independently of every other MicroVertical.
- Moving a MicroVertical from a shared host to a separate host must require deployment configuration or adapter selection only. It must not require changes to consuming business logic.
- Shared packages may contain stable contracts and genuinely cross-cutting infrastructure. They must not become a back door for sharing MicroVertical business logic or persistence models.
- The approved operator-only legacy-completion publication gateway exchanges typed native identity and immutable message evidence with a published owner verifier. This deployment-only observation does not authorize a business operation; see [Deployment](./DEPLOYMENT.md#operator-only-legacy-completion-gate).
- Executable Policies owned by a MicroVertical are private, owner-local business behavior. Another MicroVertical must not import, register, or execute them. The only cross-module Policy reference exception is the narrow global Policy contract implemented and owned by Shell/Core; an Action may reference a global Policy without gaining access to Core repositories or another module's services.
- Synchronous communication may cross the seam only through the provider's published, contract-derived Effect client; module entrypoints follow [Module Entrypoints and Tenant State](./MODULE_ENTRYPOINTS.md).
- Application Composition, not topology or tenant state, is the runtime authority for the approved module graph and exact artifact revisions. First-party remote UI executes only in the browser; independently deployed MicroVertical code never executes inside the Shell/Core Node.js process.
- Asynchronous communication may cross the seam only through Outbox Messages and their published schemas, using the lifecycle in [Outbox Worker Architecture](./OUTBOX_WORKERS.md).
- Every synchronous request must propagate tenant, principal or service identity, and correlation context. The receiving MicroVertical authenticates and authorizes the request independently; co-location never implies trust.
- Contract adapters, including a BFF's local and network adapters, must have equivalent observable behavior: the same schemas, typed errors, and authentication and authorization behavior.

A deployment seam never grants database or executor access; see [Governed Data Access and Operation Scope](./DATA_ACCESS.md).

The horizontal seam and the frontend's use of the generated BFF client follow [Frontend Architecture Rules](../frontend/FRONTEND.md).

## Staff Authentication Boundary

Staff authentication is a cross-cutting Shell/Core capability, never a MicroVertical. The Shell owns staff credentials, Better Auth sessions and cookies, the strict Effect authentication BFF, and the private `auth` schema. Core owns only non-secret principal auth bindings and active principal/tenant resolution. Do not create an Auth vertical, remote, package, delivery unit, or Module Federation boundary.

Commerce Portal Accounts are the deliberate separate-realm exception, not an Auth MicroVertical: Commerce owns their distinct BetterAuth configuration/schema, cookies, sessions, account lifecycle, and owner-local Principal/Party linkage. They never enter the Shell staff realm. Storefront Clients are separately bound service Principals and never identify portal users. Follow [Commerce Application Boundaries](./COMMERCE_APPLICATIONS.md).

Tenant selection, API-key and support-impersonation identity follow [ADR-0014](../../../docs/adr/0014-authenticated-principal-session.md), [Action Execution](./ACTIONS.md) and [Governed Data Access](./DATA_ACCESS.md).

Authenticated Shell composition also requires exactly one active, tenant-owned, currently authorized legal entity persisted on that session. A valid saved selection is preserved. Within the same trusted Tenant, an absent or stale, inactive, or newly denied saved selection may resolve to the sole current active, authorized Legal Entity; the invalid selection is never reused. Zero authorized entities blocks access; multiple entities require an explicit selection. Incomplete, contradictory, or unavailable Legal Entity or permission evidence fails closed rather than triggering automatic selection. Tenant changes clear the saved Legal Entity and require revalidation in the newly selected Tenant; selection never falls back across Tenants. Browser switch payloads contain only the requested ID. Automatic selection establishes context, not consent to a business operation or permission to execute it. A gateway request explicitly expecting Legal Entity A is rejected when the resolved context is B. The Shell assertion includes the revalidated Legal Entity ID, while every receiver independently rechecks its required Legal Entity, module, resource, and Action access.

### Shell-user Action identity

For a Shell-authenticated user calling an Action owned by an independently deployed MicroVertical, the Shell resolves the current Better Auth session and issues one short-lived, audience-scoped EdDSA assertion. The Shell alone owns the private signing key; receivers hold only the public JWKS and verify every request independently.

The assertion is authentication context, not authorization. It contains only the safe `TrustedPrincipalContext` fields and never contains credentials, cookies, session tokens, display data, Action keys, permissions, Policy decisions, or business payload. After verification, Core's Action runtime still performs the Action-specific SpiceDB permission check and executable Policy evaluation. Co-location with the Shell never bypasses this boundary.

An enrolled server relay uses the existing Shell issuer to carry the original verified actor to another owner. The server API key authenticates the source workload and its approved build and Composition revision; its Principal supplies no business permission for the original user. The source assertion, current authentication binding, exact issuer-owned route, membership and expiry remain checked. Target expiry cannot exceed source expiry, and expired source authentication cannot renew itself. Each receiver independently checks the original actor's operation and resource permissions.

The CCC-to-PriceGroup compatibility route has one explicit scope projection: Shell first requires and validates the original CCC Legal Entity, then omits only that field from a separate target Principal because PriceGroup's compatibility Read is tenant-scoped. The caller cannot select projection behavior; neighboring relay routes retain their existing scope.

Relay assertions are audience-bound. The operation key restricts issuance and the exchange fingerprint, but is not a signed restriction on the first receiving endpoint. Another operation in that audience can accept the first redemption only under the original actor's own permissions and normal scope and policy checks. Durable single-use receiving prevents a subsequent redemption; it does not choose the first endpoint.

Registered workload (version 4), Privacy dispatch (version 5) and organization governance Read (version 6) assertions follow [Authorization](./AUTHORIZATION.md#workload-only-and-dual-carriers).

Prepare an existing MicroVertical once with `mise exec -- pnpm scaffold:microvertical-action-boundary -- --vertical <vertical>` before its BFF accepts Shell-user Action calls. Adding an Action must never require a new Shell endpoint or a hand-maintained audience registry.
