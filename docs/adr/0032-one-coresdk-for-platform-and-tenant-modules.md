---
status: accepted
---

# ADR-0032: One CoreSDK for Platform and Tenant Modules

Accepted target architecture. None of it is implemented yet. Acceptance does not settle Tenant-only
direction or deferred choices. [Roadmap #1754](https://github.com/TechsioCZ/ontos/issues/1754) owns
the delivery order and the evidence that qualifies each decision.

## Context

OntOS modules are written in several styles. A neutral kernel exists (`@app/core-runtime/sdk`:
`call` and `transaction`), but only governed reads use it; Actions and Outbox Workers use earlier
forms. A module states one fact in several generated files, and a module has no way to declare an
inbound endpoint, a schedule, or an external connector, so those live in the Shell or as private
loops.

Two requirements shape the boundary. Modules will be delivered through Module Federation for both
browser and server code. Tenants will later author their own modules, mostly through the Vibe
Module, and those modules must be created, versioned, reverted, and deleted without a product
release. Module Federation, replacement of a running version inside an open document, and future
Tenant authoring shape the CoreSDK's contracts from the start, whatever the order of delivery.

## Decision

"The first CoreSDK version" means the scope of this ADR outside its deferred points, whatever the
order of delivery. It is not a delivery phase. SDK V1 is the first delivery. It is smaller than that
scope, and roadmap #1754 says what it leaves for later.

Tenant Modules come later. A decision that concerns only Tenant Modules is direction, settled when
Tenant Modules are designed, and accepting this ADR does not settle it. That covers decisions 11 and
12, Module Replacement in decision 9, the Tenant Module part of decision 16, and denial by the
Module Runtime in decision 3.

### Authoring

1. **One CoreSDK.** Platform Modules and Tenant Modules are authored against the same CoreSDK, the
   same kernel (`call`, `transaction`), and the same Module Definition. Actions and Outbox Workers
   move onto the kernel, and the earlier authoring forms are removed. A Tenant Module differs from a
   Platform Module in what it is granted, never in how it is written.
2. **A closed vocabulary.** A Module declares only what the CoreSDK vocabulary names. The list below
   is authoritative, the [glossary](../contexts/ontos/CONTEXT.md) explains its terms, and adding an
   item is a Core change.
   - What a Module publishes: Resources, Actions, reads, Published Events, interface contributions
     such as pages, navigation entries, and public components, Interface Slots, and its search
     declarations, meaning its Search Sources and, where it has them, its search providers.
   - What it receives and runs: Outbox Workers, schedules, and Inbound Endpoints.
   - What it needs: other Modules' public operations, settings, a Module Audience, and its outside
     dependencies.

   Search meaning and behavior belong to OntOS Core Search and to the consumer Modules OntOS Search
   and Commerce Search, not to this vocabulary. The build derives a Module's Search registrations
   from its search declarations, and Core Search authorizes them, so a new Module becomes searchable
   from its Module Definition alone. A public component is one kind of interface contribution, not a
   name for every private UI helper. Any Module may call another Module's public operations and
   embed its public interface contributions through the same contracts.
3. **Enforce on types, with Effect, from declared values.** The CoreSDK reuses Effect Schema, Layer,
   requirements, and typed errors so that a Module that violates its own declarations does not
   compile. Each outside dependency (a datastore, an external host, a secret) is declared once as a
   value in the Module Definition, by Platform Modules too. Types are derived from those values and
   check the wiring. Platform Module code uses declared access through the CoreSDK. The kernel
   refuses access the Module did not declare, and lint rejects code that goes around the CoreSDK.
   For Platform Modules that is the enforcement in SDK V1. OntOS owns that code, and V1 aims at
   consistency before hardening. It does not confine code inside the process, so it does not stop an
   imported library. Denial from outside the Module's code, by the Module Runtime, is required
   before any Tenant Module runs and is designed with Tenant Module isolation (decision 11).
4. **Codesmith stays; rules, blueprints, and derived outputs are kept apart.**
   - Rules every Module must keep (authorization, idempotency, recovery, audit, revision checks,
     delivery) are CoreSDK code that the kernel applies. They are never generated into a Module, so
     they cannot fall behind.
   - A Module Blueprint generates business structure once. The author owns that code afterwards, and
     regeneration never overwrites it. A blueprint change reaches an existing Module only as a
     codemod with a reviewable diff.
   - The manifest, the runtime registration, the provider contract package, and the Module
     Federation exposes are build outputs derived from the Module Definition. They are not checked
     in and not hand-edited.
   - Only the trusted build produces what ships. No author, human or AI, supplies a manifest, a
     registration, or a contract.
   - Every Codesmith operation can be called by a program and changes the Module Definition
     directly. An AI author can therefore be limited to Codesmith operations for a Module's
     structure, while the bodies of handlers and pages stay free to write. Whether the Vibe Module
     applies that limit is decided with the Vibe Module.
   - Database migrations are authored source and immutable once applied. The source of every
     immutable Module version is retained so that the version can be rebuilt.

### Data and outside systems

5. **The governed PostgreSQL store is the default.** A Module may call an external service directly,
   so that Core is not the path for all load. Owning a datastore other than the governed store is a
   capability the design allows for; supporting other databases is not planned now. Either is a
   declared and justified exception, not a standard choice.
6. **Canonical facts stay in the governed store.** Resources that other Modules reference and
   Published Events are committed there, where the kernel commits state, event, and audit together.
   A Module's own datastore holds data that no other Module references.
7. **Inbound Endpoints and Published Events are Module vocabulary.** A request from outside OntOS
   arrives at an Inbound Endpoint that the owning Module declares, not at a handler in the Shell. A
   Module reacts to another Module's Published Event through an Outbox Worker it declares. An
   Outbound Webhook is Tenant configuration over a Published Event. It needs no Module code and is
   not another declaration in the closed vocabulary.
8. **A Module Audience is a CoreSDK capability.** A Module that serves people outside the staff
   Shell, such as a game with a minimal registration, declares a Module Audience: who may register,
   which details are collected, and which login methods are offered. Core runs registration, login,
   sessions, and account recovery for it on BetterAuth, so that the login methods BetterAuth offers
   can be supported. Any Module may declare one in the first CoreSDK version, and a member can
   register, sign in, use an authorized Module operation, and sign out without gaining staff access.
   - A Module Audience exists per Tenant and is isolated. Its members are kept apart from staff and
     from every other Module Audience. The same e-mail address registered in two Module Audiences is
     two separate accounts.
   - Each member is a Principal, so authorization and audit run through the same Core checks as for
     staff. A member never holds a staff Role.
   - Core creates the storage of a Module Audience from one template when the Module is installed. A
     Module writes no migration for it.
   - The declaring Module receives operations and interface primitives with which it can build a
     management interface for its members.
   - A member can be linked to a Party of the same Tenant in the Party Registry, so that one real
     person in two Module Audiences of that Tenant shows as one Party. Members in different Tenants
     are never linked to one Party.
   - Every Module Audience publishes the same standard Published Events, which any analytics Module
     can consume.
   - The Commerce Portal customer login is the first Module Audience. SDK V1 generalizes that
     existing login and moves it onto a Module Audience, and no customer registers again. This
     changes who runs the realm and the customer session that
     [ADR-0017](0017-commerce-application-boundaries.md),
     [ADR-0014](0014-authenticated-principal-session.md),
     [ADR-0034](0034-commerce-storefront-api-edge.md), and
     [ADR-0035](0035-delegation-for-signed-in-shop-customers.md) gave to Commerce.

### Platform and Tenant Modules

9. **Platform Modules are closed to per-Tenant modification.** A Tenant builds a Tenant Module on a
   Platform Module's public contract or, where the Platform Module is marked replaceable, uses a
   Module Replacement. Dependants bind to a Module Contract Identity, not to its implementation. The
   first CoreSDK version makes that identity explicit. Module Replacement itself comes later.
10. **A Platform Module can be extended in exactly two ways in the first CoreSDK version.** Another
    Module reacts to its Published Events, or shows a public component in an Interface Slot the
    Platform Module offers. Referring to its Resources by ResourceRef does not modify them and is
    not a third way. Custom fields on a Platform Module's Resources come later.
11. **A Tenant Module's server code runs in its own Module Runtime**, apart from Core, the Shell,
    and every other Module. How a Tenant is charged for it is outside this decision.
12. **Isolation of a Tenant Module's interface in the browser is deliberately not designed now**,
    because the Vibe Module is still far away. Running that interface in a sandboxed frame on its
    own origin was proposed and rejected. Isolation is revisited before Tenant Modules ship.

### Runtime and delivery

13. **Module code is runtime-neutral, and SDK V1 runs on Node.js on Zerops.** The portable CoreSDK
    entry does not assume Node.js. Bun, Cloudflare Workers, and other hosts may become targets
    later. None is part of V1. Module Federation is required for browser and server code. It must be
    a native capability of UltraModern.js, and OntOS carries no patch, wrapper, or fork of framework
    behaviour for it. Federation is qualified separately, with real emitted builds on the host.
    Running the CoreSDK on Zerops does not wait for it.
14. **One version of the shared foundations.** One CoreSDK version pins exactly one version of
    Effect, React, and the design system. Each is a Module Federation shared singleton, and
    admission to the Application Composition rejects a Module built against another version. Inside
    one runtime that is one shared instance; between runtimes it is the same pinned version.
15. **Several immutable versions of one Module may be live in one deployment, selected through
    Release Channels.** [ADR-0033](0033-release-channels-and-version-transitions.md) records how
    versions are selected, checked for compatibility, and replaced. The CoreSDK provides what that
    needs from Module code. What a person has entered in a form lives in the form model of the
    CoreSDK, outside the Module's components, and every Module form uses that model. Module code
    starts its work in CoreSDK-owned scopes, so the CoreSDK can stop, fence, and replace conforming
    Module work.
16. **A failing Tenant Module build does not veto a CoreSDK upgrade.** Before an Environment moves,
    every SDK-authored Platform Module must pass on the new CoreSDK, even if no channel selects it.
    A Module that still uses an earlier authoring form must satisfy the new shared-foundation,
    wire-contract, and admission checks, but does not have to change its authoring form in that
    move. A Tenant Module that still fails after the automatic codemod does not hold the Environment
    back. Its Tenant receives a highly visible warning, before the move, that the Module will stop
    on the new CoreSDK version unless OntOS repairs it with an agent. A Module still failing at the
    move stops, because decision 14 admits no Module built against another version. This concerns
    build failure only. Unresolved external effects follow the safety rule of
    [ADR-0033](0033-release-channels-and-version-transitions.md) decision 11 and can postpone the
    upgrade.

### Interface

17. **The design system is the only interface surface.** The CoreSDK re-exports `@techsio/ui-kit`,
    so that one version is enforced and shared correctly through Module Federation, and a Module
    imports interface components only through the CoreSDK. There is no separate administration
    interface package: a piece generic enough for every Module belongs in the design system or in
    the CoreSDK itself.
18. **Themes are runtime data attached to a Tenant.** A theme is never hardcoded into a build. It is
    applied at runtime and can be swapped without a rebuild or a redeployment. It provides a light
    mode, a dark mode, or both. A Module follows its Tenant's theme. It may alter that theme or
    bring its own for its interface, but no such override is configured by default.
19. **The staff Shell is the first interface host.** A public component receives everything through
    its declared props and the CoreSDK and never reaches into the Shell, so another host can show it
    without the Shell. Channel Applications later become Modules, which is outside the first CoreSDK
    version. MCP Apps are a later interface host, through which outside agents that support them,
    such as ChatGPT, show a Module's public components. The first CoreSDK version must allow this
    and neither builds nor tests it.
20. **One Business Module remains one MicroVertical**
    ([ADR-0016](0016-independently-deployable-microverticals.md)), and all Modules identify their
    Resources with the same ResourceRef scheme
    ([ADR-0006](0006-explicit-domain-tables-plus-resource-ref.md)).

### Proving the design

21. **Proving the design.** The design is proven on three Modules chosen to differ as much as
    possible. Projects is small and has an interface. Payment has the hardest server side, with
    provider notifications, schedules, and recovery. A new Tagging Module extends other Modules
    without changing them. Together they test whether one authoring model serves all three. [Roadmap
    #1754](https://github.com/TechsioCZ/ontos/issues/1754) owns the delivery order and the evidence
    for each decision.

### Package and migration

22. **The CoreSDK is its own package, `@ontos/sdk`.** It has a small public surface for authoring,
    interface, and testing, apart from Core's internals. A Module imports nothing else from Core.
    The package lives in this repository and is published to a registry only when the first Module
    is built outside it.
23. **Modules migrate one at a time.** During migration, migrated and unmigrated Modules keep
    talking over unchanged wire contracts, owning Module IDs, and ResourceRefs, so no Module waits
    for another. The target has declared calls between Modules and no earlier authoring form.

### The shape of a Module Definition

24. **A declaration is a named class in its own file, and its handler is in a separate file.** The
    class holds data only: its key, its schemas, its typed errors, its access rule, and the lists of
    what its handler may call, use, and publish. The handler is created from that class and takes
    every type from it, so an author writes no type annotation. A handler that calls an operation,
    reads a setting, uses an outside dependency, or publishes an event that its declaration does not
    list does not compile. The Module Definition is one class that lists the declarations of the
    Module. Separate declaration files allow parallel type checking and linting, but taking handler
    types from their declarations requires type inference across files.
    - A page or a component is bound to its declaration in the same checked way as a handler, not
      named by a path in a string.
    - A call that writes declares the read through which its outcome is recovered.
    - An Inbound Endpoint declares a verification policy that the kernel enforces. For a provider
      callback it is a signature, a shared secret, or an untrusted notification that only triggers
      an authenticated provider lookup and is never evidence of a business outcome. For a public API
      it is an authenticated API client and, where the route needs one, a signed-in member of a
      Module Audience. That policy decides whom the handler acts as, and a missing or failed member
      session never falls back to the client alone. Every public route is declared explicitly. The
      Storefront API states its routes once, in an Effect HttpApi definition
      ([ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md)).
    - Every declaration has a checked owning Module ID and a stable wire key, and migration
      preserves both.
    - A handler cannot write a Resource owned by another Module. The Resource declaration carries
      its owning Module in its type. Before granting persistence, Core binds execution to the
      registered owner and verifies that the Resource belongs to that owner. An author-supplied
      owner string is not authority, and what static checking cannot see stays the job of the
      trusted runtime boundary.
25. **A provider publishes references, never its declaration classes.** For every public operation,
    Published Event, and public component, the trusted build produces a reference: its schemas as
    runnable code, its types, and a machine-readable description. Another Module imports only
    references. The settings, outside dependencies, and handlers of a provider never leave it, which
    publishing the declaration classes would not guarantee. Public error types and schemas therefore
    live in files that import nothing private.
26. **An explicit, checked list binds handlers to declarations, and the build generates it.** A file
    name never decides which handler runs. A missing, duplicated, or orphaned handler fails the
    build. The list is a build output like the registration in decision 4, so a Module keeps one
    authored list, its Module Definition, and there is no second authored list to keep in sync.

## Deferred

Each decision above names what it leaves for later. Two deferred points need more than that.

- Tenant Modules. Open are their Module Runtime and browser isolation (decisions 11 and 12), the
  state a Tenant Module enters when it stops under decision 16, and where their source lives. The
  Product Owner leans towards files that OntOS itself stores and versions.
- Audience-specific retention and physical deletion on destructive Module uninstall or Tenant
  deletion. They need their own approved lifecycle design. Until then the first CoreSDK version
  invents no retention rule, and an installation change erases no accounts, Party links, or audit.
  Current Core access revocation, privacy, and evidence obligations still apply, and a removed or
  inactive Module or Tenant cannot grant an active Audience session.

## Considered options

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
   Accepted. The trusted build is the rule for every author, and Codesmith operations make it
   possible to limit an AI author further.

**The shape of a Module Definition.**

1. **Contract first.** Every declaration is a plain value in a contract folder, and handlers are
   bound to those values in a separate implementation folder. Not chosen on its own.
2. **Co-located.** A declaration and its handler are one value in one file, and a build step strips
   the handlers to produce what other Modules import. Not chosen on its own.
3. **A class for every declaration, with separate handlers.** Chosen as the base.
4. **That base with two changes (decisions 24 to 26).** Accepted. A provider publishes references
   instead of its declaration classes, so its settings and dependencies stay private. An explicit,
   checked handler list replaces binding by file name.

## Consequences

- The shared foundations move together, so a CoreSDK upgrade means new builds. Retaining source
  (decision 4) lets OntOS rebuild a selected version against new shared foundations without changing
  which source the operator chose. Decision 16 says what happens to a Tenant Module that fails.
- What crosses a boundary between two runtimes is a serialized contract: operation schemas, typed
  outcomes, ResourceRefs, events, and interface contribution contracts. Live Effect values, Layers,
  and transactions do not cross it.
- Types prove that a Module's wiring matches its declarations. They do not confine code that ignores
  the CoreSDK. Confinement of a Tenant Module is the job of its Module Runtime.
- The contract check stops comparing generated files with their source. It compares a candidate
  public contract with the released one and reports what changed.
- This ADR partially supersedes three accepted ADRs, only in the points named here.
  - [ADR-0017](0017-commerce-application-boundaries.md) and
    [ADR-0014](0014-authenticated-principal-session.md) let Commerce own its portal realm. Decision
    8 makes a Module Audience a Core-run realm that any Module can declare, and the Commerce Portal
    customer login is the first one. Linking a member to a Party leaves the Party Registry as the
    owner of shared identity ([ADR-0015](0015-party-registry-owns-shared-identity.md)).
  - [ADR-0004](0004-postgres-canonical-neo4j-projection.md) makes PostgreSQL canonical for
    operational facts. Decision 5 allows a declared exception, and ADR-0004 is amended before the
    first Module uses it.
- [ADR-0020](0020-governed-application-composition.md) still treats every module as first-party code
  in one browser realm with no further trust tier, until Tenant Modules are designed. Its strict
  shared-singleton rule already covers decision 14. ADR-0033 records where the version rules of
  ADR-0020 and ADR-0017 change.
- [ADR-0007](0007-no-product-ai-in-v0.md) keeps the Vibe Module out of V0 and still does.
  [Product](../PRODUCT.md) already names Tenant Modules as a target for what follows V0.
