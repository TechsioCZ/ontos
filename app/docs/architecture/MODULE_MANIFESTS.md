# OntOS Module Manifests

An OntOS Module Manifest is a validated capability contract. It is data, not an executable plugin or an UltraModern deployment inventory.

## Identity

- `appId` is the hyphenated UltraModern topology identity of a deployment. It remains the Module Federation remote identity, deployment lookup key, and exact Shell gateway JWT audience.
- `moduleId` is the stable dotted OntOS capability identity. It owns Actions, Policies, resources, events, Outbox producers and consumers, and `core.tenant_module_states.module_key`.
- `implementationId` is the target identity of one catalogued implementation of a `moduleId` ([ADR-0017](../../../docs/adr/0017-commerce-application-boundaries.md)). The current manifest and catalog do not serialize or select it; treat the sole implementation as implicit `standard`. Do not hand-add an unvalidated field or simulate selection with customer branches, environment flags, duplicate `moduleId` values, or allowlist aliases.
- These identities may happen to contain equal text, but their roles never become interchangeable.

## Five layers

1. Generated topology and an environment overlay enumerate deployable services and their delivery metadata. Topology is delivery inventory, not runtime composition authority.
2. The owner-authored `vertical.manifest.ts` contains an Effect Schema-validated value referencing real typed Actions, Effect API values, Module Federation component values, payload Schemas, and plain public descriptors.
3. The owning build emits a deterministic versioned JSON deployment contract, including only safe semantic Shell contribution bindings.
4. A governed Application Composition revision pins the approved deployment contract and Module Federation manifest for each installed module. A reachable service cannot install or promote itself.
5. `vertical.registration.ts` binds private executable Actions, pages, components, APIs, search, reports, and workers for the owning process. Only safe descriptors may be projected into the deployment contract.

Tenant activation is separate from installation. Application Composition installs an approved capability; tenant module state decides whether that installed module is active for a tenant and never selects an artifact version.

## Boundaries

Synchronous calls use the provider's generated Effect BFF client, public components use generated Module Federation wrappers, and asynchronous communication uses published schema-only Outbox contracts. Executable Actions, Policies, workers, migrations, routes, repositories, search implementations, and report implementations stay owner-local.

Runtime discovery settles each promoted deployment independently: an invalid deployment is reported as incompatible without removing unrelated healthy deployments. Authoritative state takes precedence over a stale fetched contract. A subscription may name a producer that is not installed; it remains dormant until matching messages can exist.

Required Core capabilities and the Shell contribution ABI are explicit versioned compatibility claims in Application Composition. External system readiness and module-owned setup remain private implementation concerns and are not generic activation gates.

Owner-authored dependency declarations use the schemas in [module-dependency-contracts.ts](../../packages/core-runtime/src/modules/module-dependency-contracts.ts). Intrinsic requirements alone contribute installation DAG edges. Operation requirements identify the consuming entrypoint, owner-defined branch condition, provider's concrete public operation/version and required evidence meanings; Core does not evaluate business selectors. A legitimate local branch or an accepted owner-issued proof does not acquire an extra HTTP call merely because other branches use a provider.

API record identities are public metadata, not authentication credentials. A schema-only API declaration cannot prove that a receiving handler dispatches the claimed registration; required acceptance includes actual generated receiving/default-factory evidence. A declared requirement never falls back to format equality, artifact-digest equality or module presence when the required operation/version is unsupported. The versioned Core capability claim for this declaration/enforcement contract must be required by adopting modules and advertised only by a kernel that actually implements the supported closure paths. Declaration source alone is not executed installation, activation or entrypoint acceptance.

## Application Composition

The contract is [ADR-0020](../../../docs/adr/0020-governed-application-composition.md). The validator checks the revision's format; it does not assign or reserve revision identities. The publisher in [#374](https://github.com/TechsioCZ/ontos/issues/374) must bind each revision to immutable canonical bytes and reject conflicting publication before advancing the active pointer.

Core validates the dependency-closed module graph without learning its business meaning. A module activates only when one selected implementation and every required dependency are installed, compatible, healthy, and active. Customer Configurations select only modules and explicit implementations permitted by the composition.

Dependency enforcement never authorizes private imports, shared repositories, shared business transactions, or direct table access. A dependency outage produces an explicit unavailable/degraded result for the affected entrypoint without rewriting persisted module states; unrelated modules remain operable.

## Pages

A generated page is loaded only after the authenticated Shell/Core gateway resolves that exact governed page entrypoint. Private metadata alone is not an authentication mechanism. Dynamic page contributions do not create ordinary `navigation` contributions because a route template is not a usable destination.

## Documentation authority

Repository-level product semantics and the app-local implementation contract agree that OntOS Business Modules preserve independently deployable MicroVertical seams. Proposed historical ADRs remain decision history and do not override this app-local implementation rule. If future product vocabulary and implementation guidance diverge, update both explicitly rather than silently selecting one generation.
