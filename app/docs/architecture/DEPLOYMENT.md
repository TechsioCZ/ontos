# Deployment Architecture and Release Playbook

This playbook is the authoritative release guidance for OntOS application delivery. It covers deployment configuration, CI/CD, PostgreSQL and SpiceDB changes, runtime packaging, Shell changes, and every new or changed MicroVertical.

> [!IMPORTANT] Explicit `implementationId`, dependency-closure selection, public-contract hashes, migration-set identity, and full artifact metadata are accepted target architecture, not fields in the current manifest/catalog schema. Requirements below that name them become mandatory with that contract. Until then, releases use one implicit `standard` implementation per `moduleId` and the current generated `buildMarker`; do not simulate missing fields with ad hoc configuration.

Application Composition validation and native publication are implemented; live Shell loading remains a separate integration concern. The current publisher writes the approved versioned snapshot to Workers KV and verifies readback under Core DB publication authority. Node consumers use a lazy HTTP source; Workers consumers use a native KV binding. The retired snapshot environment-variable/process-start transport is historical, not an operator recovery procedure. See [Current Composition transport](#current-composition-transport) and [ADR-0020](../../../docs/adr/0020-governed-application-composition.md). Until the live loader replaces generated registry paths, remote URL and lazy-registry changes still require Shell regeneration and redeployment; the broader composition promotion sequence remains target guidance.

## Current Composition transport

The source-owned publisher is `scripts/publish-active-application-composition.mts`. No GitHub workflow on `main` runs `publish`, `prepare`, `capture-approved-snapshot`, `refresh` or `configure-source`. PR #1496 deleted the deploy chain, the composition refresh workflow and the first-cutover workflow, and `ultramodern-workspace-gates.yml` only calls the offline `prove-build` command. Publication is therefore an operator-run or separately provisioned automation step. After the deployed candidate artifacts are observable, the operator supplies the reviewed intent, selection, candidate and expected-composition files:

```sh
mise exec -- pnpm active-composition:publish publish --environment <environment> \
  --intent-file <reviewed-intent.json> --selection-file <selection.json> \
  --candidate-file <candidate.json> --expected-composition-file <expected-composition.json>
```

The publisher observes served contracts, Module Federation manifests and Shell runtime evidence with bounded reads, validates the whole candidate, and derives its immutable content revision. It validates the provider-native KV value endpoint from `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL`, authenticates publication with the operator's `CLOUDFLARE_API_TOKEN`, performs a native HTTP PUT and waits for matching readback. This is authorized operator (or separately provisioned automation) publication, not a new snapshot-signature protocol. Runtime readers use a separate read-only credential; neither credentials nor complete snapshots belong in logs.

Core DB authority coordinates publication and transaction admission with revision, phase and deadline fences. A successful HTTP/KV read alone does not authorize a business operation. Storage publication and DB settlement are distinct boundaries, not one atomic distributed transaction: failed PUT/readback or uncertain settlement must stop promotion and be resolved against the actual publication/authority state before retry. Preserve the exact candidate/revision and failure evidence.

- **Node:** `active-application-composition-source.node.ts` lazily reads `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL`, with optional `ONTOS_ACTIVE_APPLICATION_COMPOSITION_READ_TOKEN`. It enforces the source URL contract, bounded body/read time and a short successful-read cache capped by the snapshot's original authority deadline. Failures are not cached. Reading the same old content never extends its lease. The source constants own the timeout/cache limits.
- **Workers:** `active-application-composition-source.workerd.ts` reads native binding `ONTOS_ACTIVE_APPLICATION_COMPOSITION`, key `active`, as defined in `active-application-composition-edge.ts`. Missing binding/key, invalid content or bounded-read failure fail closed. KV propagation is distinct from publication readback; this playbook promises no immediate global cutover SLA.

`ACTIVE_APPLICATION_COMPOSITION_POLICY` (`scripts/active-application-composition.mts`) gives each successful observation a 24-hour validity window; it holds no refresh cadence. **Scheduled refresh is not supported on this branch:** the workflow that ran it was removed (#1496) and nothing schedules the `refresh` command. Renewal happens only when an operator runs `mise exec -- pnpm active-composition:publish refresh --environment <environment>` (or a new `publish`) before the current `validUntil`; it needs the same publication configuration as `publish`. If neither runs, admission stops at the original `validUntil` and the rest of this section applies. Do not state or assume automatic renewal. A business endpoint returning HTTP 500 does not by itself prevent identity observation. Missing or changed artifact bytes, failed backend-identity observation, or a stalled identity response can prevent renewal of the complete snapshot. Without another successful authorized observation, admission expires at the original `validUntil`, including otherwise healthy operations; cached bytes and an old hash do not extend that deadline. This shared observation failure domain remains part of the bounded MIN behavior, rather than a new availability guarantee.

Renewal preserves the Composition revision and existing admission phase. It does not make an ended business assignment Current, restore a revoked permission or rewrite accepted business history. Restore the failed identity-observation dependency and rerun `refresh --environment <environment>` (it refuses changed artifacts and requires an explicit promotion instead); draining or sealed authority still requires its existing lifecycle handling.

For Node source configuration the publisher's `configure-source` command installs the stable URL and read-only token through the existing provider configuration path; Workers placement supplies the native binding. Code or configuration changes (including a first `configure-source`) may still require normal deployment/restart, but publishing or renewing a snapshot never does: consumers pick it up through these native sources, so a restart is neither a prerequisite for a new publication nor a recovery step for it. Do not restore `ONTOS_ACTIVE_APPLICATION_COMPOSITION_SNAPSHOT_JSON` or use a restart to bypass missing, expired, inconsistent or draining/sealed authority. Check configured source/binding, published revision/deadline and DB phase, then rerun `refresh` (same approved revision) or `publish` (new reviewed candidate). Readiness and the [required smoke suite](#required-smoke-suite) still gate activation; that suite is an operator checklist, not a command in `app/package.json`. Installation is not activation, and Tenant Module State never selects a different runtime graph.

Rollback remains an explicit audited promotion of a previously validated immutable revision with compatible artifact evidence (see [Rollback](#rollback)); there is no automatic last-known-good or untrusted fallback. Accepted future manifest/artifact fields in the warning above remain target architecture, not prerequisites that current tooling silently implements.

### Selective releases and original receipts

The reviewed release intent defines the complete business membership **N**. Topology inventories
available deployments; source impact selects builds. Neither an available package nor a reachable
service enrolls another member. Shell is a separate mandatory slot. Tenant activation and operation
availability remain independent of all three sets.

`immutable-application-release.mts select` writes `complete`, `fresh`, `retained`, `removed` and the
separate Shell mode. It consumes the existing impact closure, including shared contract/runtime/ABI
consumers. A new member or changed provider placement requires a fresh build. Removing a member does
not delete its retained artifacts. Zero source impact can retain every slot while still validating the
complete desired candidate. Migration requirements remain a separate closure, including retained
owner and Core verification where required.

The operator captures the approved baseline **B** before selection under the existing publication
lock (no workflow on `main` does this for you). `capture-approved-snapshot --allow-absent --baseline-only` records literal JSON `null` only when
both native storage and Core authority prove absence. Transport errors, invalid/expired snapshots and
unapproved pointers are failures. Baseline-only capture permits a valid legacy graph to be replaced by
an explicit full build; it does not approve reusing mutable legacy URLs. Default capture still requires
retained artifact paths.

Every retained business slot needs its **original** receipt: original source revision, build marker,
contract and MF-manifest URL/digest, and backend binding. Fresh slots must match the actual clean Git
source and verified build. The receipt archive is named by its exact Composition Revision; retrieval
uses that identity and qualified repository/main-run metadata, then validates the original pins and
current native evidence. It never substitutes another Composition or reconstructs a source SHA from
a snapshot. Missing or expired archives stop selective reuse. The first release without complete
original receipts needs an explicit reviewed full build.

Both backend targets use the existing immutable public asset Workers. Cloudflare retains its named
backend version; Zerops keeps its Node backend and native application-version identity. Node build
plans set the immutable asset prefix separately from the registered backend/API origin. The local Node
SDK envelope proves the public build inventory. `node-assets` produces only retained public-asset
evidence. `node-deploy` separately witnesses the successful clean-source provider push, preserves the
provider's genuine Git-derived build marker, and checks the active native version and exact live
contract before issuing a deployed receipt. An `ACTIVE` status or requested version name alone is not
source proof; the CI public inventory is not presented as a digest of the provider-built backend.
Public uploads use the existing deployment gateway credentials, separate from dependency-code builds
and runtime read credentials. Worker host/dedicated mode remains explicit and independent of target.

Before DDL, the existing publisher's `prepare` command fetches exact pinned public bytes, validates the
whole graph's supported operation semantics, dependencies, Core capabilities, Shell ABI, exposes and
singletons, and writes expected content **T**. This file contains a Composition only: no observation
window, deployment approval or fabricated backend receipt. Fresh Node backends may still be planned;
retained backends must already have valid native evidence. Migration and verification commands receive
the candidate, selection and expected Composition. Under the existing native lock they require current
authority to match B, or the exact already-active T for a legitimate retry, before provider or schema
effects. `none` still performs no initialization. A verification-only replacement drains and seals
the old release before worker replacement, then marks verification complete without running pending
SQL. Verification of an already migrated or already active target does not repeat those transitions.

After all actual backend deployments, final observation must derive **exactly T** before promotion.
Matching deployment-document formats alone do not prove public-operation compatibility. Publication
keeps the existing global admission, durable-work completion, drain/seal and revocation fences. Native
storage readback and Core commit remain separate effects with explicit failure/reconciliation states.

The immutable `prepared-application-release` artifact preserves original B, T, reviewed selection and
receipt/plan evidence for the same run's retry. A completed Node deployment preserves its actual
deployed receipt handoff before archiving the complete receipt set. Recovery verifies that original
identity and skips successful deployments; it does not silently redeploy over an existing receipt or
overwrite immutable asset addresses. Changed native evidence fails closed. New observation freshness
never changes the Composition Revision or rewrites an Accepted Order Snapshot. Browser documents stay
pinned to one revision until the existing document-replacement path admits another.

An explicit rollback uses retained executable artifacts with the **current** captured baseline and a
fresh validated observation of the older content. Do not replay the older candidate's stale baseline,
remove additive schema, bypass owner verifiers, or assume artifact retention establishes compatibility.
The existing authenticated smoke, audit and forward-only exceptions in [Rollback](#rollback) still
apply. There is no automatic fallback, tenant-specific artifact pin or forced document hot-swap.

The rules exist because the first Zerops stage rollout was merged after source-level validation and then required 43 linear repair commits. Stage had become the first production-shaped integration test. Future releases must prove the target artifact and the distributed user journey before promotion.

## Release invariants

These are non-negotiable:

1. **Topology is the delivery inventory.** Every deployable `appId`, service, package path, port, readiness route, public URL, and migration owner derives from one generated or mechanically validated topology contract. Application Composition separately governs the approved runtime module graph and exact contract/remote artifacts; neither tenant state nor a reachable service may add an artifact.
2. **Build once, promote unchanged.** A release deploys immutable artifacts identified by source SHA and digest. Do not rebuild the same revision separately for stage and production.
3. **Prove the real artifact.** A successful source build is not a deploy test. CI must build, materialize, install, start, and probe the same runtime artifact shape used by the provider.
4. **Providers precede consumers.** Migrations and compatible authorization schema precede MicroVertical services; referenced MicroVertical remotes precede Shell; activation follows all deployed smoke tests.
5. **Installation is not activation.** Deploy a new MicroVertical dark. Tenant module state is the authoritative release flag and defaults inactive until canary verification succeeds.
6. **Every overlap is backward compatible.** Database, authorization, manifest, BFF, Module Federation, and Shell/MicroVertical boundaries must work while old and new versions coexist.
7. **Rollback is prepared before rollout.** Record a previously validated immutable composition and artifact for every affected delivery unit. Rollback is an explicit audited promotion, never an automatic persistent fallback, and must not depend on reversing a schema migration.
8. **One failed required gate stops promotion.** The validated change plan selects the required CI checks; missing results and unplanned skips fail the required check. Preserve failed artifact and release evidence, reproduce in the parity environment, and fix the failure class before promotion.
9. **Continuous product delivery is not customer version pinning.** OntOS controls promotion of immutable artifacts. Customer Configuration selects permitted modules/implementations and activation state, never a separate whole-product release line.

### Change-aware CI

`ultramodern-workspace-gates.yml` always reports the required `Workspace gates` check for
pull requests and merge groups. `scripts/plan-ci-changes.sh` compares the exact base and the
checked-out head with a NUL-delimited Git diff, including both sides of renames. A pull request's
base is the first parent of the merge commit GitHub tests, so changes that reached `main` after the
fork point never count as its own. A merge group's base is the queue base, which the planner reaches
through the whole history it fetches without file contents. A diff confined to root `docs/`,
`CONTEXT-MAP.md`, `README.md` and `AGENTS.md` needs no application installation, builds or
services. Application documentation and unknown paths do not get this exemption. Missing history,
an empty diff, nightly runs and an explicit full request require the full suite.

The lint gate checks the changed files with the pre-commit hook's formatter and type-aware linter.
A changed formatter, linter, hook, patch, TypeScript base, lockfile, workspace or toolchain file,
the nightly run and any run without the exact changed-path list lint every tracked file instead.

For application changes, `scripts/plan-ci-checks.mts` computes owner and transitive consumer
impact from workspace manifests, public-contract producer metadata, topology ownership
and runtime federation references, including the Shell's vertical consumers.
CI and deployment share the fixed-point consumer traversal. The checked-in
`scripts/ci-matrices.json` owns the complete source, unit and integration matrices. Every
integration row lists the tasks it runs: package shards, root shards and whole-owner proofs. An
affected plan keeps a package task when its package is affected, root tasks when the root package
is, the preproposal proofs when one of their declared proof packages is, and the required Core Media
proof ([Core Media](CORE_MEDIA.md)) when the Shell, Core runtime or Catalog is; a row with no task
left is dropped. A task in an unknown form requires the full suite.

An affected plan omits unrelated package tests; source checks, lint, static contracts and the
complete Node artifact build remain required. Core, authorization, schema, public-API, package-metadata,
workflow and unknown changes still require the complete suite. Source checks do not wait for Node
artifact builds, and integration rows that need no built artifact start with the builds; the other
unit and integration rows retain their same-run artifact dependency.

The final verifier requires a successful plan and exact agreement between every job result
and its planned `success` or `skipped` state. An affected plan is not a deployment plan and
does not bypass migration, database-trust, artifact or activation checks. No assertion
retries or test quarantines are introduced.

A full regression run starts daily at 02:30 UTC. A workflow dispatch with
`force-ci-full=true` runs every gate even for a merge-queue-proven commit and performs no deployment. Otherwise an
exact-commit merge-queue proof retains the existing no-repeat behavior on main.

## Delivery-unit contract

A new MicroVertical is not deployable until its delivery contract accounts for all of these fields:

- topology `appId` and dotted Module Contract Identity `moduleId`, kept distinct; add explicit `implementationId` when the accepted target contract is implemented;
- package name and workspace-relative owner path;
- provider service/setup identity and environment service-ID key;
- build and runtime Node/pnpm versions;
- declared `PORT`, service-specific port variable, and readiness route;
- immutable artifact build/materialization command;
- current immutable `buildMarker`, plus build revision/digest, public-contract hash/version, and migration-set identity when the target metadata contract is implemented;
- owned PostgreSQL schema, Drizzle journal, migration, grant, and verifier commands;
- compatible SpiceDB schema requirements;
- public URL and module-manifest URL;
- Module Federation remote and required strict shared runtime cohort;
- Shell allowlist/composition dependency;
- change-impact rules;
- failure-log collection, smoke checks, and rollback target.

Codesmith or another approved generator must update these surfaces atomically. Until the generator exists, do not add another copied Contacts block to the workflow, `zerops.yaml`, migration runner, or validator. Extend and test the generator first.

Change planning must fail closed when a changed path under `apps/*`, `packages/*`, or `verticals/*` cannot be mapped to known delivery units. An unknown new vertical must never produce a no-op deploy.

### Storefront applications

A Storefront Application is a delivery unit of its own kind
([ADR-0040](../../../docs/adr/0040-storefront-applications-are-separate-delivery-units.md)). It is
declared under `storefrontApplications` in `topology/reference-topology.json` and in
`topology/ownership.json`, never as a vertical or a shared package, and its path is a direct child of
`apps/`. CI builds and tests it with the workspace. The OntOS deployment plan never deploys it: its
sources and the packages only storefront applications consume change no OntOS unit,
migrator or SpiceDB step. The plan refuses a storefront application that depends on the Shell or a
vertical, and any workspace package that depends on a storefront application.

Release each storefront independently. Apply routing migrations with Storefront Registry through
the OntOS migrator. The storefront needs no database, migration step or address recovery files.
Configure its Storefront Client binding and D24 connection, then claim the approved hosts, revise
the application's languages and assign addresses through Registry Actions. After a restart verify
the same canonical URLs, withdrawn aliases and disabled-language responses. See the
[internal consumer handoff](STOREFRONT_ADDRESS_CONSUMER_API.md) before enabling downstream publication.
No stage or production release pipeline for storefront applications exists yet.

### Change-impact rules

The generated plan must conservatively include:

- an owner migration whenever the owner's Drizzle schema, migrations, migration config, or verifier changes;
- every consumer when a shared runtime package or public contract changes;
- SpiceDB whenever its schema, image, datastore bootstrap, transport, or client contract changes;
- Shell whenever its code/config or contribution ABI changes, including remote URL and generated lazy-registry changes until the live composition loader is integrated. After that integration, compatible remote updates move through a new composition revision without redeploying Shell;
- a MicroVertical whenever its owner-local code, manifest, registration, migrations, configuration, or runtime dependencies change;
- all Node delivery units whenever the common lockfile, workspace dependency policy, runtime materializer, Node installer, or deployment manifest changes.

The deployment plan, not a hand-written `case` statement, is the reviewable output.

## Production-parity artifact gate

Before merge or promotion, build from a clean checkout with the frozen lockfile in a target-equivalent Linux profile:

1. use the exact pinned Node and pnpm versions;
2. remove stale workspace `node_modules` links and host-global virtual-store state;
3. install into a project-local virtual store;
4. run each Modern.js Node build with bounded heap and dependency-trace concurrency;
5. materialize each generated `.output` into its final runtime package;
6. install production-only runtime dependencies outside the copied workspace tree;
7. reject build-host system/home paths and incompatible OS/CPU packages;
8. start every resulting artifact on its declared port;
9. probe readiness and the delivery unit's public contract;
10. publish the source SHA, artifact digest, dependency cohort, and gate result.

The artifact deployed later must match that digest. If the provider cannot accept a prebuilt artifact, the provider build itself must emit and verify the digest and use an identical, pinned build profile in every environment.

Commands run by agents, developers, and ordinary CI from `app/` use:

```bash
mise exec -- pnpm <command>
```

Commands embedded in a minimal provider image may use the deployment-pinned Node/pnpm bootstrap when mise is deliberately absent. This is a narrow deployment-runtime exception, not permission to run arbitrary local pnpm commands outside mise.

## Typed configuration preflight

Configuration validation happens before the first service changes. It must verify, without printing secrets:

- all required project and service IDs;
- administrative and runtime PostgreSQL URLs use distinct identities;
- the configured canonical authentication origin and external protocol;
- SpiceDB endpoint, security mode, pre-shared-key presence, and environment restrictions;
- generic `PORT` and service-specific port variables agree with provider declarations;
- every MicroVertical public URL, module-manifest URL, and Shell remote URL;
- build-time deployment environment and source revision;
- gateway issuer/JWKS configuration and topology audiences;
- required dependency/patch versions and provider CLI version;
- readiness paths, timeouts, and retry periods with explicit units.

Do not infer the canonical authentication origin from a reverse-proxied request. Do not use a runtime database identity for role, database, schema, or migration work. Do not silently fall back to localhost or another environment.

## Migration and authorization sequence

### PostgreSQL

Every owner retains its own schema and Drizzle journal. Run the release phase in this order:

1. acquire the environment deployment lock;
2. run expand-only Core migrations with the administrative identity;
3. run expand-only Auth migrations;
4. run expand-only migrations for every affected MicroVertical in dependency order;
5. refresh least-privilege runtime grants after each owner migration;
6. run each owner verifier and the root exact schema/journal verifier;
7. prove the previous and candidate application versions can use the expanded schema.

The artifact build set and migration prerequisite closure are independent. A reviewed release intent may contain `migrationRequirements` with `mode: none`, `selected`, or `all` and explicit owner migration/verification requirements. The migration planner combines these requirements with source-owned prerequisites and actual journal names, hashes, and catalog observations. A retained owner or Core verifier can therefore run without a new build; rebuilding an owner does not create pending SQL. Deployment-impact output can carry this observed `migrationPlan` separately from its artifact phases. Without an observed plan, source-path impact remains a conservative trigger, not evidence that a migration is pending.

Only selected streams and genuine prerequisites load configuration. The default remains all primary streams plus a configured optional portal-auth stream. `none` performs no initialization. Both nonempty modes use the existing publication lock and release lifecycle. A verification-only replacement finishes old durable work and Outbox deliveries, seals admission, verifies the selected schemas, and marks the Composition as migrated before workers can be replaced. It refuses pending SQL before bootstrap. A retry after committed SQL follows this same verification path to complete a sealed migration without repeating DDL. An already migrated or already active target only repeats verification. First deployment retains the initial cutover checks without inventing an old authority row. The global fence includes debt owned by excluded migration owners. Scoped selection does not promise zero downtime. The native Drizzle command migrates its whole owner folder; a reviewed `throughMigration` bound that would leave additional pending SQL in that folder is rejected before writes.

Never share a migration journal between owners. Never omit a migration because only an owner-local path changed. The first v1 `drizzle-kit migrate` against a database migrated before the [Drizzle v1 upgrade](./DRIZZLE_V1_UPGRADE.md) adds `name` and `applied_at` columns to that owner's bookkeeping table and backfills `name`; it applies no schema migration and needs no manual step beyond the administrative identity. Never execute deployment migrations through an assumed workspace pnpm layout after artifact relocation; use the verified owner-local runtime binary or an explicit migration artifact.

Destructive contraction is a later release after all old readers and writers are gone. Ordinary rollback leaves additive schema changes in place.

### Database identities

Party Registry and the Shell gateway-grant registrar use dedicated PostgreSQL logins instead of `ontos_runtime`. The design, rotation costs and the full rollback recipe are in [Database trust boundaries](./DATABASE_TRUST_BOUNDARIES.md#operations).

Stage provisioning, run by a human, never an agent:

1. From a host on the Zerops VPN, with `DATABASE_ADMIN_URL` set, run `node scripts/ops/cloudflare-stage-cutover.mts database-identities`. It creates the missing sensitive `migrator` service secrets `PARTY_REGISTRY_DB_PASSWORD`, `PARTY_REGISTRY_WORKER_DB_PASSWORD` and `SHELL_GATEWAY_ISSUER_DB_PASSWORD` (never printed), then creates the three login roles with `LOGIN` and `CONNECT` only. Roles must exist first because Hyperdrive tests the connection when a config is created.
2. Run `provision`. It creates Hyperdrive `ontos-stage-party-registry` (user `party_registry_runtime`, caching off, origin limit 10) and `ontos-stage-gateway-issuer` (user `shell_gateway_issuer`, caching off, limit 5), and writes `ULTRAMODERN_CLOUDFLARE_PARTY_REGISTRY_HYPERDRIVE_ID` and `ULTRAMODERN_CLOUDFLARE_GATEWAY_ISSUER_HYPERDRIVE_ID` into `topology/cloudflare-placement.json` `buildEnvironment` for a reviewed PR. `verify` checks user, caching and limit drift.

The passwords are `migrator` service secrets, referenced as `${migrator_<KEY>}`, never project variables: every service inherits project variables, which would hand every credential to every process. `scripts/tests/zerops-deployment-contract.test.mts` enforces this. Each process holds only its own URLs:

| Service                 | Database URLs                                        |
| ----------------------- | ---------------------------------------------------- |
| `party-registry`        | `PARTY_REGISTRY_DATABASE_URL` only                   |
| `party-registry-worker` | `PARTY_REGISTRY_WORKER_DATABASE_URL` only            |
| `outbox-worker-host`    | `DATABASE_URL`, `PARTY_REGISTRY_WORKER_DATABASE_URL` |
| `shellsuperapp`         | `DATABASE_URL`, `SHELL_GATEWAY_ISSUER_DATABASE_URL`  |
| `migrator`              | all of them, plus `DATABASE_ADMIN_URL`               |

`ASSORTMENT_WORKER_DATABASE_URL` is the migrator's alone: its release step builds Assortment's staff search units as
the `assortment_worker` login. Its password is the sensitive `migrator` service secret `ASSORTMENT_WORKER_DB_PASSWORD`.
Set that secret on an environment before the first deploy of a revision that contains `assortment_worker`: the
migrator's role bootstrap fails without it, and the deploy fails. DEV gets it when this change is deployed there. STABLE
needs it set before `main` deploys there.

Each selected login bootstrap resets its password and role settings, reapplies its existing grant manifest and rejects a URL whose user differs from the manifest role or targets another database. Selection includes identities referenced by genuinely pending SQL, such as roles required by Core policies, without loading unrelated passwords for already journaled SQL. An all-identity bootstrap retains the original full behavior. This is initialization of existing identities, not a new owner-role policy or permission rollout.

Party requests fail closed during the first deploy of this change, from the end of the migrator until Shell finishes. The old Party Worker still connects as `ontos_runtime`, which no Party policy matches, or the new Party Worker receives assertions from an old Shell that registers no grants. The planner order (migrator, providers, workers, Shell) is unchanged, so announce that deploy as stage maintenance. Later deploys are unaffected.

Rotation (human operator, during stage maintenance):

1. Change the relevant sensitive `migrator` service secret, then explicitly run the existing administrative bootstrap for that login with `pnpm db:bootstrap-runtime-role --identities <identity-id>` and its matching administrative/runtime URLs. A migration run with no pending SQL does not rotate credentials. Use the canonical identity ID (`shared_runtime`, `party_registry_request`, `party_registry_worker`, `assortment_worker`, or `shell_gateway_issuer`), not the PostgreSQL role name.
2. For the Party runtime or gateway issuer credential, run `node scripts/ops/cloudflare-stage-cutover.mts provision` from the VPN host with `DATABASE_ADMIN_URL` set. Provision validates the existing Hyperdrive's non-secret settings, then sends `PUT /accounts/{accountId}/hyperdrive/configs/{id}` with the current origin password from the matching `migrator` service secret. Existing config IDs stay unchanged. Because Cloudflare does not reveal origin passwords, every provision re-applies them even when the other settings match; `--dry-run` only describes the update. A drift or update failure stops provisioning; do not treat it as a completed rotation.
3. After provision succeeds, restart every service using the credential and verify fresh connections with its deployed runtime identity. `verify` checks non-secret settings, not password equality. For `PARTY_REGISTRY_WORKER_DB_PASSWORD`, skip the Hyperdrive step: the worker connects directly.

New connections can fail after the migrator changes PostgreSQL's password until the Hyperdrive update and service restarts complete. Existing pooled connections can mask a stale credential, so run these steps back to back and confirm fresh connections before ending maintenance.

`zerops.yaml` is shared with production. Production stays blocked until the same `migrator` secrets exist there.

### Module credentials and bindings

Every module deployment that calls another module presents its own module credential, `ONTOS_GATEWAY_MODULE_API_KEY`, to the Shell's delegated issuance. The Shell binds each credential to exactly one module through `ONTOS_GATEWAY_MODULE_BINDINGS` and attests that module's identity on every call, so no module admits another by Principal ID or grant list. A binding carries the module's identity only; the Shell takes that module's registered-workload rules from its reviewed manifest (`registeredWorkloadCalls`) in the installed release, and only while the installed receiver declares each call. `scripts/ops/owner-runtime-configuration.mts` names every value each module reads; the Zerops generator and the Cloudflare Worker secret plan both read it. Before the first deploy that carries them, a human operator, never an agent, issues one module credential per module in Shell (one service Principal with one managed API key) and records the values. For each module:

1. In the platform tenant, run `core.identity.create-non-human-principal` with `kind: service` and the module's name as the display name. Record the returned principal ID.
2. Issue a managed API key for that principal through Shell's API key service. Its Better Auth key ID is the provider key ID.
3. Run `core.identity.bind-managed-api-key` with that principal ID and provider key ID. It binds the key to the principal in the same tenant.
4. Record the key as the module's `ONTOS_GATEWAY_MODULE_API_KEY_<UNIT>` secret, and add one binding for it to `ONTOS_GATEWAY_MODULE_BINDINGS`.

Stage bootstrap does not issue these keys. What it may bind is described under
[Stage workload bindings and enrollment](#stage-workload-bindings-and-enrollment).

Local development sets `ONTOS_GATEWAY_MODULE_BINDINGS=[]` (`pnpm env:local:ensure`), so local module-to-module calls stay unprovisioned and fail closed.

| Module (deployment)         | Module credential (sensitive, `migrator` secret)         | Other values                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `assortment`                | `ONTOS_GATEWAY_MODULE_API_KEY_ASSORTMENT`                |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `availability`              | `ONTOS_GATEWAY_MODULE_API_KEY_AVAILABILITY`              | `ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS` (JSON, one `{tenantId, customerConfigurationId}` per tenant; see the Storefront Client runbook)                                                                                                                                                                                                                                                                                                                                                                             |
| `catalog`                   | `ONTOS_GATEWAY_MODULE_API_KEY_CATALOG`                   | `ONTOS_DOCUMENT_LINK_BASE_URL` (public Shell API base; see [Core Media](CORE_MEDIA.md#the-link-a-recipient-opens))                                                                                                                                                                                                                                                                                                                                                                                                       |
| `commerce-cart`             | `ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_CART`             |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `commerce-customer-context` | `ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_CUSTOMER_CONTEXT` | `COMMERCE_INVITATION_PROOF_SEAL_KEY`, `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS` (secrets), `ONTOS_COMMERCE_INVITATION_COMPANY_NAMES`, `ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES` (see below); `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS` (JSON, see the Storefront Client runbook); `ONTOS_PURCHASING_CONTEXT_KEY` (secret, 32 random bytes in base64); `ONTOS_GUEST_SESSION_LIFETIME` (how long a Guest session stays Current, for example `24 hours`; no default, without it no Guest session is issued) |
| `commerce-market-catalog`   | `ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_MARKET_CATALOG`   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `commerce-order`            | `ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_ORDER`            |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `commerce-search`           | `ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_SEARCH`           | See [Registry reader credentials](STOREFRONT_ADDRESS_CONSUMER_API.md). `COMMERCE_SEARCH_PREVIEW_KEYS` (secret, JSON `[{"id":"<key id>","key":"<32 random bytes in base64url, unpadded>"}]`, first entry active; without it Staff preview answers 503 unavailable)                                                                                                                                                                                                                                                        |
| `commerce-storefront-api`   | `ONTOS_GATEWAY_MODULE_API_KEY_COMMERCE_STOREFRONT_API`   | `ONTOS_STOREFRONT_ROUTE_LIMITS` (JSON, every declared route) and `ONTOS_STOREFRONT_CURSOR_KEY` (secret, 32 random bytes in base64); see the Storefront Client runbook                                                                                                                                                                                                                                                                                                                                                    |
| `communications`            | `ONTOS_GATEWAY_MODULE_API_KEY_COMMUNICATIONS`            | `ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS`, `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS`, `ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY`, `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` (secrets, see below)                                                                                                                                                                                                                                                                                                                            |
| `content`                   | `ONTOS_GATEWAY_MODULE_API_KEY_CONTENT`                   | Verify the Core Media integrity principal per Tenant ([Core Media](CORE_MEDIA.md#enrolling-the-integrity-principal)); Content does not create it                                                                                                                                                                                                                                                                                                                                                                         |
| `party-registry`            | `ONTOS_GATEWAY_MODULE_API_KEY_PARTY_REGISTRY`            |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `payment`                   | `ONTOS_GATEWAY_MODULE_API_KEY_PAYMENT`                   | `ONTOS_PAYMENT_PROVIDER_CREDENTIALS`, `ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS` (secrets, see below); `ONTOS_PAYMENT_NOTIFICATION_BASE_URL`                                                                                                                                                                                                                                                                                                                                                                             |
| `pricing`                   | `ONTOS_GATEWAY_MODULE_API_KEY_PRICING`                   | `ONTOS_PRICING_CONFIRMATION_SIGNING_SECRET` (secret); `ONTOS_PRICING_CONFIRMATION_KEY_{REF,VERSION,LINEAGE_REF}`                                                                                                                                                                                                                                                                                                                                                                                                         |
| `shell-super-app`           |                                                          | `ONTOS_GATEWAY_MODULE_BINDINGS` (JSON array, one binding per module credential above); `ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS` (secret, see below)                                                                                                                                                                                                                                                                                                                                                                |

The Storefront API edge also reads two optional limits that `zerops.yaml` does not declare, so a
deployment runs on their defaults until they are set on the edge service:
`ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` and `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT`, both per
client and per instance; see the Storefront Client runbook.

Privacy code reads one more value, `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES` (not secret; a JSON array
of at most 1024 policies, the shape is `PreVerificationBindingPolicy`). Its values are the Privacy owner's and are
never defaulted or invented by an engineer. Exactly these mean **no policy**, so Privacy binds no invitee and no
invitation message to a not yet verified e-mail is released: the variable unset, empty or only whitespace, and a
`${...}` reference the platform left unresolved (the case the platform wiring needs). Any other set value is decoded as the
policy array; one that does not decode (malformed JSON, another shape) makes the two operations that read it, the bind
Action and the eligibility Read, answer `operation_context_unavailable`: it is never read as no policy, and no other
Privacy operation reads the variable. `zerops.yaml` passes it as
`${migrator_ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES}` to every service that runs Privacy code (`privacy`,
`privacy-worker` and `outbox-worker-host`, generated from `scripts/ops/owner-runtime-configuration.mts`), and
`.env.example` documents it with no value.

`ONTOS_PRIVACY_RETENTION_RULE_APPROVALS` (not secret; a JSON array of at most 4096 `{ tenantId, legalEntityId, rule }`)
is wired the same way and read by the `privacy.core.upsert-retention-rule` Action only. It states the Retention Rule
versions the Controller and its Retention Rule Authority approved (#586, #587): the operator adds an entry, then staff
records that version with the Action, which refuses a request that differs from the entry in any term. Without an entry,
with a value that does not decode or with two entries for one version the Action is refused. Retroactive applicability
has no approval source and is refused. No rule ships with the release.

Channel Publication reads the values below. `zerops.yaml` passes each as a `migrator` reference, generated from
`scripts/ops/owner-runtime-configuration.mts`; operators set them on `migrator`.

| Variable (`ONTOS_CHANNEL_PUBLICATION_` +)      | Services                                                                  | Value and effect when missing                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_BASE_URL`                              | `channel-publication`, `channel-publication-worker`, `outbox-worker-host` | The unit's public API base, `https://<host>/channel-publication-api`. Without it no publication has a public address                                                                                                                                                                                                                                                                                 |
| `PUBLIC_KEY_SECRET` (sensitive service secret) | the same three                                                            | At least 32 bytes; public document keys are derived from it. Without it no new publication gets a key and no public address is named or observed; published documents stay served, because serving reads only the stored digest (withdrawal or a restore hold stops serving). Changing it leaves the old addresses served and no longer names them, so it is set once and not rotated in v1          |
| `RESTORE_HOLD`                                 | the same three                                                            | Optional JSON list of per-Tenant holds for a database restore, read at boot; unset means no hold, an unreadable value holds every Tenant ([restore runbook](../../../docs/runbooks/channel-publication-restore.md)). It must be set before a restore: an unannounced restore is not detected                                                                                                         |
| `RECORD_CONTROLLERS`                           | the same three                                                            | A JSON array `[{ "tenantId": <uuid>, "legalEntityId": <uuid> }]`, one entry per Tenant: the Legal Entity that is the Controller of what its sitemaps leave behind. A sitemap refresh is admitted in it, so the integration needs its access there. Without one entry no sitemap is built, because no retention rule can be asked ([retention](CHANNEL_PUBLICATION.md#evidence-and-retention-dev-06)) |
| `SCHEDULER_TENANTS`                            | `channel-publication-worker`, `outbox-worker-host`                        | A JSON array of Tenant ids; without it nothing is refreshed on a schedule                                                                                                                                                                                                                                                                                                                            |

Image addresses in a feed are built under `ONTOS_CORE_MEDIA_PUBLIC_BASE_URL` (the same three services), the Shell's
public origin that serves the [anonymous media route](CORE_MEDIA.md#public-use-and-the-anonymous-route). Without it no
feed is built.

A feed that asks owners also needs `ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS` on `channel-publication-worker` and
`outbox-worker-host` (sensitive): a JSON array `[{ "tenantId": <uuid>, "apiKey": <managed API key> }]`, one entry per Tenant,
of the integration Principal that admits its refreshes, and the unit's module credential. Without them nothing is built from
owners. Provisioning that Principal is described in [Channel Publication](CHANNEL_PUBLICATION.md#owner-reads-in-production-1722).

Public addresses are the OntOS Registry's ([#2244](https://github.com/TechsioCZ/ontos/issues/2244)); no address credential is configured for Channel Publication until D25 delivers the Registry address Reads, and without them nothing that needs an address is verified or built.

Each scheduled or built Tenant also needs its system Principals enrolled
([Channel Publication](CHANNEL_PUBLICATION.md#refresh-workers-and-recovery-1738-to-1741)). The worker logs what it misses.

A release that adds edge routes needs their keys in `ONTOS_STOREFRONT_ROUTE_LIMITS` before or with
it, because a route without its key answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE` (the other routes keep serving). The
REST release adds the Variant price and availability, Content, invitation revoke and payment term preference clear
keys and drops the three change-resolution keys. The invitation delivery release adds
`counterparty-invitation-detail.read` (at least 2 owner attempts) and raises `counterparty-invitation.create` and
`counterparty-invitation.deliver` to at least 3, because each now reads the owner's delivery record after the change
([runbook](../../../docs/runbooks/commerce-storefront-client-credentials.md#deployment-configuration-commerce-storefront-api-edge)).
The registered-access release (ADR-0039) adds `markets.list` (at least 12 owner attempts: Registry, the Market
bootstrap and one display currency for each of up to 10 Markets), `customer-enrollments.start` and
`customer-enrollment-detail.read` (at least 2 each).
Set `products.detail`, `contents.read` and `contents.list` in `ONTOS_STOREFRONT_ROUTE_LIMITS`
to 51 owner attempts each for up to eight alternatives. The minimum is 12 for product details and 11 for each content operation. Allow 2 for `context.read`, 50 for `products.list` and 8 each
for `contents.product-read` and `contents.variant-read`.
Remove separate host, address and Guest issuance entries.
The ordinary Market read uses at most two attempts.
`ONTOS_STOREFRONT_CURSOR_KEY` also keys the scoped Content change positions (#2231): rotating it refuses every position
and cursor a storefront holds, and storefronts restart their Content feeds from `0`. It also keys the public Variant
Axis value keys of the Product detail (#1303): after a rotation every such key changes; a storefront keeps none.
Set `search.list` to at least 3 owner attempts for unpriced discovery (Storefront Registry, signed-in Customer
Context proof, Commerce Search). Signed-in B2C `retail.pricing: "one_unit"` requires 8 total: those 3, storefront
and customer purchasing contexts, customer Pricing alternatives, then a fresh proof and another Search read.
For this path verify `commerce.customer-context.customer-purchasing-context.read` and the separate
`commerce.pricing.customer-alternatives` role (`commerce.pricing.alternatives.read`), not Pricing decision access.
Check the [binding and profile-read grant](../../../docs/runbooks/commerce-storefront-client-credentials.md#signed-in-retail-listing)
on existing accounts. `search.full` and `search.suggestions` need at least 3 each (Storefront Registry, Customer
Context proof for a business buyer on the `B2B` Channel, Commerce Search). A smaller value is an invalid limit: the
route answers every caller `503 STOREFRONT_CONFIGURATION_UNAVAILABLE` (request record `configurationReason: route_limits`).
A stocked Full Search (`stock`) needs 5 for `search.full` (also the storefront purchasing context and Availability
`current-availability-set`); a stocked listing fits the listing's 8. With less, only stocked questions answer
`503 STOREFRONT_CONFIGURATION_UNAVAILABLE`.
Existing Retail roles other than unchanged full-access roles require [explicit adoption](../../../docs/runbooks/commerce-storefront-client-credentials.md)
before their holders can use signed-in discovery; existing Counterparty roles (Zástupce odběratele) require the same
[adoption](../../../docs/runbooks/commerce-storefront-client-credentials.md#business-buyer-search) for B2B search.

For the Search `LINKS` reader only, opt in per language route in Storefront Registry. A path reservation
never implies either capability. Set `servesTenantContent` only when the storefront serves and renders the
subjectless `TENANT` pages the live Content owner selects for that use and language. Set
`servesProductCategories` only when the storefront
has both a public category reader and a renderer for that language. If an opt-in is removed or the required
lookup fails, Search withholds the corresponding URL. Neither flag proves the storefront is deployed.

**Isolated MAIN demo (`zerops-demo.yml`).** Before running `scripts/deploy-demo.sh`, check the target
`topology/application-release-intent.json` and set these runtime variables directly on Zerops service `app`,
not in the build archive or on a separate migrator. Use independent, stable secrets (each 32 random bytes in
canonical base64). The host checks them before migration and startup; correct the named variable and restart
if validation fails. It never generates replacements.

- `commerce-customer-context` requires `ONTOS_PURCHASING_CONTEXT_KEY`. Its hosted Outbox Worker shares that key
  only when the release runs that owner.
- Only `commerce-storefront-api` requires `ONTOS_STOREFRONT_CURSOR_KEY` and `ONTOS_STOREFRONT_ROUTE_LIMITS`.
  Supply the exact route set for that release, including `markets.list`, with measured limits as above.
  The default MAIN release includes Customer Context but not this edge. To serve `/storefront/v1/markets`,
  select the edge in the release intent for both build and runtime, provision the module credentials and
  matching Shell bindings above, and activate it for the tenant as described in the
  [Storefront Client runbook](../../../docs/runbooks/commerce-storefront-client-credentials.md).
  Configuring the keys does not grant access or change release membership.

The isolated MAIN demo runs [stage accounts bootstrap](#stage-accounts-bootstrap) before opening its public
listener. Set `DEMO_OWNER_PASSWORD` to 12–128 UTF-16 code units before creating, recreating or changing the
owner credential. If bootstrap rejects it, correct the secret on `app` and restart. A matching 8–11 character
password still works on restart with the existing credential.

`party-registry` is the one worker-only unit: only its Outbox Worker makes delegated module calls, so its request service receives no module credential and none of the internal API bases its worker calls (`ONTOS_PARTY_REGISTRY_API_BASE_URL`, `ONTOS_PRIVACY_API_BASE_URL`, `ONTOS_SHELL_GATEWAY_BASE_URL`). `party-registry-worker` alone holds `ONTOS_GATEWAY_MODULE_API_KEY_PARTY_REGISTRY`.

Each binding is `{compositionRevision, providerKeyId, sourceAppId, sourceBuildMarker}`: the module key's Better Auth ID, the module's topology app ID, and the composition revision and build that module runs. The Shell refuses module and API-key issuance (as unavailable) while the value is absent or malformed, so a deployment with no module enrolled sets `[]`.

`ONTOS_PAYMENT_PROVIDER_CREDENTIALS` is a secret JSON object keyed by the credential secret ref of a provider account binding. Each entry is `{ "family": "GOPAY", "clientId", "clientSecret" }`, `{ "family": "STRIPE", "secretKey", "webhookSigningSecret" }` or `{ "family": "COMGATE", "secret" }`; an entry with any other field is refused. The value is optional: while it is absent every payment gateway operation is unavailable and the other Payment features keep working. Payment reads it on each cache miss, so a rotation is picked up within 60 seconds.

**Payment gateway relay.** Providers deliver notifications to the Shell's typed relay at `/api/payment/v1/notifications/{gopay,stripe,comgate}/<tenantId>/<routeKey>`, and the Payment reconciliation driver requests recoveries at `/api/payment/v1/reconciliation/<routeKey>/recoveries`. Three values serve them:

- `ONTOS_PAYMENT_NOTIFICATION_BASE_URL` (Payment, not secret) is the public Shell origin. Payment composes each binding's notification URL from it, the provider family, the tenant and the binding's generated route key. It must be an exact `https` origin (scheme, host, optional port; one trailing slash is tolerated). While it is missing or invalid, configuring a provider binding fails with 503 `payment_notification_route_unavailable` and the rest of Payment keeps working.
- `ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS` (Shell, secret) and `ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS` (Payment, secret; read by the Payment Outbox Worker) are each a JSON array `[{ "tenantId": "<tenant uuid>", "apiKey": "<managed API key>" }]`, one entry per tenant. The reader decodes each entry on its own and only when it needs that tenant, so a malformed entry fails only its tenant and an absent value makes the relay or the driver unavailable while the rest keeps working. A tenant needs exactly one valid entry; two entries for the same tenant mean no key. A provider notification for a tenant with no relay entry gets the same 404 as an unknown route.

The driver calls the Shell at the origin of `ONTOS_SHELL_GATEWAY_BASE_URL` (on Zerops `http://shellsuperapp:3020`) and drops the `/shell-super-app-api` path. The Shell mounts `/api/payment/v1` as its own always-on prefix, next to `/shell-super-app-api`, so relay paths are served at the Shell origin. The `payment-worker` and `outbox-worker-host` services need `ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS` and `ONTOS_SHELL_GATEWAY_BASE_URL` for the driver to run. Without a valid tenant entry, that tenant is skipped and logged at most once per hour.

Before a tenant uses a payment gateway, a human operator, never an agent, provisions two integration principals in that tenant and records their keys:

1. Run `core.identity.create-non-human-principal` with `kind: integration` and the display name `Payment notification relay`. Bind its workloads `payment.provider-notification-ingress` and `payment.source-ingress`. The accounts file cannot do it: it binds only principals of its own accounts (see [Stage workload bindings and enrollment](#stage-workload-bindings-and-enrollment)).
2. Run `core.identity.create-non-human-principal` with `kind: integration` and the display name `Payment reconciliation driver`. Bind its workloads `payment.provider-reconciliation` and `payment.source-ingress`.
3. For each principal, issue a managed API key through Shell's API key service and run `core.identity.bind-managed-api-key` with the principal ID and provider key ID, as for module credentials above.
4. Add the relay key to `ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS` and the driver key to `ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS`, each under the tenant's ID.

Rotating a relay or driver key changes only that secret; notification URLs stay the same. Revoking a key or a workload binding makes that tenant's relay or driver fail closed, and the providers retry within their own limits.

**Communications handoff and Messaging Adapter (#1618, #1619, #1622).** A decided Message Intent reaches a provider only through `communications.core.request-message-handoff` (asks the relay Action under an integration key), `communications.core.prepare-message-handoff` (asks Auth and Privacy, then submits) and the deployment's provider variables. Nothing is sent without all of the following, and each missing one stops the message before a provider request.

- `ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS` (secret): `[{ "tenantId": "<tenant uuid>", "apiKey": "<managed API key>" }]`, one entry per tenant, read at every delivery. With `ONTOS_SHELL_GATEWAY_BASE_URL` and `ONTOS_COMMUNICATIONS_API_BASE_URL` it lets the relay worker call this module's own relay Action. An absent or unusable value, or no single entry for the tenant, fails the delivery, which Core redelivers and then holds `dead` and redrivable.
- `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS` and `ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY` (secrets): the Messaging Adapter's sender per tenant and content digest key ([their shape](./MESSAGING_ADAPTER.md#configuration-1638)). A deployment with none of the adapter's variables records `NOT_ATTEMPTED` / `NO_ADAPTER_CONFIGURED`, which is final. An empty or partial configuration, and a reference that resolves to nothing, records `UNAVAILABLE` / `configuration` and keeps the message redrivable. A sender's `endpoint` may only be the Resend origin (`https://api.resend.com`, any path on it); any other host is refused when the configuration is read (`PROVIDER_SENDER_ENDPOINT_NOT_ALLOWED`) and nothing is sent for that sender. An entry may declare `apiKeyAccountRef`: when it differs from `accountRef` the sender is refused (`PROVIDER_SENDER_KEY_ACCOUNT_MISMATCH`); an entry that declares none is accepted with a warning (`PROVIDER_SENDER_KEY_ACCOUNT_UNDECLARED`), so declare it. The provider idempotency key now names the deployment environment as well as the attempt, so two deployments that share a Resend account do not collide. The adapter reads the process environment when the worker starts, so a change needs a restart.
- `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` (secret): the provider callback route list ([its shape](./MESSAGING_ADAPTER.md#route-configuration)). Zerops always references it, so until someone creates the secret the services receive the reference's own text, which counts as unset: no route, and sending is not affected (`PROVIDER_WEBHOOKS_UNSET_REFERENCE`). **From the moment it exists, every sender needs an entry with its tenant, account and environment**, and until it has one nothing is sent for that tenant (`PROVIDER_SENDER_WITHOUT_WEBHOOK`, redrivable). An empty value, or one that is no list at all, stops every sender. A malformed entry, or one with more than two signing secrets (`PROVIDER_WEBHOOK_UNUSABLE`), stops only the tenant it names (AD-9); an entry that names no tenant stops nobody. **Rollout:** an existing entry with three or more secrets now stops its tenant when the new release loads it, so trim it to the current and the retiring secret first. The API reads it for every callback; the worker reads it when it starts.
- **Provider webhook.** Resend calls `POST <communications public origin>/communications-api/communications/provider-notifications/resend/<routeKey>` ([the route](./MESSAGING_ADAPTER.md#the-public-route)). The route is mounted only when `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED` is exactly `true` on the Communications API; unset or `false` (any other value is unreadable, logged as `PROVIDER_WEBHOOK_FLAG_UNREADABLE` and also off), every request to it gets 404 and nothing of it is read. **Do not turn it on before** request-rate and concurrency limits (and header-size and slow-body limits) for this path exist in the ingress in front of the Communications service: none exists in this repository. The route itself refuses a body over 64 KiB before the framework buffers it and logs each refusal reason once per minute per route with a count. Then enrol the tenant (step 1 below), add its route entry, turn the flag on and register the endpoint at Resend. No Resend endpoint has been registered or called.
- **Provider evidence and the owner contract: migrate Communications before the adapter (AD-5, AD-4).** The #1402 owner contract no longer names a `dropCause`: a drop by the provider's own suppression list is a `DROPPED_BY_PROVIDER` like any other, and the provider's subtype stays in the provider's own evidence. Communications migration `20261208220400_drop-observation-drop-cause` removes the key from every stored observation and restores the closed evidence check (`basis`, `failureClass`, `kind` only); `20261208220449_provider-evidence-authority` makes the ingest routine read a producer's old `dropCause` as the drop it is, answers a redelivered permanent bounce that the earlier mapping stored as a drop with `DUPLICATE` (the first record stays), and answers the evidence of an attempt with no binding, no call permit and no provider identity `UNBOUND`; `20261208221736_provider-account-scoped-block` scopes the address block to the sending provider account (below). Run all three before the worker and API of this release start: the new code calls routines the old schema does not have, so every handoff fails until then, and an old worker on the new schema reads a handoff context in the new shape (`providerBlocks`) that it does not know, so only the call-permit check (`BLOCKED` for the bound account's own block) still refuses a blocked address. An old producer's `dropCause` is stripped by the ingest routine, so a rolling deploy loses no callback. Rows stored before the migrations keep what they said: a permanent `NoEmail` or subtype-less bounce recorded by the earlier mapping stays `DROPPED_BY_PROVIDER` in the history and does not block later messages; nothing rewrites it, and only a redelivery of the same event answers `DUPLICATE`.
- **The address block is per provider account (AD-4).** A permanent bounce through provider account X blocks sends through X only. `providerBlocks` (one entry per account and environment, the `provider_key`) is part of the handoff context, and the account is applied once the message is bound, before any attempt exists; a delivery through Y does not lift the block of X, and one through X does. A message that the bind stopped on a block read just before a delivery through that account lifted it stays stopped, and a sibling's bounce that lands after the read can still split an indivisible group (see the [gap table](../evidence/1598/acceptance.md#gap-table)).
- **Outbox poll interval and the message backlog (#1660, #1672).** The message history calls a Core delivery of the handoff workers possibly stalled (`CORE_DELIVERY_POSSIBLY_STALLED`) when it was due more than 60 seconds ago (the workers' longest backoff), or is past its 30-second lease by more than that (90 seconds in all); these are Core's own generated defaults, not numbers of Communications, and the message is listed under `NEEDS_REEVALUATION`. Keep the worker host's `OUTBOX_WORKER_POLL_INTERVAL_MS` well under a minute (the default is 1 second). The history Read cannot see the host's interval, so a slower host shows deliveries that only wait for the next poll as possibly stalled until it runs ([the stuck rule](../integrations/resend.md)).
- `COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID` on the `commerce-customer-context` request service: both Portal Auth Reads answer only for the realm's trusted tenant. Unset or wrong, they are unavailable and the message is redelivered, then `dead`.

**Resend key rotation and account switch (runbook).** The sender entry's `apiKey` is read when the worker starts. Rotate in this order: (1) create the new key at Resend, with the same account; (2) put it in `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS`; (3) restart the worker host that submits; (4) only then revoke the old key at Resend. A key revoked **before** the restart makes Resend answer 401/403, which is a final `REJECTED` of the attempt: every message prepared in that window records a non-acceptance and no later redelivery repairs it, so the window's messages are lost to the provider and need a new attempt where the recovery rule of their type allows one. Keep `apiKeyAccountRef` equal to `accountRef`. For the **signing secret**, list the new secret next to the old one (at most two), restart, switch the endpoint's secret at Resend, then drop the old one. A callback for an attempt always goes to the provider account the attempt was bound to, so **do not remove the webhook route entry of a former account** after switching a tenant to another account while its attempts can still be called back; nothing in the repository detects that the route of a former account was removed (a callback to a route that is no longer configured is answered 404 and its evidence is lost if Resend gives up), so check by hand that every account that has an unsettled attempt still has an entry.

**Release order and rolling-deploy notes for the D22 audit remediation ([evidence](../evidence/1598/acceptance.md)).** Nothing here is deployed; these are the constraints the code sets.

1. **Migrate first, then start the code that calls it.** Communications (`20261208193243`, `20261208220400`, `20261208220449`, `20261208221736`), Privacy (`20261208203228_typed-external-obligation-evidence`), Customer Context (`20261208202150_counterparty-invitation-contact-rule`) and the Portal Auth schema (`20261208222349`, `20261208223741`) are forward only. The Privacy migration prints the number of `ACHIEVED` / `PARTIAL` obligations that held only untyped references as a `NOTICE`; those become `INDETERMINATE` and must be evidenced again, so record the number.
2. **Privacy and Communications deploy together.** Communications' Privacy gate now asks Privacy's source-processing Read at version 2 and the pre-verification Read with a channel; Privacy's `privacy-owner-coverage` Read (provided by Communications) and `record-external-obligation` Action are version 2. A Privacy policy now needs `channelRefs` (below); one release without the other ends messages `Unavailable` or leaves a stated channel unevaluated (`CHANNEL_NOT_COVERED`). Every other caller of the source-processing Read (Customer Context, Party Registry, Symmy Integration) pins version 2 as well and has no version 1 fallback, so they follow Privacy in the same release.
3. **Commerce (Customer Context) and Communications deploy together** for the Portal Auth Read `portal-auth-issuance-source`, which is published as `schemaVersion '2'` (`state` became `verdict`, `FOREIGN_RECIPIENT` was added, `issuanceRef` moved). There is no version 1 fallback on either side: a Communications of this release asking an old Customer Context, or the reverse, is refused. The Codesmith generator (`scripts/scaffolding/module-api/core-read.mts`) still writes `'1'`, so the two `@generated` files (`verticals/commerce-customer-context/src/api/portal-auth-issuance-source.read.ts` and `packages/portal-auth-contracts/src/apis/portal-auth-issuance-source.ts`) were edited by hand; regenerating them overwrites the version unless the generator is fixed first.
4. **Policies need `channelRefs`.** Every entry of `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES` must carry `channelRefs` (1 to 16 references, for example `["email"]`), configured and never defaulted. An entry without it fails to decode and the Privacy question is unavailable. Communications sends the channel `email`; a use whose policy does not list it is answered `NOT_EVALUATED` / `CHANNEL_NOT_COVERED` and nothing is sent.
5. **The webhook stays off** until its flag is set (see Provider webhook above) and the ingress limits exist.
6. **Invitation hops carry no completion debt.** The delivery-requested and communication-requested messages of the invitation chain no longer block a release drain while they wait (see the invitation section).

Before a tenant's messages can be prepared, a human operator, never an agent, binds the identities. Activate `communications.core`, `commerce.customer-context` and `privacy.core` (and `party.registry` for invitation messages), and set the module credentials and bindings above. Then:

1. A tenant administrator runs `core.identity.change-system-workload-enrollment` with `ENROLL` for (`communications.core`, `communications.core.message-handoff`), for (`communications.core`, `communications.core.messaging-adapter`; the provider callback's evidence is ingested under this principal, which holds that key alone) and for (`commerce.customer-context`, `commerce.customer-context.submit-portal-auth-communication-request`). `pending` must be empty. Never give any of the keys they bind to a second system principal: two holders refuse every call.
2. Create the integration principals and their managed API keys as above: the handoff relay (its key goes to `ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS`), the Portal Auth relay, and the invitation communication relay (its key goes to `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS`).
3. Bind each integration principal's workloads:

| Integration principal           | Workloads                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Communications handoff relay    | `communications.core.handoff-relay`, `commerce.customer-context.communications-source-assessment`, `commerce.customer-context.communications-protected-release`, `privacy.core.communications-pre-verification-check`, `privacy.core.communications-source-processing-check`, `commerce.customer-context.communications-invitation-assessment`, `commerce.customer-context.communications-invitation-release`, `party.registry.invitation-original-address-read` |
| Portal Auth communication relay | `commerce.customer-context.portal-auth-communication-relay`, `communications.core.request-source`, `privacy.core.pre-verification-subject-source`, `commerce.customer-context.communications-source-assessment`, `privacy.core.communications-pre-verification-check`, `privacy.core.communications-source-processing-check`                                                                                                                                     |
| Invitation communication relay  | `commerce.customer-context.counterparty-invitation-communication-relay`, `communications.core.request-source`, `commerce.customer-context.communications-invitation-assessment`, `privacy.core.pre-verification-subject-source`, `privacy.core.communications-pre-verification-check`, `privacy.core.communications-source-processing-check`, `party.registry.invitation-original-address-read`                                                                  |

`privacy.core.communications-source-processing-check` is the workload under which Communications asks Privacy's source-processing Read (version 2) for a message whose subject is a located source record (`SOURCE_ASSERTED`) or a verified Party (`PARTY_TARGET`), with the intended-use reference of the message (AD-1). **Every principal that holds `communications.core.request-source` (the Portal Auth and the invitation relay) and the handoff relay need it too**: without it every `SOURCE_ASSERTED` / `PARTY_TARGET` message ends `Unavailable` at the Privacy gate. The system principal that Communications enrolled holds it from its enrollment like the pre-verification check, so enrol after `privacy.core` is active and confirm `pending` is empty. The Read reads `ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS` on the Privacy service (a JSON array, at most 4096 entries): **one entry that does not decode makes the whole Read unavailable**, for Communications and for every other caller of it, so validate the value before a deploy; the error does not name the entry.

**Step 3 is blocked in production.** Core has no supported writer of an integration principal's workload binding: its writers are stage bootstrap (whose accounts are people), local initialization and system workload enrollment. Until Core provides one, the relay Action refuses its key, every relay delivery ends `dead` and no message is prepared. The same holds for the Portal Auth relay and for ingest. An integration API key also cannot select a Legal Entity, so a company-scoped intent has no originator the Shell accepts and its owner calls are refused, except on the reviewed Counterparty invitation chain ([Authorization](./AUTHORIZATION.md#registered-workload-gateway-authority)). Portal Auth messages are tenant-wide and unaffected.

**Payment evidence workers.** Payment's notification and recovery Outbox Workers submit provider evidence through Payment's own public `accept-payment-observation` Action with a registered-workload assertion. Payment's manifest declares both calls (`verticals/payment/src/registered-workload-calls.ts`), one per worker; the Payment binding in `ONTOS_GATEWAY_MODULE_BINDINGS` carries only the usual four keys. The Shell admits a request only for a live claim of that worker's delivery whose original invocation came from an active integration principal through one of Payment's `originatorActions`, in that invocation's own company. Each tenant needs exactly one active system principal bound to `payment.source-ingress`; it is the A8 executor. The Payment Outbox Worker reads `ONTOS_GATEWAY_MODULE_API_KEY` and `ONTOS_SHELL_GATEWAY_BASE_URL` like the request service. The issuer admits the `payment` audience only while Payment is in the installed composition.

The bindings pin the release. The Shell accepts a module's call only while `compositionRevision` and `sourceBuildMarker` equal the current release, so every composition publish and every module redeploy changes what the bindings must say. Refresh `ONTOS_GATEWAY_MODULE_BINDINGS` in the same deploy that changes a release, before the module calls it. Until the refresh, every module-to-module call fails closed. The Worker secrets step checks the shape only: one binding per module credential, all for one composition revision. It does not compare the revision or build markers with the published release, so the operator must.

1. Store the module credentials and the other credentials as sensitive `migrator` service secrets, and the per-environment values and `ONTOS_GATEWAY_MODULE_BINDINGS` as `migrator` service variables, under those names.
2. Add all of them to the cut-over settings file for the Cloudflare Workers (see [Stage cut-over](#stage-cut-over-and-zerops-service-retirement)).

Each module's service references only its own module credential and values as `${migrator_<KEY>}`; the Shell alone references `ONTOS_GATEWAY_MODULE_BINDINGS`. `scripts/tests/zerops-deployment-contract.test.mts` enforces these holders and derives the module callers from source. A module's Outbox Worker holds that module's credential too: every dedicated worker setup except `inventory-worker`, whose owner has none ([inventory](#outbox-worker-inventory-and-failure-domains)).

**Combined host:** `outbox-worker-host` receives each hosted owner's credential under its own per-unit name, `ONTOS_GATEWAY_MODULE_API_KEY_<UNIT>`, for seven owners: `PARTY_REGISTRY`, `COMMERCE_CUSTOMER_CONTEXT`, `PRIVACY`, `COMMERCE_ORDER`, `PAYMENT`, `SYMMY_INTEGRATION` and `COMMUNICATIONS`. It never receives a plain `ONTOS_GATEWAY_MODULE_API_KEY`. The host runtime gives each hosted owner's loop its own configuration overlay that reads the owner's per-unit variable as `ONTOS_GATEWAY_MODULE_API_KEY`; no other owner sees it. `scripts/generate-outbox-worker-deployment.mjs` writes those references and the host entry, and the deployment contract test checks them. The references follow the source inventory, so `zerops.yaml` declares them also for owners that the reviewed release leaves out of the bundle. Stage bootstrap issues none of these keys: that stays a manual operator step, done with the procedure above (recorded as an accepted deviation for the Party Registry, Customer Context and Order keys only).

Create the values before the deploy that first references them. Every module's base is the module's internal address `http://<hostname>:<port>/<unit>-api`, generated from topology. At runtime each module reads its values lazily, so an unusable one fails only the work that needs it. Production stays blocked until the same `migrator` values exist there.

### Outbox Worker inventory and failure domains

The source inventory has eight Outbox Worker owners. Each one has a dedicated `<owner>-worker` setup in
`zerops.yaml` and an entry in `scripts/outbox-worker-host.generated.mts`. The combined
`outbox-worker-host` bundle compiles only the owners in the reviewed release intent
(`topology/application-release-intent.json` unless `COMPOSITION_INTENT_FILE` names another). Registrations
are listed in each owner's `src/workers/index.ts`.

| Owner                       | Dedicated setup (health port)             | Database URL                         | Module credential | In the default release intent |
| --------------------------- | ----------------------------------------- | ------------------------------------ | ----------------- | ----------------------------- |
| `party-registry`            | `party-registry-worker` (4102)            | `PARTY_REGISTRY_WORKER_DATABASE_URL` | yes               | yes                           |
| `commerce-customer-context` | `commerce-customer-context-worker` (4101) | `DATABASE_URL`                       | yes               | yes                           |
| `inventory`                 | `inventory-worker` (4110)                 | `DATABASE_URL`                       | none              | yes                           |
| `privacy`                   | `privacy-worker` (4113)                   | `DATABASE_URL`                       | yes               | yes                           |
| `commerce-order`            | `commerce-order-worker` (4116)            | `DATABASE_URL`                       | yes               | no                            |
| `payment`                   | `payment-worker` (4117)                   | `DATABASE_URL`                       | yes               | no                            |
| `symmy-integration`         | `symmy-integration-worker` (4119)         | `DATABASE_URL`                       | yes               | yes                           |
| `communications`            | `communications-worker` (4120)            | `DATABASE_URL`                       | yes               | no                            |

The combined host listens on 4100. `zerops.yaml` declares what can run, not what runs: which mode and
which services an environment actually has is set by its `OUTBOX_WORKER_MODE` and its Zerops project.

**Failure domain.** In both modes each owner has its own runtime, database pool, polling loop and claim
owner. What differs is the process around them.

| Event                                                                               | `host` mode                                                                       | `dedicated` mode                    |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------- |
| Typed cycle failure (for example Composition unavailable or owner build unapproved) | That loop logs it and polls again; the others continue; host `/ready` answers 503 | It polls again; its `/ready` is 503 |
| An owner's layer cannot be built, or a failure escapes a loop                       | The host interrupts every loop, releases every runtime and exits non-zero         | Only that owner's process exits     |
| The process is killed or crashes                                                    | Every hosted owner stops                                                          | Only that owner stops               |

So `host` mode is one cheap process in which one owner's fatal failure stops all hosted owners, and
`dedicated` mode costs one service per owner and keeps them apart. A module credential is read per
delegated call, not while a layer is built, so a missing one fails the work that needs it.

Neither rule covers the two maintenance loops: Payment's reconciliation driver and Customer Context's Portal
Auth relay and sweep ([Outbox Worker Architecture](./OUTBOX_WORKERS.md#process-and-dependency-ownership)). A
relay that cannot start (incomplete relay configuration, unreadable realm configuration, unreachable Auth
database) fails closed alone: it is logged once, nothing is relayed, and `/ready` can still answer 200.

Accepted work stays in PostgreSQL while a process is down. A claim held by a stopped process stays until
its lease expires; a later process of the same owner then reclaims it and, while attempts remain, runs the
handler again, so handlers must be idempotent. A claim on its last allowed attempt becomes `dead` instead.

**Health.** `/ready` answers 200 only while every loop in the process has had a recent successful cycle;
`/live` answers 200 while the loops are not shut down. The readiness and health checks of every worker
setup in `zerops.yaml`, dedicated and host, call `/live`, so the platform does not react to a stalled
worker that `/ready` reports. Watch `/ready` and the `Outbox polling cycle failed` log line. This
repository does not define or test a platform restart policy.

**What is verified.** `scripts/integration/outbox-dedicated-worker-restart.test.mts` kills and restarts
the dedicated Party Registry worker on a local PostgreSQL while the dedicated Privacy worker keeps
working. The `host` mode fail-fast and typed-failure behaviour is covered by unit tests
(`packages/core-runtime/tests/unit/outbox-host.test.ts` and `outbox-poller.test.ts`). Neither is evidence
about a deployed environment.

### SpiceDB

Distinguish Authzed datastore migrations from the OntOS authorization schema. A datastore migration does not publish a changed permission model.

For every authorization-schema change:

1. diff the currently deployed and candidate schema;
2. reject incompatible changes unless a staged compatibility plan is documented;
3. serialize the SpiceDB service upgrade so connection pools do not overlap;
4. apply the candidate authorization schema even when the database is already initialized;
5. verify representative existing and candidate permissions;
6. retain a compatible rollback plan for application versions and relationship writers.

Bootstrap files are only for an empty installation. They are not the ongoing authorization-schema deployment mechanism.

Authorization v2 replaces the earlier model directly: no dual read or write, no legacy relations and no rollout contract. Deploying it publishes the v2-only SpiceDB schema, then bootstraps Tenant intent from the installed modules' declarations ([Granular Authorization](./AUTHORIZATION.md), [ADR-0028](../../../docs/adr/0028-stage-accounts-from-operator-data.md)). Apply the schema before any runtime that reads it. The v2 schema is generated from the Core schema constant and pinned by a test, so `stage-bootstrap.yaml` never drifts from it.

Authorization intent is data, not a provisioning command. The stage operator bootstrap (`stage:bootstrap-accounts`) creates each stage Tenant's scopes, owner membership, "Plný přístup" Role and assignments through `bootstrapTenantAccess`, then reconciles the SpiceDB projection through the single Core writer. Nothing else writes v2 relationships; there is no separate Action-provisioning command, no per-Action assertion set and no `authorization:provision-current-actions` step.

Rollback restores the previous application artifact. A rollback must not resurrect authority that was revoked in the meantime: the v2 projection follows Core intent, and only a reviewed intent change restores a grant.

### Access catalog release

The approved Application Composition determines the global [authorization catalog](./AUTHORIZATION.md). Installation affects use. Bootstrap pins the current release, creating the first release only if none exists. Later publication records Access changes in Novinky. Publishing alone never grants access. The accepted [Full access amendment](../../../docs/adr/0030-granular-authorization.md#accepted-amendment-full-access-follows-future-permissions) requires the separate verified release-follow step for the original unchanged Full access Role after approved compatible publication; other Roles retain explicit Adoption. Verify actual resulting Role revisions and projection, including partial handoff and retry, on the final combined build. The live command then follows unchanged full-access Roles and removes explicitly retired capabilities from every Role. Review `topology/access-catalog-retirements.json` with the catalog: each retirement names the key, module, reason and retiring change. Keep it until no environment can still hold the capability. An explicit retirement can publish with `--keep-superseded`. A removal without lineage or retirement can publish without that flag, but does not retire the capability from Roles.

**Build and retain evidence.** Run `mise exec -- pnpm authorization:catalog:artifact:check` before building. The committed `topology/authorization-catalog.json` supplies declaration data. Each generated deployment contract pins the SHA-256 of that owner's decoded declarations, including the owner ID and even an explicitly empty set. The Shell runtime contract pins Shell and Core together. Keep the original inventory with each immutable release. The approved Composition binds these pins to exact deployments through their contract documents and the observed Shell runtime.

- For the first upgrade from contracts without pins, deploy readers supporting the optional fields before promoting contracts that carry them. Build and approve all previously unpinned owners and Shell through the existing release process. The catalog publisher refuses a missing pin. Keep existing database history intact.
- A selective build retains the original approved deployment and contract of each unchanged owner. If the current inventory differs from that owner's pin, ship its original inventory at `app/topology/authorization-catalog/<accessCatalogSha256>.json` on the publisher and bootstrap host. The owner slice must match independently. Missing or conflicting evidence stops publication. Only an explicit change to approved membership can drop an owner.
- Keep the administrative identity and approval source on the target environment. Use the existing active source (`ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL` and its read credential when required) or pass `--approved-snapshot <path>` to the CLI with the complete captured active snapshot. A supplied file still undergoes lease, contract and revision validation. The target database must hold that exact active, unexpired Composition revision. The shared runtime role has SELECT only on the release tables.

**Publish last.** The migrator applies additive migrations and uses `--check --keep-superseded` for a read-only reminder. The check sees the active Composition at that instant. An unavailable source or a still-active predecessor cannot prove a forthcoming release is current. Promote the approved Composition, verify all serving instances have the intended builds and repeat the check on that revision. Run the operator command on the migrator with its existing `DATABASE_ADMIN_URL`.

MAIN publishes after installation and smoke checks. The migrator artifact ships Node, `app/scripts`, `app/packages`, `app/topology`, `app/node_modules` and the verticals (`zerops.yaml`), but not the pnpm and mise toolchain, so `mise exec -- pnpm authorization:catalog:publish` does not exist there; that form is for a workstation. The administrative identity is `DATABASE_ADMIN_URL`, a variable of the `migrator` service itself (`zerops.yaml` builds it from the database superuser), and the follow step uses the runtime `DATABASE_URL` and configured SpiceDB transport.

```sh
cd app && PATH="$PWD/.zerops/node/bin:$PATH" node scripts/authorization-catalog-publish.mts --keep-superseded --application-live
```

The workstation equivalent uses `mise exec -- pnpm authorization:catalog:publish --keep-superseded --application-live` from `app/`. The flag attests that rollout finished. Approval and actual target checks remain mandatory. Keep the attempt ID, Composition revision, Shell build marker and returned catalog ID with the promotion evidence. Different builds may publish identical canonical content.

The deployment plan (`pnpm deployment-impact:plan`) reports `catalogPublication: true` when the committed catalog or its retirements changed or the whole plan deploys, and a changed catalog also deploys the migrator, so the publish step runs from the right artifact.

- **Release facts.** Releases carry `searchAliasesRecorded` on field read groups and `admitsAdminSurface` on admin capabilities. A release stored without them does not equal a build that records them, so the first build after the upgrade owes one publication even with identical declarations. It records no Novinky item. An older build, including `main` before this change, refuses a stored entry carrying either field. Once such a release is published, or created by a first bootstrap, that build cannot project the affected Tenants: a revocation is recorded but not applied. Do not roll back the application. Roll forward.
- **Admission changes.** The publication and `--check` output name each page whose recorded administration admission the build opens or closes. The first publication after the upgrade names none, because the current release records none. Review them with the promotion evidence.
- **No effect.** `--check` never writes and exits nonzero for `publication_required` or any frozen Tenant, even on a kept or unchanged release. With `no_release_yet`, the first authorized bootstrap creates the snapshot. `--keep-superseded` keeps the head on unexplained removal. An addition, or a changed declaration no release has published, held back together with a removal exits nonzero. A rollback exits zero only when the current release has every capability the build declares and each changed declaration was released before; its verdict says the kept release is not verified equal to the approved revision and names the capabilities that keep the current declaration. A deliberate return to an earlier declaration cannot be told apart and passes the same way. A rollback past a removal, rename or split exits nonzero because that capability is not served: publish nothing and recover forward. Omit that flag only after reviewing a removal not explained by lineage or retirement. Use `--republish-superseded` only for an intentional forward successor with earlier content.
- **Incompatible or conflicting.** Repair the reported Roles first. Compatibility checks include planned full-access additions and retirement removals. No override can freeze a Tenant. A concurrent incompatible save or changed head requires fresh validation. Revocation remains available. A pending or declined Adoption by itself never blocks publication.
- **Verified commit.** Compare the reported Composition and release IDs with the intended transition. Core verifies the stored head, digest and actual entries before handing off changes. An unchanged retry repairs missing items without replacing decisions.
- **Partial handoff.** A verified global release can have incomplete Novinky for named Tenants. The command exits nonzero and lists them. Healthy Tenants continue. Repair the local failure and repeat the authorized run. Verify complete lists without duplicate decisions or grants. Activating a module for a Tenant records what earlier publications changed in it, in the same transaction, so an installation needs no repeated run. If the stored history cannot say what is owed, the installation still happens and that Tenant's Novinky stays unavailable until a repaired run succeeds.
- **Releases without field paths.** A release published before releases carried the paths of its field groups makes every read of those parents unavailable, because no later build can say what it governed. Record them once from the build that published it: `node scripts/authorization-catalog-publish.mts --historical-declarations <that build's topology/authorization-catalog.json>`. Nothing is published and no release row changes. A release takes paths only when the file reproduces its stored digest, which covers everything about an entry except the paths, so keep the file of the build you actually deployed. A wrong path therefore changes who reads what, and a recorded path cannot be taken back: add `--check` first, which lists each release, group and path without writing. The first file recorded for a group decides its paths; run the command again for another build only to cover releases the first file did not reproduce. The command lists releases that still lack paths. Recorded paths are read as the release's own, so a Role pinned on it keeps the effect it was reviewed with, and nothing else is granted.
- **Unknown result.** After a timeout, lost response or interruption, inspect current authority and use the read-only check before retrying. If a newer approval won, reconcile from that revision. Never force the old attempt over it. Roll back application code only if every reader safely supports persisted pins, changes and revocations, including declaration `meaningVersion`, the two release facts above and the `acceptedDecision` and `undoneDecision` markers on Role cells. Otherwise roll forward. No rollback rewrites the catalog.

### Stage accounts bootstrap

Stage bootstrap is an operator action, not a migration, startup hook, or automatic deploy step. It must remain:

- driven only by the operator stage accounts file; source control holds no stage Tenant, account, or grant ([ADR-0028](../../../docs/adr/0028-stage-accounts-from-operator-data.md));
- explicitly gated to stage;
- idempotent and conflict detecting;
- interactive or otherwise secret-safe;
- outside normal application startup;
- responsible only for the documented initial installation exception.

The operator supplies every stage Tenant, account, and grant in a JSON file outside the repository and names it with `ONTOS_STAGE_ACCOUNTS_FILE`. `mise exec -- pnpm --filter shell-super-app stage:bootstrap-accounts` fails when the variable is unset, the file cannot be read, the file is readable by group or others, or it does not match this shape. Errors never echo file values, and output names accounts but never passwords.

```json
{
  "schemaVersion": 2,
  "tenants": [
    {
      "tenantId": "<uuid>",
      "slug": "<lowercase-slug>",
      "displayName": "<name>",
      "defaultLocale": "<locale>",
      "moduleStateId": "<uuid>",
      "legalEntity": {
        "legalEntityId": "<uuid>",
        "legalName": "<name>",
        "registrationCountry": "<ISO 3166-1 alpha-2>",
        "registrationNumber": "<number>"
      },
      "accounts": [
        {
          "principalId": "<uuid>",
          "authBindingId": "<uuid>",
          "email": "<email>",
          "password": "<12–128 characters>",
          "displayName": "<name>",
          "grants": {
            "owner": true,
            "roles": ["full_access"]
          }
        }
      ]
    }
  ],
  "retiredTenants": [{ "tenantId": "<uuid>", "legalEntityId": "<uuid>", "principalIds": ["<uuid>"] }],
  "retiredAccountEmails": ["<email>"]
}
```

- Every Tenant, slug, legal entity, module state, Principal, binding, and email must be unique; unknown keys are rejected. Exactly one account per Tenant sets `grants.owner`.
- A Tenant may also list `workloads`; see [Stage workload bindings and enrollment](#stage-workload-bindings-and-enrollment).
- `grants.owner` names the account that owns the Tenant. `bootstrapTenantAccess` creates the Tenant's scopes, memberships, the "Plný přístup" Role compiled from the current catalog, and the owner's Assignment in every scope. `grants.roles` lists the further roles the account holds beside its membership; today the only value is `full_access`.
- The bootstrap writes Core intent and reconciles the SpiceDB projection; nothing writes SpiceDB relationships directly. Rerunning with a changed account re-reconciles the same intent.
- `retiredTenants` (may be empty) lists former stage Tenants. The bootstrap revokes their memberships and assignments in PostgreSQL, archives their identity rows, and reconciles, so the projected tuples go with the intent.
- `retiredAccountEmails` (may be empty) lists former stage accounts. The bootstrap bans each one, ends its sessions and removes its password credential. Retired data must not overlap an active Tenant, Principal, or email.
- Use 12–128 characters (Better Auth counts UTF-16 code units) for new or changed passwords. An existing matching 8–11 character password can still sign in and rerun bootstrap unchanged. Replace it in the operator file before recreating the account.
- Keep the file mode `600`. Rerunning with a changed password resets that account's password and ends its sessions. Adding a grant to the file does not revoke anything; only removing or changing the account's data does.

For urgent retirements, keep the remaining accounts' matching passwords and complete the retirement run
before adding accounts or rotating passwords. A rejected password stops the run **before any retirements**;
earlier credential changes and session revocations are not rolled back. Correct the file, rerun and verify
that the retired accounts and tenants no longer have access.

#### Stage workload bindings and enrollment

A workload key lets one principal run the carriers that declare it. A key in this document is a value the
parser or an Action accepts; it says nothing about the bindings a deployment holds.

The optional `workloads` list of a Tenant entry is `[{ "principalId": "<uuid>", "workloadKey": "<key>" }]`.
`principalId` must be the principal of an account of the same entry, each pair may appear once, and the bootstrap
writes the binding after the Tenant's identity rows and access. It creates no credential and no principal of
another kind. A rerun keeps an existing binding; if a declared binding has been revoked, the run is refused and
never revives it. The accepted keys are `STAGE_DECLARED_WORKLOAD_KEYS` in
`packages/core-runtime/src/install/stage-accounts-file.ts`; any other key is refused:

<!-- stage-declared-workload-keys -->

```text
commerce.storefront-client
commerce.storefront-registry.storefront-client
commerce.storefront-registry.address-reader
commerce.search.discovery-projection
core.identity-provider
core.media.ingest
payment.source-ingress
payment.provider-notification-ingress
payment.provider-reconciliation
integration.symmy-admit
integration.symmy-poll
commerce.catalog.symmy-product-import
commerce.catalog.symmy-product-read
commerce.catalog.symmy-variant-gtin
commerce.catalog.symmy-variant-gtin-read
commerce.catalog.symmy-variant-gtin-recovery
commerce.catalog.symmy-variant-localized-facts
commerce.catalog.symmy-variant-localized-facts-recovery
commerce.assortment.discovery-build-facts
commerce.assortment.symmy-fixture-currentness
commerce.inventory.source-write
commerce.inventory.source-read
commerce.inventory.source-provision
commerce.pricing.source-write
commerce.pricing.source-read
pricing.price-group-catalog.source-write
pricing.price-group-catalog.source-read
privacy.core.source-processing-check
privacy.core.measure-execution-check
privacy.core.organization-ico-check
privacy.core.organization-profile-ico-check
privacy.core.organization-business-check
privacy.core.pre-verification-subject-source
privacy.core.retention-classification-check
privacy.core.communications-pre-verification-check
privacy.core.communications-source-processing-check
commerce.market-catalog.source-read
party.registry.invitation-original-address-read
party.registry.source-write
party.registry.source-read
commerce.customer-context.discovery-build-facts
commerce.customer-context.source-write
commerce.customer-context.source-profile-proof
commerce.customer-context.source-read
commerce.customer-context.organization-ico-facts.read
integration.symmy.source-organization-facts.read
communications.core.request-source
communications.core.messaging-adapter
commerce.customer-context.portal-auth-communication-relay
commerce.customer-context.counterparty-invitation-communication-relay
commerce.customer-context.communications-source-assessment
commerce.customer-context.communications-protected-release
commerce.customer-context.communications-invitation-assessment
commerce.customer-context.communications-invitation-release
communications.core.handoff-relay
commerce.channel-publication.refresh-scheduler
commerce.channel-publication.signal-intake
commerce.channel-publication.revision-builder
commerce.channel-publication.withdrawal-worker
commerce.channel-publication.owner-reads
commerce.catalog.communications-document-disclosure
```

A Core system workload key is refused by name, and the whole file with it:

<!-- core-system-workload-keys -->

```text
core.media.catalog-document-download
core.media.integrity
```

Only `core.identity.change-system-workload-enrollment` binds it: a tenant administrator runs it with `ENROLL` for the
module and the key (see [Core Media](CORE_MEDIA.md#enrolling-the-integrity-principal) and
[the document owner](CORE_MEDIA.md#the-document-owner-download)). The same
Action enrolls the system workloads an installed module declares in its manifest.

| Value                                                                        | Who provides it                                                                                                |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Tenant, legal entity, accounts and their ids, `workloads` entries            | The operator, in the accounts file                                                                             |
| Identity rows, access intent, SpiceDB projection, the declared bindings      | Core, during the stage bootstrap                                                                               |
| The `system` principal of an enrolled workload and its bindings              | Core, when the enrollment Action runs                                                                          |
| Module and integration principals' managed API keys, secrets and environment | Provisioned outside the bootstrap by a human operator ([Module credentials](#module-credentials-and-bindings)) |

Every later canonical state change uses a typed Action.

#### Repairing a stopped stage run

A stage run writes identity, then access intent and its projection, then the declared bindings. Nothing rolls a
stopped run back, and there is no command that undoes one.

| What stopped it                                                                               | What to do                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A refused projection (engine unreachable), or a run interrupted before it wrote to the engine | Rerun the same accounts file. It resumes the same Tenant; an exact repeat of a finished run adds nothing.                                                                        |
| A revoked declared binding, or a principal of another Tenant                                  | Correct the accounts file. The run never revives a revoked binding or adopts another Tenant's principal.                                                                         |
| A run killed, or interrupted once it had started writing to the engine                        | The Tenant's scope fence stays `Changing`, and every later access write of that Tenant is refused naming the operation that holds it. Recover that operation as described below. |

Stop the process that ran the operation first; the store cannot tell whether it still runs. Then, with the
administrative `DATABASE_ADMIN_URL` and the SpiceDB settings of that environment:

```sh
pnpm access:write:recover --tenant-id <tenant> --operation-id <operation> --confirm-writer-stopped \
  --operator <who> --reason <why>
```

The command acts only for the operation that holds the Tenant's fence. `--operator` and `--reason` are required and are written to the command's log with the Tenant and the operation (a log line, not a database record: the journal keeps only the code `superseded_by_recovery`). If that operation had committed, it only
releases the fence. Otherwise it takes the fence over under a new operation, ends the old journal as superseded and
projects the Tenant's current complete access intent, which also repairs a half-written graph. The fence stays
`Changing` until that projection commits. If it fails, run the command again naming the new operation, which the
failure reports.

## Compatibility rules

### Database and authorization

Use expand/deploy/contract. During a rolling overlap, both previous and candidate code must tolerate the expanded PostgreSQL and SpiceDB models.

### Module contracts and BFFs

- Public contracts are versioned, bounded, and JSON-safe.
- Normalize values to serializable primitives before public schema validation.
- Test candidate Shell against the previous MicroVertical contract and candidate MicroVertical against the previous Shell contract.
- A dependency outage produces a typed unavailable/degraded state; it must not corrupt persisted module state or disable unrelated modules.
- Server-governed schemas stay server-local and use the Core Effect runtime. Do not reuse a client package's runtime schema object inside the governed server registration.
- Once explicit alternatives are supported, a Customer Configuration resolves exactly one permitted healthy `implementationId` for each selected `moduleId` and rejects missing, ambiguous, invisible, or contract-incompatible alternatives. Until then, one implicit `standard` implementation exists.
- Compatibility versions and immutable build revisions are rollout evidence, not customer-selectable product releases.

### Commerce applications

Follow [Commerce Application Boundaries](./COMMERCE_APPLICATIONS.md). Storefront Applications and their local BFF/proxies deploy independently from OntOS. Promotion must verify each tenant-bound Storefront Client, the separate Portal Account realm, and the native Commerce Storefront API contracts. Commerce Operations deploys as a purpose-built staff consumer of public module contracts, not as Shell/Core business behavior.

### Module Federation and CSS

- React, Modern runtime, and provider-context packages such as i18n must be exact strict singletons on both Shell and remotes.
- `@techsio/ui-kit` is a strict singleton the Shell provides: the Shell shares every subpath the kit exports and loads the kit's precompiled `styles.css` once; a remote consumes the kit with no fallback (`import: false` through `createSharedRuntimeConfig`) and renders inside the Shell's provider tree. Application Composition rejects a remote that shares the kit at another version or with its own fallback, and `scripts/check-remote-ui-kit.mts` fails a remote build whose JavaScript carries kit code.
- Promoted compositions pin immutable `mf-manifest.json` references and permit browser execution only. Routine upgrades wait for a new browser document; they never force-replace a loaded remote.
- Shell/Core SSR renders stable framing and typed placeholders. Any future MicroVertical SSR runs in a MicroVertical-owned isolated process, not the Shell/Core Node.js process.
- Every app owns a CSS prefix/namespace. A Shell or MicroVertical build must not scan, erase, or collide with another delivery unit's utility classes.
- A remote is healthy only when its manifest, remote entry, chunks, shared runtime, localized page, and Shell integration all load successfully.

## Release sequence

Use this sequence for a new or changed MicroVertical:

1. **Plan:** generate the impacted delivery-unit graph from topology and capture compatibility, migration, flag, smoke, and rollback declarations.
2. **Preflight:** validate configuration and record last-known-good artifacts.
3. **Build:** produce and verify immutable target-shaped artifacts.
4. **Migrate:** expand PostgreSQL, verify schemas, publish the SpiceDB schema, and reconcile the v2 projection before deploying a consumer. The migrator never publishes the [access catalog release](#access-catalog-release); that is a separate step after step 7.
5. **Deploy providers:** deploy affected MicroVerticals in dependency order, initially dark.
6. **Expose providers:** verify readiness, module manifest, BFF, remote assets, and public endpoint. Stage public subdomains are declared at service creation in `zerops-import.yaml`, never re-enabled per deploy.
7. **Promote composition:** validate and explicitly promote one immutable candidate revision. A compatible MicroVertical update or installation does not redeploy Shell. Once every instance of every service serves the new build, publish the access catalog release (last step of a promotion; see [Access catalog release](#access-catalog-release)).
8. **Smoke:** open a new browser document pinned to that revision and execute the authenticated distributed smoke suite.
9. **Canary:** activate the selected module—and its explicit implementation once supported—plus affected Storefront Clients for one approved tenant/cohort.
10. **Observe:** hold expansion until the canary window and required signals are healthy.
11. **Expand:** activate additional tenants gradually.
12. **Close:** record deployed digests, smoke evidence, and the new last-known-good set.

Do not report release success before all required smoke checks pass.

### Node build shards

The gate workflow builds the delivery units in parallel shards and uploads their git-ignored outputs.
Every shard is a `node-artifact-build` row (its `shard` and `units` in the `build` list of
`scripts/ci-matrices.json`) that only builds, packs and uploads. The `Deployment Bootstrap and Node
Federation Proof` job, the owner rows (`owner-integration`, which also need the `Prepare integration
database` producer) and the unit rows list `node-artifact-build` in `needs`, so GitHub starts them only
once every shard has uploaded and none of them holds a runner while it waits; they then download them
all (`scripts/unpack-unit-build-outputs.sh` fails naming any unit no shard built). A new unit joins one
shard; `Repository Tooling Tests` fails until it does.

### Adding a vertical

Stage deploys to Cloudflare, so a vertical that merges without its edge placement never reaches
stage and fails the stage edge deploy. The `Repository Tooling Tests` check fails the pull request
first: it needs no secrets, so it also runs for forks. In the same pull request as the vertical:

1. Give the vertical a `cloudflare` block in `topology/reference-topology.json`, with its
   `workerName` and `publicUrlEnv` (`ULTRAMODERN_PUBLIC_URL_<UNIT>`).
2. Add its id to `units` in `topology/cloudflare-placement.json`, and add its service-binding
   targets to `unitServiceBindings` when it calls other placed units.
3. Set `buildEnvironment.ULTRAMODERN_PUBLIC_URL_<UNIT>` to its stage origin,
   `https://ontos-stage-<unit>.<STAGE_ZONE>`.
4. Pick its CPU tier in its `modern.config.ts`: the default is `CLOUDFLARE_WORKER_CPU_MS.vertical`.
   Pass `cloudflareCpuMs: CLOUDFLARE_WORKER_CPU_MS.largeApiVertical` only when Workers analytics
   shows its BFF hitting the default cap.

Before the merge, an operator runs `node scripts/ops/cloudflare-stage-cutover.mts worker-secrets`
from the pull request's checkout, so the new Worker holds its runtime secrets when the stage deploy
ships it, and runs `verify` after that deploy. A vertical needs no new GitHub variables or secrets.

## Stage cut-over and Zerops service retirement

Two operator scripts own the one-time account and service changes around the Cloudflare stage. Run
them from `app/` on a clean `main`. Both read before they write, so a re-run after a partial failure
converges, and `--dry-run` performs every read and prints each mutation instead of running it. Zerops
is reached through the locally authenticated `zcli` and GitHub through `gh`. Secret values stay in
memory: they reach Cloudflare in request bodies, Wrangler and `zcli` on standard input, and never
appear in a command line or in the output.

`node scripts/ops/cloudflare-stage-cutover.mts <step> [--dry-run] [--env-file <path>]` reads
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `STAGE_ZONE` and `STAGE_SHELL_HOSTNAME` from the
environment, or else from the dotenv file `~/.cloudflare-ontos-stage-token`. The optional
`CLOUDFLARE_STAGE_EDGE_API_TOKEN` is the narrower token CI receives. Without it, CI receives
`CLOUDFLARE_API_TOKEN`. The SpiceDB TLS step also needs `ZEROPS_TOKEN`, because `zcli` cannot set
service secrets, and a `CLOUDFLARE_API_TOKEN` with the stage zone permission "SSL and
Certificates: Edit" for the Origin CA.
`provision` creates the composition KV namespace, and the publisher writes its `active` key with
the `CLOUDFLARE_API_TOKEN` it is run with, so both tokens need the account permission "Workers KV Storage: Edit".

The same file holds the Shell's two secrets, because the Zerops Shell they used to live on is
retired: `shellsuperapp_BETTER_AUTH_SECRET` (at least 32 characters) and
`shellsuperapp_ONTOS_GATEWAY_PRIVATE_JWK` (the Shell's Ed25519 gateway signing key as a private JWK,
in single quotes). They use the vault export's `<hostname>_<KEY>` names, so the file also serves
`stage-zerops-services.mts restore --secrets-file`. Zerops is no place for them: it returns a
sensitive project variable only masked, and every service would inherit it. The Worker secrets step
and `verify` fail when either is missing. The file also holds
every module credential, `ONTOS_GATEWAY_MODULE_BINDINGS` and every value in
[Module credentials and bindings](#module-credentials-and-bindings); the Worker secrets step fails before
writing anything, naming the setting, when one is missing, is not one binding per module credential, or is not a reference
where one is required. Those modules' Workers also receive the module API bases
they call by URL on the owners' custom domains. A base a Worker reaches through a service binding, or
only an Outbox Worker on Zerops reads (`ONTOS_ORDER_API_BASE_URL`), is not set. A new value takes effect only after `worker-secrets`, which
gives the Shell the new key and every vertical its derived public JWKS in the same run. To create
them:

```sh
node -e "const c=require('node:crypto');const k=c.generateKeyPairSync('ed25519').privateKey.export({format:'jwk'});const kid=c.createHash('sha256').update(JSON.stringify({crv:k.crv,kty:k.kty,x:k.x})).digest('base64url');console.log('shellsuperapp_BETTER_AUTH_SECRET='+c.randomBytes(48).toString('base64url'));console.log(\"shellsuperapp_ONTOS_GATEWAY_PRIVATE_JWK='\"+JSON.stringify({alg:'EdDSA',crv:k.crv,d:k.d,kid,kty:k.kty,use:'sig',x:k.x})+\"'\")" >> ~/.cloudflare-ontos-stage-token
```

- `spicedb-tls` creates the SpiceDB TLS material as sensitive secrets on the Zerops `spicedb` service,
  and `provision` runs it first. The gRPC pair `SPICEDB_GRPC_TLS_CERT`/`SPICEDB_GRPC_TLS_KEY` is a
  self-signed certificate for `spicedb`, `localhost` and `127.0.0.1` that Node clients pin. The HTTP
  gateway pair `SPICEDB_HTTP_TLS_CERT`/`SPICEDB_HTTP_TLS_KEY` is a Cloudflare Origin CA certificate
  for `ontos-stage-spicedb.<STAGE_ZONE>`, the server name Workers VPC verifies; it needs no DNS record.
  A pair that exists and holds is kept. A partial pair, a wrong name, a mismatched key or a
  certificate expiring within 30 days fails with the pair to remove, instead of rotating silently.
- `provision` runs every step in dependency order. It creates or reuses the remotely managed Tunnel
  `ontos-stage`. It imports `cloudflared` from `zerops-import.yaml`, with the tunnel connector token
  as its `TUNNEL_TOKEN` secret, and imports `outboxworkerhost`. It records their `ZEROPS_*_SERVICE_ID`
  stage variables and deploys `cloudflared`, then waits until the tunnel is healthy. Next it creates
  the Workers VPC services `ontos-stage-db18` (tcp `db18.zerops:5432`, certificate verification
  `disabled`, because Zerops Postgres serves a self-signed certificate and the hop stays inside the
  Tunnel and the project network) and `ontos-stage-spicedb` (HTTPS `spicedb.zerops:8443`, certificate
  verification `verify_full`). cloudflared resolves fully qualified names, and Zerops answers only a
  service's `<hostname>.zerops` name that way. Then it creates Hyperdrive `ontos-stage-runtime`: role
  `ontos_runtime`, caching disabled, origin connection limit 40, and the password read from Zerops
  `db18_password`. Service values such as that password come from the service's data through the
  Zerops API, because `zcli project env` prints sensitive secrets and generated passwords as `REDACTED`.
  The db18 hop is encrypted but not certificate-checked; see "Why db18 TLS is not CA-verified" below.
  It creates the KV namespace `ontos-stage-active-application-composition`, empty until the publisher
  writes the first publication. It writes the IDs
  and stage origins into this placement's `buildEnvironment` for a reviewed PR. It sets the
  `stage-edge` variable `CLOUDFLARE_ACCOUNT_ID` and secret `CLOUDFLARE_API_TOKEN`. Last, it sets every
  placed Worker's secrets with `wrangler secret bulk`: the Shell's secrets from the settings file, the
  SpiceDB preshared key from Zerops, plus `ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage`, because the Worker build's environment never
  reaches the Worker's runtime. A Worker's `SPICEDB_ENDPOINT` is the gateway name
  `ontos-stage-spicedb.<STAGE_ZONE>`, which the VPC service verifies. An existing object that differs from the runbook fails the step instead of being reused.
- `cost-guards` repeats only the cost-guard step, which `provision` runs after the `stage-edge`
  settings (see [Stage cost guards](#stage-cost-guards)).
- `resume` turns the cost kill switch off again.
- `worker-secrets` repeats only the Worker secrets step.
- `verify` runs the cut-over checklist and changes nothing. The tunnel must be healthy, and both
  SpiceDB TLS pairs must exist and hold. Both VPC
  services and Hyperdrive must match the runbook, the composition KV namespace must exist, and the
  reviewed `buildEnvironment` must name them. Every placed Worker must exist and hold each runtime secret `provision` plans for it, and the latest `stage-edge` deployment, which includes
  `cloudflare:proof`, must have succeeded for the checked-out revision. Once `stage` targets
  Cloudflare, the composition KV namespace must also hold key `active`, which the stage deploy's
  composition sync writes. Before activation `verify` only reports that check as waiting, so run it again after
  `activate` and the full deploy, and move DNS only when it passes.
- `activate` runs `verify` and, only when every item holds, sets `OUTBOX_WORKER_MODE=host` and
  `DEPLOY_TARGET=cloudflare` on `stage`. `provision` created the host service it needs.

### Why db18 TLS is not CA-verified

Checked on stage on 2026-10-01 with throwaway Workers VPC services and Hyperdrive configs, since
removed. Hyperdrive tests the connection when a config is created, so each result below is real.

| Path                                                                    | Result                                                                            |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `db18.zerops:5432`, VPC `verify_ca`                                     | TLS works, self-signed certificate, so the check fails                            |
| `db18.zerops:6432` (pgBouncer), VPC `disabled`                          | TLS works; `db` logs in, `ontos_runtime` gets "password authentication failed"    |
| `db18.zerops:6432`, VPC `verify_ca` or `verify_full`                    | "unable to get local issuer certificate": Workers VPC doesn't trust the Zerops CA |
| Hyperdrive `mtls` (CA id + `sslmode verify-ca`) with a VPC `service_id` | rejected: "mtls cannot be used with service_id"                                   |

So the stage hop stays as it is: TLS to the 5432 self-signed certificate, with VPC verification
`disabled`, inside the Tunnel and the Zerops project network. The Node services on Zerops connect to
`db18:5432` over the private network with no `sslmode`. The Zerops CA (`https://app.zerops.io/ca`, an
intermediate valid until 2027-09-01, also at `/etc/zerops-zembed/ca.crt` in every container) signs
only pgBouncer on 6432, and `ontos_runtime` can't log in there.

What would unblock a verified hop:

- Hyperdrive: Workers VPC trusts a custom CA, or Hyperdrive allows `mtls` with `service_id`. It also
  needs a Zerops-CA certificate on the port it reaches: 5432, or 6432 once pgBouncer accepts
  `ontos_runtime`.
- Node services: pgBouncer accepts `ontos_runtime`, or 5432 gets a Zerops-CA certificate. Then
  `sslmode=verify-full` with `sslrootcert=/etc/zerops-zembed/ca.crt`.

### Stage cost guards

Stage runs on Workers Paid ($5 a month, which includes 10M requests and 30M CPU ms). That allowance
covers the whole Cloudflare account, which also runs other projects' Workers, and the stage zone is
shared with them. So the guards measure account-wide usage but only ever change OntOS stage objects. The cut-over script also reads `STAGE_ACCESS_EMAILS` (required, a comma-separated
list of the usage notification emails) and `STAGE_ACCESS_ENFORCE` (default `false`).

- Every Worker config sets `workers_dev: false` and `preview_urls: false`, so the only way in is the
  zone routes the guards cover, and caps CPU per request at 200 ms for the Shell, 100 ms for a
  vertical, and 3000 ms for Catalog and commerce-customer-context (`CLOUDFLARE_WORKER_CPU_MS` in
  `packages/shared-contracts/tooling/modern-config.ts`). Each BFF request builds the whole Effect
  HTTP API runtime, so CPU grows with the endpoint count, and those two verticals have far more
  endpoints than the rest. Raise a cap only when Workers analytics shows real requests hitting it.
- A WAF custom rule `ontos_stage_kill_switch` blocks exactly the placed OntOS stage hostnames. It is
  added next to any rules other projects keep in the zone, created disabled, and re-runs keep its
  current state. The WAF answers before a Worker runs, so blocked requests are never billed. There is
  no rate-limit rule: on the Free plan a rate-limit expression cannot match a hostname, so it would
  throttle every other project in the zone. `cost-guards` also records the zone as the `stage-edge` variable
  `CLOUDFLARE_STAGE_ZONE_ID`.
- `node scripts/ops/cloudflare-stage-cost-guard.mts check` reports the bill. Its hourly workflow is
  removed: it was disabled on 2026-10-30 and the Cloudflare edge target it guarded is retired, so the
  command is run by hand while that is true. It reads its settings from the shell, where the
  `stage-edge` variables are not set, so export `CLOUDFLARE_STAGE_ZONE_ID`, `CLOUDFLARE_ACCOUNT_ID`
  and `CLOUDFLARE_API_TOKEN` first. It sums the whole account's Workers requests and CPU time since
  the billing cycle started, and logs each OntOS Worker's share and the other Workers' total
  (`STAGE_BILLING_CYCLE_DAY`, 1-28, default 1). Past `STAGE_WORKERS_REQUEST_LIMIT` (default 8M) or
  `STAGE_WORKERS_CPU_MS_LIMIT` (default 24M), it enables the kill switch and fails the run. Export
  any of these three optional limits that `stage-edge` overrides. The kill switch only stops OntOS
  stage traffic: if the breakdown shows other projects drive the usage, they need their own action.
- The Workers requests usage notification `ontos-stage-workers-requests` emails `STAGE_ACCESS_EMAILS` at
  5M requests. Cloudflare offers usage notifications to Pay-as-you-go accounts, which a Workers Paid
  account is. If the API still rejects the policy, `cost-guards` and `provision` stop there with the
  Cloudflare error; the notification is the last guard, so the kill switch and Access are already in
  place.
- Access: a service token `ontos-stage-ci` (one-year duration) and a policy `ontos-stage-ci-token`
  for it. `stage-edge`
  holds the token as the secrets `CLOUDFLARE_ACCESS_CLIENT_ID` and `CLOUDFLARE_ACCESS_CLIENT_SECRET`;
  when they are missing, a re-run rotates the token to recover the secret. Enable Zero Trust once in
  the dashboard (the Free plan covers 50 people) before the first run; until then Cloudflare answers
  `access.api.error.not_enabled`, `cost-guards` stops with that to-do, and `verify` reports it.

Only with `STAGE_ACCESS_ENFORCE=true` does `cost-guards` put stage behind Access. Its job is to keep
bots and crawlers from spending the Workers allowance, not to pick who may look: anyone who proves an
email address gets in, through the one-time PIN login set up in Zero Trust, and a login lasts 30 days (`720h`). Only then does it set the reusable policy `ontos-stage-people`
to admit anyone who signs in, so the audience never widens ahead of the applications. It manages three
applications:

- `ontos-stage` covers every placed stage hostname with the people policy and the CI token policy.
  `cloudflare:proof` sends the token as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
- `ontos-stage-public-paths` bypasses Access for the paths that must work without a login. On the
  Shell that is `/shell-super-app-api/auth/api-key/gateway-context`, which verticals call with an API
  key. On every vertical it is `/mf-manifest.json`, `/remoteEntry.js`, `/static/*` and `/locales/*`,
  because the browser loads federated remotes cross-origin without credentials. Cloudflare applies
  the more specific path application before the hostname one. Pages and BFF calls still need a login;
  the browser reaches the BFFs through the Shell, which calls verticals over service bindings.
- `ontos-stage-contracts` bypasses Access for the build-time contracts the Application Composition
  publisher reads: the Shell's `/.well-known/ontos-shell-runtime.json` and `/mf-manifest.json`,
  and every vertical's `/.well-known/ontos-module-manifest.json`. They hold build metadata, never data.
  Access caps one application's destinations, so they do not fit into `ontos-stage-public-paths`.

To turn it off, set `STAGE_ACCESS_ENFORCE=false` and delete the three applications in the Zero Trust
dashboard; `cost-guards` never deletes them.

To resume after the kill switch trips, find out why, then run
`node scripts/ops/cloudflare-stage-cutover.mts resume` (the next manual check trips it again if usage
is still over the limit, so raise the limit variables or wait for the next cycle). To undo the
guards, delete the kill switch rule and the notification in the dashboard and remove the Access
applications.

The cut-over token needs these permissions. Account: Cloudflare Tunnel Edit, Workers Scripts Edit,
Hyperdrive Edit, Connectivity Directory Admin, Access: Apps and Policies Edit, Access: Service Tokens
Edit, Notifications Edit, Account Analytics Read and Account Settings Read. Zone: Zone Read, DNS
Edit, Workers Routes Edit and Zone WAF Edit. A token for the manual check needs Account Analytics Read and Zone WAF
Edit.

### Zerops service retirement

`node scripts/ops/stage-zerops-services.mts retire|restore [--dry-run]` handles the 9 stage
application services that Cloudflare mode no longer uses. The migrator, SpiceDB, `outboxworkerhost`
and the 3 per-vertical outbox workers stay: the workers remain stopped, and `active-composition:publish worker-mode-drift` reads
their status to reconcile Outbox Workers after an Outbox Worker mode switch. The script never changes
`zerops.yaml`, `zerops-import.yaml`, a deploy script, or a GitHub variable.

- `retire` records each service in the versioned file `scripts/ops/stage-zerops-retirement.json`:
  its ID, status, `zerops-import.yaml` entry and stage service-ID variable. It also records the KEYS
  of its variables, split three ways: keys the setup's `run.envVariables` declares, keys inherited
  from the project, and service-level secrets. Values are never recorded. Commit the file. With
  `--confirm`, `retire` then deletes each service with `zcli service delete`. It refuses to delete
  until `stage` deploys with `DEPLOY_TARGET=cloudflare` and `--dns-cut-over` confirms the stage
  hostnames already route to the Workers, which `cloudflare-stage-cutover.mts verify` checked first. `DEPLOY_TARGET`
  only chooses where CI deploys; moving the hostnames is a DNS step outside this repository.
  A re-run keeps the records of services that are already gone.
- `restore --secrets-file <vault export>` re-imports every recorded service that `zerops-import.yaml`
  still declares. It passes each service's secrets as import `envSecrets`, read from a dotenv export
  of the vault keyed `<hostname>_<KEY>`, the names `zcli project env` shows. The export is parsed with dotenv rules, so JSON values such as the private JWK belong in single quotes. Today those secrets are
  `ONTOS_GATEWAY_PUBLIC_JWKS` on each vertical, plus `BETTER_AUTH_SECRET`,
  `BETTER_AUTH_TRUSTED_ORIGINS`, `BETTER_AUTH_URL` and `ONTOS_GATEWAY_PRIVATE_JWK` on the Shell. If
  the file lacks any recorded secret, `restore` changes nothing. Otherwise it points every stage
  `ZEROPS_*_SERVICE_ID` at the new service (and fails, changing no variable, if Zerops does not list one), sets `DEPLOY_TARGET=zerops` and dispatches the full
  Zerops deploy. Moving the Shell hostname back to Zerops remains a DNS step.

## Stage cost profile

Stage on the Cloudflare target keeps only the data plane and its helpers on Zerops, each in one
container with a hard ceiling, so a runaway process cannot grow the bill:

| Service                         | Runs                 | CPU (shared) | RAM          | Disk    |
| ------------------------------- | -------------------- | ------------ | ------------ | ------- |
| `db18` (`postgresql:single@18`) | always               | 1-2 cores    | 1-2 GB       | 1-10 GB |
| `spicedb`                       | always               | 1 core       | 1 GB         | 5 GB    |
| `cloudflared`                   | always, 1 connector  | 1 core       | 0.125-0.5 GB | 1 GB    |
| `outboxworkerhost`              | always               | 1 core       | 0.125-1 GB   | 1-2 GB  |
| `migrator`                      | only during a deploy | 1-2 cores    | 0.5-2 GB     | 5 GB    |

`zerops-import.yaml` declares the ceilings of the stage-only services. The `db18`, `spicedb` and
`migrator` ceilings are set on the stage services only, so production's derived import keeps Zerops'
defaults. The dedicated per-vertical outbox workers do not exist on stage while
`OUTBOX_WORKER_MODE=host`; each deploy reads a deleted worker as stopped. To switch stage back to
`dedicated`, import their `zerops-import.yaml` entries again and point the
`ZEROPS_*_WORKER_SERVICE_ID` stage variables at the new services before the deploy.

High availability stays one command away: `production-environment.mts` (below) derives `:ha` managed
services and at least two containers per runtime service from the same import, and production runs the
dedicated outbox workers instead of the host.

## Create production

Stage stays cheap: `zerops-import.yaml` declares its services in single-container mode
(`postgresql:single@18`, one container per runtime). Production runs the same topology in high
availability. `node scripts/ops/production-environment.mts` derives production's import from
`zerops-import.yaml` instead of keeping a second copy:

- every managed service switches from `:single` to `:ha` (`db18` becomes `postgresql:ha@18`);
- every runtime service runs at least 2 containers, except the migrator, which runs once per deploy;
- `cloudflared` and `outboxworkerhost` are left out: they serve only stage's Cloudflare target, and
  production runs each owner's dedicated outbox worker.

`render-import` prints that import without secrets, for review. `provision` builds production. Run
it from `app/` on a clean `main`. Like the stage scripts, it reads before it writes, so a re-run after
a partial failure converges, and `--dry-run` performs every read and prints each mutation instead of
running it. It reaches Zerops through the locally authenticated `zcli` and GitHub through `gh`. It
never deletes a service, variable or secret, and never touches `stage` or `stage-edge`.

Before running it:

1. Log `zcli` in with an account that may create projects in the stage project's organization.
2. Create a Zerops access token for production CI.
3. Export the supplied service secrets from the vault as a dotenv file keyed `<hostname>_<KEY>`,
   with JSON values in single quotes: `shellsuperapp_BETTER_AUTH_URL`,
   `shellsuperapp_BETTER_AUTH_TRUSTED_ORIGINS`, `shellsuperapp_ONTOS_GATEWAY_PRIVATE_JWK`, and
   `<vertical>_ONTOS_GATEWAY_PUBLIC_JWKS` for each vertical with a public subdomain. Production needs
   its own gateway key pair and auth origin, not stage's.

```sh
cd app
printf %s "$PRODUCTION_ZEROPS_TOKEN" | node scripts/ops/production-environment.mts provision \
  --secrets-file <vault export> --zerops-token-stdin --dry-run
# review the plan, then run the same command without --dry-run
```

`provision` does this, in order:

1. Creates the GitHub environment `production` when it is missing, deployable only from `main`, with
   no required reviewers.
2. Finds the production project: the one `ZEROPS_PROJECT_ID` names, else the one named
   `ontos-production`, else creates `ontos-production` in Serious core mode, in the stage project's
   organization (`--org-id` overrides). It refuses a `ZEROPS_PROJECT_ID` that names the stage project.
3. Imports the services the project lacks, with their secrets. Zerops generates
   `BETTER_AUTH_SECRET` on the Shell and `SPICEDB_DATABASE_PASSWORD` and
   `SPICEDB_GRPC_PRESHARED_KEY` on SpiceDB at import (`#yamlPreprocessor=on`); the rest come from the
   vault export. If the export lacks one, nothing is imported. A service-ID variable that already
   names a different service fails the run.
4. Sets only the `production` variables that differ, once Zerops lists every service:

   | Variable                                                  | Value                                                                       |
   | --------------------------------------------------------- | --------------------------------------------------------------------------- |
   | `ZEROPS_PROJECT_ID`                                       | the production project                                                      |
   | `ZEROPS_MIGRATOR_SERVICE_ID`, `ZEROPS_SPICEDB_SERVICE_ID` | the migrator and SpiceDB                                                    |
   | `ZEROPS_SHELL_SERVICE_ID`                                 | the Shell                                                                   |
   | `ZEROPS_<SETUP>_SERVICE_ID`                               | each vertical and each outbox worker, named after its `zerops.yaml` setup   |
   | `SPICEDB_ENDPOINT`                                        | `spicedb:50051`, the in-project SpiceDB whose gRPC certificate runtimes pin |
   | `DEPLOY_TARGET`                                           | `zerops`                                                                    |
   | `OUTBOX_WORKER_MODE`                                      | `dedicated`, one worker service per owner                                   |

5. Sets the `ZEROPS_TOKEN` secret from standard input when `--zerops-token-stdin` is given. Until
   `production` holds that secret, the flag is required and the run fails before changing anything.

SpiceDB starts only with its gRPC and HTTP gateway TLS secrets. After `provision`, create them on
production's `spicedb` service with `spicedb-tls`, which reads `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_API_TOKEN` and `ZEROPS_TOKEN` from the environment or `--env-file`:

```sh
node scripts/ops/production-environment.mts spicedb-tls --gateway-hostname <name in a Cloudflare zone> --dry-run
node scripts/ops/production-environment.mts spicedb-tls --gateway-hostname <name in a Cloudflare zone>
```

The first command only previews; the second creates the secrets.

`provision --dry-run` needs neither the token nor the secrets file; it lists what the real run needs.
[Stand up production in under an hour](../../../docs/runbooks/production-fresh-deploy.md) walks the whole sequence.

`provision` does not set Zerops project variables. Before the first deploy, set on the production
project the values stage holds at project scope, with production's own origins:
`MODERN_PUBLIC_SITE_URL`, `ONTOS_GATEWAY_ISSUER` and `ULTRAMODERN_MF_DEV_ORIGIN`. Production also needs its own enforced authorization evidence and
context (see [Fail-closed authorization promotion](#fail-closed-authorization-promotion)).

## Required smoke suite

Provider readiness alone is insufficient. The post-deploy release gate exercises:

- readiness for every affected service;
- PostgreSQL schema/journal/grant verification;
- candidate SpiceDB schema and representative permissions;
- Shell login and session resolution through the configured HTTPS origin;
- tenant and legal-entity selection;
- governed Shell composition and navigation;
- module-manifest fetch;
- Module Federation remote entry and chunk loading;
- localized MicroVertical rendering with shared i18n context;
- gateway assertion issuance and one authorized BFF read;
- logout redirect and cookie clearing;
- isolation of staff and Commerce Portal BetterAuth cookies/sessions;
- one Storefront Client plus anonymous, B2C, and B2B customer-context checks when Commerce is affected;
- contract/build-skew rejection and, once supported, explicit implementation-selection rejection;
- native Commerce Storefront API checks when present;
- basic responsive layout/CSS geometry;
- absence of unexpected browser errors and HTTP 5xx responses.

Run affected unit, integration, database, contract, and browser tests in CI as well. A root `/` health probe cannot substitute for this suite.

## Observability

Observability is part of the deployable contract, not a response to a failed release.

Every deploy and smoke record includes:

- environment, source SHA, artifact digest, delivery-unit `appId`, and version;
- deployment phase, operation, correlation ID, start/end time, and duration;
- readiness/smoke result and stable failure code/stage;
- previous and candidate versions for rollback;
- bounded logs for the failing service and direct dependencies.

Automatically collect failed-service logs. Alert if the administrative migrator remains running after the migration phase.

Never log credentials, signing material, cookies, raw assertions, complete tenant/composition payloads, or unbounded schema diagnostics. Unexpected defects keep full internal Effect causes at the owning server boundary with correlation context, except in a process on a storefront request path, which logs the reduced cause [Errors](./ERRORS.md) states; public errors remain typed and sanitized.

## Rollback

Rollback must be executable and tested before rollout:

1. deactivate the affected tenant module state/canary;
2. stop further promotion;
3. identify the failed unit and the last successful phase from structured evidence;
4. explicitly promote the previously validated composition revision;
5. restore affected delivery units using the deployment automation's immutable release records. Composition pins public contract and MF-manifest digests; its `buildMarker` alone is not an executable artifact identity. The publisher in #374 must bind the composition revision to those release records before supporting rollback;
6. leave additive PostgreSQL and compatible SpiceDB changes in place;
   Exception: the dedicated database identities cannot be rolled back by redeploying the previous release, because its verifiers reject the `trust` schema. Ship the forward rollback release described in [Database trust boundaries](./DATABASE_TRUST_BOUNDARIES.md#rollback) instead.
   Exception: an earlier Communications build is not a rollback target while message intents are pending; see
   [Messaging adapter](./MESSAGING_ADAPTER.md).
7. rerun the complete authenticated smoke suite;
8. record the rollback artifacts and outcome.

If cleanup or endpoint provisioning returns an error, accept only a recognized idempotent state and verify the final state. `continue-on-error` without final-state verification is not rollback or idempotence.

## Merge queue and the main deploy path

`main` accepts changes only through the GitHub merge queue (the `Protect main` ruleset). The queue
runs the gates once, on the exact commit that will land on `main`, and its required check is the
`Workspace gates` job, which needs every gate job. Add a new gate job to that job's `needs`, not to
the ruleset. The queue rebases, so `main` stays linear.

Merge a green pull request by adding it to the queue:

```sh
gh pr merge <number>   # or the "Merge when ready" button
```

No merge strategy flag is needed: the queue rebases. Before the pull request's own checks pass, the
command enables auto-merge, and the pull request joins the queue once they do. It leaves the queue if
its merge-group run fails. Nobody bypasses the queue, so do not pass `--admin`.

When an entry leaves the queue, the queue builds every entry behind it again on a new
`gh-readonly-queue/main/pr-<number>-<base commit>` ref, and GitHub leaves the replaced entries' runs
running. The `cancel-replaced-queue-runs` job of each new merge-group run cancels the older live
merge-group runs of the same pull request as soon as it gets a runner. An entry that leaves without
being rebuilt fires no event, so its run ends by itself. That job is outside `Workspace gates`; if it
fails, the entry still merges, but its run concludes `failure`, so the push of that commit finds no
proof and runs the gates once.

A merge-group run stops itself as soon as one of its early checks fails: lint, the repository tooling
tests, the source and static contracts, the build shards, the database producer, the browser checks or
the deployment bootstrap. Each of them has a `stop-red-queue-run-after-*` job that starts only when that
check failed and cancels the run. `Workspace gates` still runs on the cancelled run and fails, so the
queue removes the entry without waiting for the owner rows. Pull request runs still run every job, so
their authors see every failure.

A merge-group entry of one pull request skips its gates when that pull request's own run already
tested the same tree on the same base. Each pull-request run records the tree, base, head and plan mode
of the merge commit it tested (the `ci-comparison` artifact, kept 30 days). The entry's `queue-proof`
job merges the pull request's current head onto the entry's base itself (`git merge-tree`). It accepts a
record only when that merge is exactly the entry's tree, the run is a successful `pull_request` run of
this workflow from a head in this repository, and its record names that tree, base and head with a full
or affected plan. `Workspace gates` then passes on that proof and the plan summary names the run. A group
of several pull requests, a moved base, a fork head or any failed lookup gives no proof, so the gates run
(`app/scripts/ci/pull-request-proof.sh`).

The push that lands the commit deploys nothing. `queue-proof` looks for a successful `merge_group`
run of the workflow on that commit; when one exists every gate job is skipped and `Workspace gates`
passes on that proof. A commit without one (a dispatch on a commit pushed before the queue) runs the
gates.

## Pull-request and release hygiene

Every deploy-affecting PR includes a deployment-impact section containing:

- affected delivery units and dependency order;
- configuration/secrets additions and preflight evidence;
- PostgreSQL and SpiceDB compatibility classification;
- N/N-1 public contract evidence;
- installation and tenant-activation plan;
- immutable artifact digest and parity-gate result;
- smoke commands and expected signals;
- last-known-good versions and rollback commands;
- observability fields/dashboard location;
- generator changes required for future MicroVerticals.

Separate review concerns when useful—normally deployment generator/infrastructure, compatible schema, application behavior, and activation—but assemble and prove one immutable release candidate before merge. Do not merge a release and then use stage to discover one failure per follow-up PR.

After any failed rehearsal or rollout:

1. stop the train;
2. preserve the exact artifact, deployment plan, and logs;
3. reproduce the failure in the parity environment;
4. fix the entire failure class and add a regression test;
5. rebuild once and rerun the ordered gates from the beginning.

Use the CI provider's rerun or manual dispatch for a genuine retry. Do not create empty commits to retrigger a pipeline.

## Historical release evidence

Git history and regression tests own the detailed rollout-failure record. When a failure class recurs or deployment behavior changes, add a permanent automated contract test instead of extending a prose commit list.

## Authorization deployment

Authorization v2 is the only model: there is no compatibility baseline, no report-only window, no enforced-promotion artifact, no inventory/impact/readiness evidence chain and no fixed stage context. A release that changes authorization publishes the v2-only SpiceDB schema (generated from the Core schema constant and pinned by a test) and, for a new or changed stage Tenant, runs the operator stage bootstrap ([Stage accounts bootstrap](#stage-accounts-bootstrap)). Apply the schema before any runtime that reads it, and reconcile the projection through the single Core writer.

Production has no fixed accounts and no operator stage accounts file. Its promotion approval gate is owned by issue #369 and is independent of the authorization model. Rollback restores the prior application artifact; it must not resurrect authority that was revoked in the meantime, because the v2 projection follows Core intent and only a reviewed intent change restores a grant.

## Operator-only legacy completion gate

Before first authority publication, the first active-to-draining fence, a recovered migration, and a replacement pointer publication, the administrative publisher rechecks the configured retired-provider inventory and requires the published owner legacy-completion verifier. Missing verifier, incomplete observation, unknown owner database, unresolved legacy work, or failed evidence retention refuses publication. Closing new durable admission does not itself establish legacy absence.

The operator sets `ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY` to an absolute private directory. Whoever runs the publisher (an operator or separately provisioned automation; no workflow on `main` does since #1496) creates that mode-0700 directory and keeps its sanitized evidence, including failed attempts, outside the logs. The publisher retains each sanitized native identity/result observation as an exclusive mode-0600 JSON artifact there. A retained observation cannot authorize a later attempt: its live callback, exact database/system/runtime identity, native transaction and revision must match the current transition. Provider credentials and database URLs remain the existing distinct operator/runtime configuration; evidence contains no handoff payload or credentials.

Privacy observes all tenants through its deployment-only administrative verifier, with native full-visibility and READ COMMITTED checks. It holds its own dispatch/outcome table locks while Core verifies its immutable message evidence and commits the fence in a separate transaction. No raw executor crosses the published interface. Unmarked legacy obligations remain unresolved; the gateway never invents an original release, adopts work, marks delivery done, or treats a fresh environment as evidence about another environment. Current marked completion requires the exact owner handoff and immutable successful outcome.

Stated limit: any dispatched measure whose status is not `SUCCEEDED`, such as `BUSINESS_REJECTED`, refuses every transition that runs this gate, even after its delivery is acknowledged. Only a later `SUCCEEDED` owner outcome clears it. A Party Registry rejection is a durable receipt replayed for the same handoff, so that block is permanent. So is the block for any `party.registry` or `commerce.customer-context` measure: dispatch accepts them, but production Privacy configures an owner outcome authority only for `integration.symmy` and `communications.core`, so their result can never be recorded as `SUCCEEDED`. No supported command overrides it (`outbox:dead-delivery release` does not change the measure), and dispatch or outcome rows must not be edited. A drain refused this way leaves the old release active with durable admission closed; reopen it with `mise exec -- pnpm active-composition:publish resume-durable-work --expected-revision <old revision>`.

An existing base-schema authority first receives the additive opt-in Core completion and dead-delivery resolution migrations through the normal Drizzle journal. Only that compatible expansion runs before drain verification; the full owner migrator remains deferred until the old authority is verified and sealed. Repeated migration skips the already journaled expansion.

Core acquires its exclusive authority fence before requesting owner leases, matching the authority-before-owner order of public Actions. The owner lock remains held through the actual Core commit. A later owner connection/finalizer failure does not undo an already committed Core transition: retain the exact failure and independently inspect native authority before recovery, as for provider settlement failures.

## Portal Auth password reset upgrade

Apply `20261216021127_retire-reset-email-fingerprint` before starting the new Portal Auth API.
The new writer omits `identifier_digest`, so the column must be nullable. Keep the column while an
older writer can still run, including during rollback. Check both an existing reset link and a newly
issued one; see the [operator notes](../../../docs/runbooks/commerce-portal-auth-fresh-deploy.md#operator-notes).

## Portal Auth e-mail route

`COMMERCE_PORTAL_AUTH_EMAIL_ROUTE` declares where the three Portal Auth e-mails (verification,
password reset, one-time code) go: `DIRECT` or `COMMUNICATIONS`. Set the same value for the Customer
Context API and for the host that runs its Outbox Workers. It is not a secret. No credential, key or
peer selects or changes the route (#1681). Nothing here approves a production switch.

| Declared         | Relay credential | API                                   | Worker host                                  |
| ---------------- | ---------------- | ------------------------------------- | -------------------------------------------- |
| `DIRECT`         | named            | sends directly                        | relays what was committed, sweeps            |
| `DIRECT`         | none             | sends directly                        | sweeps expired protected values only         |
| `COMMUNICATIONS` | named            | commits issuance and request, no send | relays, sweeps                               |
| `COMMUNICATIONS` | none             | commits issuance and request, no send | relays nothing, logs the missing key, sweeps |
| not set          | none             | direct while Auth's outbox is empty   | composes nothing                             |
| not set          | named            | blocked                               | blocked, logs the variable                   |
| any other value  | any              | blocked                               | blocked, logs the variable                   |

Without the realm nothing of this is composed. "Blocked" sends no e-mail, replays no enrollment and
creates no enrollment account. "Auth's outbox is empty" means `commerce_auth.communication_request_outbox`
has no row of `COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID` (of any Tenant when that is not set); it is
asked at every send. Do not rely on "not set": create the variable before the deploy (below).

An enrollment operation keeps the route it started on. The realm writes it to `commerce_auth."user".email_route`
in the insert that creates the account. A replay or the enrollment continuation on another route sends
nothing and reports the operation unavailable; return to the original route to continue it. An account
from before this column counts as `COMMUNICATIONS` when Auth holds its issuance and as `DIRECT`
otherwise. Password reset and one-time code are new user decisions each time and follow the current
route. The enrollment continuation (OD-4, AD-3) is a read-only observation: it reads only whether the account of the
operation exists and is verified, makes no provider call and sends nothing, so the operation stays unresolved until the
user verifies the address. A replay of the same enrollment invocation on `DIRECT` re-issues the verification link
again, as before D22 (#1681); on `COMMUNICATIONS` it names the same issuance and sends nothing new while one is held.
The user asks for a new e-mail at `POST /api/portal-auth/send-verification-email`, which sends nothing for an account
that started on the other route
([the Messaging Adapter](./MESSAGING_ADAPTER.md#the-enrollment-sends-no-second-verification-e-mail)).

**Before the deploy.** Create `COMMERCE_PORTAL_AUTH_EMAIL_ROUTE` explicitly in every environment,
also where Communications is not used: set `DIRECT` there. A deployment that already names the relay
credential, or has rows in the outbox, sets `COMMUNICATIONS`, or `DIRECT` if it has left it: the
running release ignores the variable, the new one blocks without it. On Zerops it is a `migrator`
service variable (not a secret) that `commerce-customer-context`, `commerce-customer-context-worker`
and `outbox-worker-host` reference as `${migrator_COMMERCE_PORTAL_AUTH_EMAIL_ROUTE}`; create it
before the first deploy that carries the reference. This repository does not show what Zerops passes
for a reference to a variable that does not exist, and any value other than blank, `DIRECT` or
`COMMUNICATIONS` blocks Portal Auth e-mail and enrollment account creation. Apply the Auth migrations
before the new API starts: `email_route` (earlier release), `20261208222349_portal-auth-bind-release-content-digests`
(adds `communication_issuance.released_content_digests`, a jsonb of the content digest pinned per issuance and intent) and
`20261208223741_portal-auth-pin-submitted-request` (adds `communication_request_outbox.submitted_request`, the first
Privacy-bound request body, pinned under the row lock and resubmitted unchanged).

**Retired Auth columns are kept (drop them in a later release).** `verification_possible_submissions`,
`verification_refused_submissions` and `verification_send_claimed` were added by the earlier release's migrations
`20261201085647` and `20261201095128`. No code of this release reads or writes them (a test fails if one does), and no
migration drops them: an instance of the previous release still writes them during a rolling deploy and after a
rollback. Drop them in a migration of a **later** release, after no instance of the previous one can run.

**Mixed versions.** The columns stay, so a previous-release instance keeps counting and claiming. During the deploy an
instance of the previous release may still re-send the enrollment verification e-mail, which this release no longer
counts. A request that Auth committed to its outbox before the deploy has no pinned body: if Communications asked for
the Privacy-bound request after the deploy and keeps answering unavailable, such an in-flight request can keep stalling
until its issuance expires (accepted gap, [evidence](../evidence/1598/acceptance.md#gap-table)).

**Prove every Privacy key before the Portal Auth relay is switched on.** With `privacy.core` active,
prove `privacy.core.pre-verification-subject-source` for the Portal Auth relay's integration principal,
and `privacy.core.communications-pre-verification-check` for that principal, for the handoff relay's and
for the system principal Communications enrolled (its enrollment's `pending` list must be empty: one run
while `privacy.core` was inactive lacks the key). While the Privacy question fails at intake nothing is
decided or erased and Auth's relay asks again: repairing the key before the issuance expires sends the
message. After the expiry the link or code is gone, so an unrepaired key still loses every message of
that time.

**Turning Communications on.** Confirm that Communications, Privacy and the relay's four bases and
credential are configured for the flows you mean to send. Set `COMMUNICATIONS` on the worker host,
then on the API. Nothing historical is sent: no account, earlier issuance or source event is
backfilled. The real Resend adapter is wired in production (see
[the Messaging Adapter](./MESSAGING_ADAPTER.md)), but nothing is sent until the provider variables, the webhook
route entries, the Privacy policies and the workload bindings above exist, and step 3 above is blocked in production.

**Turning it off.** Set `DIRECT` on the API, then on the worker host. Keep the relay credential until
the outbox has no `PENDING` row and the source worker has no delivery left, so committed requests are
drained; removing it earlier leaves them pending until their issuance expires. Nothing pending or
unknown is resent directly. Do not clear outbox, issuance or `email_route` rows.

While the API and the worker disagree, nothing is sent twice: only the API writes the outbox, and a
worker on either declared route only drains it.

Proof, in process and without Communications or a provider:
`verticals/commerce-customer-context/tests/integration/portal-auth-route-pinning.test.ts` and
`tests/unit/portal-auth-email-route.test.ts`. No deployment was switched.

## Counterparty invitation proof seal key

`COMMERCE_INVITATION_PROOF_SEAL_KEY` seals the one-time proof of a Counterparty Access Invitation
(#1661). It is a secret of at least 32 characters and its own: never reuse the Portal Auth realm's or
another seal's. On Zerops it is a sensitive `migrator` service secret that `commerce-customer-context`,
`commerce-customer-context-worker` and `outbox-worker-host` reference as
`${migrator_COMMERCE_INVITATION_PROOF_SEAL_KEY}`. Only the API uses it; the two worker setups receive
it because the repository gives a module's credentials to all of them. A human operator, never an agent,
creates it.

**Leave it unset until the owner decision OD-6 below is closed and the relay credential is
bound.** Until then no invitation message can be sent, and every Create or Resend leaves an Outbox delivery that waits
(asked again every minute, without completion debt, so it does not block release publication) until the invitation
expires or the relay is repaired. Creating or resending an
invitation publishes `commerce.customer-context.counterparty-invitation-delivery-requested.v1` in the same
transaction, and Core does not backfill a message published before a consumer subscribed, so the consumer, the
Customer Context Outbox Worker `commerce.customer-context.request-counterparty-invitation-communication`
(#1405), must also be deployed first.

The consumer needs `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS` (secret):
`[{ "tenantId": "<tenant uuid>", "apiKey": "<managed API key>" }]`, one entry per tenant, read at every
delivery, with `ONTOS_SHELL_GATEWAY_BASE_URL` and `ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL`. The key
belongs to an `integration` principal of the tenant bound to
`commerce.customer-context.counterparty-invitation-communication-relay`, `communications.core.request-source`,
`commerce.customer-context.communications-invitation-assessment`,
`privacy.core.pre-verification-subject-source`, `privacy.core.communications-pre-verification-check` and
`party.registry.invitation-original-address-read`. The tenant's `ENROLL` of
(`commerce.customer-context`, `commerce.customer-context.submit-portal-auth-communication-request`) covers the
invitation source worker too; it must not get a second system principal.

The invitation hops wait; they do not defer a release. A relay or Communications (or Privacy) that does not answer, and a
missing relay credential or configuration, are asked again one step (60 seconds) later while the invitation is valid, as a
deferral Core never charges to the retry budget, so an outage that ends before the expiry still requests the message.
Once the invitation has expired nothing valid is left: the delivery ends with a warning and nothing is requested. The
messages of these hops carry **no completion debt**, so a waiting delivery does not block a release drain. A refusal that
no wait can change ends the delivery `dead` at once: the relay Action's own refusal (`INVITATION_RELAY_REFUSED`), a
Communications refusal for good, a delivery Core cannot verify or a reference the contract cannot express; repair the
cause and redrive it, see [Dead Outbox deliveries](#dead-outbox-deliveries-during-a-composition-drain). A relay that
answers that it already holds the request is a success. If the relay committed and no hop submitted the message before the
expiry, the outcome observer records it on the proof (`NOT_SUBMITTED` / `NOT_SUBMITTED_BY_EXPIRY`); a relay that never
committed leaves only the warning, because the Tenant-wide relay hop has no company scope to record in (gap).

**No production invitation message is possible yet.** No supported production writer binds the workloads
above to an integration principal (OD-6), so both relay Actions refuse their keys. The company scope of the
chain (OD-5, decided as a reviewed Shell route scope) is in place: for these deliveries alone the Shell issues
company calls, and only for the company Core recorded on the Action that issued the invitation
([Authorization](./AUTHORIZATION.md#registered-workload-gateway-authority)). Nothing is submitted without the
company.

A message also needs, per tenant, all of the following. Each missing one releases nothing; none has a default.
What a missing one does to the delivery is [below](#what-stops-an-invitation-message-and-what-recovers-it).

- `ONTOS_COMMERCE_INVITATION_COMPANY_NAMES` (not secret):
  `[{ "tenantId": "<uuid>", "legalEntityId": "<uuid>", "displayName": "<approved name>" }]`. Exactly one entry
  per company. The legal name and Party display names are never used instead.
- `ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES` (not secret):
  `[{ "tenantId": "<uuid>", "legalEntityId": "<uuid>", "storefrontId": "<key>", "template": "https://…/{invitationId}#reference={proofReference}&proof={proof}" }]`,
  one entry per company and Storefront; omit `storefrontId` for Counterparty-wide invitations. `{proof}` stands
  exactly once, after the `#`; `{invitationId}` and `{proofReference}` stand exactly once each, because a signed-in
  customer accepts with all three (`PUT /storefront/v1/invitations/{invitationId}/acceptance`). A template without
  them releases nothing. **No storefront claim page exists yet**: the acceptance route is published, but no
  storefront has a page that opens the link and calls it, so do not set a template until the storefront has one.
- Both variables are read by the `commerce-customer-context` request service; a value that is unset, unreadable
  or an unresolved `${...}` reference counts as not set.
- Create and Resend accept every delivery binding #326 publishes, as before D22 (AD-2), including
  `APPROVED_RECIPIENT_DISCOVERY` and any reference shape. Only the **message** needs `deliveryMethod`
  `VERIFIED_CONTACT_POINT` with `deliveryReference` `<contact point id>:<revision>` of an e-mail Contact Point that is
  still Current at that revision; an invitation without one is created and its message stops. `APPROVED_RECIPIENT_DISCOVERY`
  has no supplier.
- Who may name which contact is decided by Party Registry, asked with the inviter's own relayed identity (no
  permission is added, the module never asks as itself), by the **kind of inviter**, taken from the authentication
  namespace the principal signed in through and never from the grants it holds. A portal (customer) administrator,
  Commerce portal namespace, may use only a contact Party Registry ties to that Counterparty's company, through its Read
  `party.registry.api.contact-point-counterparty-link`: the Counterparty's own Party, or a Party with a Current ACTIVE
  `CONTACT_PERSON_OF` relationship to it, after alias and merge resolution, and an ACTIVE Current e-mail at the named
  revision. They need **no** Party permission, and holding one does not widen this. Staff, the Shell staff namespace, keep
  the Party-read rule: they must be allowed to read the contact (`party.registry.contact-point.read` and
  `party.registry.contact-point-value.read`). An inviter of any other kind is refused before any Read is asked
  (`inviter_authority_denied`), so no proof is issued. Every other answer (unrelated, another company's or Tenant's,
  unknown, ended, replaced, not an e-mail) is the same `invitation_invalid`, so a refusal does not say whether a
  contact exists. Party Registry that cannot answer makes the Action unavailable and writes nothing.
- The tie is asked again when the message is assessed and released, but **only for a proof the tie rule admitted**: the
  proof records the rule that admitted its contact (`contact_rule`, `COMPANY_TIE` or `PARTY_READ`; proofs staged before
  migration `20261208202150` are `COMPANY_TIE`). So an invitation of a portal administrator ends with the tie: if the
  person leaves the company (the `CONTACT_PERSON_OF` ends), or their Party is archived, nothing is released and nothing is
  sent (`CONTACT_NOT_TIED`, final). A staff invitation is not tied, and its release does not ask. A tie Read that Party
  Registry refuses to the caller answers denied, never unavailable. An archived Party, the contact's or the person's, is
  never tied.
- `party.registry` active, and the tenant's `ENROLL` of (`communications.core`,
  `communications.core.message-handoff`) run after it, so its system principal also holds
  `party.registry.invitation-original-address-read`.
- A Current Privacy policy in `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES` for the tenant, the company,
  source purpose `commerce.customer-context.counterparty-access-invitation` and resource type
  `commerce.customer-context.counterparty-invitation-recipient`. Its values are the Privacy owner's.
- CS/EN wording: version 1 of the Counterparty invitation e-mail copy was approved by the product owner, who is also
  the invitation owner, on 9 December 2026 (word for word as in the catalog, digests pinned by a unit test; a change of
  any word is a new version and needs a new approval). The approval never activates it: a Tenant administrator still
  has to prepare and activate that revision per tenant, or nothing is sent. The inviting company's display name is
  operator configuration and was not approved with the wording. The Portal Auth copy stays `PENDING-APPROVER`.

Until the secret is set, both Actions answer unavailable and create nothing, as production did before:
it composed no proof delivery. A value shorter than 32 characters, and a reference that nothing resolved
(`${...}`), count as not set. A value sealed under a replaced secret can no longer be opened, so it is
never released. No deployment was changed. See the
[Customer Context README](../../verticals/commerce-customer-context/README.md#counterparty-invitation-proof-delivery--commerce_invitation_proof_seal_key).

### Open handoff to the Party Registry owner: which contacts belong to a company

`contact-point-counterparty-link` is built and tested, but three points are the Party Registry owner's to confirm
before production relies on it. Until then the rule below is **PROPOSED**:

1. **Both ties count.** A contact is the Counterparty's when its Party is the Counterparty's own Party, or a Party
   with a Current ACTIVE `CONTACT_PERSON_OF` relationship (person to the Counterparty's organization) to it, aliases
   and merges resolved on both sides. If only the organization's own contacts should count, the second tie goes.
2. **Staff keep maintaining `CONTACT_PERSON_OF`.** The Read trusts that relationship as Party Registry's own record,
   and a customer administrator can invite exactly the people it lists. Party Registry's relationship Actions are
   the only writers; if that is not the owner's intent, the colleague-address case has no source.
3. **The purpose of the contact is not asked.** The tie is by Party: every Current ACTIVE e-mail contact of a tied
   Party counts, whatever its purpose or privacy classification, a tied person's private (`PERSONAL`) e-mail
   included. The administrator never sees the address, and the message still passes the invitee's Privacy binding.
   This is **accepted** for the PROPOSED rule; if only business contacts should be invitable, the Read must
   limit the tie by purpose.

The Read is declared for `commerce-customer-context` with the verified identity relayed (`subject: identity`, as
`counterparty-read`) and for the invitation workload that assesses and releases the message, and its handler refuses any
other caller. It answers `TIED` or one `NOT_TIED`, and never an address.

### What stops an invitation message, and what recovers it

Create and Resend refuse a contact the inviter may not use and, for a binding that names one, a revision that is not a Current e-mail. These can still happen after one was accepted.
They are final answers of the invitation owner: Communications records the message as not sent, the delivery
completes, and nothing is left `dead` to block a publication.

| Cause                                                        | Recorded reason               | Recovery                                                   |
| ------------------------------------------------------------ | ----------------------------- | ---------------------------------------------------------- |
| The Contact Point revision is no longer Current              | `SOURCE_NO_LONGER_VALID`      | Revoke, then create a new invitation with the new revision |
| The contact no longer belongs to the company (person left)   | `SOURCE_NO_LONGER_VALID`      | Revoke; a new invitation needs a contact the company owns  |
| No company display name is configured                        | `SOURCE_CONTENT_NOT_APPROVED` | Configure it, then Resend                                  |
| No usable claim-link template for the company and Storefront | `SOURCE_CONTENT_NOT_APPROVED` | Configure it, then Resend                                  |

**Resend keeps the invitation's stored `deliveryReference`.** It cannot repair a changed Contact Point, a
preference change included: only Revoke and a new invitation recovers. A new invitation is a new Privacy
subject, so **it does not inherit an objection, restriction or withdrawal** recorded for the earlier one.

An owner that cannot answer (an outage, Party Registry inactive or not yet enrolled, a missing binding) proves
nothing: at the release the message is retried; an invitation hop waits while the invitation is valid. A delivery that ends `dead`
is repaired and redriven, or released, see
[Dead Outbox deliveries](#dead-outbox-deliveries-during-a-composition-drain).

## Dead Outbox deliveries during a composition drain

A dead delivery never finishes by itself. While publication drains the old release, a dead delivery that carries completion debt blocks the durable-work phase, and any dead delivery blocks the final Outbox phase. The publisher keeps waiting so an operator can act. It logs a warning that names each blocking delivery as the exact command arguments, for example `--tenant-id <uuid> --message-id <uuid> --worker-key commerce.order.finalize-order-work (attempts 60)`. If the drain does not finish within its freshness lease (at most 20 minutes), the publisher fails, and the timeout error names the same deliveries. Durable admission stays closed, and the old release keeps running.

Resolve each named delivery with the administrative database identity the publisher uses (`DATABASE_ADMIN_URL` and `DATABASE_URL`). A waiting drain then continues by itself; after a timeout, rerun the same publication:

```sh
mise exec -- pnpm outbox:dead-delivery list [--tracked-revision <old revision>] [--tenant-id <uuid>]
mise exec -- pnpm outbox:dead-delivery redrive --tenant-id <uuid> --message-id <uuid> --worker-key <key> \
  --operator <who> --reason <why>
mise exec -- pnpm outbox:dead-delivery release --tenant-id <uuid> --message-id <uuid> --worker-key <key> \
  --operator <who> --reason <why>
```

- `list` shows each dead delivery with its attempt count and last sanitized error.
- `redrive` is the default once the owner is healthy again. It returns the delivery to `pending` with a fresh attempt budget, and the normal Worker runs it. Its real acknowledgement then clears the debt.
- `release` resolves the delivery without delivery and clears its completion debt. Use it only when no automatic outcome is safe and the owner's business effect has been settled by hand.
- Only a `dead` delivery is eligible. A `released` delivery is terminal and cannot be redriven or released again.
- Every redrive and release appends a row to `core.outbox_delivery_resolutions`. The row holds the operator, the reason, the database session user and the time. No runtime role can write it, so a release is always distinguishable from a Worker acknowledgement.

Order finalization retries for about 24.5 hours, so a dead finalization delivery means a lasting owner refusal. When Customer Context refused PROOF revalidation while the approval request was still valid, redrive the delivery once the owner is available. When CONSUME died after commit because the approval was cancelled or revised, the Order already exists and no automatic terminal outcome is safe. First reconcile the buyer-facing Order by hand, then release the delivery with a reason that records that reconciliation.

Privacy still verifies its own successful measure outcome before publication, so a released Privacy delivery does not satisfy the Privacy legacy-completion gate. Redrive Privacy work instead.

A delivery of `communications.core.prepare-message-handoff` can end `dead` although that delivery sent nothing, after Core has redelivered it under the worker's retry policy. A delivery of `communications.core.reconcile-provider-evidence` asks no owner and calls no transport; it can end `dead` only because it could not ask the handoff relay for a continuation (the relay's credential, binding or address, as for `request-message-handoff` below), because of the PREPARED attempt described below, or because the store could not be read. Two causes belong to this release. A source owner that cannot be asked for the protected release stops a message that passes every other Current gate, unproven, and reads `PROTECTED_RELEASE_UNAVAILABLE`. A provider configuration that is present but unusable records every delivery as an attempt `UNAVAILABLE` with `configuration`; the Message Intent then reads as in progress with the reason `configuration`, `responsibleCapability: MESSAGING_ADAPTER` and `permittedNextStep: REPAIR_PROVIDER_CONFIGURATION`, also once the delivery is `dead`. The message history shows the `dead` delivery (`CORE_DELIVERY_DEAD`, `coreDeliveries`, `attention: NEEDS_REEVALUATION`) to every caller who may read the history; the redrive itself is still the Core dead-delivery command, which lists the deliveries of every Tenant through the administrative database identity, which a Tenant operator does not hold. Like every dead delivery these block the final Outbox phase. `redrive` is not a send approval: it evaluates the message again from the start. Redrive only after the cause is repaired; with an unrepaired cause the delivery is `dead` again after the backoffs and blocks again. `release` ends the delivery for good. A Message Intent without a submitted attempt is then delivered by nothing else, so it has no route to a send. One with an earlier submitted attempt is looked at again if a later provider observation of it queues a reconciliation delivery: that delivery settles what the evidence settles and, only where the intent's history and its type's approved recovery rule allow another attempt, asks the relay to queue an evaluation, which the pre-handoff worker makes with every Current gate and a new release.

A message whose source owner answered that it holds no such occurrence (an issuance Auth has no record of) is stopped for good, with the proven reason `SOURCE_OCCURRENCE_UNKNOWN`. Its delivery completes, nothing is `dead` and there is nothing to `redrive`: the relay refuses it and every later delivery skips it. Only a new source request recovers it. An Auth that cannot be asked, or that answers about another issuance, is the unproven kind above and is redelivered.

The same two workers also end a delivery `dead` when its Message Intent has a `PREPARED` Delivery Attempt without evidence that the provider had it, and the window of that attempt has passed. The failure says which kind it is. `PreparedWithoutCallPermit`: an attempt with no provider binding and no call permit, written before the call permit existed, that the database cannot close; that release may have asked the provider, so the name proves nothing about such a row. A **bound** attempt that never got its call permit is not this failure: once its window has closed the database closes it as `NOT_ATTEMPTED` / `CALL_NOT_AUTHORIZED` (`worker_close_unpermitted_attempt`, decided from the durable permit table and the database clock alone; an attempt with a permit row stays an unknown effect, also when its acknowledgement was lost). `PreparedCallUnresolved`: a call was permitted and no answer is recorded, so the provider may have the message. The delivery waits for the window first, without spending its retry budget. No code treats either as proof of anything: nothing is called, a `redrive` fails the same way while the attempt stays `PREPARED`, and `release` leaves the attempt unresolved. It moves only if the holder of the attempt still records its answer or that it never called (then `redrive` continues the intent), or if provider evidence arrives: an acceptance completes the delivery, and a reconciled non-acceptance closes the attempt. A third failure, `HandoffHistoryMoved`, means the attempts changed while the delivery was about to complete; the redelivery reads them afresh.

The wait ends at the database time the attempt was prepared plus the worker lease, and Core compares it with the application clock and allows at most that same lease. A database clock ahead of the application clock by more than the time since the attempt was begun therefore makes the wait an ordinary failed delivery that spends one retry. Nothing is lost or repeated; keep both clocks synchronized.

**Docker clock skew breaks the real-time call-window suites.** The Communications call-boundary and redelivery integration suites (for example `call-boundary-redelivery`, `call-boundary-visibility`, `message-history`) run real-time windows against the database clock. A Docker Desktop VM clock that has drifted from the host (269 s and 436 s were measured during the remediation runs) makes them fail with timeouts or windows that never close, and a failure then says nothing about the code. Before every DB-backed suite compare the two clocks and resync (restart Docker Desktop) when they differ by more than a second or two:

```sh
date -u; docker run --rm alpine date -u
```

Rerun a real-time failure only after the clocks agree. Under load the same files can also miss their windows: run them one at a time.

A dead `communications.core.request-message-handoff` delivery leaves no evaluation in the message history, because none ran; the history shows it as Core's delivery of the message (`CORE_DELIVERY_DEAD`, step `REDRIVE_CORE_DELIVERY`, `attention: NEEDS_REEVALUATION`) to every caller who may read the history, and the dead-delivery list shows it to the operator. Redrive it once the relay's credential, binding or address is repaired; it sends nothing itself.

This release moves the pre-handoff worker from `message-intent-prepared` to `message-handoff-requested`. Let pending `prepare-message-handoff` deliveries finish before the drain. One left pending or redriven afterwards is still claimed by the worker, but its invocation is the source worker's system principal, so no owner is asked and nothing is sent: `release` such dead deliveries, do not redrive them. The relay queues an evaluation only for an intent that was never evaluated, or whose history under its type's approved recovery rule allows another attempt and has no proven stop. A pre-upgrade intent with a proven stop therefore has no route to a send; no backfill creates one. A holder of the relay's key can ask for such an evaluation at once, without Core's redelivery backoff; the rule's maximum number of submitted attempts still binds, and no second send of an accepted or unknown effect is possible.

Apply the Communications migrations before deploying the worker that uses them: the new worker calls routines the old schema does not have, so every handoff fails until then, and the old worker runs unchanged on the new schema.
