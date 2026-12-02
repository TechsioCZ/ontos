# CoreSDK handoff before the three-phase roadmap

> Historical snapshot. This is not the current delivery order.

Saved on 2026-11-29 from [PR #1750](https://github.com/TechsioCZ/ontos/pull/1750). The PR head was `f13389ed4238be1f64ea6442f92028b768a90c7e`.

The Product Owner subsequently separated SDK development and full migration, Module Federation repair and proof, and Federation management into ordered phases. This file preserves the earlier PR description verbatim below.

[SDK design](https://github.com/TechsioCZ/ontos/blob/f13389ed4238be1f64ea6442f92028b768a90c7e/docs/adr/0032-one-coresdk-for-platform-and-tenant-modules.md) · [Shared terms](https://github.com/TechsioCZ/ontos/blob/f13389ed4238be1f64ea6442f92028b768a90c7e/docs/contexts/ontos/CONTEXT.md) · [Composition work #368](https://github.com/TechsioCZ/ontos/issues/368)

## Why the change

Record one CoreSDK design and a delivery plan that proves its contracts, runtime controls and upgrade behavior before OntOS migrates its Modules.

## Special things to note

- This PR changes documentation only. ADR-0032 is **Proposed**. Implementation still needs explicit approval.
- **Zerops/Node has not proved the required network, secret and datastore controls.** Prove those controls outside Module code before adopting the kernel broadly. Types, Node flags and an SDK helper refusing a request do not establish that protection.
- Zerops is the first delivery target. Browser and backend Federation are required. Hosted Workers need their own qualification. This plan does not activate #174 or authorize a new service or deployment.

## Change outline

### One authored definition, generated delivery files

Each declaration is a data-only named class in its own file. Handlers and pages live in separate files and take their types from those classes.

```text
Module source
├── One Module Definition class
├── Published declarations
│   ├── Resources, Actions, Reads and Published Events
│   ├── Pages, navigation, public components and Interface Slots
│   └── Module Search
├── Work declarations
│   └── Inbound Endpoints, Outbox Workers and schedules
├── Dependencies
│   └── Public operations, settings, Module Audience, hosts, secrets and stores
├── Separate handlers and pages
└── Authored SQL migrations
```

The trusted build produces the registration, checked bindings and delivery files. Authors do not maintain a second manifest or registration list.

```mermaid
flowchart TD
    Source["Module source"] --> Build["Trusted build"]
    Build --> Refs["Other Modules receive public references<br/>Runnable schemas, types and descriptions"]
    Build --> Files["OntOS-owned S3 storage<br/>Immutable browser/backend files and build records"]
    Files --> Browser["Staff Shell<br/>Browser Federation"]
    Files --> Server["Owning Module Runtime<br/>Backend Federation and CoreSDK kernel"]
```

Public references exclude provider declaration classes, settings, outside bindings and handlers. Modules keep their existing owner IDs, wire keys and ResourceRefs. One Business Module remains one MicroVertical.

### Prove the risky parts first

No new SDK proof below has passed. The existing read kernel and local ownership/workerd experiments do not substitute for these tests.

```text
After approval:
  Run the real-schema authoring proof and Zerops host-control proof independently.
  If either fails, stop before kernel adoption.
  Build the shared kernel and trusted outputs.
  Bind an emitted Module to the tested host controls.
  Migrate Projects.
```

After Projects, complete version selection, shared capabilities, Payment and Tagging before the Zerops release. Hosted Workers qualify separately. Other Modules migrate only after the first release proof.

### Work and required tests

Each section names its owner, prerequisites and completion tests. These are future requirements, not claims about the current implementation.

<details>
<summary>Approval and shared ownership</summary>

After approval, the Core owner reconciles ADR-0004, ADR-0014, ADR-0017 and ADR-0020 with this design. The same change updates the deployment, Module entrypoint and MicroVertical guidance, plus the affected acceptance criteria under #368. Until then, the accepted ADRs stand.

One Core owner integrates shared schema, SDK exports and deployment changes before other owners consume them. A dependency allowing two tasks to start does not permit concurrent edits to those shared files.

</details>

<details>
<summary>A. Prove the authoring model</summary>

The SDK authoring owner starts after approval and owns `app/packages/sdk/`, its real-schema fixtures and workspace registration.

#### Build

- Define the closed vocabulary as named data-only classes, separate inferred handlers and one Module Definition class.
- Make the literal owner identity available before checking a handler. Keep contract identity separate from implementation and build identity.
- Use real Catalog schemas and both Commerce serialization cases: `portal-auth/enrollment-api.ts` and `apis/purchase-proposal-basis.ts` under `app/verticals/commerce-customer-context/shared/`.

#### Required tests

- Check a standalone handler, the complete Module Definition and generated bindings without author type annotations or `isolatedDeclarations`.
- Reject plain-object declarations, co-located business handlers, unknown declaration kinds and unbound pages or public components.
- Reject wrong inputs, results and Resource values; foreign writes/deletes; owner erasure and widening.
- Reject unlisted calls, settings, outside dependencies and events; a write without its recovery Read; missing, duplicate and orphaned handlers.
- Each negative case fails for its intended reason. A file rename does not choose another handler. Existing ResourceRefs stay unchanged.
- Measure cold compilation and memory against trunk using the real fixtures in CI.

</details>

<details>
<summary>R0. Prove host controls on Zerops</summary>

The runtime owner starts after approval. This proof can run independently of A. B must wait for both.

- Identify and exercise a host-controlled mechanism for destination restrictions, secret isolation and datastore grants on the actual initial delivery path.
- Prove allowed access works and forbidden access fails outside Module code. A configured URL, inherited environment or broad database credential is not that mechanism.
- Reuse suitable existing service isolation and database identities where verified. Do not assume the parked #174 rollout.
- If the host cannot enforce the declarations, name the missing capability and revise the runtime approach before kernel adoption or migration.

R0 proves the host mechanism. R1 later proves that emitted Module declarations control it.

</details>

<details>
<summary>B. Put Reads, Actions and workers on one kernel</summary>

The Core owner starts after A and R0. It owns `app/packages/sdk/` and the `sdk`, `execution`, `actions` and `outbox` code in `app/packages/core-runtime/src/`.

#### Build

- Adopt the existing read kernel from #1513. Apply its trusted context, authorization, policy, revision checks, typed errors, idempotency, recovery, audit, transaction and delivery rules to Actions and workers.
- Keep these rules in SDK code. Do not generate copies into Modules.
- Provide the SDK authoring, UI and testing imports. Keep Node dependencies in selected adapters, outside the runtime-neutral SDK entry.

#### Required tests

- Exercise permission allow/deny, replay/conflict, crash/retry and rollback against PostgreSQL.
- Commit the Resource write, public event and success audit together. On failure, leave no partial business write or committed event; retain failure/denial evidence.
- Refuse forged owners, foreign Resources and matching-owner-string forgeries before persistence.
- Serialize contracts, outcomes and ResourceRefs across runtimes. Do not pass live Effects, Layers or transactions.
- Build a packed SDK-only consumer. Also reject private Core imports in migrated workspace Modules, including type-only and dynamic imports.
- Import and bundle the public runtime entry without mandatory Node builtins or globals.

</details>

<details>
<summary>C. Generate contracts, retain source and store immutable files</summary>

The build owner starts after B. It owns SDK build integration and the contract generation/check scripts under `app/scripts/`.

#### Build

- Derive manifests, registration, handler bindings, public references and Federation exposes from the Module Definition. Remove generated marker comments. Do not check derived files into source control.
- Generate bindings before development, check and trusted-build commands claim a complete implementation.
- Retain source, authored migrations, exact SDK/dependency/build inputs and immutable files. Publish the trusted Platform Module build inventory with named qualification sources.
- Record ordered migration hashes, SDK/library versions, provided/required contracts, stored formats, codecs, refinements and transformations. Distinguish source version from executable build identity.

#### Required tests

- Run all three command paths from empty generated output. Renaming a file cannot change handler selection.
- Pack and run public schemas without provider source. Check result/error types and transitive JavaScript, types and descriptions for private declaration classes, settings, bindings, handlers and error imports.
- Retrieve retained source and migrations. Reject a changed migration that was already applied.
- Identify the actual OntOS-owned S3-compatible store and its access/retention bindings. Put and retrieve verified manifests, browser/backend inputs and build records there.

Keep the package in this repository. Publish it to a registry only when a Module first builds outside the repository.

</details>

<details>
<summary>R1. Bind an emitted Module to its grants, settings and storage</summary>

The runtime owner starts after B and C, before D. It owns dependency binding, Core runtime `sdk`/`http`/`db` integration and generated Zerops grant/environment configuration.

Use C's emitted Module through the existing single-revision native admission path. Keep real backend Federation working. Do not wait on E's multi-revision loader or manually approve a test manifest.

#### Required tests

- Declared host, secret and datastore access succeeds. Both Module code and an imported library fail to use undeclared access through raw network, environment, files or a direct database client.
- The forbidden receiver is independently reachable. The host-held forbidden secret/store actually exists. Observe zero forbidden-host requests, no secret disclosure and no forbidden-store mutation.
- Include redirects and direct-address attempts. A declaration alone grants no access.
- Resolve a declared setting for the correct Tenant. Reject unlisted settings and return typed failures for missing/invalid values.
- Allow a declared, justified direct external call without routing all traffic through Core. Refuse ungranted or unjustified exceptions.
- Represent a private datastore exception without adding a second database driver. Cross-Module Resource targets and committed public events require canonical PostgreSQL records and audit. Private-only records cannot count as those facts.

Legacy code retains its accepted baseline until migration. It is not grant-qualified SDK code. New SDK-authored Modules cannot opt out.

</details>

<details>
<summary>D. Migrate Projects and prove legacy interoperability</summary>

The Projects owner starts after B, C and R1. It owns `app/verticals/projects/` and focused tests.

- Migrate create, Read and page behavior, then the small Module. Preserve `projects.core`, `projects.project`, permissions and stored ResourceRefs.
- Drive create, governed Read, denial and replay through the real staff Shell page. The Shell must discover declared navigation rather than use a known page URL.
- Call a legacy provider from an SDK consumer and an SDK provider from a legacy consumer over unchanged wire contracts.
- Delete the old Projects authoring form only after its last caller moves. Catalog remains an authoring proof, not the first migration.

</details>

<details>
<summary>E. Load versioned Modules and resolve operator channels</summary>

The runtime owner starts after D. It owns Core `modules`/`execution`/`http` selection, composition scripts and the proving Modules' Federation configuration.

#### Build

- Admit complete immutable composition revisions. Each selects one build per Module. Several revisions can use the Environment's one SDK version.
- Resolve the revision at ingress and carry it through calls. Judge Module membership against that revision, not the union of stored files.
- Load real browser/backend exposes with separate container and chunk identities. Never force-replace a process-global container serving another revision.

#### Required tests

- Verify actual shared Effect, React and UI-kit instances inside one runtime and exact pinned versions across runtimes. Reject each mismatch before business execution.
- Exercise manual choices, Module groups, dependency groups and presets. Attach channels to Environment, domain, Tenant and people group.
- Production waits for an operator. Beta/latest follow only under recorded authorization. Audit each move's old/new revisions. Warn on invalid candidates and leave selection unchanged.
- Sign and expire person-bound channel and single-Module previews on browser/server. Reject unauthorized, expired and other-person previews.
- Refuse Tenant selection or patching of Platform builds. Route personless work by Tenant, then Environment. Domain, group and personal choices do not route it. Refuse conflicting matches instead of inventing precedence.
- Keep revocation live, failures typed and isolated, and Shell/Core SSR placeholders stable. Remote frontend code does not execute in Shell/Core SSR.

E proves selection and audit. Automatic compatibility promotion stays disabled until U qualifies the comparison.

</details>

<details>
<summary>U. Check compatibility and rebuild for a new SDK</summary>

The build/release owner starts after E. It owns C's retained-input pipeline and SDK upgrade orchestration.

#### Build and test both inventories

| Inventory | Required result |
| --- | --- |
| Every SDK-authored Platform Module in the trusted build inventory | Build and pass its named qualification source, including Modules outside current selections. |
| Every immutable source version selected by a live channel or preview | Rebuild it for the new SDK. Keep the source selection and assign a new executable identity. |

- Retrieve and rebuild two previously selected source versions after a newer release. Do not patch retained source or silently change a manual channel's source choice.
- Fail one unselected Platform Module and one selected source version in separate cases. Either failure must keep the current SDK active. This is not a rebuild of every archived version.
- Check unmigrated Modules for shared libraries, wire contracts and admission without requiring their authoring migration in this move.
- Require matching ordered migration histories for side-by-side builds. Compare contracts in both directions, including requests, results, errors, effect kinds, recovery Reads, Resources, events, settings, subscriptions, schedules, component props, slots, host ABI and stored JSON.
- Refuse equal JSON Schema with changed codecs, refinements or transformations. Refuse equal SQL migrations with incompatible stored formats. Unknown compatibility has no override. Report the Module and source version that failed.
- Move all admitted builds as one validated SDK version. Do not execute retired builds. Payment handover still needs G's separate proof.

</details>

<details>
<summary>O. Deliver public events and scheduled work</summary>

The Core event owner starts after E. It owns shared event/outbox dispatch and schedule integration, with the existing worker machinery.

- Commit a declared event with state and audit. Rollback and replay cannot create another committed event.
- Consume generated public event references through declared workers. Do not import producer internals or private facts.
- Run declared schedules rather than private timer loops. With two revisions live, each occurrence and logical subscription delivery has one selected owner.
- Keep retries on the recorded selection unless a validated handover records its successor.
- Refuse undeclared publication/subscription, forged worker context, disabled Modules and wrong-Tenant delivery.

This does not promise exactly-once network transport.

</details>

<details>
<summary>Q. Configure outbound webhooks without producer changes</summary>

The Core webhook owner starts after O and R1. It owns configuration, authorization, outbox delivery and a controlled receiver.

- Tenant A enables delivery of a committed public event. Observe receipt, then disable it and observe that new delivery stops.
- Tenant B, private facts and rolled-back events produce no delivery.
- Keep the producer's source/build identity unchanged throughout. The Tenant configuration needs no producer edit or deployment.
- Preserve event/delivery identity and source contract on retry. Apply destination/secret grants and recovery rules. Expose delivery failures.

An outbound webhook is Tenant configuration, not another Module declaration or a new business transport service.

</details>

<details>
<summary>S. Expose governed Module Search</summary>

The Core search owner starts after D and O. It owns SDK search binding, generated entrypoints and `app/packages/core-runtime/src/search/` integration.

- Reuse the existing query, visibility and ingestion code. Generate the public search entry from the Module Definition and discover it through the Shell.
- Read R1's declared setting in a real handler. Reject unlisted settings.
- Return an authorized result and its ResourceRef. After denying access, prove hidden rows/text cannot affect matching, order, counts, limits or metadata.
- Refuse wrong-Tenant queries and private searchable evidence leaks. Public Search cannot bypass governance through direct repository access.

</details>

<details>
<summary>F. Share SDK UI, change themes and preserve form input</summary>

The SDK UI owner starts after U. It owns SDK UI exports, Core form/theme integration, Shell loading and focused lint/browser tests.

#### Imports and themes

- Configure `ui-kit-import-through-surface` for migrated Modules. Reject direct kit/private Core UI imports, including type-only and dynamic forms. Check the actual remote uses the shared kit instance.
- Keep one SDK UI package. Do not add a separate administration UI package.
- Change a Tenant's light/dark theme under unchanged Shell/Module digests. Remotes follow it by default. An optional Module override cannot affect another Module or Tenant.

#### Forms and version changes

- Configure `no-hand-rolled-form-state` for SDK imports. Accept an SDK form and reject a migrated bypass.
- Reject direct unscoped timers, listeners, fibers and module-level execution state. A conforming sample alone does not prove those checks.
- Offer compatible changes for manual acceptance. Apply them automatically on clean navigation, never automatically over unsaved input.
- Prepare the whole target before display. Failed preparation exposes no partial revision. Dispose old scopes and fence their late results and submissions. A resumed retired tab must pass admission before submitting again.
- Restore only safely interpreted, validated entries. Explain why other entries need attention. Keep those eligible entries for review, copy or deliberate discard without age-based expiry. Never silently discard, reinterpret or submit them.
- Exclude secrets. Bind drafts to the person and Tenant, hide them on logout and check current access on return. First-version recovery is in the same browser profile. It is not a backup or cross-device promise; clearing browser data can lose a draft.
- If saving fails, block old submissions but keep eligible review/copy available to the still-authorized person. Never reload away the only copy. Mandatory privacy/deletion rules still apply.
- Reload the document for a new SDK. Do not swap its shared React/Effect instances in place.

</details>

<details>
<summary>G. Migrate Payment and preserve a pending GoPay refund</summary>

The Payment owner starts after U and O. It owns `app/verticals/payment/` and controlled provider/upgrade tests.

- Migrate Actions, Reads, endpoints, schedules and workers through SDK contracts.
- Give the Module an intentionally permissive handler. The kernel must reject invalid signatures/secrets before that handler runs.
- A lookup-only notification can trigger authenticated retrieval. It cannot establish a business outcome.
- Upgrade an acknowledged pending GoPay refund, then complete the same operation using qualified later evidence. Observe no second refund dispatch.
- In the lost-response variant, matching provider history cannot settle the outcome. Keep its uncertainty and recovery obligation.
- Preserve operation identity, provider binding, baseline, origin and recovery owner. Only the new SDK executes after validated handover.
- Refuse an unsupported or unsafe handover. Use a controlled provider, never real money or a generic workflow migration engine.

</details>

<details>
<summary>H. Persist tags and prove the two extension points</summary>

The Tagging owner starts after F and O. It owns the new tagging vertical, the named Projects slots/events and a cross-Module consumer test.

- A staff member creates a tag and associates it with a Projects ResourceRef through SDK Actions. Read back the persisted tagging-owned tag and association. Read Projects again and verify its Resource did not change.
- Consume a public event and render a bound public component in a declared Projects Interface Slot.
- Import packed public operation references. Keep a consumer working with a second compatible provider build without rebinding implementation or changing ResourceRefs.
- Exercise declared write/recovery calls and typed provider failures. Do not share a transaction across runtimes.
- Reject private imports, undeclared calls and Platform patching. Do not add custom fields or Module Replacement.

</details>

<details>
<summary>I. Prove Module Audience outside the staff Shell</summary>

The Core Audience owner starts after F and O. It owns the planned Core `auth/module-audiences`, install-template and `ui/audience` code, SDK Audience exports and an independent host under `core-runtime/tests/fixtures/module-audience-host/`.

#### Build

- Provision storage from one Core install template. The Module writes no migration.
- Provide declaration-driven signup eligibility, collected details and BetterAuth methods; Principal/session binding; management operations and UI components; standard registration/sign-in/removal events with audit/outbox evidence.
- Use a separate non-staff host, not a staff route, Channel Application or production game.

#### Required tests

- Register, sign in, use an authorized operation and sign out without staff access. Refuse an ineligible registrant and an unoffered login method.
- Change only the declared collected details. Observe the signup input and validated storage change; a hardcoded fixture form cannot pass.
- Keep same-email accounts separate across Audiences and Tenants. Link two same-Tenant accounts to one Party through its public API without merging them. Reject cross-Tenant links and staff Roles.
- Verify sessions, live revocation, one-use recovery and the standard events. Inactive Modules/Tenants grant no live session.

Preserve existing privacy and evidence obligations. Portal migration, a generic management dashboard and destructive teardown stay later.

</details>

<details>
<summary>J. Create Modules and evolve authored code through Codesmith</summary>

The generator owner starts after D, G, H, I, Q and S. It takes ownership of C's stable generation contracts and `app/scripts/scaffolding/blueprints/`.

- Use the existing MicroVertical creator and programmatic SDK setup to create one Module Definition without manual Shell wiring.
- Provide the initial blueprints: Resource with standard Reads, Action, Published Event with worker, and list/detail page.
- Exercise every operation programmatically against the single authored definition.
- Keep each declaration in its own file. Do not keep a second authored registration list or generated marker comments.
- Change a blueprint and produce a reviewable codemod diff. Regeneration must preserve edited handlers and pages.

Shared rules remain in B. Derived outputs remain C's trusted build results.

</details>

<details>
<summary>K. Qualify the first Zerops release</summary>

The release owner starts after U, O, Q, S, F, G, H, I and J.

- Retrieve actual manifests and executable browser/backend inputs from OntOS-owned S3-compatible storage. Make Zephyr credentials/availability and the CI artifact origin unavailable. Run the retrieved files on Zerops and verify their digests.
- Install a new SDK Module unknown to the initial Shell. Update it without changing the Shell build.
- Switch a complete compatible selection and return. Test a breaking cutover without SQL changes and a separate cutover with a real migration.
- Observe old admission close, outstanding work settled or explicitly handed over, migration, then replacement admission. No replacement serves early and no old SDK call writes through the transition.
- Check audited channels/previews after U's comparison passes, unchanged source choices across an SDK rebuild, isolated failures, live revocation, actual shared libraries and unsafe-upgrade refusal.
- Include grants, settings, events, schedules, webhooks, Search and unchanged-build themes. Migrating three Modules does not substitute for those capability tests.
- Record receiver/network observations, database state, browser state and callback outcomes. A unit name, artifact hash or equal JSON Schema alone is not a pass.
- Run heavy checks in CI. Establish a baseline, count errors, verify real work and explain reproducible compilation, memory, operation or load regressions before broader migration.

</details>

<details>
<summary>W. Qualify hosted Workers separately</summary>

The Workers adapter owner starts after E and R1. It takes E's workerd loader/transport files after the runtime owner finishes them.

- Load real independent browser/backend files for two admitted revisions using one SDK version.
- Prove shared instances within each runtime, exact versions across runtimes, grants, digest/version rejection, pinned retry and retirement on the supported hosted adapter.
- Check dynamic-loading entitlement before support claims or paid actions. Local workerd, handwritten containers and plain HTTP routing are not this proof.
- Preserve required browser/backend Federation. Do not advertise Workers support until this passes.

Workers qualification does not block Zerops once R0, R1 and K pass. Node, Bun and Workers remain intended targets; this plan does not claim untested hosts work.

</details>

<details>
<summary>L. Migrate remaining Modules and delete old forms</summary>

The migration owner starts after K and recomputes current declared dependencies.

- Move verified low-dependency Modules first, then availability/cart/order where ready. Move tightly coupled customer-context/Symmy work last. Do not treat the historical ten-Module group as an intrinsic cycle.
- Keep one Business Module per MicroVertical, stable IDs and calls between SDK and legacy Modules in both directions. Remove private cross-Module imports without a new compatibility wrapper.
- Delete an old Action/worker form or generated manifest only after its last caller migrates.

A and C stabilize authoring/build contracts before vertical work. E precedes U, O and W; U precedes F and G; F/O precede H/I; I precedes J. Transfer C's generator paths to J and E's workerd paths to W rather than editing them concurrently.

</details>

<details>
<summary>Decision coverage and existing work</summary>

| ADR-0032 decisions | Work |
| --- | --- |
| 1, 2, 22, 24, 25, 26. Authoring, package and public references | A, B, C, R1 |
| 3, 5, 6. Dependencies and canonical data | A, B, R0, R1 |
| 4. Rules, blueprints and derived files | B, C, J |
| 7. Endpoints, events and webhooks | G, O, Q |
| 8. Module Audience | I |
| 9, 10, 20. Contract identity, extension and ownership | A, E, H, L |
| 13, 14. Runtime targets, Federation and shared libraries | B, E, K, W |
| 15, 16. Channels, transitions and SDK rebuilds | C, E, U, O, F, G, K |
| 17, 18, 19. UI, themes and first hosts | D, F, I |
| 21, 23. Proving Modules and gradual migration | D, G, H, I, K, L |
| 11, 12 and the later-only parts of 9, 15, 16, 19 | Deferred below |

Reuse #1513's completed read kernel and the existing Search, theme, form, generator and import-rule code. Verify the integration rather than rebuilding those systems.

Keep #368 composition-only. Reconcile #374 through #378 against current code; retain #171 and #373 as completed foundations. Keep #362/#363 feeding #364 and #358 feeding #360 separate. Do not reopen completed #73, deferred #175/#176 or superseded #172. Keep historical experiments as records.

</details>

### Deliberately later

- Module Replacement and custom fields on Platform Resources.
- Customer-authored Module runtimes, Tenant browser isolation, Vibe Module and Tenant repair/stopped-state design.
- A/B percentages and gradual rollout.
- Commerce Portal migration and Channel Applications becoming Modules.
- Cross-device draft recovery and destructive Audience teardown.

Platform dependency controls are part of the first SDK. They are not deferred with Tenant isolation. Module Contract Identity is also part of the first SDK; Module Replacement is not.
