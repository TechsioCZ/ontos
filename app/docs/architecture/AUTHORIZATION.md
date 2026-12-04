# Granular Authorization

Implementation rules for the granular authorization model accepted in [ADR-0030](../../../docs/adr/0030-granular-authorization.md). Domain vocabulary is in the [OntOS context](../../../docs/contexts/ontos/CONTEXT.md#granular-authorization).

## The one gate

Every protected entrypoint calls the Core enforcement seam (`packages/core-runtime/src/access/enforcement/`). `AccessDecisionService` in `access/enforcement/contract.ts` is the only authorization surface; its refusal codes, inputs and outcomes are defined there and mapped to HTTP as in [Effect Error and HTTP Contracts](./ERRORS.md).

The gate fails closed. A missing or invalid caveat context, and a caveat that leaves the permissionship indeterminate, is `DENIED` and logged as a defect, because retrying cannot repair it.

## The declaration

`packages/core-runtime/src/authorization/access-declaration.ts` owns the exact schema, validation and the dangerous-verb, terminal-verb and sensitive-field-class constants. Do not restate its rules in module code. Carrier binding rules (`accessTarget`, `accessAmount`, `accessOwnerFacts`, `accessReducesAuthority`) are enforced in `actions/definition.ts`.

Choices validation cannot make for you:

- **Key.** The key is the permission's identity; changing it is a rename. `renamedFrom` keeps identity and access across a rename; `splitFrom` registers a split whose halves nobody inherits automatically.
- **Modes.** `approve` is optional, and without it only a granted person runs the Action directly. An identity-bound Action, which the original actor must personally run, uses `['run', 'propose']` and never `approve`; an Action that is itself an approval decision declares `['run']` or `['run', 'propose']` with the risk of its own effect.
- **Ephemeral.** `true` only for a short-lived proof whose validity is seconds to minutes and that cannot wait for a person, such as a 30-second commitment confirmation.
- **Field class.** Take the class from the module's own meaning.

### Choose the risk tier

- `critical`: money movement, irreversible or legal effect, destructive operations, and authority or admin changes.
- `sensitive`: personal data, financial visibility, exports, bulk changes and external communication.
- `routine`: everything else.

A routine key containing a terminal verb is surfaced for review as `routine_terminal_verb`. The tier should be at least `sensitive`, and `critical` when the change has a legal or money effect or cannot be undone.

When in doubt, choose the higher tier. Risk only decides warnings, Adoption and agent limits, never a grant.

## Field groups

Field access rides the parent read of the declaration it belongs to (D14, O74). On a scope-wide entrypoint (`selectors: []`) the parent read is the containing declaration's own capability, decided scope-wide in the same engine snapshot as the group. This is how a staff module governs, for example, purchase costs separately from selling prices without inventing a record scope.

## Workload-only and dual carriers

A workload is admitted by registered identity, never by its principal kind (O73). The principal kind alone grants nothing, so a tenant-created managed API key runs only the workloads its principal is bound for.

Before ending a system workload enrollment (END), drain or cancel the module's outstanding jobs: an effect pinned to the archived principal never runs again and is reconciled with the module's own tooling, never replayed as a later principal; after a later ENROLL, re-verify the module's routes.

### Registered workload gateway authority

A version 4 gateway assertion names an independently enrolled system Principal for one exact owner operation. The issuer rule and source operation contract must agree on the receiving entrypoint and schema version. Its signed declaration, entrypoint, version, workload key and Legal Entity scope must match the actual receiving Action or read, including batched gate decisions. Neither a generic module credential nor another capability sharing the same permission key can substitute for that operation.

A nested registered assertion may use an owner-declared conditional operation requirement instead of a module-wide intrinsic dependency. An invalid conditional key cannot fall back to an intrinsic declaration. Conditional branches do not add activation dependencies or waive composition cycle checks; their owner still evaluates the branch's condition and evidence in its real handler. These conditional checks supplement the finite issuer rule and all existing authority checks; an absent key retains the intrinsic contract path, while a supplied invalid key always fails closed.

Fresh effects require all of: an active Tenant; the active original integration Principal and its current source admission workload; that original Principal's exact destination owner workload; and exactly one eligible receiving system Principal with the exact destination workload. A missing, ambiguous, revoked, changed or unreadable enrollment fails closed. Rotating the original ingress API key does not cancel an already admitted operation: its succeeded admission and current registered authorities govern execution, rather than continued possession or validity of the old credential.

Two owners derive route-scoped company authority from a fresh protected route-context Read: Symmy (its typed ingress) and Payment (the provider notification capture and the reconciliation recovery request A10). Payment takes family, environment and account reference only from the route answer, never from the provider payload. Only the redeemed, sealed route metadata permits the corresponding integration company scope; ordinary integration assertions still cannot use the human company selector. The receiving gate checks that exact operation, and owner admission rechecks the configured route. Scoped owner reads repeat this route check and require an exact published Read in the route's allowed operations. Request bodies cannot supply this proof, and this path does not change the human company selector.

The system Principal's base identity stays tenant-local. A separate signed company scope must agree with the original admission and the receiving scope declaration; the Legal Entity must still be active in that Tenant. Another company of the same Tenant, an original that ran in the tenant context, a missing company under a company-scoped rule, or a company that is no longer active is refused. Version 4 does not bypass an owner overlay or turn a local `registerSystemWorkload` context into an HTTP capability.

Before a first owner write, the caller persists the intended effective executor Principal with its command plan. Ambiguous-response recovery repeats the original command, idempotency key and effective actor. A new enrollment cannot turn that recovery into a fresh ordinary command. Denied original authority never permits a general write or read fallback; any exact historical receipt recovery requires its own explicit narrow owner authorization.

A `RegisteredRecovery` assertion is a distinct Read-only exception to the original-current-write requirement. Its issuer rule names one exact owner receipt Read and the original write Action/job identity. An unexpired source credential alone cannot choose another job or invocation. Current Tenant, independent recovery Principal, exact read workload and binding incarnation remain required; a live-worker recovery also requires its current claim.

An explicitly opted-in `HistoricalDelivery` recovery source supports independent exact receipt reconciliation in any genuine native delivery state, including a settled asynchronous delivery. This witness asserts no live worker or claim and requires no original write permission; current independent Read authority and exact owner receipt constraints still apply. A missing native result remains absence or not found, never a new execution attempt. It is available only inside `RegisteredRecovery` and cannot authorize an Action or reopen a cancelled source fence.

Core rejects this recovery authority before any Action invocation. The owner must additionally select and compare the signed original invocation, original Principal and original Action, and return only its permitted minimal receipt projection. Current Privacy and target checks still govern disclosure. An explicitly enrolled recovery-to-Privacy lookup preserves the historical tuple and binds its own exact request hash; it does not restore a revoked original write grant.

A scoped historical fact reader exposes only an exact original invocation identity/status or absence. This lookup never executes the original command, returns private business payload, or treats an unknown outcome as a new command. Pure owner-published request identity helpers must reproduce the actual Core normalization and authorization target; source business resource references are not a substitute.

An admitted source that supports cancellation or erasure also opens Core's neutral source execution fence inside its actual admission Action transaction. Every registered owner Action holds a shared lock on that admission's OPEN fence through commit. Cancellation irreversibly closes the fence under an exclusive lock before source data is erased, waiting for actual in-flight owner transactions. A saved or previously minted assertion cannot start another owner effect after cancellation. This fence stores no business payload and grants no permission; independently authorized exact receipt recovery remains Read-only after closure.

A nested owner proof may use `readScopedSourceExecutionFence` inside its exact live Core Read or Action transaction. It must not replace the owner Action's commit-bound lock or treat a snapshot as execution authority. Its purpose is to inspect the original source while that outer owner lock is held, without queuing another shared lock behind cancellation.

`readScopedSourceAdmissionEnrollment` adds the original integration's current binding incarnation for an explicitly requested source workload. This is a current enrollment fact, not evidence that the historical gate selected that binding, and it does not inspect the original API key or construct a trusted Principal.

A normal registered Privacy organization-business applicability Read may call the exact Symmy source-organization-facts Read only through its declared conditional requirement and finite issuer rule. It cannot authorize the Governance purpose or continue to another provider. Current source enrollment, original authorities and native claim checks remain required; generic human and API-key Symmy issuance stays refused. The owner sets `accessWorkload.requestPurpose` on the governed Read.

### Finite Privacy dispatch authority

`PrivacyDispatch` preserves the original human, authentication facts and governance Legal Entity; it neither constructs a system Principal nor clears the company to manufacture Tenant scope. Current human identity and the original Privacy dispatch authority in its actual governance company remain required. The existing Symmy Tenant retention and receipt rights still apply, so a company-only grant cannot authorize Tenant retention.

Its audience, entrypoint, schema version and canonical request hash must match the actual receiving operation. Generic version 1–4 issuance and the general human Symmy restriction are unchanged; legacy `Assertion` delegation refuses version 5 instead of dropping its finite restrictions. Only the private signer can consume the native evidence module's opaque witness, and possession of a module credential or a copied metadata object supplies no such witness.

The legacy assertion binds to operation schema version 1. For an approved dispatch operation published at a different version, Shell resolves a single version in the pinned Composition, checks any conditional requirement against it, and uses assertion version 7 to sign the exact receiving tuple. The legacy assertion family cannot carry the new tuple, and generic delegation cannot drop version 7 restrictions.

### Human organization governance Read

Version 6 is a separate private `OrganizationGovernanceRead` capability for the existing Symmy organization source-facts Read. It accepts only a genuine version 2 or 3 human Privacy assertion with its original explicit authentication namespace, Tenant and governance Legal Entity, together with the current Privacy module credential and admitted Composition. Version 1 is refused because its omitted namespace cannot prove the current native binding under the existing resolver; no namespace is guessed or added. Workload and finite Privacy-dispatch assertions cannot be converted into this family.

The decoded-input checksum restricts the eventual request and grants no permission. Both private issuance and the receiver require the human's existing SourceFacts Read right in that same governance company. The owner additionally confines this marker to the Governance purpose and retains its exact admission, safe plan, fence, source-scope and current enrollment checks.

The new assertion cannot renew expired source authentication or extend the source assertion's interval. Generic human Symmy issuance remains refused, and legacy delegation cannot discard version 6 restrictions. Reading source facts neither records a Privacy decision nor grants write authority; the actual Privacy RecordApplicability operation remains independently authorized in its governance company.

For a different version of the same approved organization Read, Shell requires the Privacy applicability Read and RecordApplicability provider declarations in the pinned Composition to name that exact published Symmy version, then uses assertion version 8 to sign the exact receiving tuple. The same human, company, request hash and Read restrictions apply, and legacy delegation cannot discard them.

## Owner overlay

An owner overlay is the owner's own business rule on its own state, never a second permission system. `accessOwnerFacts` (O70) lets a descriptor hand the overlay owner-derived facts such as `{ counterpartyId }`. The overlay applies owner-local limits (for example per-counterparty grants) and fails closed: a missing fact for a check that needs it denies. Owner facts never reach the engine and never grant.

## Rules for module authors

- Never grant from code. A declaration only creates a catalog entry. A new or changed declaration becomes an Access change in Novinky and is usable only after Adoption into a Role and an Assignment.
- Do not add new hand-written command or permission lists. Every new command maps to exactly one declared permission.
- Lists filter in the owner's own query using the predicate the decision returns. Never filter after fetching, and never sort or filter by a field the actor cannot read.
- Domain rules such as a locked period, separation of duties or a threshold stay in the module's Policy and run after authorization; they never grant.

## Rules for Core

- **Deadlines.** The admission deadline is the earliest relevant end date of the path used (membership, Assignment, Delegation, Agent connection, task or Mandate). Core enforces it itself, independent of engine caching.
- **Scopes never leak.** A company grant authorizes only that company. Owner and admin status manage access; using it always requires membership and a granted Role. Records never move between companies.
- **Approvals.** Only people approve and administer. A Mandate is single use and is re-checked at execution. It binds, in the graph, the approver's exact execution and approval Assignments together with those grants; the requester's exact Assignment is bound in Core and re-checked at execution. It lapses permanently on loss of role, membership, suspension, uninstall or parent read access, and a Role edit that keeps the approver's authority keeps the Mandate. Only the approving human executes it.
- **Lifecycle.** Leaving a company removes every owner, admin, Delegation, Assignment, team and connection right there, and rejoining starts clean. Uninstall stops every use and keeps configuration; a reinstall never restores something revoked meanwhile.
- **Delegation.** A delegate acts only while the exact Delegation is live, only within its envelope, never on themselves and never further.
- **Novinky.** Undo never restores something revoked.
- **Administration never depends on business scope.** Access administration screens and APIs (Lidé, Role, Novinky, Ke schválení, Proč?) run in Tenant context and work without a selected Legal Entity and without business-data access.
- **Reducing authority is never blocked.** Stopping an impersonation, revoking or disabling a credential, leaving a company or declining a proposal is always allowed to its holder, even when the related capability was never adopted. The runtime never hard-codes an Action key for this; a descriptor declares `accessReducesAuthority`.
- **Bootstrap.** `bootstrapTenantAccess` takes the installed modules' declarations as an explicit input; Core never scans source code.
