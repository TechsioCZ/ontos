# Module Entrypoints and Tenant State

Entrypoint `tenant`/`system` scope is independent from the descriptor's required/optional/forbidden legal-entity scope. Both must be explicit. Missing, malformed, denied, or indeterminate operation context fails closed before private implementation resolution as defined by [Governed Data Access and Operation Scope](./DATA_ACCESS.md).

This document defines the Core-owned invariant for loading or dispatching OntOS Business Module entrypoints. The gate is separate from authentication, the access decision gate, and business Policy; passing module state never grants another kind of access.

## Structured entrypoints

Descriptors, roles, accesses and the role/access/authorization pairing live in `packages/core-runtime/src/modules/module-entrypoint.ts`. Core capabilities use the system constructor explicitly; a `core.*` prefix does not imply a bypass. A system entrypoint bypasses tenant module-state acquisition only and still passes every applicable authentication, permission, Policy, transaction, and evidence control.

Descriptors and private implementations are different surfaces. Private handlers, routes, Worker registrations, search/report implementations, and vertical tables remain owner-local. A gateway accepts a deferred Effect or loader thunk; it never receives an eagerly resolved private implementation.

## Authoritative matrix

The state/access matrix is `allowedAccessByState` in `packages/core-runtime/src/modules/module-state-gate.ts`; runtime adapters call it instead of keeping local state lists. `historical_read` is explicit and never a fallback from a denied normal read. Normal Shell navigation includes installed, authorized `active`, `read_only`, and `deprecated` modules. The latter two remain readable and visibly non-writable. Definite permission denial omits normal navigation; authorization uncertainty preserves an otherwise eligible item as disabled.

Missing state is a definite denial. An unavailable database read, malformed persisted state, undeclared snapshot key, absent trusted tenant context, or other indeterminate check is a sanitized typed unavailable failure. Core is transport-neutral; HTTP mapping is in [Errors](./ERRORS.md).

## Request snapshots

At a trusted Shell, SSR, route, or BFF boundary, collect every descriptor the request may use and read their tenant module keys in one batch; every later decision is pure in-memory evaluation. A business Action adds one transaction-aware recheck; an Outbox claim adds no query beyond the claim itself.

Snapshots are request-scoped, never process-global, browser-authoritative, TTL-based, or distributed caches. The next independent request observes state again. A Shell decision does not replace the independent BFF or Action check at the next trust boundary.

## Runtime ordering

Actions validate payload and trusted context, acquire/check state, and only then hash the request, create an invocation, call the access decision gate, evaluate Policies, or resolve the handler. A business Action rechecks `write` under the Core transaction after locking its invocation and tenant and before collector creation or handler resolution. A pre-invocation denial creates no evidence. A locked recheck failure rolls back and leaves the invocation open for existing retry semantics. The explicit system entrypoint for `core.modules.change-tenant-module-state` remains recoverable.

Producer state never authorizes an Outbox consumer. Ineligible or missing state leaves delivery pending with no claim or attempt.

The active immutable Application Composition revision is the runtime authority for which module and Shell contributions may be resolved. One browser document remains pinned to one revision. Tenant state may disable or revoke a module immediately, but it never selects another artifact and the runtime never hot-swaps an already loaded container.

The Shell first establishes exactly one trusted tenant and active legal entity. Every direct target independently rechecks installation/reference, selected context, lifecycle, and permission. Only a `resolved` outcome may execute a remote thunk. Module APIs need verified trusted tenant context and the server gateway; write APIs delegate to registered Actions.

Generated page route parameters are never part of the module contract, target-resolution input, trusted context, module-state gate, or permission decision. The Shell passes them to the owner component only after every gate and the remote load succeed. The owner treats every value as untrusted business input and validates it again before any domain read or Action.

Search row-level filtering happens inside the owner query; Core repeats result-level authorization before a provider response can leave the receiving BFF. Zero providers/results is successful, mixed provider success is partial `200`, and total provider failure is retryable. No provider mutation callback is part of the read gateway.

## Browser load sharing and capacity

Route parameters, Tenant, Principal, business data and permission decisions are never part of a shared load record. Shared in-flight loads create no permanent export or authorization cache; each caller validates its own export contract and owns its deadline.

The per-owner physical load limit bounds one stalled owner's capacity impact; it cannot promise progress once every global slot holds a distinct uncancellable operation. A caller-visible timeout never frees one of those slots. Recovery then requires actual settlement or a full document reload. A new document must obtain fresh authentication, context, permissions and an approved Composition before loading its own pinned target.

## Local remote render failures

A boundary reset grants no entrypoint access. Recovery reloads the document and resolves the target through fresh normal gates; it never directly resets and rerenders a previously allowed component. A context or target change must not restore old rendered business content.

Remote modules remain trusted first-party code in the same browser realm. The render boundary covers supported synchronous React render/lifecycle exceptions. It does not isolate asynchronous rejections, event-handler failures, native DOM mutation exceptions outside the renderer's boundary-aware callbacks, infinite JavaScript execution, memory exhaustion or browser/tab crashes. Shell SSR renders neutral framing/loading content without executing a foreign remote.

## Dependency requirements at actual execution

An owner's intrinsic requirements and conditional operation requirements have different runtime meanings. Intrinsic transitive requirements join the existing boundary snapshot, Action recheck and Worker claim predicate; this never activates providers or changes unrelated module states. Conditional providers do not enter this intrinsic closure or a global eager state snapshot.

An owner-authored empty intrinsic declaration can avoid unrelated catalog work, but missing runtime metadata is not evidence of an empty declaration.

In an actual required branch, the registered default factory wraps the existing owner port with `requireModuleOperation(requirementKey)`. The facade returns `void`, never a grant, credential, business fact or reusable receipt.

Keep business conditions and failure meanings with the owner. A complete zero assignment set, local address branch, original-effect receipt or accepted owner-issued proof does not become a new network call merely because metadata declares a relationship. A required provider failure cannot become fabricated absence or a default. The provider's normal receiving permissions, trusted scope, Current/completeness and material evidence checks still apply independently. Calling a registered service factory directly is not proof of execution through Core and cannot mint its operation lease.

## Static ownership checks

Ownership follows the explicit module identity and resolved implementation origin. A package name, `contracts` path, public barrel, or type-only import does not make a private handler, Worker, registration, repository, table, or business transaction public. Selecting an approved public declaration does not authorize a private function exported beside it.

These static checks provide evidence for the supported source forms; they do not prove database grants, arbitrary dynamic SQL isolation, or runtime authorization. Receiving permissions, governed execution, and database isolation remain independent requirements.

## Authorization classification and inventory

`public` is an intentional authorization result, not the route-discovery `public` or `indexable` flag. See [Granular Authorization](./AUTHORIZATION.md) for the carrier contract.

The Shell system Read host binding creates no provider-operation requirement authority or execution lease and is not a general Core Read allowlist.
