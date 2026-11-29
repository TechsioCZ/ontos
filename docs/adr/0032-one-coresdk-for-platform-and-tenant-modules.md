---
status: proposed
---

# ADR-0032: One CoreSDK for Platform and Tenant Modules

Proposed. It records what the Product Owner has decided so far in the CoreSDK design interview and
the outcome of three four-model authoring councils and the subsequent readiness reviews. This ADR
remains Proposed pending the Product Owner's final confirmation. A review does not accept the design
or authorize SDK implementation.
Everything below is target architecture; none of it is implemented yet.

## Context

OntOS modules are written in several styles. A neutral kernel exists (`@app/core-runtime/sdk`:
`call` and `transaction`), but only governed reads use it; Actions and Outbox Workers use earlier
forms. A module states one fact in several generated files, and a module has no way to declare an
inbound endpoint, a schedule, or an external connector, so those live in the Shell or as private
loops.

Two requirements now shape the boundary. Modules will be delivered through Module Federation for
both browser and server code. Tenants will later author their own modules, mostly through the Vibe
Module, and those modules must be created, versioned, reverted, and deleted without a product
release. V0 is close to complete; this decision shapes what follows it.

## Delivery phases

The Product Owner separated delivery into three ordered phases in the review of PR #1750.
[Roadmap #1754](https://github.com/TechsioCZ/ontos/issues/1754) owns that sequence.

| Phase | Completion | Does not require |
| --- | --- | --- |
| [1. CoreSDK and migration #1755](https://github.com/TechsioCZ/ontos/issues/1755) | The SDK works on the current execution path and every current Module has migrated. | Repaired Federation, hot swap, Release Channel management or a new dashboard. |
| [2. Federation repair and proof #368](https://github.com/TechsioCZ/ontos/issues/368) | Browser/backend Federation, immutable delivery and safe version transitions pass real runtime tests. | The user-facing Federation management product. |
| [3. Federation management #1758](https://github.com/TechsioCZ/ontos/issues/1758) | Operators manage Modules, channels and versions through the proven runtime APIs. | A second loader or duplicated Core validation. |

Federation, hot swap and future Tenant Modules constrain the Phase 1 SDK design. They are not Phase 1
feature-delivery gates. Phase 1 must provide portable public contracts, source/build identities,
compatibility records, operation/recovery identity, owned work scopes and form state that later
phases can use. It must not wait for those later runtime features to exist.

Projects, Payment and Tagging lead the migration, but Phase 1 ends only after every current Module
and its call sites have migrated. The Phase 3 management tool can be a dashboard, extension or
Business Module. Its form is a Phase 3 design task, not a decision made here.

The [earlier combined handoff](../evidence/coresdk/pr-1750-handoff-before-phase-split.md) is retained
as a historical snapshot, not the current execution order. This phase split does not itself accept
the remaining proposed design or authorize implementation or deployment.

## Decision

The delivery phases above determine when the following target requirements are delivered and proved.
Tenant Modules come later, and the Product Owner does not settle their decisions fully now. Wherever
a decision below concerns only Tenant Modules, it is direction, settled when Tenant Modules are
designed: for example decisions 11 and 12, Module Replacement in decision 9, how a Tenant Module is
handled in decision 16, and the Tenant administrator's part of decision 15. All other decisions are
proposed for acceptance when the Product Owner confirms the complete design, except the parts listed
under Open points.

### Authoring

1. **One CoreSDK.** Platform Modules and Tenant Modules are authored against the same CoreSDK, the
   same kernel (`call`, `transaction`), and the same Module Definition. Actions and Outbox Workers
   move onto the kernel, and the earlier authoring forms are removed as their callers migrate. A
   Tenant Module differs from a Platform Module in what it is granted, never in how it is written.
2. **A closed vocabulary.** A Module declares only what the CoreSDK vocabulary names. What it
   publishes: Resources, Actions, reads, Published Events, interface contributions such as pages,
   navigation entries, and public components, Interface Slots, and Module Search. What it receives
   and runs: Outbox Workers, schedules, and Inbound Endpoints. What it needs: other Modules' public
   operations, settings, a Module Audience, and its outside
   dependencies. This decision is the authoritative closed list. The glossary explains these terms,
   rather than adding another declaration kind. A public component is one kind of interface
   contribution, not a name for every private UI helper. Any Module may call another Module's public
   operations and embed its public interface contributions through the same contracts. Adding a vocabulary item is a Core change.
3. **Enforce on types, with Effect, from declared values.** The CoreSDK reuses Effect Schema, Layer,
   requirements, and typed errors so that a Module that violates its own declarations does not
   compile. Each outside dependency (a datastore, an external host, a secret) is declared once as a
   value in the Module Definition, by Platform Modules too. Types are derived from those values and
   check the wiring, and the Module Runtime enforces the declaration from outside the Module's code.
   A type-only declaration is not sufficient: types are erased at build and cannot see what a
   dependency does internally. The combined host, secret, and datastore grant proof has not passed
   on the current Zerops/Node path. A configured URL, service environment, or SDK HTTP helper is
   not proof of selective enforcement outside Module code. This requirement applies to Platform
   Modules too. It is not postponed with untrusted Tenant Module isolation.
4. **Codesmith stays; rules, blueprints, and derived outputs are kept apart.**
   - Rules every Module must keep (authorization, idempotency, recovery, audit, revision checks,
     delivery) are CoreSDK code that the kernel applies. They are never generated into a Module, so
     they cannot fall behind.
   - A Module Blueprint generates business structure once: schemas, handlers, pages, and the
     declarations that name them. The author owns that code afterwards and regeneration never
     overwrites it. A blueprint change reaches an existing Module only as a codemod with a
     reviewable diff. The first Module Blueprints are a Resource with its standard reads, an Action,
     a Published Event with its Outbox Worker, and a list-and-detail page.
   - The manifest, the runtime registration, the provider contract package, and the Module
     Federation exposes are build outputs derived from the Module Definition. They are not checked
     in and not hand-edited, and the generator's marker comments go.
   - Only the trusted build produces what ships. No author, human or AI, supplies a manifest, a
     registration, or a contract.
   - Every Codesmith operation can be called by a program and changes the Module Definition
     directly. This makes it possible to limit an AI author to Codesmith operations for a Module's
     structure and to free writing for the bodies of handlers and pages. Whether the Vibe Module
     applies that limit is decided with the Vibe Module.

   Each Action, read, Published Event, and page is its own exported value in its own file, and the
   Module Definition lists them. Type checking with tsrs and linting with oxlint can then scale
   their parallelism across those files, and the layout is chosen to support that. Database
   migrations are authored source and immutable once applied. The source of every immutable Module
   version is retained so that the version can be rebuilt.

### Data and outside systems

5. **The governed PostgreSQL store is the default.** A Module may call an external service directly,
   so that Core is not the path for all load. Owning a datastore other than the governed store is a
   capability the design allows for; supporting other databases is not planned now. Either is a
   declared and justified exception, not a standard choice.
6. **Canonical facts stay in the governed store.** Resources that other Modules reference and
   Published Events are committed there, where the kernel commits state, event, and audit together.
   A Module's own datastore holds data that no other Module references.
7. **Inbound Endpoints and Published Events are Module vocabulary.** A request from outside OntOS
   arrives at an Inbound Endpoint that the owning Module declares, not at a handler in the Shell.
   A Module reacts to another Module's Published Event through an Outbox Worker it declares. An
   Outbound Webhook is Tenant configuration over a Published Event and needs no Module code. It is
   not another declaration in the closed Module vocabulary.
8. **A Module Audience is a CoreSDK capability.** A Module that serves people outside the staff
   Shell, such as a game with a minimal registration, declares a Module Audience: who may register,
   which details are collected, and which login methods are offered. Core runs registration, login,
   sessions, and account recovery for it on BetterAuth, so that the login methods BetterAuth offers
   can be supported.
   - A Module Audience exists per Tenant and is isolated: its members are kept apart from staff and
     from every other Module Audience and never gain staff access. The same e-mail address
     registered in two Module Audiences is two separate accounts.
   - Each member is a Principal, so authorization and audit run through the same Core checks as for
     staff. A member never holds a staff Role.
   - Core creates the storage of a Module Audience from one template when the Module is installed. A
     Module writes no migration for it.
   - The declaring Module receives operations and interface primitives with which it can build a
     management interface for its members when it needs one.
   - Accounts stay separate, but a member can be linked to a Party of the same Tenant in the Party
     Registry, so that one real person who belongs to two Module Audiences of that Tenant shows as
     one Party. Members of Module Audiences in different Tenants are never linked to one Party.
     Every Module Audience publishes the same standard Published Events, such as a member
     registering, signing in, or being removed, which any analytics Module can consume.

   The first CoreSDK version includes this capability for any Module. In round 7, the Product Owner
   confirmed that acceptance includes a working non-staff journey: a person registers, signs in,
   uses an authorized Module operation, and signs out without gaining staff access. A small proving
   fixture provides that journey outside the staff Shell. It does not add a production game, build
   the Vibe Module, or require Channel Applications to migrate first. The host is engineering work,
   not a reason to omit the journey.

   Commerce owns a separate realm for Commerce Portal Accounts today
   ([ADR-0017](0017-commerce-application-boundaries.md),
   [ADR-0014](0014-authenticated-principal-session.md)); it moves onto a Module Audience later.

### Platform and Tenant Modules

9. **Platform Modules are closed to per-Tenant modification.** A Tenant builds a Tenant Module on a
   Platform Module's public contract or, where the Platform Module is marked replaceable, uses a
   Module Replacement. Dependants bind to a Module Contract Identity, not to its implementation. The
   first CoreSDK version makes that identity explicit; Module Replacement itself is not available
   until a later version.
10. **A Platform Module can be extended in exactly two ways in the first CoreSDK version.** Another
    Module reacts to its Published Events, or shows a public component in an Interface Slot the
    Platform Module offers. Custom fields on a Platform Module's Resources come later.
11. **A Tenant Module's server code runs in its own Module Runtime**, apart from Core, the Shell,
    and every other Module. How a Tenant is charged for it is outside this decision.
12. **Isolation of a Tenant Module's interface in the browser is deliberately not designed now**,
    because the Vibe Module is still far away. Running that interface in a sandboxed frame on its
    own origin was proposed and rejected. Isolation is revisited before Tenant Modules ship.

### Runtime and delivery

13. **Module code is runtime-neutral.** The CoreSDK does not assume Node.js. Node.js, Bun, and
    Cloudflare Workers are intended targets and other serverless hosts are not excluded. Module
    Federation is required for browser and server code. A local workerd probe loaded a
    hand-written Federation container inside a dynamically loaded Worker and shared one Effect
    instance between that container and its host. This establishes a technical path, not production
    support for emitted OntOS Modules. The existing filesystem and VM loader and the current edge
    adapter do not establish that support. A separately deployed Worker qualifies only if it hosts
    the required Federation container and shared dependencies. No adapter may bypass the host's
    code-loading restrictions. A target is supported only after the real-build and hosted-adapter
    proof under decision 21 passes. Any account entitlement needed for hosted dynamic loading must
    be checked before claiming support. Phase 1 keeps the SDK portable; Phase 2 repairs and proves
    Federation. Neither hosted Workers qualification nor a new Federation loader blocks SDK migration.
14. **One version of the shared foundations.** One CoreSDK version pins exactly one version of
    Effect, React, and the design system. Each is a Module Federation shared singleton, and
    admission to the Application Composition rejects a Module built against another version. Inside
    one runtime that is one shared instance; between runtimes it is the same pinned version. Phase 1
    establishes the package pins and records them. Phase 2 proves actual Federation sharing and
    rejection of incompatible builds.
15. **Several immutable versions of one Module may be live in one deployment, selected through
    Release Channels.** Runtime loading, compatibility and transitions in this decision belong to
    Phase 2. The operator management product and channel-policy workflow belong to Phase 3. Phase 1
    supplies their SDK contracts and state without delivering live version switching.
    - A Release Channel is a named, complete selection of one version of every Platform Module. An
      OntOS operator attaches it to an Environment, a domain, a Tenant, or a group of people and
      changes it at runtime, without a new deployment. An operator can, for example, run a domain on
      which every Platform Module is at its latest version.
    - An operator does not have to select every version by hand. A Release Channel can be defined
      through groups of Modules, for example "every Business Module at its stable version" or "every
      Business Module that depends on a named Module at its beta version". OntOS offers presets, and
      an operator can also define a Release Channel completely on their own.
    - Each Release Channel has a setting that says whether it moves to a newer qualifying version on
      its own or waits until an operator applies it. In the presets, the production channel waits
      and the beta and latest channels follow on their own. Whichever setting a channel has, Core
      first runs the compatibility check of this decision; a version that fails it is not moved into
      the channel, and the operator is warned. A version that needs a further migration or has an
      incompatible contract instead requires a Coordinated Cutover. Enabling a channel
      to follow is an explicit operator authorization. Each automatic move is a separately validated,
      audited promotion that records that authorization and the old and new selection revisions.
    - An operator with permission can select a Release Channel or a single Module version for
      themselves, for testing. Core issues a signed preview that expires and is bound to that
      person, and it applies to browser and server code alike.
    - OntOS must also support A/B tests and gradual rollout, for example to 10 % of customers and
      then to 25 %. They are not part of the first version, and how they are modelled is an open
      point.
    - All of this is built on Module Federation for both browser and server code and on
      MicroVerticals.
    - OntOS operators select versions of Platform Modules, through Release Channels. A Tenant's
      administrators select versions of that Tenant's own Tenant Modules. A Tenant never selects a
      Release Channel or the version of a Platform Module.
    - Every admitted Release Channel selection and personal preview resolves to its own complete,
      immutable Application Composition revision. Each revision selects one build per Module. A
      channel can move to a new revision but cannot mutate the revision already serving a request.
      Several admitted revisions may share the Environment's one CoreSDK cohort. Whether a Module
      is installed is judged against the applicable selection, not the union of all live artifacts.
      Absence from one selection does not establish absence from every other selection.
    - The Application Composition stays the one authority for what is live. OntOS stores the
      immutable files of every Module version itself, on S3-compatible object storage, and never
      needs Zephyr Cloud to run. The Zephyr build plugin stays optional. Delivery is still Module
      Federation.
    - The selection is data that an operator can change and override at runtime, but only between
      versions that Core admits under the compatibility rule below. It is never a value pinned in
      code.
    - A Module version identifies retained source. A build identifies that source built against one
      CoreSDK version, with immutable executable artifacts. Before an Environment changes CoreSDK
      version, every selected Platform Module version is rebuilt and checked against the new shared
      foundations. Channels keep their source-version selections but receive new build identities
      through one validated composition move. An Environment never admits builds from two CoreSDK
      versions together. Artifact retention does not authorize execution against the outgoing
      CoreSDK after the move. Work pinned to it, including callbacks and uncertain external effects,
      must be safely settled or transferred through an explicitly supported handover before the move.
      Rebuilding source does not establish that handover. If Core cannot establish a safe transition,
      it postpones the upgrade, keeps the current CoreSDK active, and shows the operator the specific
      blockers. There is no force option that abandons ownership or repeats a possible external
      effect. An open business record or ordinary waiting for a provider is not, by itself, a reason
      to delay the upgrade. The Product Owner required safe continuation across an upgrade for one
      named Payment case. The phased roadmap assigns this transition proof to Phase 2. Phase 1 must
      preserve the state and contracts it needs. A payment or refund keeps its
      identity, recovery owner, provider binding, and uncertainty. The upgrade must not issue the
      monetary operation again. This is a bounded Module-owned handover, not a general workflow
      migration engine. If the proof does not hold for an outstanding operation, the upgrade waits.
      Tenant Module build failures follow decision 16.
    - The trusted build records the ordered migration identities and content hashes, the CoreSDK
      and shared-foundation versions, and the provided and required contracts. The record covers
      requests, successes, typed errors, operation effect kinds, recovery reads, Published Events,
      Resources, settings, subscriptions, schedules, component props, Interface Slots, and host ABI.
      It includes the stored formats that both builds read, including application-defined JSON.
      Codec, refinement, and transformation implementations need comparable identities. An exported
      JSON Schema alone is not such evidence.
    - Core admits side-by-side builds and switches in either direction only when the migration
      histories match and each build accepts the other's declared outputs and shared stored formats.
      The check is limited to a mechanically comparable contract vocabulary. Opaque or changed
      checks that Core cannot compare fail closed, with no operator override. This proves declared
      compatibility, not equivalent business behavior.
    - A Coordinated Cutover is the separate release path for a version that needs further migrations
      or has incompatible contracts, even when its database migrations are unchanged. The Product
      Owner accepted this path in round 7. An operator explicitly approves a validated replacement
      of the complete affected selection. Old admission closes before the new selection serves
      work. Core drains, safely cancels, or explicitly reconciles outstanding work, and applies any
      required migrations before admitting the replacement. This is a controlled interruption,
      never side-by-side execution of incompatible versions. It does not override the compatibility
      check or arrive through an automatically following channel. Core never silently reassigns
      work that may already have produced an external effect.
    - A switch can move a Module's server code as well as its browser code. Core resolves one
      admitted, immutable selection at ingress and carries it through nested calls, durable work,
      and retries. A request from an open document uses the selection that document carries while
      it remains admitted. A new document resolves the current selection at ingress. Once admission
      closes, the old document must switch or reload before it can submit new work. A callback
      correlated to an existing operation uses that operation's recorded selection unless an
      explicitly validated handover records the successor selection. That handover preserves the
      operation's origin, owner, provider binding, and recovery obligation. It does not rewrite the
      original execution history or resolve an uncertain effect. Other work without a person uses
      the Tenant's selection, or the Environment's
      selection when no Tenant selection applies. Domain, group, and personal preview selections
      do not independently route personless work. Each schedule occurrence and logical Outbox
      delivery has one selected consumer, not one execution per live build.
    - Server calls use version-qualified build identities. A selection change never force-replaces
      a process-global container still serving another selection. A retired selection cannot admit
      new work. Its artifacts remain available until its outstanding work is settled.
    - An open browser document is not simply left on the version it loaded until its next reload,
      because that could lead to serious problems after a breaking change. The person is shown that
      a new version exists, and OntOS replaces the running version inside the open document:
      - A compatible version is offered. The document keeps working, and the new version applies
        when the person accepts it. If they have not accepted it, it applies on its own the next
        time they navigate to another page, as long as no form holds unsaved input.
      - When a Coordinated Cutover retires the loaded selection, the replacement is mandatory
        rather than offered. This includes a breaking contract with unchanged database migrations:
        the old code cannot keep submitting to the replacement server. The person is warned first,
        what they have entered is saved, and the running version is replaced. The saved draft is
        retained for restoration under the policy below.
      - What a person has entered in a form is kept because it lives in the form model of the
        CoreSDK, outside the Module's components. Every Module form uses that form model, and a lint
        rule enforces it. State that a component keeps only for itself, such as a scroll position or
        an open menu, is not kept.
      - A Form Draft preserves entered values separately from restoring them into a new form. In
        round 7, the Product Owner chose to restore only entries that can be safely interpreted and
        validated. A matching field name alone is insufficient. Other non-sensitive entries remain
        in a recoverable Form Draft for that person and Tenant, with an explanation of what needs
        attention. The person can review, copy, or deliberately discard them. OntOS never silently
        discards, reinterprets, or submits those entries. Passwords and other excluded sensitive
        fields are not persisted.
      - In round 8, the Product Owner accepted recovery in the same browser profile for the first
        version. Recovery on another device is not promised. This does not choose a storage API or
        provide a backup guarantee. Clearing or losing the browser's saved data can lose the draft.
      - OntOS does not delete an available unresolved Form Draft merely because it is old. It keeps
        the entries until the person resolves or deliberately discards them, subject to mandatory
        privacy and deletion rules. Browser eviction or a missing copy is not application expiry.
      - Draft access remains bound to the person and Tenant. Sign-out hides drafts, another account
        cannot open them, and a returning person must pass current access checks before review or
        restoration. A key containing a Tenant and an email address does not establish this boundary.
      - Before a controlled reload, CoreSDK checks that eligible entries were preserved. If saving
        fails, it does not report success or reload away the only copy. It blocks old submissions
        and lets the still-authorized person review or copy eligible entries. It never persists
        excluded sensitive values to make recovery appear complete.
      - A new CoreSDK version cannot be taken in place, because the shared foundations of decision
        14 cannot be exchanged inside a live document. The document reloads itself and restores
        eligible entries under the same Form Draft policy. Passwords and similar fields are excluded
        from what is stored for that reload.
      - The Shell prepares the complete target selection before exposing any of it. CoreSDK pauses
        submissions, preserves drafts, finishes or cancels old work, disposes old scopes, fences late
        results, unmounts the old interface, and mounts the new selection before work resumes. A
        failed preparation exposes no partial selection. A suspended tab must pass admission again
        before submitting to a migrated server.
      - Every browser build has a unique container and chunk namespace. Module code must start its
        work in CoreSDK-owned scopes. Build checks reject direct use of timers, listeners, fibers,
        and module-scope mutable execution state outside those scopes. They cannot prove that
        arbitrary library code obeys this rule. CoreSDK fences submissions and interface results
        through its owned scopes. Conforming Module code cannot submit work or update the active
        interface through those scopes after retirement. Module Federation replaces registrations,
        not retained references. This lifecycle protocol is not browser confinement. Tenant Module
        browser isolation remains the separate open design in decision 12.
      - A document moves from one complete selection of versions to another and never runs a mix of
        the two. This is a CoreSDK lifecycle guarantee, not a feature supplied by Module Federation.
16. **A failing Tenant Module build does not veto a CoreSDK upgrade.** Phase 2 qualifies the
    Platform SDK-upgrade mechanism below; Phase 1 records the inputs it needs. Every Platform Module that
    uses the CoreSDK builds and passes on the new version before an Environment moves to it. During incremental
    migration, Modules using earlier authoring forms must still satisfy the new shared-foundation,
    wire-contract, and admission checks. They do not have to migrate authoring forms in that move.
    A Tenant Module that still fails after the automatic codemod does not hold the Environment back.
    Its Tenant receives a highly visible warning, before the Environment moves, that the Module will
    stop on the new CoreSDK version unless OntOS repairs it with an agent. A Module still failing when the Environment moves stops,
    because decision 14 admits no Module built against another version. This rule concerns build
    failure, not permission to abandon an external effect. Unresolved Tenant Module effects follow
    the safety rule in decision 15 and can postpone the upgrade. The detailed Tenant Module
    transition is settled when Tenant Modules are designed.

### Interface

17. **The design system is the only interface surface.** The CoreSDK re-exports `@techsio/ui-kit`,
    so that one version is enforced and shared correctly through Module Federation, and a Module
    imports interface components only through the CoreSDK. There is no separate administration
    interface package: a piece generic enough for every Module belongs in the design system or in
    the CoreSDK itself.
18. **Themes are runtime data attached to a Tenant.** A theme is never hardcoded into a build: it is
    applied at runtime and can be swapped without a rebuild or a redeployment. It provides a light
    mode, a dark mode, or both. A Module follows its Tenant's theme. A Module may optionally alter
    that theme or bring its own for its interface; this is supported but not configured by default.
19. **The staff Shell is the first interface host.** Channel Applications later become Modules; they
    are out of scope for the first CoreSDK version.
20. **One Business Module remains one MicroVertical**
    ([ADR-0016](0016-independently-deployable-microverticals.md)), and every Module publishes its
    Resources under the one ResourceRef
    ([ADR-0006](0006-explicit-domain-tables-plus-resource-ref.md)).

### Proving each phase

21. **Three Modules lead the SDK migration, and all current Modules migrate before Phase 1 ends.**
    The first three are chosen to differ as much as possible. `projects` is small and has an interface. `payment` has
    the hardest server side: provider notifications, schedules, and recovery. The third is a small
    tagging module, for labels that staff put on other Modules' records. It proves the two extension
    points of decision 10 and attaching to any Module's Resources by ResourceRef. Tagging owns its
    tag Resources and associations. A ResourceRef does not modify the referenced Module's Resource
    or create a third extension point. A separate, small Module Audience fixture proves the non-staff
    journey of decision 8. It is acceptance evidence for a CoreSDK capability, not a fourth production
    Module or a migration of the Commerce Portal.

    **Phase 1 proves the SDK on the current execution path.**

    - Before broad SDK migration, establish a host-controlled boundary for declared dependencies on
      the actual initial delivery path. A declared fixture host, secret, and datastore capability
      must work. Undeclared equivalents must be denied when attempted by both Module code and an
      imported library through raw network, environment or file access, and a direct database
      client. The denied host independently observes no request, no forbidden secret is disclosed,
      and the denied store has no mutation. Include redirects and direct-address bypass attempts.
      Preserve existing working delivery behavior. A repaired Federation loader or proof of backend
      Federation is not a prerequisite for this native SDK integration. Reuse and verify suitable
      service isolation and database identities without assuming the parked DB-role rollout. First
      prove the host mechanism, then bind an emitted admitted Module's declarations to it. Type
      errors, Resource-owner checks, Node flags, and a helper refusing its own caller do not pass
      this proof. If the host mechanism is unproved, report the dependency and stop broad migration
      rather than claim enforcement or silently remove it from the first SDK.
    - Before deleting the current representations, a standalone declaration project uses Catalog's
      real public schemas and stable identities. It checks an annotation-free handler on its own,
      the complete Module Definition, generated handler bindings, and a published-reference consumer.
      It must reject wrong payloads and results, undeclared calls, dependencies and events,
      cross-owner writes and deletes, and missing, duplicate, or orphaned handlers. It also emits
      declarations and checks a consumer of that output, without `isolatedDeclarations`. A complex
      Commerce Customer Context contract exercises the existing declaration-serialization risk.
      The serialization stress cases are
      `commerce-customer-context/shared/portal-auth/enrollment-api.ts` and
      `commerce-customer-context/shared/apis/purchase-proposal-basis.ts`, under `app/verticals/`.
      Negative checks also reject a write without its declared recovery read and a page or public
      component that is not bound to its declaration. A native runtime proof rejects a forged owner
      and a foreign Resource before granting persistence access, without business writes. A matching
      author-supplied owner string is not authority. The earlier synthetic scale fixtures are not
      evidence that these real-schema and runtime proofs pass.
    - Complete the SDK capabilities and the proving Modules on the current host, then migrate every
      remaining current Module and call site. The trusted inventory records each migration and the
      deletion of its final old authoring form. Preserve owner IDs, ResourceRefs, permissions, data,
      migrations and business recovery behavior. Controlled component replacement tests prove SDK
      form-state ownership, field/sensitivity contracts and lifetime hooks. Live hot swap, persistent
      draft recovery and reload orchestration are Phase 2 delivery, not Phase 1 completion gates.

    **Phase 2 repairs and proves the runtime that consumes the SDK contracts.**

    - Payment proves an SDK upgrade while a GoPay refund is still awaiting qualified evidence.
      The refund is sent once. After the upgrade, the same operation keeps its provider binding,
      recorded baseline, recovery ownership and origin. Only the new SDK version executes. Qualified
      later evidence completes the original operation without another dispatch. In the lost-response
      variant, matching provider history cannot prove that this request made the refund. Keep the
      unknown outcome and recovery obligation. Use controlled fixtures, never real money. Refuse an
      upgrade that cannot preserve these guarantees.
    - The release proof retrieves manifests and executable browser/backend inputs from OntOS-owned
      S3-compatible storage while Zephyr and the CI artifact origin are unavailable. Recording a
      digest or uploading an archive does not prove runtime retrieval. A cutover with a real database
      migration must show old admission closed and outstanding work settled or explicitly handed
      over before migration and replacement admission. The separate breaking-contract case without
      SQL changes remains required.
    - A CoreSDK move checks two named inventories: every SDK-authored Platform Module in the trusted
      build inventory, with its qualification source revision, and every immutable source version
      selected by a live channel or preview. A failing Module outside current selections still fails
      the first gate. The second gate rebuilds every selected version, not every archived version.
      Both must pass before the Environment moves.
    - Before claiming production Workers support, the adapter loads two independently emitted
      builds of a real backend expose with their matching browser artifacts across two admitted
      composition revisions in one SDK cohort. The proof checks shared dependency identity within
      each runtime and rejects
      wrong dependency cohorts and artifact digests before execution. It keeps a durable retry
      pinned to its original build while the other serves new work, then proves that retirement
      prevents further execution. The same proof must pass on the hosted adapter. A hand-written
      container or HTTPS routing alone is insufficient. Zerops delivery can proceed first.

### Package and migration

22. **The CoreSDK is its own package, `@ontos/sdk`.** It has a small public surface for authoring,
    interface, and testing, apart from Core's internals. A Module imports nothing else from Core,
    and a lint rule enforces that. The package lives in this repository and is published to a
    registry only when the first Module is built outside it.
23. **Modules migrate one at a time.** A migrated Module and one not yet migrated keep talking over
    the same wire contracts, so no Module waits for another. Each earlier form (the Action and
    Outbox Worker definition forms and the generated manifest files) is deleted when its last user
    has migrated. Migrating a Module also turns its direct imports of other Modules into declared
    calls.

### The shape of a Module Definition

Decisions 24 to 26 come from the third council. The Product Owner accepted decision 24, adopted
decision 25 because all three council delegates recommended it, and decided in decision 26 that the
build generates the list. The amendments listed under decision 24 came from the council delegates
and the later readiness reviews. They are recorded on that basis, without a separate decision by
the Product Owner.

24. **A declaration is a named class in its own file, and its handler is in a separate file.**
    Everything a Module declares is one named class in its own file. The class holds data only: its
    key, its schemas, its typed errors, its access rule, and the lists of what its handler may call,
    use, and publish. The handler is created from that class in a separate file and takes every type
    from it, so an author writes no type annotation. A handler that calls an operation, reads a
    setting, uses an outside dependency, or publishes an event that its declaration does not list
    does not compile. The Module Definition is one class that lists the declarations of the Module.

    For example, the declaration of an Action that assigns a tag names its key, its payload,
    success, and error schemas, its access rule, the one operation it calls, the one setting it
    uses, and the one event it publishes. Its handler can reach nothing else.

    The amendments below belong to this decision:
    - A page or a component is bound to its declaration in the same checked way as a handler, not
      named by a path in a string.
    - A call that writes declares the read through which its outcome is recovered.
    - An Inbound Endpoint declares a kernel-enforced verification policy. The policy uses a
      signature, a shared secret, or an untrusted notification that requires an authenticated
      provider lookup. The last policy admits a trigger, never evidence of a business outcome.
    - The CoreSDK checks that a Module declares nothing outside the vocabulary of decision 2.
      Every declaration has a checked owning Module ID and a stable wire key. Migration preserves
      both. It does not prefix or rename existing keys, such as `projects.project` owned by
      `projects.core`.

    A handler must not write a Resource owned by another Module. Engineering investigation resolves
    the enforcement mechanism as static ownership plus a trusted runtime boundary. A Resource
    declaration retains its literal owning Module in its type. The handler's persistence capability
    captures that owner, rejects foreign Resources and wrong values, and cannot be widened to grant
    authority over another owner's Resources. The owner must be available when the separately
    authored handler is checked. A constraint on a generic type alone is insufficient if the store
    can then be widened. The isolated proof rejects owner erasure and widening as well as foreign
    writes and deletes. This does not rename wire keys or change ResourceRef.

    At admission, Core binds execution to the registered owner and validates the Resource's
    membership before granting its persistence capability. An author-supplied owner string is not
    authority. Static checking does not validate unknown runtime values, forged objects, or code
    that bypasses the type system. Those remain the trusted runtime boundary's responsibility.
25. **A provider publishes references, never its declaration classes.** For every public operation,
    Published Event, and public component, the trusted build produces a reference: its schemas as
    runnable code, its types, and a machine-readable description. Another Module imports only
    references. The settings, outside dependencies, and handlers of a provider never leave it; the
    council showed that publishing the declaration classes would expose them. Public error types and
    schemas therefore live in files that import nothing private.
26. **An explicit, checked list binds handlers to declarations, and the build generates it.** The
    build generates that list from the Module Definition and the handlers. A file name never decides
    which handler runs. A missing, duplicated, or orphaned handler fails the build. The list is a
    build output like the registration in decision 4, so a Module keeps one authored list, its
    Module Definition. The alternative, a second authored list to which Codesmith appends a line,
    was rejected. Individual handlers can type-check before the list exists. The completeness
    check runs only after generation, so development, check, and trusted build commands generate
    the list before claiming that the Module has a complete implementation.

## Open points

Rounds 7 and 8 settle the recorded product choices. The later review separates their delivery into
SDK/migration, Federation repair/proof and Federation management. Future runtime requirements remain
SDK design constraints rather than Phase 1 feature gates. None of the phase-specific engineering
proofs under decision 21 is established by this document. This ADR remains Proposed until the
Product Owner confirms its acceptance.

The initial runtime-grant boundary remains an engineering prerequisite, not an answered product
question or a completed proof. The delivery plan must name its host-feasibility step before broad
kernel adoption and its declaration-to-host integration proof before the proving Modules migrate.
A runtime implementation that cannot meet decision 3 must be revised, not credited on the strength
of a type check or a provider name.

The following remain deferred beyond the initial CoreSDK delivery:

- How A/B tests and gradual rollout are modelled (decision 15).
- When the Commerce Portal realm moves onto a Module Audience.
- Audience-specific retention and physical deletion on destructive Module uninstall or Tenant
  deletion. The first SDK does not invent a retention rule or erase accounts, Party links, or audit
  as a side effect of installation changes. Current Core access revocation, privacy, and evidence
  obligations still apply. A removed or inactive Module or Tenant cannot grant an active Audience
  session. Destructive Audience teardown needs its own approved lifecycle design before it ships.
- For Tenant Modules, later: where their source lives (the Product Owner leans towards files that
  OntOS itself stores and versions), and which module state a Tenant Module enters when it stops
  under decision 16.

## Considered options

Three councils of GPT-6.2 Astra, GPT-6.1 Sol, Claude Opus 5.5, and Claude Fable 5.2 were held. The
first two each chose the accepted option unanimously. In the third, Claude Fable 5.2 made the
proposal, and the three other seats accepted option 4 only with the two changes named under it.

**One SDK or two.**

1. **One SDK whose customer tier is only a smaller grant.** Rejected as the whole answer: it
   standardizes primitives but leaves every pattern choice to each author, which is where
   AI-authored modules diverge.
2. **A separate, restricted customer SDK.** Rejected: two contracts drift, a Tenant Module cannot
   graduate into a Platform Module without a rewrite, and composition stops being symmetric.
3. **Declarative-first modules interpreted by Core.** Rejected: the interpreter becomes the limit of
   what a module can do, and it puts module behavior inside Core.
4. **One kernel with layered authoring through Module Blueprints.** Accepted.

**Codesmith's role.**

1. **Generate once and derive the rest, with no library layer.** Rejected: rules such as
   authorization and idempotency would be copied into every Module, and each CoreSDK upgrade would
   need a codemod across all of them.
2. **Keep checked-in generated files guarded by a drift gate.** Rejected: it keeps files that mix
   generated and authored content, which is today's problem.
3. **Patterns only as library code.** Rejected: it reduces Codesmith to creating a folder and leaves
   structure to each author.
4. **Rules as CoreSDK code, structure generated once, the rest derived at build (decision 4).**
   Accepted.

The second council split on one point: whether an AI author must change declared structure only
through Codesmith operations, or whether the trusted build alone decides what ships. Decision 4
takes both: the trusted build is the rule for every author, and Codesmith operations make the limit
possible.

**The shape of a Module Definition.** Three working prototypes of the same Module were built and
compared before the council chose.

1. **Contract first.** Every declaration is a plain value in a contract folder, and handlers are
   bound to those values in a separate implementation folder. Not chosen on its own.
2. **Co-located.** A declaration and its handler are one value in one file, and a build step strips
   the handlers to produce what other Modules import. Not chosen on its own.
3. **A class for every declaration, with separate handlers.** The base of the accepted option.
4. **Named declaration classes with separate handlers, references published for each public
   operation, and an explicit, checked handler list (decisions 24 to 26).** Accepted. The proposal
   put to the council bound handlers by a naming convention and let other Modules import the
   declaration classes of a provider; all three delegates required both to change.

## Consequences

- A CoreSDK upgrade is a rebuild of every Module, Tenant Modules included, because the shared
  foundations move together. This is why decision 4 retains the source of every version and decision
  16 says what happens to a Tenant Module that fails the rebuild.
- What crosses a boundary between two runtimes is a serialized contract: operation schemas, typed
  outcomes, ResourceRefs, events, and interface contribution contracts. Live Effect values, Layers,
  and transactions do not cross it.
- Types prove that a Module's wiring matches its declarations. They do not confine code that ignores
  the CoreSDK. Confinement of a Tenant Module is the job of its Module Runtime.
- The contract check stops comparing generated files with their source. It compares a candidate
  public contract with the released one and reports what changed.
- The shape of decision 24 relies on type inference across files, so Module code cannot use
  TypeScript's `isolatedDeclarations` mode. Checking file by file still works.
- Each phase reconciles the accepted guidance that it actually changes before implementing that
  change. SDK approval does not activate Phase 2 hot swap or Phase 3 channel management. Record the
  exact partial supersession of ADR-0004, ADR-0014, ADR-0017 or ADR-0020 when the corresponding change
  is accepted. Until then those decisions stand:
  - [ADR-0020](0020-governed-application-composition.md) keeps one build per Module in each immutable
    composition revision. Decision 15 retains that rule but admits several complete revisions in
    one Environment and CoreSDK cohort. Its absence-means-not-installed rule applies to the selected
    revision, not all revisions or stored artifacts. Both points must be explicit in the partial
    supersession. ADR-0020 treats every module as first-party code in one browser realm with no
    further trust tier; that stays in force until Tenant Modules are
    designed. Its strict shared-singleton rule already covers decision 14. ADR-0020 also requires
    explicit, audited promotion. Decision 15 permits an operator to authorize a channel to follow
    qualifying builds. Each automatic move remains a validated, audited promotion under that policy.
  - Decision 15 must be reconciled with ADR-0020, which rejects Tenant-pinned application versions,
    with [ADR-0017](0017-commerce-application-boundaries.md), which rejects customer-pinned product
    versions, and with the Build Revision term, which is not a customer-selectable product version.
    Decision 15 keeps one part of their intent: a Tenant never selects the version of a Platform
    Module. Attaching a Release Channel to a Tenant or to a group of people, and letting a Tenant
    select the versions of its own Tenant Modules, still contradicts them.
  - ADR-0020 pins one browser document to one composition revision, lets a routine upgrade take
    effect only on a full reload or a new document, never uses Module Federation forced replacement,
    and rejects runtime hot-swap because it can silently change the code serving an active document.
    Decision 15 replaces that rule. The person is shown that a new version exists, and the running
    version is replaced inside the open document: when the person accepts it, at their next
    navigation for a compatible version if no form has unsaved input, and always when a Coordinated
    Cutover retires the loaded selection, including a breaking contract without further migrations.
    Decision 15 keeps one part of ADR-0020's intent: a document never runs a mix of two selections.
    Before Phase 2 implements that changed runtime policy, reconcile the matching rules in
    `app/docs/architecture/DEPLOYMENT.md`, `app/docs/architecture/MODULE_ENTRYPOINTS.md` and
    `app/docs/architecture/MICROVERTICALS.md` in the same change. They are not silently superseded
    by Phase 1 SDK work or while this ADR is Proposed.
  - Decision 8 changes ADR-0017 and ADR-0014, under which Commerce owns its portal realm. Linking a
    member to a Party leaves the Party Registry as the owner of shared identity
    ([ADR-0015](0015-party-registry-owns-shared-identity.md)).
  - Decision 5 allows an exception to [ADR-0004](0004-postgres-canonical-neo4j-projection.md), which
    makes PostgreSQL canonical for operational facts. ADR-0004 is amended before the first Module
    uses that exception.
- [ADR-0007](0007-no-product-ai-in-v0.md) keeps the Vibe Module out of V0 and still does.
  [Product](../PRODUCT.md) already names Tenant Modules as a target for what follows V0.