# Action Execution

This document defines state-changing Action execution. Related contracts: [MicroVertical Architecture](./MICROVERTICALS.md), [Effect Error and HTTP Contracts](./ERRORS.md), [Governed Data Access and Operation Scope](./DATA_ACCESS.md), [Module Entrypoints](./MODULE_ENTRYPOINTS.md), [OntOS Module Manifests](./MODULE_MANIFESTS.md) and, for the Action access carriers, [Granular Authorization](./AUTHORIZATION.md).

## Core Rules

- Every state change in the system must be driven by an Action.
- A Domain Event is a past-tense business fact produced by a successfully committed Action. Domain Events describe what happened; they do not initiate hidden synchronous business state changes.

The only installation exceptions are the first operator-invoked creation of a deployment's initial Tenant context and a statically defined, operator-invoked stage bootstrap context set. Each context may include its legal entity, human Principal/Auth binding, module state, and matching authorization relationships. An Action cannot perform these transitions because their trusted tenant and Principal do not exist yet. The stage set must be fixed in source control; callers cannot supply arbitrary Tenant or context data. Every bootstrap must be stage/environment gated, idempotent and conflict detecting, must stay inside a Core-owned Effect boundary, and must never run from normal application startup or an automatic deployment. Shell may create the matching Better Auth credentials, then pass only their provider user IDs in the fixed documented order to that Core installation boundary. Core owns the context definitions and their provider-user mapping. Every later or non-fixed state change uses an Action.

Better Auth credential and session lifecycle operations—sign-in, sign-out or revocation, refresh, active tenant selection, API-key provider mechanics, and mechanical impersonation-session creation/restoration—are Shell-owned authentication mechanics, not canonical business-state mutations. They use the strict typed Auth BFF and must not update Core business tables or emit Domain Events. Core Principal Auth Bindings remain the tenant-access authority, and a selected tenant ID stored on the Auth session grants no permission. Any later canonical Core or MicroVertical state change still requires an Action; authentication mechanics do not provide a bypass.

All Core identity changes use generated restricted `core.identity.*` Actions: non-human principal creation/status, self or managed API-key binding/status, and requested/started/stopped support checkpoints. Provider key IDs may appear only in private Shell orchestration and the binding Action payload; raw keys, hashes, cookies, provider user IDs, and session tokens may not.

Provider cleanup is not an Action retry disguised as a new mutation. Shell compares the governed Core binding status with Auth's enabled metadata, reports disagreement as `cleanupPending`, and may retry only the provider mechanic when Core already holds the requested terminal state. A rotation must never return a retryable failure while leaving a newly active secret undisclosed: it first attempts to revoke the replacement, and if that rollback cannot be proven it returns the one-time secret with cleanup debt. Newly issued provider keys carry a private mechanical `binding_pending_v1` marker from the same provider insert that creates the credential. Shell clears the marker after it observes the Core binding; a repeated issuance reconciles any retained marker against Core and disables an orphan before creating another key. Each marker is scoped by the trusted tenant and issuing Principal and remains leased, including retries with the same caller idempotency key, so concurrent requests cannot reclaim a credential that is still being bound. The marker is neither an OntOS permission nor public metadata.

Support start creates an Auth-owned non-secret recovery record after the provider session is initialized and before the started checkpoint commits; support stop therefore always has durable recovery state before Better Auth deletes or expires the impersonated session. The record carries only safe correlation, OntOS principal/binding IDs, reason, tenant, and safe session reference—not a token or cookie. Stopped evidence is idempotent; post-restore evidence or recovery cleanup failure still forwards the restored cookie and a repeated stop resumes the checkpoint. The recovery context is accepted only for the exact generated Action and a decoded `stopped` payload; it still performs the Action's normal permission check. Mechanical session termination therefore remains independent of evidence availability, while a denied or unavailable checkpoint remains pending instead of fabricating authorization.

## Owner business permission targets

A module publishes versioned Business Permission Definitions through its existing public contract.
The definition identifies the permission meaning and permitted targets; it grants no Principal a
permission. The owner binds target resolution to its private Action or Read registration. Decoded
business input cannot select another definition or a broader permission variant.

The contract's `owningModuleKey` identifies its publishing runtime module and must match the genuine
registered operation. Each member definition retains its canonical `owningCapability`; a publisher
may host definitions for several business capabilities. Exact definition membership is required.
Publishing a future capability's descriptor neither activates that capability nor creates a grant.

Owner-specific validation and canonical target construction stay with that owner. Core receives exact
permission requests, verifies their trusted Tenant, Legal Entity and Storefront constraints, and
performs the normal Current permission checks for the original Principal. Multiple required targets
remain an ordered conjunction with exact response correlation. Publishing a descriptor, receiving a
positive business outcome, or succeeding on an earlier invocation never substitutes for these checks.

Finite inherited grant alternatives belong inside one resolved target. Core checks the primary
object first, followed by its owner-declared alternatives, using the existing positive-grant union.
These alternatives do not replace the ordered conjunction between independently required targets.
An incomplete response remains unavailable unless another verified alternative allows the request.

Grant identity and transport/history identity are separate. The context permission families preserve
their existing `ctx_` encoding, ordered keys and relationship payloads. Owners resolve `transportModuleKey`,
`transportObjectId` and any per-target `transportResourceType` for each Action or Read. The two
operation kinds may have different historical projections. Core uses those projections for evidence,
not to choose a grant or relax trusted scope. They must not be normalized to the grant object ID.

Owner-state verification is independent of the Principal's Current grant. `ownerStateRequired`
defaults to true. An owner may declare false only where its accepted scope has no additional
owner-held record to verify; Tax's exact trusted Tenant/Legal Entity scope is such a case. This does
not make a permission optional or disable executor, trusted context, module or resource gates.

Grant/revoke preparation uses a genuine owner-qualified target and only its primary grant object;
inherited alternatives are not additional grants. Journal reconciliation keeps the existing durable
business target and intent, with an owner construction callback validating that target before Core
compares the exact permission, Principal, Tenant, key and object ID. PriceGroup containment likewise
uses owner-validated catalog/group endpoints through the existing bounded atomic writer. Neither
path accepts a caller-supplied preparation callback or arbitrary relationships.

Assortment owns selector, purpose, audience and admission-set meaning. Its canonical permission keys
and `asp_` object identities remain stable when this implementation moves. Replace requires the old
target's End permission followed by the proposed target's Create permission; combining or reordering
these targets changes the authorization meaning. Core retains independent executor, context, module
state and atomic admission gates.

## Invocation Lifecycle

A payload must never supply or override trusted identity. A Shell-user call crossing a MicroVertical seam obtains trusted context only after the receiving BFF verifies the Shell-issued assertion for its exact topology app ID; the assertion proves authentication and context only and grants no Action permission. Authentication assertion failures occur before the Action lifecycle and must not create an Action Invocation Log or reach an Action handler.

The Action Invocation Log is inserted or resolved outside and before the business transaction. The invocation is the durable idempotency anchor; if it cannot be persisted, processing stops. Permission and every Policy are decided before the invocation becomes `running`, the business transaction opens, or the handler and collector are created. Competing requests may repeat read-only gates, but their handlers must never run concurrently. Stage notifications are observability, not independently committed state.

## Outcomes

### Definite rejection or failure

The whole business transaction rolls back and the independently persisted invocation stays open. A durable `received` state therefore does not prove that the handler never ran.

Permission and Policy denials are the deliberate pre-execution exceptions to this general rollback rule: Core records small redacted rejection evidence in a separate transaction and marks the invocation `rejected`. If either evidence transaction fails, all rejection writes roll back, the invocation remains open, and Core returns a typed persistence failure rather than claiming a durable rejection.

### Indeterminate

The database did not acknowledge whether the business transaction committed. This is not a definite rollback; neither an emitted stage nor an observed open status alone resolves the outcome. Once lookup is possible, `succeeded` proves commit; an unlocked open invocation with the same request hash permits retry.

### Successful

The `succeeded` invocation update is the durable commit marker, committed atomically with the business writes and all success evidence. It is not a post-commit write. Never roll back an already committed business transaction.

## Owner post-attempt completion

The optional owner-authored post-attempt hook lives in the Action's opaque registration. It is not a caller-supplied `runAction` callback, public operation claim or durable continuation registry. No expired transaction, handler services, collector, raw Effect Cause or context-minting capability crosses this boundary. A hook may return a `Recovered` result only after Core verifies the same original immutable invocation/hash is succeeded.

A committed result or committed domain rejection cannot be rewritten into a rollback or failed invocation. A declared settlement failure after commit can report pending owner work without changing committed storage. Abort/release requires the existing validated terminal business rejection and original owner receipt/proof; uncertainty or `NOT_FOUND` does not authorize cleanup. Early `AlreadyCommitted` recovery follows the original trusted scope, input hash and invocation checks and preserves its governed recovery authorization; it does not acquire a new executor grant, consume a fresh mutation permit or replay the mutation merely to create a context. Fresh permission success precedes revision admission and genuine preflight permit consumption.

The hook does not make external effects exactly-once or crash-safe. Owners retain idempotent original-effect reconciliation and durable pending work. Reads remain reads; owner writes must not move into a recovery Read or the in-transaction decoded-success hook to obtain an execution context.

## Evidence

- Record a Data Access Event whenever Action processing reads business data whose result contributes to a successful response or write, including reads, lists, searches, exports, downloads, invariant checks, and repository lookups.
- The descriptor's Data Access evidence policy, not handler input, selects the capture mode. `stored_artifact` stays unsupported until Core can enforce its media, retention, classification, and encryption contract.

## Outbox Messages

Cross-MicroVertical consumers use only the message producer's published schema-only contract and the post-commit lifecycle defined by [Outbox Worker Architecture](./OUTBOX_WORKERS.md). Worker execution never joins or extends the originating Action transaction.

When a successful business transition requires an external authorization projection that cannot
participate in the database transaction, the Action commits only a durable pending intent and an
exact self-outbox request. It returns a pending or reconciliation-required result and emits no
terminal business fact. The owner Worker then follows the restricted external-projection completion
protocol in [Outbox Worker Architecture](./OUTBOX_WORKERS.md). An external success before the
Action's database commit is forbidden because rollback would erase the only recovery anchor.
