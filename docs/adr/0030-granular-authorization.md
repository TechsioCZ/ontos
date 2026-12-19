---
status: accepted
---

# Granular authorization behind simple product layers

Accepted by the PO on 2026-11-03 for [#1343](https://github.com/TechsioCZ/ontos/issues/1343), with every recommended default P1–P12, as subsequently amended below. The implementation rules are in [Granular Authorization](../../app/docs/architecture/AUTHORIZATION.md).

## Context

At the time of the original decision (2026-11-03), OntOS had two authorization models. The then-current `main` used explicit, fail-closed Action grants ([ADR-0019](0019-explicit-action-authorization.md)) with a global per-key Action identity and no roles in the authorization graph, so it could not give one person different rights in different companies. The demo branch scoped Actions and roles per company and separated agent proposals from execution, but its implicit `read_all`/`write_all` let company admins silently execute every then-current and future Action. Six mechanisms decided access in parallel.

The product owner requires extreme granularity underneath and simplicity on top, an admin who can get everything, and one hard rule: a new Action must never end up usable or configurable by nobody, and must never be granted silently outside an explicitly authorized Full access commitment. Pure engines (SpiceDB, OpenFGA, Cedar, Cerbos, OPA) deny a new Action to everyone, so it is orphaned. Wildcards and live groups grant it silently. No product meets the rule by itself; it needs an explicit platform layer.

## Decision

Build one granular engine and hide it behind product layers: engine, permission catalog, levels and switches, roles, presets, product UI.

- **Modules declare, the engine stays fixed.** Protected entrypoints carry `accessDeclaration` for permissions or `accessWorkload` for trusted workloads. An Action or governed Read may support both through separate checks. A permission declaration describes its kind, risk tier (routine, sensitive, critical), placement, supported record selectors and modes. Each permission becomes a capability per scope without changing the SpiceDB schema.
- **Configuration and use.** Scope administrators can configure every capability in their own scope, even before installation. A delegate acts only within a live delegation. Staff use of a protected business permission requires a compiled grant in an assigned Role and current authorization for the requested operation.
- **Full access follows approved releases.** Assignment of the original, unchanged Full access template is an explicit commitment to all present and future applicable permissions, including sensitive and critical ones. Core follows through the verified release and installation lifecycle using exact, versioned grants. Other Roles stay pinned until authorized Adoption or Role edit. Owner and administrator titles confer only management authority. See the accepted amendment below.
- **Each Assignment has one scope.** A Role has immutable revisions. Each Assignment binds one holder to one revision in one Tenant or Legal Entity scope for one period. Its identity is never reused, so approvals and history bind to the exact Assignment. Changing a shared Role requires authority over its full effect.
- **Agents are separate, weaker actors.** Effective access is person ∩ agent ∩ agent connection. Agents run only routine grants, only propose sensitive and critical actions, and never approve or administer. Approval is a single-use mandate that re-checks the approver's current authority at execution.
- **Core is the only writer.** PostgreSQL holds intent; SpiceDB is a projection written only by the Core compiler, serialized per scope and verified against intent.
- **One decision function** answers single checks, lists, fields, exports, explanations and agent tool lists, with ALLOWED, NEEDS_APPROVAL, DENIED or a retryable unavailable outcome.

At the original cutover no environment ran the earlier model and no data required migration. The v2 decision therefore removed the legacy relations, global per-key Action identity, member-default provisioning, rollout contract and parallel permission mechanisms together. It provided no dual reads, dual writes or feature flag for the old model. The release rules below govern subsequent changes for existing Tenants.

This ADR supersedes ADR-0019. Its member-default rule (an Action provisioned for a Tenant's members was executable by every member of that Tenant) and its global per-key Action identity (one grant per key, valid in every scope) no longer exist. A permission is usable only through a compiled grant in an assigned Role within one scope, and a newly shipped Action receives no member default. ADR-0019's fail-closed rule remains in force: absent, incomplete or indeterminate configuration denies.

### Catalog releases and Adoption

The [PO decisions of 15 December 2026 in #2249](https://github.com/TechsioCZ/ontos/issues/2249) clarify how an existing Tenant receives changes, subject to the 19 December Full access amendment.

- **Publication.** An incompatible Tenant configuration blocks publication until repaired. Operators cannot override the check. Revocation remains available. When a capability changes meaning, preserve only the prior effect that Core can still enforce safely. Otherwise deny that capability until its authorized new effect is compiled and verified (explicit Adoption for ordinary Roles; the approved release follow step for unchanged Full access). An unchanged key or risk tier proves no equivalence.
- **Adoption.** New permissions appear in Novinky (Access changes) for applicable Tenants. For Roles other than unchanged Full access, an authorized administrator may accept genuinely new routine permissions from one release in one explicit batch. Each material expansion and each sensitive or critical item requires separate confirmation of the named effect. Suggestions grant nothing.
- **Decision scope.** The administrator selects the Roles within their authority. Selecting only A in manual Adoption resolves the item once for the Tenant and leaves unselected ordinary Role B unchanged. Granting that permission to B later requires an explicit Role edit. Decline requires Tenant-wide authority. Reconsideration records a new authorized decision linked to the earlier one. History preserves the actual selection and effect.

### Accepted amendment: Full access follows future permissions

**Accepted by the Product Owner, 19 December 2026 (Q1=B, Q2=A, Q3=A).** This confirms and clarifies the 12 December owner decision in [PR #2257](https://github.com/TechsioCZ/ontos/pull/2257). The previous snapshot-only decision is superseded to the extent described here.

- **All applicable permissions, all risk tiers.** The original Full access Role automatically receives current and future catalog permissions of applicable installed modules after an approved, compatible release, including routine, sensitive and critical permissions and their declared supported modes and scope. No per-permission Adoption or opt-in switch is required for this Role. A declaration, deployment alone, title or suggestion grants nothing. Core compiles and reconciles exact versioned cells through the audited release path. Current scope, membership, installation, record, domain Policy, approval and agent checks still apply. Incompatible publication remains forbidden.
- **Unchanged template only.** Eligibility is established by actual template identity and revision provenance, not a display name or a coincidentally identical set of cells. Any deliberate human customization makes that Role custom and permanently ends its automatic following, including for future sensitive and critical rights; copies and manual Roles never qualify. Existing local exclusions and revocations are preserved; never restore a revoked Assignment or Mandate. An explicitly assigned original Full access Role still has its defined full effect.
- **Other Roles are additive.** Within the same applicable Tenant or Legal Entity scope and effective period, other Roles assigned to a holder of Full access are redundant for authorization and cannot narrow its grants. No additional limited Role is needed there. Do not silently delete existing Assignments: they may have their own scope or duration, or remain valid after Full access is removed. No new role hierarchy, wildcard, or cleanup subsystem.
- **Novinky and history.** Keep one Access change lifecycle per Tenant. Show the actual automatic Full access effect separately from suggested or manually adopted Roles. For all other Roles keep the 15 December manual Adoption, batch, individual confirmation, scope, Decline and decision recovery contract. Manual subset acceptance, Decline or undo affects its own manual decisions and does not undo a separate authorized Full access follow. Explicit revocation or customization uses the existing Core paths. Record the actual revisions, effects and errors; a committed intent without verified projection is not proof of effective access.
- **Delivery and evidence.** The exception is a product contract, not evidence that the final combined build implements it. [#2249](https://github.com/TechsioCZ/ontos/issues/2249) owns acceptance; #2250–#2252 cover verified release, continuity and Adoption. #2257 implements the Full access follow path and must be reconciled with merged #2261. Existing evidence for publication and manual Adoption remains valid for those paths.

**Supersession record.** The original #1343 P2 snapshot-only rule and the corresponding no-future-grant decisions in [#1553](https://github.com/TechsioCZ/ontos/issues/1553), [#2221](https://github.com/TechsioCZ/ontos/issues/2221) and the related #2217–#2223 release/acceptance tree, the Full access prohibition in #2249 DEV-11 (15 December) and #2252, and the contrary D28.1/D28.2 handoff and F2 acceptance in #1846/#1893 and #1836/#1857/#1894 are superseded **only for unchanged Full access**. C1 safe continuity and E1/Q1/Q2/Q4 manual decision rules remain binding for other Roles. B1 tenant-local recovery and Q3's prohibition of forced incompatible publication remain binding for all. Historical issues, comments and test receipts retain their original meaning and dates.

### Staff pages and operation scope

For [Admin CMS](https://github.com/TechsioCZ/ontos/issues/1846) and [Commerce Operations](https://github.com/TechsioCZ/ontos/issues/1857), Shell must admit an authorized user to a Tenant-only workflow through both navigation and a direct link even without a selected Legal Entity. Page admission grants no Read or Action. Each operation enforces its own declared scope. A Tenant-only operation keeps the trusted Tenant and Principal and omits the Legal Entity without changing the user's selection. A Legal Entity grant cannot confer Tenant-wide access. Company-specific operations still require the appropriate Legal Entity and authorization in that scope.

### Explicit public use of Media Assets (accepted 2026-12-19)

[ADR-0031](0031-core-media-launch-single-version-current.md#accepted-amendment-explicit-public-use-of-one-image) lets an authorized Principal choose all Storefront Applications of the Tenant or one registered application of that Tenant. This audience controls public use of the asset. It never broadens the Principal's authority. Core checks the exact asset within the trusted Tenant and applies any Legal Entity narrowing.

The Actions `core.media.grant-public-use` and `core.media.revoke-public-use` require the respective Permissions `core.media.public-use.grant` and `core.media.public-use.revoke`. Both declarations are sensitive, support run, propose and approve, use selector `all` and have optional Legal Entity scope.

Use the existing grant acquisition, approval and audit rules, including automatic permission following for unchanged Full access. Acquiring either Permission does not itself execute a grant or revoke Action or change an asset's public audience. An administrator title, asset reference, upload, download or Content Publication right alone cannot authorize either Action. The management surface must explain the effect of revocation before submission. Only the Core delivery route serves bytes anonymously under a current grant. [ADR-0038](0038-storefront-registry-owns-public-addresses.md) defines the Registry and Storefront responsibilities.

## Rejected alternatives

- **Risk-tier auto-flow for other Roles.** Letting routine permissions flow into ordinary or custom Roles makes safety depend on module authors labelling risk correctly. Even routine suggestions for those Roles require explicit Adoption. Unchanged Full access follows all risk tiers by the explicit product commitment above.
- **Live inheritance for owners and admins.** Having owners or admins automatically use every current and future permission (the demo's `read_all`/`write_all`, wildcards, live groups) is exactly the silent escalation the hard rule forbids, and it mixes who configures with who sees data.
- **One schema relation per action.** Generating SpiceDB relations or definitions per declared permission ties every module release to a schema migration, multiplies the schema with the catalog, and makes the engine depend on module code. Declared permissions are data (capability objects per scope) over a fixed schema instead.
- **Cedar or Cerbos now.** A policy engine would add a second decision system next to SpiceDB without solving orphaned or silently granted permissions, which needs the platform adoption layer anyway. Relationship checks, per-company scope and list filtering are already served by SpiceDB; conditions are covered by caveats and domain rules. A policy engine can be reconsidered later behind the same decision function.
- **An additive or shadow rollout.** Keeping the earlier model beside v2, importing legacy grants or running a shadow comparison would keep two answers to the same question alive. With no running environment and no data, direct replacement is simpler and cannot leave a stale path behind.

## Consequences

- Every protected Action, governed read, field group, export and admin entrypoint must declare `accessDeclaration` or `accessWorkload`. Validation rejects `routine` risk for exports, admin operations, dangerous verbs and the field classes that carry a sensitive floor, rejects `approve` without `propose`, and rejects a sensitive or critical Action that cannot accept a proposal, except the identity-bound, `ephemeral` and kind `admin` cases the contract names. It never rewrites a declaration to make it valid.
- Core gains PostgreSQL access tables, a v2 SpiceDB schema, a compiler, a decision engine, Novinky, approvals and lifecycle handling.
- Behaviour changes by design, in named classes rather than one:
  - A legacy grant was global per key; a v2 grant belongs to one scope, so a company without an assignment denies.
  - Legacy has no propose mode, so agent use of a sensitive or critical Action becomes an approval request instead of an execution.
  - A newly shipped Action no longer inherits a member default; it needs an authorized grant via manual Adoption or the unchanged Full access release-follow path.
- The legacy relations, the global per-key Action identity and the parallel permission mechanisms are deleted, without compatibility shims.
- Verify production PostgreSQL behaviour, revocation under load and crashes, TypeScript checks and screen usability against the applicable release. [Core release evidence](../../app/docs/evidence/2249.md) records the checks already exercised and their limits.
