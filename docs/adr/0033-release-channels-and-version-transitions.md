---
status: accepted
---

# ADR-0033: Release Channels and version transitions

Accepted target architecture. None of it is implemented yet. This ADR records how several versions
of one Module are selected, checked for compatibility, and replaced. It was decision 15 of
[ADR-0032](0032-one-coresdk-for-platform-and-tenant-modules.md), which keeps what the CoreSDK itself
must provide for it. [Roadmap #1754](https://github.com/TechsioCZ/ontos/issues/1754) owns the
delivery order and the evidence that qualifies each decision.

## Context

[ADR-0020](0020-governed-application-composition.md) made the Application Composition the one
authority for what the Shell may load. It admits one composition revision, promotes explicitly, and
lets a new version reach an open document only on a full reload.

Three needs go beyond that. OntOS operators must be able to run a new Module version for one domain,
one Tenant, a group of people, or only themselves before it is released, including with a test
account inside a customer's Tenant. A version must be movable at runtime, for browser and server
code together, without a new deployment. After a breaking change, an open document must not keep
submitting the old version's work to a new server.

## Decision

Several immutable versions of one Module may be live in one deployment, selected through Release
Channels. All of this is built on Module Federation for browser and server code and on
MicroVerticals.

The Tenant administrator's part of decision 3 concerns Tenant Modules. It is direction, settled when
Tenant Modules are designed.

1. **Selection.** A Release Channel is a named, complete selection of one version of every Platform
   Module. An OntOS operator attaches it to an Environment, a domain, a Tenant, or a group of people
   and changes it at runtime, without a new deployment. An operator defines a channel by hand,
   through groups of Modules, or from a preset. An operator with permission can also select a
   channel or a single Module version for themselves alone, as a signed, expiring preview bound to
   that person. Channels and previews apply to browser and server code alike.
2. **Precedence.** When one request matches several selections, the most specific one wins: a
   personal preview, then a group of people, then the Tenant, then the domain, then the Environment.
   OntOS staff with a test account in a customer's Tenant can therefore test a new version there
   before it is released to that Tenant. Two selections of the same level that can match one request
   are refused. Core can report which selection applied to a request.
3. **Who selects.** OntOS operators select versions of Platform Modules. A Tenant's administrators
   select versions of that Tenant's own Tenant Modules. A Tenant never selects a Release Channel or
   the version of a Platform Module.
4. **One authority.** Every admitted selection resolves to its own complete, immutable Application
   Composition revision with one build per Module. A channel can move to a new revision but cannot
   change the revision already serving a request. The Application Composition stays the one
   authority for what is live, and whether a Module is installed is judged against the applicable
   selection. OntOS stores the immutable files of every Module version itself, on S3-compatible
   object storage, and never needs Zephyr Cloud to run. The Zephyr build plugin stays optional.
5. **One selection per unit of work.** A new document resolves the current selection at ingress. A
   request from an open document uses the revision that document carries while it remains admitted.
   Once admission closes, the document must switch or reload before it submits new work. Core
   carries the admitted revision through nested calls, durable work, and retries. A callback follows
   the selection recorded for its operation, unless a validated handover records a successor. A
   handover is specific to the operation and owned by its Module, and this decision does not require
   a general workflow migration engine. It preserves the operation's origin, owner, provider
   binding, uncertainty, and recovery obligation. Rebuilding source is not a handover. Work without
   a person uses the Tenant's selection, or the Environment's when no Tenant selection applies. Each
   schedule occurrence and Outbox delivery has one selected consumer. A retired selection admits no
   new work, and its artifacts stay available until its outstanding work is settled.
6. **Compatibility, with no override.** Core admits builds side by side, and switches between them
   in either direction, only when their migration histories match and each build accepts the other's
   declared outputs and the stored formats both read. The trusted build records what this check
   compares. Whatever Core cannot compare fails closed, and no operator can override it. This
   establishes declared compatibility, not equivalent business behavior.
7. **Following.** A channel either waits for an operator or follows newer qualifying versions on its
   own. In the presets, production waits, and beta and latest follow. Following is an operator's
   authorization for compatible moves only. Every move passes the compatibility check and is an
   audited promotion. A version that fails the check is not moved into the channel, and the operator
   is warned.
8. **Coordinated Cutover.** A version that needs further migrations or has an incompatible contract
   is released through a Coordinated Cutover. It always needs its own operator approval and never
   arrives through a following channel. The operator approves the replacement of the complete
   affected selection. Old admission closes, outstanding work is drained, safely cancelled, or
   reconciled, migrations run, and only then does the replacement serve. Incompatible versions never
   run side by side, and Core never silently reassigns work that may already have produced an
   external effect.
9. **Open documents.** An open browser document is not left on the version it loaded until its next
   reload, because that could lead to serious problems after a breaking change. The person is shown
   that a new version exists, and OntOS replaces the running version inside the document. A
   compatible version applies when the person accepts it, or at their next navigation when no form
   holds unsaved input. When a Coordinated Cutover retires the loaded selection, the replacement is
   mandatory: the person is warned, old submissions are blocked, and eligible input is preserved
   under the Form Draft policy before the replacement. A document moves from one complete selection
   to another and never runs a mix of the two. This is a CoreSDK lifecycle guarantee, not a Module
   Federation feature. Module code starts its work in CoreSDK-owned scopes, so the CoreSDK can stop,
   fence, and replace conforming Module work. It does not confine arbitrary library code or
   untrusted code in the browser ([ADR-0032](0032-one-coresdk-for-platform-and-tenant-modules.md)
   decision 12).
10. **Form Drafts.** What a person has entered in a form lives in the form model of the CoreSDK,
    outside the Module's components, and every Module form uses that model. After a replacement,
    OntOS restores only entries whose meaning and validity are preserved. Other non-sensitive
    entries stay in a Form Draft that the same person can review, copy, or deliberately discard, in
    the same browser profile, after passing current access checks for that Tenant. OntOS never
    silently discards, reinterprets, or submits them, and never reloads away the only copy. It does
    not expire an unresolved draft by age, though mandatory privacy and deletion rules still apply.
    Recovery on another device and protection against lost browser data are not promised. Passwords
    and other excluded sensitive fields are never persisted.
11. **CoreSDK upgrades.** A Module version identifies retained source. A build is that source built
    against one CoreSDK version. An Environment never admits builds from two CoreSDK versions
    together, and the shared foundations of ADR-0032 decision 14 cannot be exchanged inside a live
    document. A CoreSDK upgrade therefore moves the Environment in one validated step, and open
    documents reload. Every source version that a live channel or preview selects gets a new build
    identity without changing the source selection. Archived versions that nothing selects need not
    be rebuilt. Work pinned to the outgoing CoreSDK is settled or handed over first, because
    retained artifacts do not authorize execution on it after the move. If Core cannot establish a
    safe transition, it postpones the upgrade and shows the operator the blockers. There is no force
    option that abandons ownership or repeats a possible external effect. An open business record or
    ordinary waiting for a provider is not by itself a reason to delay. ADR-0032 decision 16 says
    which Modules must pass before the move and what happens to a Tenant Module that fails.
12. **Later.** A/B tests and gradual rollout must be supported on the same model. How they are
    modelled is deferred.

## Considered options

1. **Keep the rule of ADR-0020: a new version reaches an open document only on a reload.** Rejected:
   after a breaking change, a document left on the version it loaded could lead to serious problems
   (decision 9).
2. **Let an operator override a failed compatibility check.** Rejected: whatever Core cannot compare
   fails closed, and no operator can override it (decision 6). A version that needs further
   migrations or has an incompatible contract requires a separately approved Coordinated Cutover
   (decision 8).
3. **Rely on Zephyr Cloud to store and serve versions.** Rejected: OntOS stores the files of every
   version itself and never needs Zephyr Cloud to run. The Zephyr build plugin stays optional
   (decision 4).
4. **Let a Tenant choose the version of a Platform Module.** Rejected, as in ADR-0020 and
   [ADR-0017](0017-commerce-application-boundaries.md): OntOS operators select Platform Module
   versions (decision 3).

## Consequences

- This ADR partially supersedes ADR-0020 and ADR-0017, only in the points named here.
  - ADR-0020 keeps one build per Module in each immutable composition revision. Decision 4 retains
    that rule for each selection and allows several complete revisions in one Environment. Decision
    11 requires all admitted builds in an Environment to use one CoreSDK version. Absence from a
    composition means "not installed" for the selected revision only, not for all revisions or
    stored artifacts.
  - ADR-0020 rejects Tenant-pinned application versions, ADR-0017 rejects customer-pinned product
    versions, and the Build Revision term is not a customer-selectable product version. Under
    decisions 1 and 3, an OntOS operator may attach a Release Channel to a Tenant or a group of
    people. A Tenant cannot pin a product release, choose the channel, or select the version of a
    Platform Module. Administrator selection of versions of that Tenant's own Tenant Modules remains
    direction, not settled policy.
  - ADR-0020 pins one browser document to one composition revision until a full reload and rejects
    runtime hot-swap. Decision 9 replaces the running version inside the open document. One part of
    its intent stays: a document never runs a mix of two selections.
  - ADR-0020 requires explicit, audited promotion. Decision 7 lets an operator authorize a channel
    to follow qualifying builds. Each automatic move remains a validated, audited promotion under
    that authorization.
- The CoreSDK carries what these decisions need from Module code: a form model that survives a
  replacement, and Module work that starts in CoreSDK-owned scopes (ADR-0032 decision 15).
