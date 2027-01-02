# Action Execution

This document defines state-changing Action execution. MicroVertical deployment and communication are defined in [MicroVertical Architecture](./MICROVERTICALS.md); public failure contracts are defined in [Effect Error and HTTP Contracts](./ERRORS.md).

Operation scope, owner-local scoped services, database settings, and governed read evidence are defined in [Governed Data Access and Operation Scope](./DATA_ACCESS.md). Every Action explicitly declares legal-entity scope independently of entrypoint tenant/system scope. Business handlers never receive or import a database executor.

## Core Rules

- Every state change in the system must be driven by an Action.
- An Action is a typed command or intent with a declared payload, success value, expected error channel, and required dependencies. Its private handler is an Effect program.
- Every Action descriptor declares an explicit readonly array of immutable Policy object references. A global Shell/Core Policy may be referenced by any Action; an executable MicroVertical Policy may be referenced only by an Action with the same owning module key. Raw Policy keys, registries, and cross-owner Policy imports are forbidden.
- A Domain Event is a past-tense business fact produced by a successfully committed Action. Domain Events describe what happened; they do not initiate hidden synchronous business state changes.
- Generate Actions, Permissions, Policies, and Outbox Messages with their respective Codesmith generators.
- Every Action is a `protected` entrypoint that carries its own `accessDeclaration`, or `accessWorkload` when only a trusted machine workload may run it. A protected Action without a carrier is a definition-time error, and a missing or indeterminate decision denies; there is no unconfigured allow path.
- Every Action descriptor owns a structured `action`/`write` entrypoint. Business Actions are tenant-scoped; Core recovery capabilities are explicitly system-scoped as defined by [Module Entrypoints and Tenant State](./MODULE_ENTRYPOINTS.md).
- A MicroVertical Action's `owningModuleKey`, key prefix, event producer, and access-policy identity use the manifest's dotted OntOS `moduleId`, never the topology deployment `appId`. The real Action value is published in the owner-authored manifest and bound to its private handler only in the owner-local runtime registration. See [OntOS Module Manifests](./MODULE_MANIFESTS.md).

The only installation exceptions are the first operator-invoked creation of a deployment's initial Tenant context and a statically defined, operator-invoked stage bootstrap context set. Each context may include its legal entity, human Principal/Auth binding, module state, and matching authorization relationships. An Action cannot perform these transitions because their trusted tenant and Principal do not exist yet. The stage set must be fixed in source control; callers cannot supply arbitrary Tenant or context data. Every bootstrap must be stage/environment gated, idempotent and conflict detecting, must stay inside a Core-owned Effect boundary, and must never run from normal application startup or an automatic deployment. Shell may create the matching Better Auth credentials, then pass only their provider user IDs in the fixed documented order to that Core installation boundary. Core owns the context definitions and their provider-user mapping. Every later or non-fixed state change uses an Action.

Better Auth credential and session lifecycle operations—sign-in, sign-out or revocation, refresh, active tenant selection, API-key provider mechanics, and mechanical impersonation-session creation/restoration—are Shell-owned authentication mechanics, not canonical business-state mutations. They use the strict typed Auth BFF and must not update Core business tables or emit Domain Events. Core Principal Auth Bindings remain the tenant-access authority, and a selected tenant ID stored on the Auth session grants no permission. Any later canonical Core or MicroVertical state change still requires an Action; authentication mechanics do not provide a bypass.

All Core identity changes use generated restricted `core.identity.*` Actions: non-human principal creation/status, self or managed API-key binding/status, and requested/started/stopped support checkpoints. Provider key IDs may appear only in private Shell orchestration and the binding Action payload; raw keys, hashes, cookies, provider user IDs, and session tokens may not. Identity handlers record invariant reads as Data Access Events. Support checkpoint handlers additionally attach the safe reason, original/effective principal IDs, checkpoint, and optional safe session reference to the sensitive `action.executed` evidence; the audit row supplies tenant, timestamp, and Action identity.

Action execution is gated by the Action's own access declaration. Core asks the access decision gate for the Action's decoded carrier in the trusted scope; the gate resolves the actor, the scope, the capability policy, the record target and the amount, and answers `ALLOWED`, `NEEDS_APPROVAL`, `DENIED` or `UNAVAILABLE`. A `selectors`-bearing Action must declare `accessTarget`; a missing target is `deny.target_required`. An Action whose governed amount is a server-derived total declares `accessAmount`; its `amountInput` must then name a `derived.*` path (O18), while a scalar `amountInput` is read from the payload directly. An Action may declare `accessOwnerFacts` to hand owner-local facts to the owner overlay (O70). An Action that only trusted machine workloads may run declares `accessWorkload` instead of `accessDeclaration`; a human or agent reaching it is refused, and the workload path never grants a human. An Action that only reduces authority declares `accessReducesAuthority` and runs without a grant decision, but still requires an authenticated principal in a resolved scope (O35, O71b). Core identity Actions gate through their own `core.identity.*` declarations; support start declares `core.identity.support.impersonate`, and a decoded support `stopped` checkpoint runs as an authority-reducing Action. See [Granular Authorization](./AUTHORIZATION.md).

Provider cleanup is not an Action retry disguised as a new mutation. Shell compares the governed Core binding status with Auth's enabled metadata, reports disagreement as `cleanupPending`, and may retry only the provider mechanic when Core already holds the requested terminal state. A rotation is one Core Action that installs the replacement binding and revokes the old one in the same transaction (`replaces` on the bind Actions), so the old secret stops authenticating together with the new one existing, and only the old provider key can be left as cleanup debt. If that Action fails, the replacement provider key is disabled and the old binding stays untouched. Newly issued provider keys carry a private mechanical `binding_pending_v1` marker from the same provider insert that creates the credential. Shell clears the marker after it observes the Core binding; a repeated issuance reconciles any retained marker against Core and disables an orphan before creating another key. Each marker is scoped by the trusted tenant and issuing Principal and remains leased for five minutes, including retries with the same caller idempotency key, so concurrent requests cannot reclaim a credential that is still being bound. The marker is neither an OntOS permission nor public metadata. Stale-marker lookup is tenant/issuer/staleness-filtered and indexed in Auth, processes at most one bounded batch per request, and requires a retry before issuance when more cleanup remains.

Support start creates an Auth-owned non-secret recovery record after the provider session is initialized and before the started checkpoint commits; support stop therefore always has durable recovery state before Better Auth deletes or expires the impersonated session. The record carries only safe correlation, OntOS principal/binding IDs, reason, tenant, and safe session reference—not a token or cookie. Stopped evidence is idempotent; post-restore evidence or recovery cleanup failure still forwards the restored cookie and a repeated stop resumes the checkpoint. The recovery context is accepted only for the exact generated Action and a decoded `stopped` payload; it still performs the Action's normal SpiceDB permission check. Mechanical session termination therefore remains independent of evidence availability, while a denied or unavailable checkpoint remains pending instead of fabricating authorization.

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

Process every Action request in this order:

1. Decode the request and validate its structural input schema. A decoding or structural validation failure does not create an Action Invocation Log and does not enter the Action lifecycle. The Action handler remains responsible for domain invariants and may return a typed domain rejection.
2. Resolve and validate trusted tenant, legal-entity, principal, authentication, and correlation context separately from the Action payload. A payload must never supply or override trusted identity. A Shell-user call crossing a MicroVertical seam obtains this context only after the receiving BFF verifies the Shell-issued EdDSA assertion for its exact topology app ID. The assertion proves authentication and context only; it grants no Action permission and carries no Policy decision or business payload.
3. Acquire one request snapshot and gate the owning structured entrypoint before request hashing, invocation creation, the access decision, Policy, or private handler resolution. Definite denial creates no invocation/evidence; an unavailable check fails closed.
4. Insert or resolve the Action Invocation Log outside and before the business transaction. The invocation is the durable idempotency anchor. If it cannot be persisted, stop processing with a typed infrastructure failure.
5. Reject request-hash conflicts. A matching `succeeded` invocation proves commit. Never rerun its handler. For a lost HTTP response, apply the [saved reply rules](#saved-replies) before returning a result.
6. Enter the authentication boundary and check the Action with the Core access decision gate (`decide`), passing the Action's decoded carrier, its declared `legalEntityScope`, the trusted scope, a Core-minted `now`, and the `accessTarget`, `accessAmount` and `parentRead` facts the descriptor declares. `ALLOWED` proceeds; `NEEDS_APPROVAL` and `DENIED` are definite refusals; `UNAVAILABLE` is a retryable check failure.
7. If permission allows, evaluate every referenced Policy sequentially and fail-fast in descriptor order. Policy input contains only the decoded payload, trusted principal context, sanitized transport/target metadata, and Action identity.
8. If permission or a Policy denies, atomically finalize the still-`received` invocation as `rejected` outside the business transaction and return the corresponding typed denial. A permission-check or Policy-evaluation failure returns a sanitized typed error and leaves the invocation open for retry. So does a denial whose only reason is `deny.workload_unbound`: it is audited and returned as a denial, but a workload binding that is not in effect says nothing about the request, and a same-key retry is decided again.
9. Only after permission and all Policies allow, emit the observability stage `invocation_running`. This notification does not persist a status or prove a separate commit.
10. Open the Core-owned transaction, acquire the Composition authority fence, lock and recheck the invocation, install and verify the transaction-local operational database scope, then authoritatively recheck tenant `write` access. Evaluate the owner authorization overlay at the trusted transaction operation time. Only after these transaction-local gates allow, update the invocation to `running` through the same scoped transaction. Core may then construct owner-local services, create the collector, resolve the private handler, and execute it. Competing requests may repeat read-only gates, but their handlers must never run concurrently.

The first Shell/Core runtime receives an already trusted principal context. Permission and Policy evaluation are both enforced before the invocation becomes `running`, the business transaction opens, or the handler and collector are created. Core asks the access decision gate once: `ALLOWED` runs, `NEEDS_APPROVAL` and `DENIED` durably reject the invocation before Policy, service, or handler resolution, and `UNAVAILABLE` returns a sanitized retryable check error while leaving the invocation open in `received`. A missing or invalid carrier, and any indeterminate caveat, denies.

## Outcomes

Handle each possible outcome as follows:

### Definite rejection or failure

The Action handler returns a typed domain rejection, a collector invariant fails, required persistence fails, an unexpected handler defect is sanitized, or the transaction definitely rolls back.

- **Business transaction:** Roll back the entire transaction.
- **Required persistence:** Persist no business write, result Audit Event, Data Access Event, Domain Event, Outbox Message, terminal failure evidence, or `completed_at` value from the rolled-back attempt.
- **Invocation state:** Leave the independently persisted invocation open. The transaction-local `running` update rolls back with the business transaction; for a newly created invocation the committed state remains `received`. A durable `received` state therefore does not prove that the handler never ran. Open-invocation finalization, permanent failure evidence, retention, and support workflow are deferred. Core logs every request that does not succeed as `An Action request did not succeed`, with the invocation identifier once there is one and the failure tags and codes only; the HTTP seam annotates those logs with the Action key, correlation and trace identifiers. That log is operational and proves nothing about a commit.
- **Response:** Return a declared typed Effect error and expose no read or handler result to the caller.

Permission and Policy denials are the deliberate pre-execution exceptions to this general rollback rule. Because no business transaction or handler has started, Core opens a separate transaction and locks and rechecks the invocation. A permission denial writes one terminal `action.rejected` Audit Event with `outcome = denied`, `outcome_stage = authz`, and `outcome_code = spicedb_permission_denied`. A Policy denial writes a denied `action.policy_checked` Audit Event plus terminal `action.rejected` Audit Event at the `policy` stage. Both paths mark the invocation `rejected` with `completed_at`, serialize concurrent attempts, and retain only small redacted identity metadata. If either evidence transaction fails, all rejection writes roll back, the invocation remains open, and Core returns a typed persistence failure rather than claiming a durable rejection.

A transaction-local owner authorization denial occurs before the `running` update and handler execution and follows the transaction failure path. It is distinct from the separately persisted permission/Policy rejection above.

### Indeterminate

The database did not acknowledge whether the business transaction committed. This is not a definite rollback; neither an emitted stage nor an observed open status alone resolves the outcome.

- **Business transaction:** Do not assume that it committed or rolled back.
- **Required persistence:** Return a typed indeterminate outcome while the database is unavailable. Once lookup is possible, `succeeded` proves commit; an unlocked open invocation with the same request hash permits retry.

### Successful

- **Business transaction:** Atomically commit one allowed `action.policy_checked` Audit Event per evaluated Policy, the handler's business writes, successful result Audit Event, successful Data Access Events, Domain Events, Domain Event-linked Outbox Messages, and the invocation `succeeded` update with `completed_at`. An Action with `policies: []` retains the previous success evidence shape.
- **Required persistence:** The `succeeded` invocation update is the durable commit marker. It is not a post-commit write.

### Saved replies

The [Action runtime](../../packages/core-runtime/src/actions/runtime.ts) can save an encodable reply with the commit of a keyed invocation. For seven days after commit an HTTP endpoint that accepts replay can return that reply to the original Principal for the same Tenant, Action, idempotency key and request hash. Core rechecks current admission and replay access, including applicable owner permissions. A withheld, missing or expired reply cannot be reconstructed from `ActionAlreadyCommitted` alone. That signal confirms commit and carries no business result.

A saved reply describes the original outcome. Check current state or an external effect through the owner's governed Read when needed. Retrying an Action can still execute it if the first request never committed. Preserve the original key and intent when retrying the same invocation.

### Reconciliation

This increment resolves uncertain commits through an explicit server-side commit-resolution operation. It accepts the invocation identifier and trusted principal context, waits for any transaction lock to clear, and reports `succeeded` as already committed or an unlocked `received`, `running`, or `indeterminate` invocation as open. Database unavailability remains `ActionCommitIndeterminate`. General scanning, alerting, permanent failure finalization, and retention of open invocations remain deferred. Never roll back an already committed business transaction.

A caller that never learned the invocation identifier asks through `ActionCommitLookup` with the same
payload and `Idempotency-Key`. Core finds the invocation by its idempotency identity (Tenant,
Action, Principal, key), takes the same row lock, and answers only when the canonical request hash of
the stated payload equals the recorded one; the hash covers the company. Anything else is not found.
A change parked for approval answers `ActionCommitIndeterminate`: it may still commit.
The owner pins the Action; there is no generic lookup route. The lookup runs nothing and decides no
Permission itself: the owner publishes it as a governed Read, whose own declaration, module state check
and evidence apply.

## Owner post-attempt completion

`defineAction` may retain an optional owner-authored post-attempt hook in its existing opaque registration, after the handler, service factory and optional in-transaction decoded-success hook. It is the fifth overall argument. It is not a caller-supplied `runAction` callback, public operation claim or durable continuation registry. The hook's requirements are retained together with the handler/service requirements.

Core invokes this hook after the transaction outcome is known, under its genuine attempt scope and admitted Composition revision. The readonly input contains the decoded payload, original invocation identity, trusted scope and a closed outcome: `Committed`, `CommittedRejection`, `AlreadyCommitted`, `DefinitelyUncommitted`, `Indeterminate` or `Interrupted`. A decoded domain rejection is supplied only when known. No expired transaction, handler services, collector, raw Effect Cause or context-minting capability crosses this boundary. A hook can return `Settled`, or a schema-validated `Recovered` result for an actual already-committed or indeterminate attempt only after Core verifies the same original immutable invocation/hash is succeeded.

A committed result or committed domain rejection cannot be rewritten into a rollback or failed invocation. A declared settlement failure after commit can report pending owner work without changing committed storage. Abort/release requires the existing validated terminal business rejection and original owner receipt/proof; uncertainty or `NOT_FOUND` does not authorize cleanup. Early `AlreadyCommitted` recovery follows the original trusted scope, input hash and invocation checks and preserves its governed recovery authorization; it does not acquire a new executor grant, consume a fresh mutation permit or replay the mutation merely to create a context. Fresh permission success precedes revision admission and genuine preflight permit consumption.

The hook does not make external effects exactly-once or crash-safe. Owners retain idempotent original-effect reconciliation and durable pending work. Reads remain reads; owner writes must not move into a recovery Read or the in-transaction decoded-success hook to obtain an execution context.

## Events and Transactions

- Persist a successful result Audit Event for every committed Action. Generate any additional successful audit checkpoints required by the Action's evidence profile.
- Define every expected domain failure, each permitted Domain Event type and payload schema, and the Data Access evidence policy as part of the Action descriptor. The policy—not handler input—selects `metadata_only`, `hash_only`, or `redacted_payload`; this runtime does not accept `stored_artifact` until Core can enforce its media, retention, classification, and encryption contract. An Action may instantiate zero or more declared Domain Events, and every instantiated Domain Event must be persisted. Core rejects undeclared error values, undeclared event types, invalid event payloads, and any event whose producer differs from the descriptor's owning module.
- Any handler-recorded custom Audit evidence requires its own descriptor schema. Core rejects undeclared fields, invalid JSON, repeated capture, runtime-owned field replacement, and evidence larger than 4 KiB before persistence. The support checkpoint Action declares the only current custom evidence vocabulary.
- Build idempotency request hashes from canonical decoded business payload, Action/schema identity, trusted tenant/principal scope, and target ResourceRef metadata only. Correlation, tracing, authentication transport, and idempotency metadata are not part of the business request hash.
- Record a Data Access Event whenever Action processing reads business data whose result contributes to a successful response or write, including reads, lists, searches, exports, downloads, invariant checks, and repository lookups.
- For a successful Action, persist the business updates, successful Audit Events, instantiated Domain Events, Data Access Events, Domain Event-linked Outbox Messages, and invocation success marker atomically in one business transaction.
- If any business update, Audit Event, Domain Event, Data Access Event, or Outbox Message cannot be persisted, roll back the entire business transaction and treat the Action as failed.
- Do not persist Audit Events or Data Access Events collected by a rejected or failed handler attempt. The only pre-execution exceptions are the small, Core-owned permission and Policy denial evidence described above.
- The Action Invocation Log is inserted independently before the business transaction; its `running` transition and successful status update use the business transaction. Stage notifications are observability, not independently committed state.
- One Tenant's Domain Events commit in the order of their `tenant_sequence_no`, so a reader that has seen a number never finds a lower one later. The database enforces this for every writer, a container of the previous release included: the trigger `core_domain_events_order` runs before each insert into `core.domain_events` and
  1. locks the Tenant row `FOR KEY SHARE`, the lock the event's foreign key takes anyway;
  2. takes the Tenant's event order lock, the transaction advisory lock `core.domain-event-order:<tenantId>`, held to COMMIT;
  3. draws the sequence number under that lock. A number supplied by the writer or by the column default is discarded, so the sequence has gaps.
- Lock the Tenant row before the event order lock, never after it. Once a transaction has written an event, it must not wait for a lock that another event writer can hold while that writer waits for the order lock. An Action writes its events in the success flush, after its handler; a Worker publishes its completion last.
- Writing an event does not lock the Tenant row `FOR UPDATE`, so it never stalls an insert that references the Tenant. Owner writes stay one at a time per Tenant: the write lock (`FOR NO KEY UPDATE` on the Tenant row, taken before the handler and held to COMMIT) and the `FOR UPDATE` of a module state change are separate from the event order.

## Outbox Messages

An Action handler may instantiate zero or more Domain Events. Adding a Domain Event returns an execution-local opaque reference. An Outbox Message may be added only with a Domain Event reference registered by that same execution. The Action runtime persists each message with a database foreign key to its Domain Event in the same business transaction. Orphan references and references from another execution are rejected before persistence.

Cross-MicroVertical consumers use only the message producer's published schema-only contract and the post-commit lifecycle defined by [Outbox Worker Architecture](./OUTBOX_WORKERS.md). Worker execution never joins or extends the originating Action transaction.

When a successful business transition requires an external authorization projection that cannot
participate in the database transaction, the Action commits only a durable pending intent and an
exact self-outbox request. It returns a pending or reconciliation-required result and emits no
terminal business fact. The owner Worker then follows the restricted external-projection completion
protocol in [Outbox Worker Architecture](./OUTBOX_WORKERS.md). An external success before the
Action's database commit is forbidden because rollback would erase the only recovery anchor.

## Public Action Failures

Authentication, permission, policy, and domain rejections remain typed Effect errors throughout the Action lifecycle. At the Backend for Frontend (BFF) endpoint, map them exhaustively to the declared public error schemas and status codes in [Effect Error and HTTP Contracts](./ERRORS.md). Do not let an Action error escape as an exception, an untyped rejected Promise, or an ad hoc HTTP response.

Authentication assertion failures occur before the Action lifecycle and must not create an Action Invocation Log or reach an Action handler. An endpoint maps missing, malformed, tampered, expired, or otherwise unusable assertions to its declared `401` Problem Details response with a `WWW-Authenticate: Bearer` challenge. Public-JWKS or verification configuration unavailability maps to a declared retryable `503`. These endpoint-specific mappings do not replace the separate Core permission and Policy mappings and do not justify a generic Action HTTP endpoint.

## Action access

Every Action descriptor declares `authorization.kind = protected` and carries its own access metadata. A normal business Action declares `accessDeclaration`; an Action that only a trusted machine workload may run declares `accessWorkload`; the two may stand together on an Action that both humans and a workload run, where the workload path never grants a human and the declaration path never admits a workload. An Action never grants from code: its declaration becomes a catalog entry and is usable only through a compiled grant in an assigned Role. [ADR-0030](../../../docs/adr/0030-granular-authorization.md#accepted-amendment-full-access-follows-future-permissions) defines automatic release-follow for unchanged Full access and manual Adoption for other Roles.

An Action that only reduces authority declares `accessReducesAuthority` and runs without a grant decision, but still requires an authenticated principal in a resolved scope and records the act (O35, O71b). An Action with record selectors declares `accessTarget`; an Action whose governed amount is a server-derived total declares `accessAmount`; an Action whose owner applies owner-local limits declares `accessOwnerFacts`. An Action may declare `accessFieldGroups` with `field_write` groups for the sensitive payload fields it writes (O58); field access needs the Action's own declaration. See [Granular Authorization](./AUTHORIZATION.md) for the carrier contract and the risk floors.

### A second capability of the same request

An Action declares one capability. A handler that must not act unless the caller also holds another asks the same gate with `context.decideOwnAccess({ carrier, legalEntityScope, target })`, normally naming the descriptor of the Action or Read that owns the second capability. The `ActionRuntime` supplies the function when it is composed with an access decision gate, and binds it to the request's principal, scope, operation time and business transaction, so a handler can ask neither for another principal nor about another scope. The answer is an `AccessDecision`: only `ALLOWED` allows, and `UNAVAILABLE` is a retryable failure. The function is optional in the context type; an owner that needs it fails closed without it. It grants nothing and does not replace the Action's own declaration. Ask before the first write.

Every Action handler receives it. Core Media has the two callers:

- `modules/core-media-link-disclosure.ts`: a document `LINK` also needs the download permission on the asset;
- `modules/core-media-disposal-admission.ts`: a [disposal request](./CORE_MEDIA.md#content-disposal) also needs the permission to record its outcome.
