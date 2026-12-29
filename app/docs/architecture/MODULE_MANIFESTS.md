# OntOS Module Manifests

An OntOS Module Manifest is a validated capability contract. It is data, not an executable plugin or an UltraModern deployment inventory. A V0 MicroVertical deployment currently admits exactly one `business_module`. The schema vocabulary reserves `foundational_module` and `system_module`, but current authored-manifest validation does not deploy them through this MicroVertical path.

## Identity

- `appId` is the hyphenated UltraModern topology identity of a deployment. It remains the Module Federation remote identity, deployment lookup key, and exact Shell gateway JWT audience.
- `moduleId` is the stable dotted OntOS capability identity. It owns Actions, Policies, resources, events, Outbox producers and consumers, and `core.tenant_module_states.module_key`.
- Target `implementationId` is the stable explicit identity of one catalogued executable implementation of a `moduleId`, for example `standard` or `tenant-a`. Compatible alternatives may share a `moduleId`; different public semantics require a different `moduleId`.
- These identities may happen to contain equal text, but their roles never become interchangeable.

For example, deployment `property-registry` may publish module `property.registry`.

The `implementationId` split is an accepted target contract from ADR-0017, not a claim about the current schema. The current V0 manifest/catalog still admits one implementation per `moduleId` and does not yet serialize or select `implementationId`. Until Codesmith, Effect Schemas, topology, catalog validation, Customer Configuration, and tests are extended together, treat the sole implementation as implicit `standard`; do not hand-add an unvalidated field or simulate selection with customer branches, environment flags, duplicate `moduleId` values, or allowlist aliases.

## Five layers

1. Generated topology and an environment overlay enumerate deployable services and their delivery metadata. Topology is delivery inventory, not runtime composition authority.
2. The owner-authored `vertical.manifest.ts` contains an Effect Schema-validated value referencing real typed Actions, Effect API values, Module Federation component values, payload Schemas, and plain public descriptors.
3. The owning build emits a deterministic versioned JSON deployment contract, including only safe semantic Shell contribution bindings.
4. A governed Application Composition revision pins the approved deployment contract and Module Federation manifest for each installed module. Candidate validation rejects cross-module contradictions before explicit promotion; a reachable service cannot install or promote itself.
5. `vertical.registration.ts` binds private executable Actions, pages, components, APIs, search, reports, and workers for the owning process. Only safe descriptors may be projected into the deployment contract.

Tenant activation is separate from installation. Application Composition installs an approved capability; tenant module state decides whether that installed module is active for a tenant and never selects an artifact version.

## Network and artifact contract

Every MicroVertical deployment serves the immutable document at `/.well-known/ontos-module-manifest.json`. The document uses schema version `2`, media type `application/json`, `Cache-Control: no-cache`, a strong build-marker ETag, and is limited to 1 MiB. The publisher observes it with a bounded fetch and exact deployment `appId` matching, then supplies that evidence to pure candidate validation before promotion. Contract URLs must use HTTPS except loopback HTTP during development. Candidate validation requires HTTPS unless the publisher supplies `environment: 'development'` in trusted evidence, never in the candidate itself. Omitted environment evidence keeps HTTPS required for both deployment contracts and Federation manifests. Credentials, fragments, unsafe schemes, and duplicate normalized URLs are forbidden. The current Shell loader still uses the generated topology allowlist as a compatibility bridge until Application Composition publication and runtime loading are wired in follow-up work.

The document may describe identity, activation, public Actions/API/components, resources, public events, search, reports, and schema-free Outbox subscriptions. It must never contain a function, Effect program, React component, handler, Policy, migration, executable route definition, repository, database metadata, source path, import/export specifier, fixture, test, secret, or arbitrary private runtime value. The routing exception is limited to normalized root-relative path templates on a governed Shell page or view. They are data, never executable owner route definitions or remote sources.

Shell contributions bind stable navigation/page, public-component, API-backed resource detail and timeline, search, report, and media targets to descriptors already owned by the same manifest. They may contain semantic keys, ordering, grouping metadata, and the bounded address data below, but never absolute URLs, import specifiers, remote strings, functions, schemas, executable routes, or source paths. Candidate promotion validates the complete proposed composition and rejects it when one binding is missing, duplicated, cross-owned, or role/access incompatible. Runtime discovery then settles each promoted deployment independently: an invalid deployment is reported as incompatible without removing unrelated healthy deployments.

### Staff addresses

[ADR-0043](../../../docs/adr/0043-stable-staff-addresses.md) separates a bookmark from the renderer, authorization and menu. `routePath` is the canonical staff template. Keep it when moving an implementation or sidebar entry. `rendererPath` may specify a different path for the same pinned owner's SSR fragment with exactly the same named parameters. It is not a second staff URL. An `entrypointOnly` page retains its governed entrypoint but publishes no address, navigation item, record destination, search destination or view.

For an intentional rename, declare all previous templates in `redirectFrom` on the **current** page or view, never as other pages. Parameters must match by name and order. A directory view with `detail: true` reserves `/:id` under its current and former names. Candidate validation rejects duplicate claims and overlapping moves, including a static page capturing an old detail ID. An authorized request for an old address gets a single redirect to the current address with its language, encoded parameters and query. The redirect never selects a renderer, tenant, company or permission. Keep a test of the literal bookmarked addresses when transferring ownership.

## Import and execution boundaries

Shell/Core and ordinary MicroVertical consumers must not statically import another deployment's `vertical.manifest.ts`, `vertical.registration.ts`, or private source. Synchronous calls use the provider's generated Effect BFF client, public components use generated Module Federation wrappers, and asynchronous communication uses published schema-only Outbox contracts. Executable Actions, Policies, workers, migrations, routes, repositories, search implementations, and report implementations stay owner-local.

The strict candidate catalog rejects unsupported schema versions, deployment/manifest identity mismatch, duplicate app or module IDs, mismatched Outbox consumer ownership or entrypoints, and duplicate worker keys before promotion. Runtime discovery excludes every claimant involved in a global identity or worker-key contradiction while preserving unrelated healthy deployments. Each installed deployment remains visible with an authoritative `disabled` or `revoked` state, or a typed transient `timeout`, `unavailable`, or `incompatible` diagnostic. Authoritative state takes precedence over a stale fetched contract. A degraded runtime result is never cached; discovery is retried, and only a fully healthy result is cached for its immutable allowlist/composition revision. No persistent last-known-good contract is selected automatically. A subscription may name a producer that is not installed; it remains dormant until matching messages can exist.

Required Core capabilities and the Shell contribution ABI are explicit versioned compatibility claims in Application Composition. External system readiness and module-owned setup remain private implementation concerns and are not generic activation gates.

Owner-authored dependency declarations use the schemas in [module-dependency-contracts.ts](../../packages/core-runtime/src/modules/module-dependency-contracts.ts) and the existing manifest/private-registration validation. Intrinsic requirements alone contribute installation DAG edges. Operation requirements identify the consuming entrypoint, owner-defined branch condition, provider's concrete public operation/version and required evidence meanings; Core does not evaluate business selectors. A legitimate local branch or an accepted owner-issued proof does not acquire an extra HTTP call merely because other branches use a provider.

Public operation compatibility claims reuse the actual Action or Read descriptor's version and bind it to an operation in the owner's declared API. API record identities are public metadata, not authentication credentials. The safe projection is an owner-authored compatibility claim; a schema-only API declaration cannot prove that a receiving handler dispatches the claimed registration. Required acceptance includes actual generated receiving/default-factory evidence. Owner-local registered Actions must not be advertised as public HTTP operations solely because they appear in the Core registration inventory.

Keep these operation claims separate from ADR-0020's provisional module-level public-contract identity and deployment-format version. A declared requirement never falls back to format equality, artifact-digest equality or module presence when the required operation/version is unsupported. The versioned Core capability claim for this declaration/enforcement contract must be required by adopting modules and advertised only by a kernel that actually implements the supported closure paths. Declaration source alone is not executed installation, activation or entrypoint acceptance.

## Application Composition contract

The provider-neutral Effect Schema and pure candidate validator are defined by [ADR-0020](../../../docs/adr/0020-governed-application-composition.md). The stage deployment adapter publishes the observed active composition for server-side consumers; live Shell loading remains a follow-up slice, so this contract does not change runtime loading yet.

The validator checks the revision's format; it does not assign or reserve revision identities. The publisher in [#374](https://github.com/TechsioCZ/ontos/issues/374) must bind each revision to immutable canonical bytes and reject conflicting publication before advancing the active pointer.

A continuously delivered Application Composition owns a dependency-closed DAG of Foundational and Business Module Contract Identities and their permitted implementations. Core validates that graph without learning its business meaning. Installation, activation, and entrypoint execution preserve dependency closure: a module activates only when one selected implementation and every required dependency are installed, compatible, healthy, and active. Customer Configurations select only modules and explicit implementations permitted by the composition.

Each composition entry carries exact deployment identity, immutable artifact URLs plus digests, public-contract identity, allowed Shell contributions, required Core capabilities, Shell ABI, and shared-singleton requirements. The composition rejects missing, duplicate, incompatible, or unobserved identities before promotion.

The composition lists every deployed module, so a module absent from it is authoritatively not installed. A browser module pins its Module Federation manifest and complete expose surface, which must include every public component its deployment contract declares. An API-only MicroVertical is a server-only module (`federation.execution: 'server'`): it pins only its deployment contract, declares no public components, and requires no shared browser singletons. The Shell reports the Core-defined contribution ABI and its Core capabilities at `/.well-known/ontos-shell-runtime.json`; its strict shared singletons come from its own Module Federation manifest.

Dependency enforcement never authorizes private imports, shared repositories, shared business transactions, or direct table access. Typed API, public event, and Outbox communication preserves the deployment seams. A dependency outage produces an explicit unavailable/degraded result for the affected entrypoint without rewriting persisted module states; unrelated modules remain operable.

## Generator order

After UltraModern creates a topology-backed vertical, run the module-contract Codesmith generator before any business generator:

```bash
mise exec -- pnpm scaffold:module-contract -- --vertical property-registry --module property.registry
```

All later business generators read the generated module-ID marker and patch only explicit generator-owned slots. They fail without a consistent package, topology entry, manifest, and private registration.

Use the category generator before authoring each supported public artifact:

```bash
mise exec -- pnpm scaffold:microvertical-page -- --vertical property-registry --page overview --authorization protected [--access-risk routine|sensitive|critical] [--url /custom/path]
mise exec -- pnpm scaffold:public-component -- --vertical property-registry --name unit-card --authorization protected [--access-risk routine|sensitive|critical]
mise exec -- pnpm scaffold:module-api -- --vertical property-registry --name resource-api --authorization protected [--access-risk routine|sensitive|critical]
mise exec -- pnpm scaffold:search-provider -- --vertical property-registry --name unit-search --resource unit --authorization protected [--access-risk routine|sensitive|critical]
mise exec -- pnpm scaffold:report -- --vertical property-registry --name unit-inventory --resource unit --authorization protected [--access-risk routine|sensitive|critical]
mise exec -- pnpm scaffold:staff-index -- --vertical property-registry --name unit --resource unit --title name --legal-entity-scope required --exact-lookup true --field-grants-inexpressible false [--identifiers code] [--secondary kind] [--body description] [--repeated kind] [--list-access team,assigned] [--other-dimensions project-membership]
```

`scaffold:staff-index` contributes one resource type of the MicroVertical to the unified OntOS Search staff corpus. It registers the unit in `publicSurface.staffSearch` and generates `src/search/<name>.staff-index.ts`, the typed entry of one record and the Core staff writer operations (upsert, tombstone, backfill, begin and flip of a rebuild epoch). Everything only the owner knows (how a row becomes an entry, which transaction writes it, how a rebuild reads the owner) lives outside `src/search/`, in the owner's persistence or services, and calls the generated operations. The boundary check refuses any `src/search/*.staff-index.ts` that lacks the generator header.

An `--authorization protected` artifact carries an `accessDeclaration`; `--access-risk` (default `sensitive`) sets its risk tier and `--access-selectors` its record scopes. A search provider's manifest descriptor names the declaration key of its own governed search read in `accessKey`, so the Shell decides the provider through the same gate. The carrier contract is in [Granular Authorization](./AUTHORIZATION.md).

The page name is a stable lower-kebab identity, while `--url` is an optional complete root-relative canonical-path override. When `--url` is omitted, Codesmith derives `/<microvertical>/<page>` from the validated MicroVertical slug. For example, `--vertical contacts --page customers` produces canonical `/contacts/customers`; the locale-aware Shell router exposes it as `/cs/contacts/customers` or `/en/contacts/customers`. Never include a locale prefix in `--url`. A generated page is private and non-indexable, contains only its localized title, and is loaded only after the authenticated Shell/Core gateway resolves that exact governed page entrypoint. Private metadata alone is not an authentication mechanism.

An explicit page URL may mix lowercase kebab-case static segments with unique named parameter segments such as `/contacts/customers/:id/edit`. A parameter name starts with a lowercase letter and continues with letters or digits. Optional, repeated, wildcard, catch-all, encoded, query, fragment, origin, empty, dot, trailing-slash, and locale-prefixed forms are invalid. The serialized `routePath` retains the canonical `:id` spelling as bounded plain data; Codesmith maps it deterministically to the `[id]` filesystem segment used by both owner and Shell routers. Templates that differ only by parameter names collide. Ordinary static/dynamic siblings use static precedence; an address participating in a redirect cannot overlap another template.

Dynamic page contributions remain in `pages`, component ownership, private registration, Module Federation exposure, and the generated Shell lazy-client allowlist. They do not create ordinary `navigation` contributions because a route template is not a usable destination. The manifest never contains route values, loader functions, imports, private source paths, or executable matching code.

## Documentation authority

Repository-level product semantics and the app-local implementation contract agree that OntOS Business Modules preserve independently deployable MicroVertical seams. Proposed historical ADRs remain decision history and do not override this app-local implementation rule. If future product vocabulary and implementation guidance diverge, update both explicitly rather than silently selecting one generation.
