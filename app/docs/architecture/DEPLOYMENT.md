# Deployment Architecture and Release Playbook

This playbook is the authoritative release guidance for OntOS application delivery: deployment configuration, PostgreSQL and SpiceDB changes, runtime packaging, Shell changes, and every new or changed MicroVertical.

> [!IMPORTANT] Explicit `implementationId`, dependency-closure selection, public-contract hashes, migration-set identity, and full artifact metadata are accepted target architecture, not fields in the current manifest/catalog schema. Requirements below that name them become mandatory with that contract. Until then, releases use one implicit `standard` implementation per `moduleId` and the current generated `buildMarker`; do not simulate missing fields with ad hoc configuration.

A compatible page-remote URL change is promoted through a validated composition and picked up by a new browser document. Rebuild Shell when its own loader, code, or shared-runtime contract changes. See [ADR-0020](../../../docs/adr/0020-governed-application-composition.md).

## Current Composition transport

No workflow on `main` publishes a Composition; publication is an operator-run (or separately provisioned automation) step. After the deployed candidate artifacts are observable:

```sh
mise exec -- pnpm active-composition:publish publish --environment <environment> \
  --intent-file <reviewed-intent.json> --selection-file <selection.json> \
  --candidate-file <candidate.json> --expected-composition-file <expected-composition.json>
```

The operator's `CLOUDFLARE_API_TOKEN` authorizes publication to the KV endpoint in `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL`; runtime readers use a separate read-only credential. Neither credentials nor complete snapshots belong in logs.

Storage publication and Core DB settlement are distinct boundaries, not one atomic distributed transaction: failed PUT/readback or uncertain settlement must stop promotion and be resolved against the actual publication/authority state before retry. Preserve the exact candidate/revision and failure evidence. A successful HTTP/KV read alone does not authorize a business operation. KV propagation is distinct from publication readback; this playbook promises no immediate global cutover SLA.

**Renewal is manual.** Each successful observation is valid for 24 hours and nothing schedules renewal. Before the current `validUntil`, run `mise exec -- pnpm active-composition:publish refresh --environment <environment>` (same configuration as `publish`) or publish a new candidate. Otherwise admission stops at the original `validUntil`, including otherwise healthy operations; cached bytes and an old hash do not extend that deadline. Missing or changed artifact bytes or a failed or stalled backend-identity observation can prevent renewal; a business endpoint returning HTTP 500 does not by itself.

Renewal preserves the Composition revision and admission phase. It does not make an ended business assignment Current, restore a revoked permission or rewrite accepted business history. `refresh` refuses changed artifacts; those need an explicit promotion. Draining or sealed authority still requires its lifecycle handling.

Publishing or renewing never requires a restart, and a restart is never a recovery step. Do not restore a snapshot environment variable or restart to bypass missing, expired, inconsistent or draining/sealed authority. Check the configured source/binding, the published revision/deadline and the DB phase, then rerun `refresh` (same approved revision) or `publish` (new reviewed candidate). `configure-source` installs the Node source URL and read-only token; that and other configuration changes may need a normal deploy. Readiness and the [required smoke suite](#required-smoke-suite) still gate activation. Installation is not activation, and Tenant Module State never selects a different runtime graph.

Rollback is an explicit audited promotion of a previously validated immutable revision with compatible artifact evidence (see [Rollback](#rollback)); there is no automatic last-known-good or untrusted fallback.

### Selective releases and original receipts

The reviewed release intent defines the complete business membership. Topology inventories available deployments; source impact selects builds. Neither an available package nor a reachable service enrolls another member. Shell is a separate mandatory slot. Tenant activation and operation availability remain independent of all three sets.

Operator order:

1. Under the publication lock, capture the approved baseline before selection (`capture-approved-snapshot`). Use `--allow-absent` for first publication only when storage and Core both prove absence. Use `--baseline-only` to capture an approved legacy graph for a reviewed full build; it does not authorize selective reuse. No workflow on `main` does this.
2. `scripts/immutable-application-release.mts select` writes the complete, fresh, retained and removed sets and the Shell mode.
3. `prepare` writes the expected Composition before DDL. Migration and verification commands receive the candidate, selection and expected Composition.
4. Deploy backends; final observation must derive exactly the expected Composition before promotion.

Every retained business slot needs its original receipt; the publisher never reconstructs one from a snapshot or another Composition. Missing or expired receipt archives stop selective reuse: the first release without complete original receipts needs an explicit reviewed full build. A retry reuses the run's `prepared-application-release` artifact and skips successful deployments; it never redeploys over an existing receipt. Changed native evidence fails closed.

An explicit rollback uses retained executable artifacts with the **current** captured baseline and a fresh validated observation of the older content. Do not replay the older candidate's stale baseline, remove additive schema, bypass owner verifiers, or assume artifact retention establishes compatibility. There is no automatic fallback, tenant-specific artifact pin or forced document hot-swap.

## Release invariants

These are non-negotiable:

1. **Topology is the delivery inventory.** Every deployable `appId`, service, package path, port, readiness route, public URL, and migration owner derives from one generated or mechanically validated topology contract. Application Composition separately governs the approved runtime module graph and exact contract/remote artifacts; neither tenant state nor a reachable service may add an artifact.
2. **Build once, promote unchanged.** A release deploys immutable artifacts identified by source SHA and digest. Do not rebuild the same revision separately for stage and production.
3. **Prove the real artifact.** A successful source build is not a deploy test. CI must build, materialize, install, start, and probe the same runtime artifact shape used by the provider. The artifact deployed later must match that digest; if the provider builds itself, it must emit and verify the digest with an identical pinned build profile in every environment.
4. **Providers precede consumers.** Migrations and compatible authorization schema precede MicroVertical services; referenced MicroVertical remotes precede Shell; activation follows all deployed smoke tests.
5. **Installation is not activation.** Deploy a new MicroVertical dark. Tenant module state is the authoritative release flag and defaults inactive until canary verification succeeds.
6. **Every overlap is backward compatible.** Database, authorization, manifest, BFF, Module Federation, and Shell/MicroVertical boundaries must work while old and new versions coexist.
7. **Rollback is prepared before rollout.** Record a previously validated immutable composition and artifact for every affected delivery unit. Rollback is an explicit audited promotion, never an automatic persistent fallback, and must not depend on reversing a schema migration.
8. **One failed required gate stops promotion.** Preserve failed artifact and release evidence, reproduce in the parity environment, and fix the failure class before promotion. An affected CI plan is not a deployment plan and does not bypass migration, database-trust, artifact or activation checks.
9. **Continuous product delivery is not customer version pinning.** OntOS controls promotion of immutable artifacts. Customer Configuration selects permitted modules/implementations and activation state, never a separate whole-product release line.

## Delivery-unit contract

A new MicroVertical is not deployable until its delivery contract accounts for: topology `appId` and dotted `moduleId` (distinct); package and owner path; provider service identity; pinned Node/pnpm; `PORT`, service port variable and readiness route; artifact build/materialization; `buildMarker`; owned PostgreSQL schema, Drizzle journal, grants and verifier; SpiceDB requirements; public and module-manifest URLs; Module Federation remote and strict shared runtime cohort; Shell composition dependency; change-impact rules; failure-log collection, smoke checks and rollback target.

Codesmith or another approved generator must update these surfaces atomically. Do not add another copied per-unit block to the workflow, `zerops.yaml`, migration runner, or validator; extend and test the generator first.

Commands embedded in a minimal provider image may use the deployment-pinned Node/pnpm bootstrap when mise is deliberately absent. This is a narrow deployment-runtime exception, not permission to run arbitrary local pnpm commands outside mise.

## Typed configuration preflight

Configuration validation happens before the first service changes and never prints secrets. It covers project and service IDs, distinct administrative and runtime PostgreSQL identities, the canonical authentication origin, SpiceDB endpoint and security mode, port agreement, every public/manifest/remote URL, deployment environment and source revision, gateway issuer/JWKS, pinned dependency and provider CLI versions, and readiness timeouts with explicit units.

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

The artifact build set and migration closure are independent: a reviewed intent's `migrationRequirements` (`none`, `selected` or `all`) can run a retained owner's verifier without a build, and rebuilding an owner does not create pending SQL. Without an observed migration plan, source-path impact is a conservative trigger, not evidence that a migration is pending. Scoped selection does not promise zero downtime.

Never share a migration journal between owners. Never execute deployment migrations through an assumed workspace pnpm layout after artifact relocation; use the verified owner-local runtime binary or an explicit migration artifact.

Destructive contraction is a later release after all old readers and writers are gone. Ordinary rollback leaves additive schema changes in place.

### Bumping the Drizzle cohort

1. Bump `drizzle-orm` and `drizzle-kit` together in every owner manifest, plus the Better Auth cohort when its Drizzle peer range moves; run `mise exec -- pnpm install --no-frozen-lockfile`.
2. Run `pnpm db:generate` and `pnpm db:check`; both must report no changes for unchanged schemas. A generated folder for an unchanged owner is a converter or reader regression, not a schema change, and must not be applied or committed. When Kit emits false check-constraint or index rebuilds, normalize the latest snapshots by stripping only each entity's own `"<schema>"."<table>".` qualifier from index `where` predicates, check `value` expressions and expression index columns. Leave RLS policy predicates qualified; stripping them reintroduces a false `ALTER POLICY` migration.
3. On an isolated disposable PostgreSQL cluster (login and password changes are cluster-wide), create a copy of a migrated database (`create database <name> template ontos`). Point `DATABASE_ADMIN_URL` and every runtime identity URL at it (configuration rejects a runtime URL that targets another database); if the copy contains the `commerce_auth` schema, point both `COMMERCE_PORTAL_AUTH_DATABASE_*` URLs at it too, because `pnpm db:verify` otherwise reports that schema and its journal as unknown; leave the pair unset only for a copy that never contained the realm. The realm runner migrates whatever that pair targets. Verify the effective targets, then run `pnpm db:migrate` twice followed by `pnpm db:verify`. Neither run may replay an owner migration: every owner's journal names and hashes, every table, column, index and constraint, and the row count of every table stay as they were. The first run re-issues the bootstrap grants, which can reorder privileges on a copy that was restored from a dump; the second run must change nothing, the schema and privilege fingerprint included. CI runs this step in `scripts/integration/scoped-owner-migrations.test.mts`, on a cluster restored by `scripts/ci/restore-integration-workers.sh`.
4. Run `pnpm db:migrate` and `pnpm db:verify` against an empty database. CI runs this step in its job `service-integration`.
5. Run `pnpm db:test` and the full gate.

### Database identities

Party Registry and the Shell gateway-grant registrar use dedicated PostgreSQL logins instead of `ontos_runtime`; design and rollback are in [Database trust boundaries](./DATABASE_TRUST_BOUNDARIES.md#operations). Their passwords are `migrator` service secrets referenced as `${migrator_<KEY>}`, never project variables, because every service inherits project variables. `zerops.yaml` is shared with production; production stays blocked until the same `migrator` secrets exist there.

For a new environment using these bindings, a human operator provisions the dedicated service secrets and login roles first, then creates the matching Hyperdrive origins (the provider tests the connection on creation) and verifies a fresh connection as each deployed identity before traffic.

Rotation of a dedicated login (human operator, during stage maintenance, back to back):

1. Change the sensitive `migrator` service secret, then run `mise exec -- pnpm db:bootstrap-runtime-role --identities <identity-id>` with the matching administrative/runtime URLs. Use the canonical identity ID (`party_registry_request`, `party_registry_worker`, `shell_gateway_issuer`), not the PostgreSQL role name. A migration run with no pending SQL does not rotate credentials.
2. For the Party runtime or gateway issuer credential, update the matching Hyperdrive config's origin password. Skip this for `party_registry_worker`, which connects directly.
3. Restart every service using the credential and confirm fresh connections with its deployed runtime identity. Existing pooled connections can mask a stale credential.

The shared `ontos_runtime` password is not a `migrator` secret: rotating it (`--identities shared_runtime`) requires synchronizing the `db18_password` credential and any deployed shared `HYPERDRIVE` origin, then proving a fresh connection.

**Production prerequisites.** This repository has no supported scripted production bootstrap. Before the first production deploy, provision a production-only gateway signing key, keep its private key material in the vault, distribute its matching public JWKS, and set production's own auth origin and issuer; bind the chosen public domain to that same canonical auth origin before first traffic. Keep the production provider token separate from stage's. Do not copy the stage values.

### Module credentials and bindings

Every module that calls another module presents its own `ONTOS_GATEWAY_MODULE_API_KEY`; the Shell binds each credential to exactly one module through `ONTOS_GATEWAY_MODULE_BINDINGS`. `scripts/ops/owner-runtime-configuration.mts` names every value each module reads. Before the first deploy that carries them, a human operator, never an agent, issues one credential per module (stage bootstrap does not issue them, including the three hosted by `outbox-worker-host`):

1. In the platform tenant, run `core.identity.create-non-human-principal` with `kind: service` and the module's name as display name. Record the principal ID.
2. Issue a managed API key for that principal through Shell's API key service; its Better Auth key ID is the provider key ID.
3. Run `core.identity.bind-managed-api-key` with the principal ID and provider key ID.
4. Store the key as the sensitive `migrator` secret `ONTOS_GATEWAY_MODULE_API_KEY_<UNIT>` and add one binding for it to `ONTOS_GATEWAY_MODULE_BINDINGS` (a `migrator` service variable; `[]` when no module is enrolled).

**The bindings pin the release.** The Shell accepts a module's call only while the binding's `compositionRevision` and `sourceBuildMarker` equal the current release, so every composition publish and every module redeploy changes them. Refresh `ONTOS_GATEWAY_MODULE_BINDINGS` in the same deploy, before the module calls it; until then every module-to-module call fails closed. Deployment checks only the shape, so the operator must compare the revision and build markers with the published release. Create every value before the deploy that first references it; production stays blocked until the same `migrator` values exist there.

**Payment gateway.** Before a tenant uses a payment gateway, a human operator provisions two integration principals in that tenant:

1. `core.identity.create-non-human-principal` with `kind: integration`, display name `Payment notification relay`, workloads `payment.provider-notification-ingress` and `payment.source-ingress` (on stage through the accounts file `workloads`).
2. The same with display name `Payment reconciliation driver`, workloads `payment.provider-reconciliation` and `payment.source-ingress`.
3. For each, issue a managed API key and run `core.identity.bind-managed-api-key`, as above.
4. Add the relay key to `ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS` (Shell) and the driver key to `ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS` (Payment), each under the tenant's ID. A tenant needs exactly one valid entry; two entries for the same tenant mean no key.

Rotating a relay or driver key changes only that secret; notification URLs stay the same. Revoking a key or workload binding makes that tenant's relay or driver fail closed, and providers retry within their own limits. `ONTOS_PAYMENT_PROVIDER_CREDENTIALS` is optional: while absent, every payment gateway operation is unavailable and the rest of Payment keeps working.

**Payment evidence workers.** Payment's notification and recovery Outbox Workers submit provider evidence through Payment's own `accept-payment-observation` Action with a registered-workload assertion. The Shell admits a request only for a live claim of that worker's delivery whose original invocation came from an active integration principal through one of Payment's `originatorActions`, in that invocation's own company. Each tenant needs exactly one active system principal bound to `payment.source-ingress`; it is the A8 executor.

### SpiceDB

Distinguish Authzed datastore migrations from the OntOS authorization schema. A datastore migration does not publish a changed permission model. For every authorization-schema change:

1. diff the currently deployed and candidate schema;
2. reject incompatible changes unless a staged compatibility plan is documented;
3. serialize the SpiceDB service upgrade so connection pools do not overlap;
4. apply the candidate authorization schema before any runtime reads it, even when the database is already initialized;
5. verify representative existing and candidate permissions;
6. retain a compatible rollback plan for application versions and relationship writers.

Bootstrap files are only for an empty installation, not the ongoing schema deployment mechanism. Authorization v2 is the only model ([Granular Authorization](./AUTHORIZATION.md)); its relationships are reconciled only through the single Core writer from Core intent. Rollback restores the previous application artifact and must not resurrect authority revoked in the meantime; only a reviewed intent change restores a grant. Production's promotion approval gate is owned by issue #369.

### Stage accounts bootstrap

Stage bootstrap is an operator action, never a migration, startup hook, or automatic deploy step, and is gated to stage. The operator keeps every stage Tenant, account and grant in a mode-`600` JSON file outside the repository ([ADR-0028](../../../docs/adr/0028-stage-accounts-from-operator-data.md)); its schema is `packages/core-runtime/src/install/stage-accounts-file.ts`.

```sh
ONTOS_STAGE_ACCOUNTS_FILE=<path> mise exec -- pnpm stage:bootstrap-accounts
```

- Exactly one account per Tenant sets `grants.owner`; it gets the "Plný přístup" Role in every scope.
- The bootstrap writes Core intent and reconciles SpiceDB; rerunning with changed data re-reconciles. A changed password resets that account's password and ends its sessions. Adding a grant revokes nothing; only removing or changing the account's data does.
- `retiredTenants` revokes memberships and assignments and archives identity rows; `retiredAccountEmails` bans the account, ends its sessions and removes its password.

Every later canonical state change uses a typed Action.

## Compatibility rules

### Database and authorization

Use expand/deploy/contract. During a rolling overlap, both previous and candidate code must tolerate the expanded PostgreSQL and SpiceDB models.

### Module contracts and BFFs

- Public contracts are versioned, bounded, and JSON-safe.
- Test candidate Shell against the previous MicroVertical contract and candidate MicroVertical against the previous Shell contract.
- A dependency outage produces a typed unavailable/degraded state; it must not corrupt persisted module state or disable unrelated modules.
- Server-governed schemas stay server-local. Do not reuse a client package's runtime schema object inside the governed server registration.
- Once explicit alternatives are supported, a Customer Configuration resolves exactly one permitted healthy `implementationId` for each selected `moduleId`. Until then, one implicit `standard` implementation exists.
- Compatibility versions and immutable build revisions are rollout evidence, not customer-selectable product releases.

### Commerce applications

Follow [Commerce Application Boundaries](./COMMERCE_APPLICATIONS.md). Storefront Applications deploy independently from OntOS. Promotion must verify each tenant-bound Storefront Client, the separate Portal Account realm, native Commerce Storefront API contracts, and any declared Medusa compatibility subset. Commerce Operations deploys as a staff consumer of public module contracts, not as Shell/Core business behavior.

### Module Federation and CSS

- React, Modern runtime, provider-context packages such as i18n, and `@techsio/ui-kit` are exact strict singletons the Shell provides; remotes consume them with no fallback and render inside the Shell's provider tree.
- Promoted compositions pin immutable `mf-manifest.json` references. Routine upgrades wait for a new browser document; they never force-replace a loaded remote.
- Shell/Core SSR renders stable framing and typed placeholders. Any future MicroVertical SSR runs in a MicroVertical-owned isolated process.
- Every app owns a CSS prefix/namespace and must not scan, erase, or collide with another delivery unit's utility classes.
- A remote is healthy only when its manifest, remote entry, chunks, shared runtime, localized page, and Shell integration all load.

## Release sequence

For a new or changed MicroVertical:

1. **Plan:** generate the impacted delivery-unit graph from topology and capture compatibility, migration, flag, smoke, and rollback declarations.
2. **Preflight:** validate configuration and record last-known-good artifacts.
3. **Build:** produce and verify immutable target-shaped artifacts.
4. **Migrate:** expand PostgreSQL, verify schemas, publish the SpiceDB schema, and reconcile the v2 projection before deploying a consumer.
5. **Deploy providers:** deploy affected MicroVerticals in dependency order, initially dark.
6. **Expose providers:** verify readiness, module manifest, BFF, remote assets, and public endpoint.
7. **Promote composition:** validate and explicitly promote one immutable candidate revision. A compatible MicroVertical update or installation does not redeploy Shell.
8. **Smoke:** open a new browser document pinned to that revision and execute the authenticated distributed smoke suite.
9. **Canary:** activate the selected module plus affected Storefront Clients for one approved tenant/cohort.
10. **Observe:** hold expansion until the canary window and required signals are healthy.
11. **Expand:** activate additional tenants gradually.
12. **Close:** record deployed digests, smoke evidence, and the new last-known-good set.

Do not report release success before all required smoke checks pass.

### Adding a vertical

In the same pull request: give it a `cloudflare` block (`workerName`, `publicUrlEnv`) in `topology/reference-topology.json`, add it to `units` (and `unitServiceBindings` when it calls placed units) and its `buildEnvironment.ULTRAMODERN_PUBLIC_URL_<UNIT>` in `topology/cloudflare-placement.json`. It uses `CLOUDFLARE_WORKER_CPU_MS.vertical`; pass `largeApiVertical` only when Workers analytics shows its BFF hitting the default cap.

## Required smoke suite

Provider readiness alone is insufficient; a root `/` health probe cannot substitute. The post-deploy operator checklist exercises:

- readiness for every affected service;
- PostgreSQL schema/journal/grant verification;
- candidate SpiceDB schema and representative permissions;
- Shell login and session resolution through the configured HTTPS origin;
- tenant and legal-entity selection;
- governed Shell composition and navigation;
- module-manifest fetch, Module Federation remote entry and chunk loading;
- localized MicroVertical rendering with shared i18n context;
- gateway assertion issuance and one authorized BFF read;
- logout redirect and cookie clearing;
- isolation of staff and Commerce Portal BetterAuth cookies/sessions;
- one Storefront Client plus anonymous, B2C, and B2B customer-context checks when Commerce is affected;
- contract/build-skew rejection;
- native Commerce Storefront API and declared Medusa compatibility-route checks when present;
- basic responsive layout/CSS geometry;
- absence of unexpected browser errors and HTTP 5xx responses.

## Observability

Every deploy and smoke record includes environment, source SHA, artifact digest, `appId` and version; phase, operation, correlation ID and timing; readiness/smoke result and stable failure code; previous and candidate versions; bounded logs for the failing service and direct dependencies. Automatically collect failed-service logs. Alert if the administrative migrator remains running after the migration phase.

Never log credentials, signing material, cookies, raw assertions, complete tenant/composition payloads, or unbounded schema diagnostics.

## Rollback

Rollback must be executable and tested before rollout:

1. deactivate the affected tenant module state/canary;
2. stop further promotion;
3. identify the failed unit and the last successful phase from structured evidence;
4. explicitly promote the previously validated composition revision;
5. restore affected delivery units from immutable release records. A composition's `buildMarker` alone is not an executable artifact identity; issue #374 must bind the composition revision to those records before supporting rollback;
6. leave additive PostgreSQL and compatible SpiceDB changes in place. Exception: the dedicated database identities cannot be rolled back by redeploying the previous release; ship the forward rollback release in [Database trust boundaries](./DATABASE_TRUST_BOUNDARIES.md#rollback);
7. rerun the complete authenticated smoke suite;
8. record the rollback artifacts and outcome.

If cleanup or endpoint provisioning returns an error, accept only a recognized idempotent state and verify the final state. `continue-on-error` without final-state verification is not rollback or idempotence.

## Merge queue

`main` accepts changes only through the merge queue. Merge a green pull request with `gh pr merge <number>` (no strategy flag; the queue rebases). Nobody bypasses the queue: never pass `--admin`. Use the CI provider's rerun or manual dispatch for a genuine retry, never an empty commit.

## Pull-request and release hygiene

Every deploy-affecting PR includes a deployment-impact section: affected delivery units and order; configuration/secret additions; PostgreSQL and SpiceDB compatibility; N/N-1 contract evidence; installation and tenant-activation plan; artifact digest and parity-gate result; smoke commands and expected signals; last-known-good versions and rollback commands; observability location; required generator changes.

Assemble and prove one immutable release candidate before merge. Do not merge a release and then use stage to discover one failure per follow-up PR. After any failed rehearsal or rollout:

1. stop the train;
2. preserve the exact artifact, deployment plan, and logs;
3. reproduce the failure in the parity environment;
4. fix the entire failure class and add a regression test;
5. rebuild once and rerun the ordered gates from the beginning.

An analyzer or lint preset upgrade reruns the report integrity tests and representative real-source scans, and compares discovery, findings, native exit behavior and report schemas before any policy changes. Run `pnpm quality:lint-policy diff /absolute/base/app /absolute/candidate/app BASE_COMMIT` with dependencies installed in both checkouts and attach its output to the pull request at the reviewed candidate commit.

## Operator-only legacy completion gate

Before first authority publication, the first active-to-draining fence, a recovered migration, and a replacement pointer publication, the publisher requires the published owner legacy-completion verifier. Missing verifier, incomplete observation, unknown owner database, unresolved legacy work, or failed evidence retention refuses publication. Closing new durable admission does not itself establish legacy absence.

Set `ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY` to an absolute private mode-0700 directory and keep its sanitized evidence, including failed attempts, outside the logs. A retained observation never authorizes a later attempt. Unmarked legacy obligations remain unresolved; the gateway never adopts work, marks delivery done, or treats a fresh environment as evidence about another environment.

If an owner connection fails after Core has committed a transition, the transition stands: retain the exact failure and inspect native authority before recovery.

## Symmy route enrollment

The Symmy route enrollment runs with `DATABASE_ADMIN_URL` through `pnpm --filter @app/symmy-integration ops:route-enrollment`; the exact invocations for `dry-run`, `apply` (which requires `--operator` and `--reason`), `verify` and deactivation are at the top of `verticals/symmy-integration/scripts/route-enrollment.mts`. `dry-run` and `verify` only read. `apply` inserts, replaces or deactivates exactly one `symmy_integration.job_routes` row at the change token the operator read, and appends who, why and the before/after revision to the append-only `symmy_integration.route_enrollment_records`. It grants no binding and calls no owner.

## Dead Outbox deliveries during a composition drain

A dead delivery blocks a drain: one carrying completion debt blocks the durable-work phase, and any dead delivery blocks the final Outbox phase. The publisher logs each blocking delivery as exact command arguments and keeps waiting; after its freshness lease (at most 20 minutes) it fails naming the same deliveries. Durable admission stays closed and the old release keeps running.

Resolve each named delivery with the publisher's administrative identity (`DATABASE_ADMIN_URL` and `DATABASE_URL`). A waiting drain then continues; after a timeout, rerun the same publication:

```sh
mise exec -- pnpm outbox:dead-delivery list [--tracked-revision <old revision>] [--tenant-id <uuid>]
mise exec -- pnpm outbox:dead-delivery redrive --tenant-id <uuid> --message-id <uuid> --worker-key <key> \
  --operator <who> --reason <why>
mise exec -- pnpm outbox:dead-delivery release --tenant-id <uuid> --message-id <uuid> --worker-key <key> \
  --operator <who> --reason <why>
```

- `redrive` is the default once the owner is healthy again; the Worker's real acknowledgement then clears the debt.
- `release` clears the debt without delivery. Use it only when no automatic outcome is safe and the owner's business effect has been settled by hand.

Order finalization retries for about 24.5 hours, so a dead finalization delivery means a lasting owner refusal. When Customer Context refused PROOF revalidation while the approval request was still valid, redrive the delivery once the owner is available. When CONSUME died after commit because the approval was cancelled or revised, the Order already exists and no automatic terminal outcome is safe. First reconcile the buyer-facing Order by hand, then release the delivery with a reason that records that reconciliation.

A released Privacy delivery does not satisfy the Privacy legacy-completion gate. Redrive Privacy work instead.
