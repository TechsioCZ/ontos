# Deployment Architecture and Release Playbook

This playbook is the authoritative release guidance for OntOS application delivery. It covers deployment configuration, CI/CD, PostgreSQL and SpiceDB changes, runtime packaging, Shell changes, and every new or changed MicroVertical.

> [!IMPORTANT] Explicit `implementationId`, dependency-closure selection, public-contract hashes, migration-set identity, and full artifact metadata are accepted target architecture, not fields in the current manifest/catalog schema. Requirements below that name them become mandatory with that contract. Until then, releases use one implicit `standard` implementation per `moduleId` and the current generated `buildMarker`; do not simulate missing fields with ad hoc configuration.

Application Composition validation and stage publication are implemented; live Shell loading is not. Stage publication is described in [Stage on Zerops](#stage-on-zerops). Until #374–#377 wire those paths in, remote URL and generated lazy-registry changes still require Shell regeneration and redeployment. The composition promotion sequence below is the target flow.

The rules exist because the first Zerops stage rollout was merged after source-level validation and then required 43 linear repair commits. Stage had become the first production-shaped integration test. Future releases must prove the target artifact and the distributed user journey before promotion.

## Stage on Zerops

Stage runs on Zerops only. Cloudflare serves only its DNS, outgoing email and the SpiceDB gateway's Origin CA certificate. The layout below comes from `app/zerops.yaml`, `app/scripts/zerops/` and `.github/workflows/zerops-stage.yml`.

### Services

Stage is the Zerops project `t1ljmn3DRDafgi8AuPvhdQ` (LIGHT core).

- `app`: one Node container. It serves the Shell, every owner in `topology/application-release-intent.json`, and the Outbox Worker host.
- `storefront`: the real customer's Next.js standalone server, on port 3070. It calls the Shell at `http://app:3000` with its own tenant key.
- `shop`: ŠroubShop, the demo tenant's pseudonymous storefront, built from the same artifact. It runs as the storefront application `sroubshop-storefront` with its own managed key: the deploy workflow syncs `ONTOS_STOREFRONT_APP_ID` and `ONTOS_AKROS_STOREFRONT_API_KEY` (stage-edge secret `SHOP_STOREFRONT_API_KEY`) to the shop service before it pushes shop; `STOREFRONT_BRAND=sroubshop` is a service variable. The data cutover itself is the reviewed operator in `scripts/demo/pseudonymize-akros-demo.md`; deployment never runs it.
- `db18`: PostgreSQL.
- `spicedb`: SpiceDB.

Each service runs one container, with no HA and no autoscaling. The app host keeps no local state, so it can scale out later.

### Inside the app container

`scripts/zerops/app-host.mts` is the supervisor. It listens on port 3000.

- It routes `/_m/<appId>/…` to that owner's loopback server. Every other request goes to the Shell on loopback port 3020.
- It starts these processes:
  - the Shell: `serve-units.mts shell-super-app`;
  - Commerce Storefront API and Commerce Search together;
  - one or two owner processes, depending on CPU quota. With two, the owners that both a bulk import and the shop use run in both (`COPIED_UNITS` in `scripts/zerops/http-processes.mts`). The shop's copy holds the shared port and serves everything that is not import work: people, and the Outbox Worker's other jobs. A call goes to the import's copy only when its assertion names a workload of `BULK_IMPORT_WORKLOADS` (`packages/core-runtime/src/actions/bulk-import-queue.ts`) or it takes in an import of Symmy (`isImportWork` in `scripts/zerops/unit-call-routing.mts`). Every other owner runs once: Catalog, Inventory and the other import owners in the import's process, Content, Storefront Registry and Tax in the shop's, the quiet ones where fewer units are. Each background loop runs in one process: those of a copied owner in the shop's (`ONTOS_BACKGROUND_WORK_ELSEWHERE`). No copy stands in for the other: `/_host/ready` waits for both, and when either ends the host is no longer ready and the container starts again. The five copies add about 200 MB when loaded (measured locally). The import's process also serves staff pages of the owners that run only there, and whatever those owners call in turn; the shop calls none of them. Merchandise keeps Tax's rates in each copy for up to 12 minutes (`TAX_RATE_FRESHNESS`), as one process did before: a copy never replaces rates the other stored later, and a scheduled rate applies at its instant, but an order can still be confirmed at the old rate for up to 12 minutes after somebody corrects a rate in Tax with immediate effect. A release opens at most 80 connections in its processes: under the shared runtime login the Shell 20, storefront search 10, the shop's owners 10, the import's 6 and the Outbox Worker 12 (`processPoolCap`), 3 to 5 under any other login of a process (`privateLoginConnections`), and one of the Shell that listens for committed changes. Every client of a process draws from these shared pools (`openDatabaseClient`; `scripts/tests/database-connection-openings.test.mts` names the exceptions), so a new one adds none; the host itself keeps two under each of its two logins. A shared pool ignores the acquisition deadline its named pools state (1 second for requests): a checkout waits until the deadline of the request around it, and one that waited a second or longer is logged as `Shared database pool checkout waited at least one second`. Before the migrations the host reads `max_connections` and the reserved ones, and refuses to boot when two overlapping releases, SpiceDB's 12 and the operators would not fit (`connectionCapacityGate`); a restarted container, or a new one of the release that already holds the authority, only warns, because it may be the one that serves. STABLE's 4 GiB of PostgreSQL has 200 by Zerops' documentation, of which 17 stay free. DEV's 2 GiB has 100, so its cap is 6 instead of 20 and 3 stay free. Requests for one copy share one event loop;
  - the Outbox Worker host, with its health endpoint on port 4100.
- If any process exits, the container stops, and Zerops restarts it from a clean state.
- All processes freeze together, for up to 14 seconds, when only about 0.5 GB of the container's memory is available. On STABLE (30 December 2026, 93 minutes) 29 of 554 ten-second records show more than 0.3 s of waiting for memory, all of them with at most 573 MB available. Zerops takes memory away about every two minutes until that point, whatever the processes use: a release that used 1.4 GB less got 1.5 GB less and froze as often. It does not go below the service's `minRam`, so the freezes end only when the processes stay below `minRam` less 0.6 GB. The host writes a `runtime.host` record every 10 seconds; `memoryWaitedUs`, `memoryAvailableKb`, `memoryTotalKb`, `memoryBrakeBytes` (the cgroup's `memory.high`) and `memoryBrakedTimes` show it.
- `scripts/zerops/owner-entry.mts` writes every unit's API bundle in ASCII. V8 keeps the source of a loaded bundle in memory and needs two bytes for every character as soon as one does not fit in one.
- A boot refusal a restart cannot change does not exit: release access this release cannot prove (step 3 below). The host prints `[app-host] BOOT REFUSED (<reason>): <ids and counts>` once a minute, stays up and not ready, and checks the refusal again in place (`scripts/zerops/boot-refusal.mts`). It continues the boot as soon as the cause is resolved (a dead delivery redriven or released through `pnpm outbox:dead-delivery`); meanwhile the previous release keeps serving. Zerops did not end such a deploy at the readinessCheck's 15 minute limit (DEV, 2026-12-20), so the install's waiter does: once the app version is still `DEPLOYING` 20 minutes on (`DEPLOYING_LIMIT_SECONDS` in `scripts/zerops/push-service.sh`, the stage delivery's `deploying-limit-seconds` input), it cancels the Zerops process, confirms that Zerops reports it cancelled or failed with the new app version not active, and fails, saying the release was held; the stage delivery's job summary quotes the newest `BOOT REFUSED` line. A cancellation it cannot confirm is reported in capitals: the process is still running and an operator must cancel it before anything else. An exit used to make the platform restart the same refusal every few seconds while the deploy neither failed nor finished.
- A container takes the authority from another release only within 13 minutes of its first boot (`takeoverClosesAt` in `scripts/zerops/supersede-drain.mts`), two less than the readinessCheck's limit. The retiring host gives way for good once it reads the new revision, so a container the platform then stops would leave nobody serving (STABLE, 25 December 2026). The limit also bounds the drain and is checked last before the takeover commits. Past it the host prints `[app-host] DEPLOY LOST`, publishes nothing, stays up and not ready, and the running release keeps serving; start a new delivery once this one has ended. A host whose own release holds the authority is not bound by it.
- One window remains. Between the takeover's commit and the moment Zerops switches traffic (the next readiness probe, at most 10 s, plus about 18 s), a new container that dies leaves the old one relaying to nobody. A restart inside the container serves again after one boot, about two to three minutes; if the deploy fails first, only a new delivery helps, and a delivery works without a serving app.
- Browser owners keep their topology port. Server-only owners (api-only, or without a Module Federation remote) start at 4200. Every unit listens on `127.0.0.1` only.

Each owner's composition backend is its loopback `node-http` origin. The browser loads each remote's manifest and assets from `https://<origin>/_m/<appId>/`.

### Composition and authority

On opted-in stage boots, after access proof and before publication, the host attempts Symmy inventory authority, source policies, customer enrollment and exchange authority in order. Each gets 60 seconds plus one second of termination grace. Failure is logged, not a publication veto. Customer discovery, migrations, schema verification and access proof still gate startup.

Only after readiness does the host seed tenant themes and, on that demo, settle dead Symmy imports. Each failed step alone retries after pauses of 1, 2, 5, 10 and 15 minutes. The host checks active authority before spawning background work and interrupts it on supersession. This is not a transaction fence inside the child. After exhaustion, check the named step and reason in the host log.

On every start, the host does the following.

1. Runs the migrations with `scripts/run-zerops-migrator.mjs` (`MIGRATOR_ONCE=true`) while it checks each shared contract port and then every replica’s private contract ports. Each probe retains its five-minute startup budget.
2. Observes the running artifacts over shared loopback ports and derives the snapshot using the public artifact URLs. Observation starts only after all replicas and migrations finish. Shared ports can answer halfway through startup, while a replica is still importing other units and can stall a subsequent artifact read.
3. Proves the release against the live engine (`scripts/zerops/release-access-verification.mts`): the live SpiceDB schema must equal the canonical v2 schema, and every active Tenant must carry its scopes, its owner membership and its people, and a SpiceDB projection equal to PostgreSQL intent as this release reads it. A Tenant that fails the schema, scope, owner or member test stops the release before anything is written. A canonical Tenant whose projection differs (a release whose Core reads unchanged intent differently, such as a compiler change, finds the engine its predecessor projected) is first reconciled through the one Core writer, as the Tenant's platform release actor, under its fence and verified after the write, and its differences are logged per Tenant by direction (lacks, holds extra, other content) and tuple kind. It writes tuples only: no catalog release, Novinky item or Role revision, which stay with the publication after live. A Tenant still apart from intent after that stops the release here with the exact Tenant, its counts and the remediation, instead of publishing a release that locks its people out.
4. Publishes the snapshot with `publishApplicationCompositionAuthoritySnapshot`. The result is one active revision in the PostgreSQL table `core.application_composition_authority`.
5. Serves the snapshot bytes at `/_host/composition`, a loopback-only path. Every hosted process reads it through `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL`. The host serves a revision only while the database still names it.

The release installs no schema, and it writes an authorization relationship only as step 3 does, through the one Core writer. Authorization v2 (ADR-0030) projects every tuple from PostgreSQL intent through that writer, so the retired `scoped_role`/`action`/`context_permission` reconciliation has no place in a release. The deployment's SpiceDB bootstrap file is read **only when the datastore is empty** (`scripts/run-zerops-spicedb.sh` gates it on `namespace_config`), so a live engine keeps whatever schema it was given: bringing a live engine to the canonical v2 schema, and retiring its old relationships, are each a separately approved operation that must complete **before** the release verification. A live Tenant's people, Roles and workloads are seeded by the operator-gated stage bootstrap (`apps/shell-super-app/scripts/bootstrap-stage-accounts.mts`).

The host renews the lease itself every 6 hours. Validity is 24 hours. A failed renewal is logged, and if renewals keep failing the lease expires. There is no KV namespace, no workers.dev route and no scheduled refresh workflow.

Probes:

- `/_host/live` answers as soon as the host listens.
- `/_host/ready` returns 200 after publication. Zerops switches traffic only after it answers, then stops the old container (SIGTERM) and kills it 5.0 s later. A container that took the authority from a running release answers 200 only once it settled: no request waited more than 3 s for its unit during the last 5 s, at least 10 s and at most 45 s after its port opened (`reportReadyOnceSettled` in `scripts/zerops/supersede-drain.mts`). Until then the old host relays every request to it, so the old container stops only once the new one answers fast.
- `ONTOS_APP_HOST_PUBLISH=false` starts and observes every unit without migrating or publishing. In that mode `/_host/ready` returns 200 after observation. Use it only to try a build next to a live stage.

### Secrets

- `ONTOS_OWNER_SECRETS_JSON` is a sensitive `app` service variable. Each deploy writes it from the GitHub secret `DEMO_IMMUTABLE_RELEASE_SECRETS` through `scripts/zerops/sync-service-secret.sh`. It maps each appId to that owner's secrets.
- Each process gets only the entries of the owners it serves. Host-derived settings win over stored values: the issuer, auth URL, composition URL, gateway base URL, SpiceDB settings and `DATABASE_URL`.
- `DATABASE_ADMIN_URL` and the identity passwords never reach an owner process. Each process gets only its own identity URL: Party Registry in the owners process, `PARTY_REGISTRY_WORKER_DATABASE_URL` in the Outbox Worker host, and `SHELL_GATEWAY_ISSUER_DATABASE_URL` in the Shell.
- Known isolation trade-off: owners in the shared owners process share one environment, so any owner there can read every owner's entries. Two owners that store different values under one key stop the host at startup. Per-service hosting kept these apart.

### Email

- `EMAIL_PROVIDER=cloudflare-api`: mail is sent through the Cloudflare Email Service REST API for account `CLOUDFLARE_EMAIL_ACCOUNT_ID`. Outbound SMTP on port 465 is blocked from Zerops, so the SMTP adapter is not used on stage.
- The API token is a Cloudflare API token with Email Sending. It is stored as the `app` service secret `SMTP_PASSWORD` and referenced as `CLOUDFLARE_EMAIL_API_TOKEN: ${SMTP_PASSWORD}`.
- Sender: `noreply@ontos-stage.web-revolution.cz`.

### Symmy write routes

A Symmy write route's retention policy and a `priceLists` read route's price read source are route data (`symmy_integration.route_retention_policies`, `symmy_integration.route_price_read_sources`), never deployment configuration. A tenant administrator sets both when enabling the route through `integration.symmy.manage-symmy-routes`, and a new value takes effect on the next request without a deploy. The Symmy owner refuses every write on a route without its retention policy. The Shell answers `422 projection_not_configured` when it pages a list's prices, or revises a price, on a `priceLists` route without its price read source. The stage demo's values were moved into route data by the `symmy-runtime-route-data` migration.

### Build

- Node builds and runtimes use Zerops' `alpine/nodejs@26` image and its `node` executable. Builds install the workspace's pinned pnpm version; no Node archive is downloaded or included in the deployment. The local and CI Node patch pin remains in `.mise.toml`, while Zerops manages its image's Node 26 patch version.
- The candidate run that proves a releasable commit (a full `ultramodern-workspace-gates.yml` dispatch on a `candidate/*` branch against `demo/sales-crm`) also builds its STABLE units, in seven `stage-units` shards with the stage build environment. `Workspace gates` requires them, so every run that can prove a release carries them. Shard 0 builds the Shell; the modules are dealt over the two build lanes of shards 1-6 by their measured build seconds (`scripts/zerops/build-shard-units.mts`). The shards start with the plan, beside lint, and end well before the slowest owner row.
- Units build in the gates' mode (`build-app.sh` sets `ONTOS_CI_TYPECHECK_SEPARATE=1`): no bundler or server typecheck, which the gates run, and no JavaScript source maps, which nothing on stage reads.
- Each unit's build script still ends with `modern deploy`, but only to write `.output/index.js`. `scripts/zerops/owner-entry.mts` turns that file into `dist/zerops-entry.mjs`, which exports `start(port)`.
- A unit whose committed inputs are unchanged keeps its previous `dist/` within a build. The digest is in `dist/.zerops-build-digest`. The builds happen outside the checkout's ignored paths: any untracked file in the tree turns every release identity into `workspace`.
- The release downloads the proving run's `zerops-units-*` artifacts and lays out every unit whose recorded identity is the one this commit gives it (`scripts/zerops/reuse-shard-units.sh take-units`), packs them (no source maps, type bundles or precompressed copies) into `app/.zerops-prebuilt.tar.zst` and pushes it with the checkout. No release runner builds a unit. A unit the proving run does not hold (for example after its seven-day artifact retention) refuses the release before any mutation: prove the commit again.
- The Zerops `app` build (`zerops.yaml`) unpacks that archive, installs the workspace, keeps every unit whose digest matches, builds the Outbox Worker host bundle under the hosted owners' revisions, and ships `app/`. It can still build any unit itself, two at a time, in its 5 vCPU / 8 GB build container.
- `.deployignore` keeps `.output`, source maps, caches and tests out of the deployed package.

### Deploy

`.github/workflows/zerops-stage.yml` runs only on an explicit dispatch on `demo/sales-crm` (`ops/zerops-stable/release.sh` drives it), in one job, `deliver`, in the GitHub environment `stage-edge`. Releases are serialized in the `zerops-stage` concurrency group; a newer pending release replaces an older pending one, and none cancels a running one.

1. **Choose the commit**: the `sha` input, or the trunk head when it is empty. The workflow file, which always runs from the trunk head, requires a full 40-character SHA that the trunk head contains (`compare` status `identical` or `behind`) and that carries the trunk head's own `zerops-stage.yml` (an older commit's scripts would check the head's proof, not its own) before any checkout, and exports it as `RELEASE_SHA`. Every checkout, composite action and script then works on that commit: a push by someone else after the proof no longer voids it.
2. **Require the proof**: `scripts/ci/commit-proof.sh require-full` accepts only a successful full candidate dispatch of the workspace gates on exactly `RELEASE_SHA`. While the newest such run is still queued or running it waits for its verdict (at most 45 minutes), then applies the same rules; a failed or cancelled newest run refuses at once. The proof already ran lint and every other gate on this commit, so the release lints nothing.
3. **Plan before any mutation**: the job overlaps its comparison and mutation-history reads with one root-importer install, plans from the last verified delivery, and uploads the plan before the mutation marker. It writes the unit identities and takes the proving run's units (see [Build](#build)).
4. **Deliver**: delivery skips only when its first selected service already runs a newer commit, so stage never goes back. The project VPN tools install in the background from the checkout on; the job joins the VPN, and `ops/zerops-stable/stage-logins.mjs` waits (at most 90 s) until db18 accepts a connection through it before it reconciles the logins, printing the real cause of any failure with every credential redacted. The app deploys first and alone: the shared action syncs the app's secrets (and checks that every selected storefront secret is present), uploads the app and builds the selected storefronts on the runner while Zerops builds the app. Only once the app push has finished (Zerops switches traffic after the app's readiness check, `/_host/ready`, answers) and the app service reads `ACTIVE` on this commit (`scripts/zerops/stage-push.sh live-app`) does it write the storefront secrets and push the storefronts; `stage-push.sh start` refuses a storefront while this job's app is not live. A failed app deploy therefore touches no storefront service: every storefront keeps the version that matches the app still serving, and the run fails with the app's refusal (the `composition publication failed … What to do …` lines of its runtime log) in the job summary. A storefront deploy that fails after the app went live fails the run, naming that service in the job summary. No step rolls a service back. `scripts/zerops/push-service.sh` uploads the commit SHA over HTTP/1.1. After a failed app push the action also prints the full app runtime and build logs; a storefront-only failure does not collect app logs.
5. **Check origins**: the action probes every public stage origin after the selected services finish. Non-2xx/3xx responses and no response produce warnings, not delivery failures. The delivery does not install browsers or run warm-up, MCP OAuth, N1 checkout or page-timing proofs. The standalone proof scripts remain available separately.

A retry that re-runs the job replans and selects every service; delivery still skips when stage already runs a newer commit.

Environment `stage-edge` needs the variables `ZEROPS_PROJECT_ID`, `ZEROPS_APP_SERVICE_ID` and `ZEROPS_STOREFRONT_SERVICE_ID`, and the secrets `ZEROPS_TOKEN` and `DEMO_IMMUTABLE_RELEASE_SECRETS`.

### Edge

- Cloudflare is DNS only. DNS-only (not proxied) A and AAAA records point at the shared Zerops IPv4 and the project IPv6. Zerops terminates TLS with a Let's Encrypt certificate.
- WAF and Access are not in front of stage. Proxying would need SSL `full` for these hostnames (the zone default is `flexible`), and the stage token cannot create page or configuration rules.
- `scripts/zerops/route-stage-domains.sh` creates a Zerops public HTTP routing for each hostname. It detaches any Worker custom domain on that hostname (the Worker itself stays), replaces other A, AAAA and CNAME records, and writes the DNS-only A and AAAA.

## Release invariants

These are non-negotiable:

1. **Topology is the delivery inventory.** Every deployable `appId`, service, package path, port, readiness route, public URL, and migration owner derives from one generated or mechanically validated topology contract. Application Composition separately governs the approved runtime module graph and exact contract/remote artifacts; neither tenant state nor a reachable service may add an artifact.
2. **Build once, promote unchanged.** A release deploys immutable artifacts identified by source SHA and digest. Do not rebuild the same revision separately for stage and production.
3. **Prove the real artifact.** A successful source build is not a deploy test. CI must build, materialize, install, start, and probe the same runtime artifact shape used by the provider.
4. **Providers precede consumers.** Migrations and compatible authorization schema precede MicroVertical services; referenced MicroVertical remotes precede Shell; activation follows all deployed smoke tests.
5. **Installation is not activation.** Deploy a new MicroVertical dark. Tenant module state is the authoritative release flag and defaults inactive until canary verification succeeds.
6. **Every overlap is backward compatible.** Database, authorization, manifest, BFF, Module Federation, and Shell/MicroVertical boundaries must work while old and new versions coexist.
7. **Rollback is prepared before rollout.** Record a previously validated immutable composition and artifact for every affected delivery unit. Rollback is an explicit audited promotion, never an automatic persistent fallback, and must not depend on reversing a schema migration.
8. **One failed gate stops promotion.** Preserve the artifact and evidence, reproduce in the parity environment, fix the failure class, and rerun the release sequence from its first gate.
9. **Continuous product delivery is not customer version pinning.** OntOS controls promotion of immutable artifacts. Customer Configuration selects permitted modules/implementations and activation state, never a separate whole-product release line.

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

Stage deploys from `demo/sales-crm` through `.github/workflows/zerops-stage.yml`, which pushes the `app` and storefront services on Zerops for one CI-proven commit on the trunk. The job compares with the last verified delivery and retains its decision before it changes stage. The app units come from the run that proved the commit (see [Stage on Zerops](#stage-on-zerops)). A dispatch selects every service, but delivery skips when stage already runs a newer commit. Release with `ops/zerops-stable/release.sh <candidate/branch | SHA on demo/sales-crm>`; it waits for the proof, fast-forwards the trunk when needed, dispatches `zerops-stage.yml --ref demo/sales-crm -f sha=<SHA>`, waits, and disables the workflow again.

### Storefront applications

A Storefront Application is a delivery unit of its own kind
([ADR-0040](../../../docs/adr/0040-storefront-applications-are-separate-delivery-units.md)). It is
declared under `storefrontApplications` in `topology/reference-topology.json` and in
`topology/ownership.json`, never as a vertical or a shared package, and its path is a direct child of
`apps/`. CI builds and tests it with the workspace. Stage never deploys it: `app/zerops.yaml` has no
service for it. `pnpm lean-core:check` refuses a source path that loads across the storefront boundary in
either direction, so a storefront application and the packages only it consumes are reached only through
declared package dependencies.

Release each storefront independently. Apply routing migrations with Storefront Registry through
the OntOS migrator. The storefront needs no database, migration step or address recovery files.
Configure its Storefront Client binding and D24 connection, then claim the approved hosts, revise
the application's languages and assign addresses through Registry Actions. After a restart verify
the same canonical URLs, withdrawn aliases and disabled-language responses. See the
[internal consumer handoff](STOREFRONT_ADDRESS_CONSUMER_API.md) before enabling downstream publication.
No production release pipeline for storefront applications exists yet. On `demo/sales-crm` the stage
workflow builds the demo storefront services with the `app` and deploys them only once the `app` is live
(see [Stage on Zerops](#stage-on-zerops)).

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

Never share a migration journal between owners. Never omit a migration because only an owner-local path changed. The first v1 `drizzle-kit migrate` against a database migrated before the [Drizzle v1 upgrade](./DRIZZLE_V1_UPGRADE.md) adds `name` and `applied_at` columns to that owner's bookkeeping table and backfills `name`; it applies no schema migration and needs no manual step beyond the administrative identity. Never execute deployment migrations through an assumed workspace pnpm layout after artifact relocation; use the verified owner-local runtime binary or an explicit migration artifact.

Destructive contraction is a later release after all old readers and writers are gone. Ordinary rollback leaves additive schema changes in place.

### Database identities

Party Registry and the Shell gateway-grant registrar use dedicated PostgreSQL logins instead of `ontos_runtime`. The design, rotation costs and the full rollback recipe are in [Database trust boundaries](./DATABASE_TRUST_BOUNDARIES.md#operations).

The three passwords are sensitive `app` service secrets: `PARTY_REGISTRY_DATABASE_PASSWORD`, `PARTY_REGISTRY_WORKER_DATABASE_PASSWORD` and `SHELL_GATEWAY_ISSUER_DATABASE_PASSWORD`. A human operator, never an agent, creates them once on the `app` service before the first deploy that references them. `zerops.yaml` builds the identity URLs from them as `${<KEY>}` and never declares the keys themselves, because a `zerops.yaml` variable overrides a secret of the same name. They are never project variables: every service inherits project variables, which would hand every credential to every process. `scripts/tests/zerops-deployment-contract.test.mts` enforces this.

On every start the app host runs the migrator (`scripts/run-zerops-migrator.mjs`), whose role bootstrap (`scripts/postgres/bootstrap-runtime-role.mts`) creates the login roles with `LOGIN` and `CONNECT` only, re-sets the three passwords, resets role settings, re-applies the grant manifest and fails if a URL user differs from its manifest role or targets another database.

`scripts/zerops/app-host.mts` keeps the administrative URL and the identity passwords to itself. Each hosted process receives only its own identity URL:

| Process            | Database URLs                                        |
| ------------------ | ---------------------------------------------------- |
| Shell              | `DATABASE_URL`, `SHELL_GATEWAY_ISSUER_DATABASE_URL`  |
| owners             | `DATABASE_URL`, `PARTY_REGISTRY_DATABASE_URL`        |
| Outbox Worker host | `DATABASE_URL`, `PARTY_REGISTRY_WORKER_DATABASE_URL` |
| app host (startup) | all of them, plus `DATABASE_ADMIN_URL`               |

`ASSORTMENT_WORKER_DATABASE_URL` is the app host's alone: the migrator's release step builds Assortment's staff search units as the `assortment_worker` login. Its password is the sensitive `app` service secret `ASSORTMENT_WORKER_DATABASE_PASSWORD`; on DEV the delivery's login step (`ops/zerops-dev/login-roles.mjs`) creates the secret and the login when a release first names them.

Rotation (human operator, during stage maintenance):

1. Change the relevant sensitive `app` service secret.
2. Restart the `app` service. Its migrator pass runs `ALTER ROLE ... PASSWORD` before any hosted process starts, and every process then opens fresh connections with the new credential.

`zerops.yaml` is shared with any future production project, which stays blocked until the same `app` secrets exist there.

### Order-flow owner credentials

Commerce Order, Customer Context, Commerce Cart and Pricing call each other through the Shell's delegated issuance. A calling module presents its own module credential, which the platform hands its process on a private channel (never an environment variable); the Shell binds each credential to exactly one module, build and release (see [Module credentials and bindings](#module-credentials-and-bindings)) and signs that module as the actor of the call, with the original person as its subject. The receiving owner admits the actor by module (for example, only `commerce-order` may consume an order approval, and only for the approval's buyer). No owner admits another by Principal ID, grant list or API-key namespace. `scripts/ops/owner-runtime-configuration.mts` names the other values each owner reads, and the app host derives each owner's API bases from it:

| Owner                       | Credentials (sensitive)                                                                                                                                                                                                    | Per-environment values (not secret)                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `availability`              |                                                                                                                                                                                                                            | `ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS` (JSON, one `{tenantId, customerConfigurationId}` per tenant; see the Storefront Client runbook)                                                                                                                                                                                                                                                                            |
| `commerce-customer-context` | `COMMERCE_TENANT_CREDENTIALS` (per-Tenant Core identity and gateway keys), `COMMERCE_INVITATION_PROOF_SEAL_KEY`, `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS`, `ONTOS_PURCHASING_CONTEXT_KEY` (32 random bytes in base64) | `ONTOS_COMMERCE_INVITATION_COMPANY_NAMES`, `ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES` (see below); `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS` (JSON, see the Storefront Client runbook); `ONTOS_GUEST_SESSION_LIFETIME` (how long an issued Guest session stays Current, for example `24 hours`, set in `zerops.yaml`; no default, and without it Guest session issuance answers `GUEST_SESSION_UNAVAILABLE`) |
| `commerce-storefront-api`   | `ONTOS_STOREFRONT_CURSOR_KEY` (32 random bytes in base64)                                                                                                                                                                  | `ONTOS_STOREFRONT_ROUTE_LIMITS` (JSON, every declared route); see the Storefront Client runbook                                                                                                                                                                                                                                                                                                                         |
| `communications`            | `ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS`, `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS`, `ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY`, `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` (see below)                                       |                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `pricing`                   | `ONTOS_PRICING_CONFIRMATION_SIGNING_SECRET`                                                                                                                                                                                | `ONTOS_PRICING_CONFIRMATION_KEY_{REF,VERSION,LINEAGE_REF}`                                                                                                                                                                                                                                                                                                                                                              |

Commerce Search reads `COMMERCE_SEARCH_PREVIEW_KEYS` (secret, JSON `[{"id":"<key id>","key":"<32 random bytes in base64url, unpadded>"}]`, first entry active; without it Staff preview answers 503 unavailable). Its Registry reader credentials are described in [Registry reader credentials](STOREFRONT_ADDRESS_CONSUMER_API.md).

On DEV the delivery adds both itself, never replacing a stored value and never printing one. Before each `app` push `ops/zerops-stable/gha-bootstrap.mjs owner-keys` generates `COMMERCE_SEARCH_PREVIEW_KEYS` when the stored owner secrets lack it. After the access catalog publication `ops/zerops-dev/demo-storefront.mjs address-reader` creates `ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS` for the OntOS Demo tenant while it is missing; the `app` reads it from its next start. Entries for the AKROS and N1 Tenants are an operator step ([Workload setup](STOREFRONT_ADDRESS_CONSUMER_API.md#workload-setup)); until a Tenant has one, its Search hits answer their link as unavailable.

Staff manage product warehouses per shop in Prodej → E-shopy → Sklady u produktu. The default lists
warehouses with positive stock without amounts. Staff can show exact quantities or hide the list entirely
(no Inventory request). Catalogue revision refresh applies the change without restarting any service.

The Storefront API edge also reads two optional limits that its owner entry does not need to carry, so it
runs on their defaults until they are set there:
`ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` and `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT`, both per
client and per instance; see the Storefront Client runbook.

Privacy code reads one more value, `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES` (not secret; a JSON array
of at most 1024 policies, the shape is `PreVerificationBindingPolicy`). Its values are the Privacy owner's and are
never defaulted or invented by an engineer. Exactly these mean **no policy**, so Privacy binds no invitee and no
invitation message to a not yet verified e-mail is released: the variable unset, empty or only whitespace, and a
`${...}` reference the platform left unresolved (the case the platform wiring needs). Any other set value is decoded as the
policy array; one that does not decode (malformed JSON, another shape) makes the two operations that read it, the bind
Action and the eligibility Read, answer `operation_context_unavailable`: it is never read as no policy, and no other
Privacy operation reads the variable. On the demo host, put this value in the `privacy` entry of
`ONTOS_OWNER_SECRETS_JSON` for the owner process and the Outbox host.

`ONTOS_PRIVACY_RETENTION_RULE_APPROVALS` (not secret; a JSON array of at most 4096 `{ tenantId, legalEntityId, rule }`)
is wired the same way and read by the `privacy.core.upsert-retention-rule` Action only. It states the Retention Rule
versions the Controller and its Retention Rule Authority approved (#586, #587): the operator adds an entry, then staff
records that version with the Action, which refuses a request that differs from the entry in any term. Without an entry,
with a value that does not decode or with two entries for one version the Action is refused. Retroactive applicability
has no approval source and is refused. No rule ships with the release.

The `commerce-cart` worker handles `privacy.measure.dispatched` for its own carts. In the same process, the inactivity
sweep stays off unless `ONTOS_COMMERCE_CART_SWEEP_ENABLED` is `true`. `ONTOS_COMMERCE_CART_SWEEP_TENANTS` is a JSON
array of tenant IDs (`["<uuid>"]`), not legal entities. Each tick discovers the legal entities with open carts in each
named tenant and runs the sweep under the tenant's system principal, bound to one active legal entity at a time.
The build must be approved and the operator must enroll the tenant for `commerce.cart.inactivity-sweep` through
`core.identity.change-system-workload-enrollment`. On demo, enrollment alone gives no company access. Core bootstrap
must explicitly register the sweep binding for the operator-selected company under [D6](AUTHORIZATION.md#the-company-of-a-standalone-workload-d6).
A binding has one active company at a time; discovering open carts does not authorize sweeping them. Leave the sweep
off if the company has not been registered. A failure in one legal entity does not stop the others. Each tick
runs at most five full batches per legal entity and records why it skipped work.

Channel Publication reads the values below from the `channel-publication` entry of `ONTOS_OWNER_SECRETS_JSON`.
The demo app host keeps worker-only values out of the request process.

| Variable (`ONTOS_CHANNEL_PUBLICATION_` +)      | Services                               | Value and effect when missing                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_BASE_URL`                              | owner process and `outbox-worker-host` | The unit's public API base, `https://<host>/channel-publication-api`. Without it no publication has a public address                                                                                                                                                                                                                                                                                 |
| `PUBLIC_KEY_SECRET` (sensitive service secret) | both processes                         | At least 32 bytes; public document keys are derived from it. Without it no new publication gets a key and no public address is named or observed; published documents stay served, because serving reads only the stored digest (withdrawal or a restore hold stops serving). Changing it leaves the old addresses served and no longer names them, so it is set once and not rotated in v1          |
| `RESTORE_HOLD`                                 | both processes                         | Optional JSON list of per-Tenant holds for a database restore, read at boot; unset means no hold, an unreadable value holds every Tenant ([restore runbook](../../../docs/runbooks/channel-publication-restore.md)). It must be set before a restore: an unannounced restore is not detected                                                                                                         |
| `RECORD_CONTROLLERS`                           | both processes                         | A JSON array `[{ "tenantId": <uuid>, "legalEntityId": <uuid> }]`, one entry per Tenant: the Legal Entity that is the Controller of what its sitemaps leave behind. A sitemap refresh is admitted in it, so the integration needs its access there. Without one entry no sitemap is built, because no retention rule can be asked ([retention](CHANNEL_PUBLICATION.md#evidence-and-retention-dev-06)) |
| `SCHEDULER_TENANTS`                            | `outbox-worker-host`                   | A JSON array of Tenant ids; without it nothing is refreshed on a schedule                                                                                                                                                                                                                                                                                                                            |

Image addresses in a feed are built under `ONTOS_CORE_MEDIA_PUBLIC_BASE_URL` (both processes), the Shell's
public origin that serves the [anonymous media route](CORE_MEDIA.md#public-use-and-the-anonymous-route). Without it no
feed is built.

A feed that asks owners also needs `ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS` on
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

Content holds no owner value of its own: verify the Core Media integrity principal per Tenant ([Core Media](CORE_MEDIA.md#enrolling-the-integrity-principal)); Content does not create it.

Add these to the owner's entry, keyed by its `appId`, in the GitHub secret `DEMO_IMMUTABLE_RELEASE_SECRETS` of the `stage-edge` environment. Each deploy writes that JSON to the `app` service as `ONTOS_OWNER_SECRETS_JSON` (see [Secrets](#secrets)), and the app host hands each process only the entries of the owners it serves; the Outbox Worker host receives every owner's entries, because it runs their workers. Every owner base is the owner's loopback API origin `<origin>/<unit>-api`, derived, never stored. At runtime each owner reads its values lazily, so an unusable one fails only the work that needs it, never the other owners in the shared process.

### Payment gateway relay

Providers deliver notifications to the Shell's typed relay at `/api/payment/v1/notifications/{gopay,stripe,comgate}/<tenantId>/<routeKey>`, and the Payment reconciliation driver requests recoveries at `/api/payment/v1/reconciliation/<routeKey>/recoveries`. The Shell mounts `/api/payment/v1` as its own always-on prefix beside `/shell-super-app-api`, and the app host routes every path outside `/_m/<appId>/` to the Shell, so the relay is served at the public origin.

| Owner             | Credentials (sensitive, in `DEMO_IMMUTABLE_RELEASE_SECRETS`)                     |
| ----------------- | -------------------------------------------------------------------------------- |
| `payment`         | `ONTOS_PAYMENT_PROVIDER_CREDENTIALS`, `ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS` |
| `shell-super-app` | `ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS`                                   |

- `ONTOS_PAYMENT_NOTIFICATION_BASE_URL` is derived by the app host from the public origin (`scripts/zerops/app-host.mts`), never stored. Payment composes each binding's notification URL from it, the provider family, the tenant and the binding's generated route key. Outside an `https` origin (the local demo), configuring a provider binding fails with 503 `payment_notification_route_unavailable` and the rest of Payment keeps working.
- `ONTOS_PAYMENT_PROVIDER_CREDENTIALS` is a JSON object keyed by the credential secret ref of a provider account binding. Each entry is `{ "family": "GOPAY", "clientId", "clientSecret" }`, `{ "family": "STRIPE", "secretKey", "webhookSigningSecret" }` or `{ "family": "COMGATE", "secret" }`; an entry with any other field is refused. While it is absent every payment gateway operation is unavailable and the other Payment features keep working. Payment reads it on each cache miss, so a rotation is picked up within 60 seconds.
- `ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS` (Shell) and `ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS` (Payment; read by the Payment Outbox Worker in the Outbox Worker host) are each a JSON array `[{ "tenantId": "<tenant uuid>", "apiKey": "<managed API key>" }]`, one entry per tenant. Each entry is decoded on its own and only when its tenant is needed, so a malformed entry fails only that tenant and an absent value makes the relay or the driver unavailable while the rest keeps working. Two entries for one tenant mean no key. A provider notification for a tenant with no relay entry gets the same 404 as an unknown route.
- The driver calls the Shell at the origin of `ONTOS_SHELL_GATEWAY_BASE_URL` (the host-derived loopback Shell base) and drops the `/shell-super-app-api` path. Without a valid tenant entry, that tenant is skipped and logged at most once per hour.

Before a tenant uses a payment gateway, a human operator, never an agent, provisions two integration principals in that tenant and records their keys:

1. Run `core.identity.create-non-human-principal` with `kind: integration` and the display name `Payment notification relay`. Register its workloads `payment.provider-notification-ingress` and `payment.source-ingress` (on stage through the accounts file `workloads`).
2. Run `core.identity.create-non-human-principal` with `kind: integration` and the display name `Payment reconciliation driver`. Register its workloads `payment.provider-reconciliation` and `payment.source-ingress`.
3. For each principal, issue a managed API key through Shell's API key service and run `core.identity.bind-managed-api-key` with the principal ID and provider key ID.
4. Add the relay key to the Shell's `ONTOS_PAYMENT_NOTIFICATION_RELAY_CREDENTIALS` and the driver key to Payment's `ONTOS_PAYMENT_RECONCILIATION_CREDENTIALS`, each under the tenant's ID.

Rotating a relay or driver key changes only that secret; notification URLs stay the same. Revoking a key or a workload registration makes that tenant's relay or driver fail closed, and the providers retry within their own limits.

**Communications handoff and Messaging Adapter (#1618, #1619, #1622).** A decided Message Intent reaches a provider only through `communications.core.request-message-handoff` (asks the relay Action under an integration key), `communications.core.prepare-message-handoff` (asks Auth and Privacy, then submits) and the deployment's provider variables. Nothing is sent without all of the following, and each missing one stops the message before a provider request.

- `ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS` (secret): `[{ "tenantId": "<tenant uuid>", "apiKey": "<managed API key>" }]`, one entry per tenant, read at every delivery. With `ONTOS_SHELL_GATEWAY_BASE_URL` and `ONTOS_COMMUNICATIONS_API_BASE_URL` it lets the relay worker call this module's own relay Action. An absent or unusable value, or no single entry for the tenant, fails the delivery, which Core redelivers and then holds `dead` and redrivable.
- `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS` and `ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY` (secrets): the Messaging Adapter's sender per tenant and content digest key ([their shape](./MESSAGING_ADAPTER.md#configuration-1638)). A deployment with none of the adapter's variables records `NOT_ATTEMPTED` / `NO_ADAPTER_CONFIGURED`, which is final. An empty or partial configuration, and a reference that resolves to nothing, records `UNAVAILABLE` / `configuration` and keeps the message redrivable. A sender's `endpoint` may only be the Resend origin (`https://api.resend.com`, any path on it); any other host is refused when the configuration is read (`PROVIDER_SENDER_ENDPOINT_NOT_ALLOWED`) and nothing is sent for that sender. An entry may declare `apiKeyAccountRef`: when it differs from `accountRef` the sender is refused (`PROVIDER_SENDER_KEY_ACCOUNT_MISMATCH`); an entry that declares none is accepted with a warning (`PROVIDER_SENDER_KEY_ACCOUNT_UNDECLARED`), so declare it. The provider idempotency key now names the deployment environment as well as the attempt, so two deployments that share a Resend account do not collide. The adapter reads the process environment when the worker starts, so a change needs a restart.
- `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` (secret): the provider callback route list ([its shape](./MESSAGING_ADAPTER.md#route-configuration)). Until the `communications` owner entry carries it, it is unset: no route, and sending is not affected. **From the moment it exists, every sender needs an entry with its tenant, account and environment**, and until it has one nothing is sent for that tenant (`PROVIDER_SENDER_WITHOUT_WEBHOOK`, redrivable). An empty value, or one that is no list at all, stops every sender. A malformed entry, or one with more than two signing secrets (`PROVIDER_WEBHOOK_UNUSABLE`), stops only the tenant it names (AD-9); an entry that names no tenant stops nobody. **Rollout:** an existing entry with three or more secrets now stops its tenant when the new release loads it, so trim it to the current and the retiring secret first. The API reads it for every callback; the worker reads it when it starts.
- **Provider webhook.** Resend calls `POST <communications public origin>/communications-api/communications/provider-notifications/resend/<routeKey>` ([the route](./MESSAGING_ADAPTER.md#the-public-route)). The route is mounted only when `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED` is exactly `true` on the Communications API; unset or `false` (any other value is unreadable, logged as `PROVIDER_WEBHOOK_FLAG_UNREADABLE` and also off), every request to it gets 404 and nothing of it is read. **Do not turn it on before** request-rate and concurrency limits (and header-size and slow-body limits) for this path exist in the ingress in front of the Communications service: none exists in this repository. The route itself refuses a body over 64 KiB before the framework buffers it and logs each refusal reason once per minute per route with a count. Then enrol the tenant (step 1 below), add its route entry, turn the flag on and register the endpoint at Resend. No Resend endpoint has been registered or called.
- **Provider evidence and the owner contract: migrate Communications before the adapter (AD-5, AD-4).** The #1402 owner contract no longer names a `dropCause`: a drop by the provider's own suppression list is a `DROPPED_BY_PROVIDER` like any other, and the provider's subtype stays in the provider's own evidence. Communications migration `20261208220400_drop-observation-drop-cause` removes the key from every stored observation and restores the closed evidence check (`basis`, `failureClass`, `kind` only); `20261208220449_provider-evidence-authority` makes the ingest routine read a producer's old `dropCause` as the drop it is, answers a redelivered permanent bounce that the earlier mapping stored as a drop with `DUPLICATE` (the first record stays), and answers the evidence of an attempt with no binding, no call permit and no provider identity `UNBOUND`; `20261208221736_provider-account-scoped-block` scopes the address block to the sending provider account (below). Run all three before the worker and API of this release start: the new code calls routines the old schema does not have, so every handoff fails until then, and an old worker on the new schema reads a handoff context in the new shape (`providerBlocks`) that it does not know, so only the call-permit check (`BLOCKED` for the bound account's own block) still refuses a blocked address. An old producer's `dropCause` is stripped by the ingest routine, so a rolling deploy loses no callback. Rows stored before the migrations keep what they said: a permanent `NoEmail` or subtype-less bounce recorded by the earlier mapping stays `DROPPED_BY_PROVIDER` in the history and does not block later messages; nothing rewrites it, and only a redelivery of the same event answers `DUPLICATE`.
- **The address block is per provider account (AD-4).** A permanent bounce through provider account X blocks sends through X only. `providerBlocks` (one entry per account and environment, the `provider_key`) is part of the handoff context, and the account is applied once the message is bound, before any attempt exists; a delivery through Y does not lift the block of X, and one through X does. A message that the bind stopped on a block read just before a delivery through that account lifted it stays stopped, and a sibling's bounce that lands after the read can still split an indivisible group (see the [gap table](../evidence/1598/acceptance.md#gap-table)).
- **Outbox poll interval and the message backlog (#1660, #1672).** The message history calls a Core delivery of the handoff workers possibly stalled (`CORE_DELIVERY_POSSIBLY_STALLED`) when it was due more than 60 seconds ago (the workers' longest backoff), or is past its 30-second lease by more than that (90 seconds in all); these are Core's own generated defaults, not numbers of Communications, and the message is listed under `NEEDS_REEVALUATION`. Keep the worker host's `OUTBOX_WORKER_POLL_INTERVAL_MS` well under a minute (the default is 1 second). The history Read cannot see the host's interval, so a slower host shows deliveries that only wait for the next poll as possibly stalled until it runs ([the stuck rule](../integrations/resend.md)).
- `COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID` for the `commerce-customer-context` owner: both Portal Auth Reads answer only for the realm's trusted tenant. Unset or wrong, they are unavailable and the message is redelivered, then `dead`.

**Resend key rotation and account switch (runbook).** The sender entry's `apiKey` is read when the worker starts. Rotate in this order: (1) create the new key at Resend, with the same account; (2) put it in `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS`; (3) restart the worker host that submits; (4) only then revoke the old key at Resend. A key revoked **before** the restart makes Resend answer 401/403, which is a final `REJECTED` of the attempt: every message prepared in that window records a non-acceptance and no later redelivery repairs it, so the window's messages are lost to the provider and need a new attempt where the recovery rule of their type allows one. Keep `apiKeyAccountRef` equal to `accountRef`. For the **signing secret**, list the new secret next to the old one (at most two), restart, switch the endpoint's secret at Resend, then drop the old one. A callback for an attempt always goes to the provider account the attempt was bound to, so **do not remove the webhook route entry of a former account** after switching a tenant to another account while its attempts can still be called back; nothing in the repository detects that the route of a former account was removed (a callback to a route that is no longer configured is answered 404 and its evidence is lost if Resend gives up), so check by hand that every account that has an unsettled attempt still has an entry.

**Release order and rolling-deploy notes for the D22 audit remediation ([evidence](../evidence/1598/acceptance.md)).** Nothing here is deployed; these are the constraints the code sets.

1. **Migrate first, then start the code that calls it.** Communications (`20261208193243`, `20261208220400`, `20261208220449`, `20261208221736`), Privacy (`20261208203228_typed-external-obligation-evidence`), Customer Context (`20261208202150_counterparty-invitation-contact-rule`) and the Portal Auth schema (`20261208222349`, `20261208223741`) are forward only. The Privacy migration prints the number of `ACHIEVED` / `PARTIAL` obligations that held only untyped references as a `NOTICE`; those become `INDETERMINATE` and must be evidenced again, so record the number.
2. **Privacy and Communications deploy together.** Communications' Privacy gate now asks Privacy's source-processing Read at version 2 and the pre-verification Read with a channel; Privacy's `privacy-owner-coverage` Read (provided by Communications) and `record-external-obligation` Action are version 2. A Privacy policy now needs `channelRefs` (below); one release without the other ends messages `Unavailable` or leaves a stated channel unevaluated (`CHANNEL_NOT_COVERED`). Every other caller of the source-processing Read (Customer Context, Party Registry, Symmy Integration) pins version 2 as well and has no version 1 fallback, so they follow Privacy in the same release.
3. **Commerce (Customer Context) and Communications deploy together** for the Portal Auth Read `portal-auth-issuance-source`, which is published as `schemaVersion '2'` (`state` became `verdict`, `FOREIGN_RECIPIENT` was added, `issuanceRef` moved). There is no version 1 fallback on either side: a Communications of this release asking an old Customer Context, or the reverse, is refused. The Codesmith generator (`scripts/scaffolding/module-api/core-read.mts`) still writes `'1'`, so the two `@generated` files (`verticals/commerce-customer-context/src/api/portal-auth-issuance-source.read.ts` and `packages/portal-auth-contracts/src/apis/portal-auth-issuance-source.ts`) were edited by hand; regenerating them overwrites the version unless the generator is fixed first.
4. **Policies need `channelRefs`.** Every entry of `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES` must carry `channelRefs` (1 to 16 references, for example `["email"]`), configured and never defaulted. An entry without it fails to decode and the Privacy question is unavailable. Communications sends the channel `email`; a use whose policy does not list it is answered `NOT_EVALUATED` / `CHANNEL_NOT_COVERED` and nothing is sent.
5. **The webhook stays off** until its flag is set (see Provider webhook above) and the ingress limits exist.
6. **Invitation hops carry no completion debt.** The delivery-requested and communication-requested messages of the invitation chain no longer block a release drain while they wait (see the invitation section).

Before a tenant's messages can be prepared, a human operator, never an agent, binds the identities. Activate `communications.core`, `commerce.customer-context` and `privacy.core` (and `party.registry` for invitation messages), and set the owner values above (module credentials need no step: the platform provisions them, see [Module credentials and bindings](#module-credentials-and-bindings)). Then:

1. A tenant administrator runs `core.identity.change-system-workload-enrollment` with `ENROLL` for (`communications.core`, `communications.core.message-handoff`), for (`communications.core`, `communications.core.messaging-adapter`; the provider callback's evidence is ingested under this principal, which holds that key alone) and for (`commerce.customer-context`, `commerce.customer-context.submit-portal-auth-communication-request`). `pending` must be empty. Never give any of the keys they bind to a second system principal: two holders refuse every call.
2. Create the integration principals and their managed API keys as above: the handoff relay (its key goes to `ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS`), the Portal Auth relay, and the invitation communication relay (its key goes to `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS`).
3. Bind each integration principal's workloads:

| Integration principal           | Workloads                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Communications handoff relay    | `communications.core.handoff-relay`, `commerce.customer-context.communications-source-assessment`, `commerce.customer-context.communications-protected-release`, `privacy.core.communications-pre-verification-check`, `privacy.core.communications-source-processing-check`, `commerce.customer-context.communications-invitation-assessment`, `commerce.customer-context.communications-invitation-release`, `party.registry.invitation-original-address-read` |
| Portal Auth communication relay | `commerce.customer-context.portal-auth-communication-relay`, `communications.core.request-source`, `privacy.core.pre-verification-subject-source`, `commerce.customer-context.communications-source-assessment`, `privacy.core.communications-pre-verification-check`, `privacy.core.communications-source-processing-check`                                                                                                                                     |
| Invitation communication relay  | `commerce.customer-context.counterparty-invitation-communication-relay`, `communications.core.request-source`, `commerce.customer-context.communications-invitation-assessment`, `privacy.core.pre-verification-subject-source`, `privacy.core.communications-pre-verification-check`, `privacy.core.communications-source-processing-check`, `party.registry.invitation-original-address-read`                                                                  |

`privacy.core.communications-source-processing-check` is the workload under which Communications asks Privacy's source-processing Read (version 2) for a message whose subject is a located source record (`SOURCE_ASSERTED`) or a verified Party (`PARTY_TARGET`), with the intended-use reference of the message (AD-1). **Every principal that holds `communications.core.request-source` (the Portal Auth and the invitation relay) and the handoff relay need it too**: without it every `SOURCE_ASSERTED` / `PARTY_TARGET` message ends `Unavailable` at the Privacy gate. The system principal that Communications enrolled holds it from its enrollment like the pre-verification check, so enrol after `privacy.core` is active and confirm `pending` is empty. The Read reads `ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS` on the Privacy service (a JSON array, at most 4096 entries): **one entry that does not decode makes the whole Read unavailable**, for Communications and for every other caller of it, so validate the value before a deploy; the error does not name the entry.

**Step 3 on this line.** Besides stage bootstrap (whose accounts are people), local initialization and system workload enrollment, a Tenant administrator binds an integration principal's workloads through `core.identity.register-integration-workloads` ([Authorization](./AUTHORIZATION.md#workload-only-and-dual-carriers)), which accepts only receiver workloads an active installed module publishes on an Action or operation, each registered for the selected company. A workload of the table it does not accept stays unbound: the relay Action then refuses its key, every relay delivery ends `dead` and no message is prepared. The same holds for the Portal Auth relay and for ingest. Portal Auth messages are tenant-wide.

Payment's notification and recovery Outbox Workers submit provider evidence through Payment's own `accept-payment-observation` Action with a registered-workload assertion. Payment calls through the Shell's delegated issuance with its own module credential (`MODULE_CREDENTIAL_CALLERS`), and the Shell derives the registered-workload rules of the Payment binding from the installed contracts; nobody records them. Each tenant needs exactly one active system principal registered for `payment.source-ingress`; it is the executor.

### Module credentials and bindings

The platform provisions module credentials itself, on every environment and with no human step. Nobody issues, copies or rotates a module key by hand, and no module key or binding is stored in GitHub, Zerops or an env file. Every module key ends 24 hours after it was issued (`MODULE_CREDENTIAL_LIFETIME`), so a key nobody retired still dies on its own.

- **Who holds them.** Every module that calls another module through the Shell's delegated issuance gets one module credential. The list is not kept by hand: every module a carrier admits as its delegated caller (`accessActor.callers`) is one, generated with the catalog artifact into `scripts/zerops/module-credential-callers.generated.mts` (`pnpm authorization:catalog:artifact`; `--check` fails when it is stale), and a test fails when a module calls another without a carrier that admits it. Each credential is a managed API key bound to that module's own service principal, `module:<appId>`, in the platform tenant. The platform creates that tenant and nobody administers it: it has no person, membership, Role or company, so no Action, grant or tenant-managed key reaches it, and release access verification skips it. Principals, keys and bindings go through the same writers `core.identity.create-non-human-principal`, `core.identity.bind-managed-api-key` and the API-key binding lifecycle use. The key belongs to a platform provider user with no account and no password, through a server-only issuance no HTTP endpoint reaches. The database keeps only what it keeps for every managed key: hashes and bindings.
- **When.** `scripts/zerops/provision-module-credentials.mts issue` runs with the Shell's settings and issues every hosted caller a fresh key. The app host starts its owners holding no key, runs the migrator (migrations, the runtime role bootstrap and schema verification), observes the owners, and only then runs the pass for the observed release, before it verifies release access, publishes and opens its public port. An observe-only host (`ONTOS_APP_HOST_PUBLISH=false`) runs the same pass after observing. The local demo (`mise run demo:up`) runs `issue-installed` once its local composition is published, and the native test fixtures call the same service.
- **Database role.** The pass runs as the shared runtime role `ontos_runtime` (`DATABASE_URL`), with the grants the role manifest already gives it and no migration of its own: `insert`/`select` on `core.tenants` and `core.principals`, `insert`/`select`/`update` on `core.principal_auth_bindings`, `insert` on `core.audit_events`, `select` on `core.application_composition_authority`, and `insert`/`select`/`update` on Better Auth's `user` and `apikey` tables. It never receives `DATABASE_ADMIN_URL`. The integration test `apps/shell-super-app/tests/integration/module-credential-provisioning.test.ts` runs the real program as that role (no superuser, no `BYPASSRLS`).
- **Bound to a build and a release.** At issue, the key's provider metadata records what the issuing host attested: the module, that module's build marker, the composition revision of the release it serves, and the issuing host (its container's host name) and boot (a fresh id each time the host process starts) (`apps/shell-super-app/api/auth/module-credential-attestation.ts`, `attested_v2`). A key that is bound but not attested binds nothing.
- **How a key reaches its owner.** Only through process memory and a private channel: a pipe on file descriptor 3, beside standard output and standard error, which stay logs. The provisioning child writes its pass to its file descriptor 3, closes its database pools and exits; the app host reads it (one attempt with a two-minute budget, `PROVISIONING_BUDGET`, never retried before publishing, so module credentials add at most two minutes to a start that Zerops allows 15) and writes each process's handover as one line to that process's file descriptor 3: the owners process and the Outbox Worker host. The store is module-private (`packages/core-runtime/src/auth/hosted-module-credential-store.ts`): no package export and no global handle reaches it. Every built owner API bundle inlines its own copy of it (the API bundler inlines workspace sources), so a process holds one copy per bundle it loaded, and only a copy the host claimed can ever hold a key. Each unit's build therefore exposes exactly its API bundle's own one-time claim, and nothing else of the store, as one export that the unit's generated entry re-exports (`scripts/zerops/hosted-credential-claim.mts`, run by `owner-entry.mts`; the build fails if anything the unit serves carries a copy no host can claim). The host program claims each unit's copy for that unit's module right after loading the unit and before it serves (`serve-units.mts`; `scripts/demo/serve-module.mts` locally; the Outbox Worker host's `worker.mjs` is one bundle with one copy, which it claims itself), and refuses to serve a unit whose bundle carries a copy its entry does not let it claim. Every handover line then reaches every claimed copy, each of which takes only its own module's slot and refuses any other; the latest keys stay with the host, so a unit loaded after a line arrived gets them at once. A second claim of a copy is refused. Each owner's slot is written only by that receiver, fed by the host's channel: the first key at boot or later, then a replacement whenever the host renews or rotates keys. The channel stays open for the life of the process, so no key change needs a restart (`scripts/tests/hosted-credential-claim.test.mts` checks a real bundle and every built unit; the packaged relay and CRM tests run owners exactly this way). The delegated gateway client (`acquireDelegatedGatewayContext`) is the only reader of a module credential and the only importer of the reader, `@app/core-runtime/auth/owner-module-credential`: every call names its calling module, and it reads that module's slot, whichever runtime, worker or background fiber it runs in. Every module names itself by its own topology app id (`scripts/tests/module-credential-reader-boundary.test.mts` holds the importers and the names). An owner without a key has none: its delegated calls fail closed (`No module credential of <module> in this process`); there is no environment variable to read one from. If a process can no longer read its channel (a malformed line is only refused, and a channel the launcher closed after one handover, as the local demo does, is not a failure), it logs `HANDOVER CHANNEL LOST` and stops: the owners process ends its command, the Outbox Worker host stops through its `watch`. The app host treats either exit as fatal, so the container restarts with fresh keys on fresh channels. That costs a container restart (the owners and the Outbox are unavailable until the new boot publishes), in exchange for never running a process whose keys are retired under it; an acknowledgement from each process before its old key is retired would avoid the restart and is the follow-up. Both processes keep that descriptor open for later handovers, and a subprocess would inherit it, so neither starts one: their command line runs with a spawner that refuses every command (`scripts/zerops/no-subprocess-services.mts`), and a source test walks everything they load and finds no code that spawns (`scripts/tests/module-credential-channel-subprocesses.test.mts`, following imports, re-exports, `require` and `createRequire` calls; third-party code bundled into an owner and the built owner bundles `owner-entry.mts` loads are outside that walk). File descriptor 3 is not close-on-exec: Node cannot set that flag on an inherited descriptor, so any subprocess these processes did start would inherit the open channel and could read every later handover line (each owner's current key) from it. A worker thread shares the process and its descriptors: it could open descriptor 3 itself, and it can already reach every owner's slot through the shared store, like any code in the process (the cooperative isolation below). The Shell process receives no key, and its bundle carries no store copy. A copy nobody claimed holds no key.
- **In-process isolation is cooperative.** Owners that share one process share one heap: the store keeps each owner to its own slot by code, not by an operating-system boundary, and code running in that process could ask for another owner's slot. Running each calling owner in its own process (one channel each) is the stronger option for later.
- **Bindings are derived.** The Shell reads the platform's enrolment (which provider key belongs to which module) with each key's attestation and joins it with the release it has installed: a key binds only while the installed release runs exactly the attested build of that module at exactly the attested revision. During a deploy overlap the keys of the release that holds the authority bind, and the other host's keys bind nothing; after a rollback, the keys issued for the restored release bind again. A credential of a module the release does not install binds nothing. Any enrolled module key is refused as an ordinary key on every other API-key entry point: the API-key gateway context, the agent-platform key caller and the external-identity workload endpoints (403; an unreadable enrolment answers 503).
- **The Shell verifies with its own key.** A live delegated call carries the subject's assertion that the Shell itself signed for the calling module. The Shell verifies it with the public half of its own signing key (`ONTOS_GATEWAY_PRIVATE_JWK`) and its own issuer (`ONTOS_GATEWAY_ISSUER`), never with a separate public key set: the Shell process does not receive `ONTOS_GATEWAY_PUBLIC_JWKS`, which only the owners and the Outbox Worker host use.
- **Background work is bound to its message's company.** An `Originator` delegation (asynchronous work acting for a recorded invocation) carries the company of the Outbox message being handled whenever the Outbox runtime provides one (`OutboxMessageCompany`, from the message's domain event). The Shell accepts it only if Core recorded a domain event of that invocation in that company, then issues the context for exactly that company; another company named beside it (`originator_company_mismatch`) or a company Core never recorded for the invocation (`originator_company_not_recorded`) is refused. Without one, admission is unchanged.
- **Every refusal names its step.** The delegated endpoint writes one warning per refusal, `gateway delegation refused`, with a stable `reason` code (`GatewayRefusalReasonSchema` in `packages/shared-contracts/src/gateway-context.ts`), the calling module (`callerAppId`), the subject's tenant (`subjectTenant`) and the audience, and returns the same `reason` in the problem body. The caller logs `gateway context not issued` with that reason, or its own (`No module credential of <module>…`, `No credential of <workload>…`). Neither line carries a key, a token or a subject.
- **Rotation and retirement.** Every boot issues new keys. Eight hours before its keys end (`MODULE_CREDENTIAL_ROTATION_LEAD`, so at about 16 hours) the host issues every caller a fresh key, hands the fresh keys to the owners process and the Outbox Worker host on their channels, and after two minutes for in-flight delegated calls retires the keys they replaced. A host retires its own keys itself with `retire-own`, and "own" is proven by boot, never by host name alone: after a renewal it names exactly the provider key ids it replaced (keys only its current boot ever held), and at boot it names the ended boots its container recorded, whose keys are attested for its host name and one of those boots. It never retires a key of its current boot it still holds, or any key of another boot, so two containers that share a host name never retire each other's keys. Each host process records its boot id in the container (`.zerops/state/module-credential-boots.json`) before it issues any key; a container runs one host process at a time, so every other boot recorded there has ended. A new container (every deploy) starts with no record and retires none of the keys of the container it replaces, which keeps serving until the switch even if both carry the same host name. `retire-own` runs once the grace period passed after boot (after it published, for a host that takes the authority) and after each renewal. A key of an ended boot this host cannot prove is its own (a container replaced without a record) still ends within a day. Once the host published and two minutes passed for in-flight delegated calls, it also runs `retire`, keeping the keys it holds at that moment (and running even when its boot pass issued none), which acts only while the host's release holds the authority (`core.application_composition_authority`, phase `active`, revision equal to its own). Its cutoff is the moment that revision took the authority, `revision_activated_at`, which a renewal of the same revision keeps and a different revision (a newer release or a rollback) moves. Credentials bound before the cutoff are disabled and then their bindings revoked; credentials bound after it (another container of the same release, an observe-only host, a newer host still booting) and the host's own are never touched by `retire`. The authority is re-read with each revocation. Only the release holding the authority retires another host's keys; an observe-only host runs `retire-own` only.
- **Audit.** Every issue and retire pass writes one system-actor row to `core.audit_events` in the platform tenant (`platform.module_credentials.issued` / `.retired` / `.retired_own`): operation id, host name and boot id, composition revision, module ids and provider key ids, the cutoff and what failed. Never a key.
- **Healing and failure.** A pass that fails or overruns never stops the host or holds its publication: it logs `MODULE CREDENTIAL PROVISIONING FAILED` (or `MODULE CREDENTIALS UNAVAILABLE for <modules>`), the affected owners' delegated calls fail closed, and a background loop retries every minute, backing off to a quarter hour while it keeps failing; a key it obtains is handed to the empty slots without a restart. If the host finds its own keys revoked (a binding no longer active, or a key disabled or ended in the key store, checked every minute), it logs `MODULE CREDENTIALS OF THIS HOST WERE REVOKED`, issues every caller a fresh key and hands it over on the open channels, without a restart. A renewal or rotation that issues nothing changes nothing: the keys held stay in use until they end, and the loop retries with backoff; a module the pass missed keeps its old key. Healing stops once a newer release holds the authority. A retirement that fails is logged and repeated by the next boot.
- **Local demo.** `mise run demo:up` keeps the pass's output in its own memory (never exported) and writes each calling module's credentials to a private pipe on file descriptor 3. The Outbox Worker host receives its credentials on its own pipe. The demo does not rotate or run `retire-own`: its keys simply end after 24 hours, so a demo left running longer than a day needs `mise run demo:up` again.
- **Internal workload credentials.** A calling module whose own server acts as one of its own internal workloads (O73) gets that workload's keys the same way: each module declares them as `internalWorkloads` in its manifest, which `core.identity.register-integration-workloads` refuses to bind to an integration, and `MODULE_INTERNAL_WORKLOADS` in `scripts/zerops/module-credentials.mts` hands them out by app (a test checks it against every module contract's `internalWorkloads`, and that the module's own access declarations name each workload).
  - **Registration is the platform's (ADR-0028).** At release `scripts/demo/release-internal-workloads.mts` (core: `packages/core-runtime/src/install/release-internal-workloads.ts`) registers each such workload that the reviewed catalogue also declares. It does so in every tenant that serves people where the module is installed, once per active company: one service principal, one workload binding, one company binding. One active workload binding acts for one company, so each company has its own registration and key.
    - It writes through Core's own writers as the tenant's release actor, under the tenant's workload fence, with one audit row per tenant it changed.
    - The principal's id is derived from tenant, workload and company. It holds no role, grant or relationship, is never a person, and never appears in People.
    - It retires what is no longer wanted: module not installed, workload no longer declared, company not active. Company binding and workload binding are revoked and the principal is disabled; nothing is deleted. Re-running changes nothing.
    - Only the platform changes a registration's status: the principal-status Action refuses any principal with a platform role and any principal of the platform tenant. A registration found disabled or archived anyway is made active again by the next release and reported as healed. The database refuses any change to `platform_role` (`core.keep_system_principals`), but all writers share one runtime role, so it cannot tell the release step's status writer from an Action's: that guard is in code.
    - A registration someone made by hand is never adopted and never keyed.
    - A principal that holds a derived id without the platform's marker is never adopted. One of another tenant is reported as `id taken by another principal (tenant …)`. One of the same tenant (an earlier build registered it before the marker existed) is reported as `derived id held by an unmarked principal of the same tenant created by an earlier build`; that company's registration stays unmade until an operator removes the old principal. Local fix (wipes the local demo database and builds it again): `docker compose -f docker-compose.yml -f scripts/demo/compose.demo.yml down -v && mise run demo:up`. On stage, count such principals with `select count(*) from core.principals where display_name like 'internal-workload:%'`.
  - **Keys.**
    - Each provisioning pass reads the active platform registrations tenant by tenant (one short transaction per tenant, the platform tenant skipped). For each it issues one key owned by the platform key owner, binds it to that principal in that tenant (a managed `api_key` binding) and attests it (`workload_attested_v2`: module, workload, tenant, company, principal, build, release, host, boot).
    - The key travels beside its module's key, keyed `<app id>/<workload>/<tenant id>/<company id>`. The module reads exactly the entry of the request's tenant and company (`ownWorkloadCredential`), never another company's and never the environment; without one it fails closed and logs the tenant and company ids.
    - It is rotated with its module's key, retired with the host's own and the superseded keys, audited in the same pass rows, and dropped (and retired) at the next renewal once its registration ends.
  - **Order.** The publishing boot registers first and then provisions, so a first deploy keys every registration in the same pass. After publishing, the release fiber runs the registration again, after the release-time module install where that step exists. When the registrations then differ from the keys held, the next healing step renews them within a minute. The local demo (`mise run demo:up`) registers right after the permissions and then provisions.
  - **Admission does not change.** It is an ordinary key of the registered principal, admitted at `/auth/api-key/gateway-context` and only for what that registration admits; it is no module credential, so the delegated endpoint refuses it.

What happens to the owners process or the Outbox Worker host on its key channel:

| Channel state                                                                                                                              | What the process does                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `ONTOS_MODULE_CREDENTIAL_HANDOVER` unset                                                                                                   | Opens no socket; no owner holds a key, and none can come from the environment  |
| End of the channel, local demo (`fd3`: the launcher may close its side after a hand-over)                                                  | Keeps running with the keys it holds                                           |
| End of the channel, app host (`fd3-lifetime`: the host keeps it open while it lives; the kernel closes it when the host dies, even killed) | Stops, so it never serves as an orphan with keys nobody rotates                |
| Malformed or partial line                                                                                                                  | Refuses that line, keeps reading                                               |
| Socket error or a premature close while reading                                                                                            | Stops (`HANDOVER CHANNEL LOST`); the app host stops and the container restarts |
| File descriptor 3 is not a pipe                                                                                                            | Stops, as for a socket error                                                   |

How long delegated calls can be without a key around a deploy:

- **Normally: 0 minutes.** The new host issues its keys and hands them over before it verifies release access and publishes, so its owners hold keys before they serve; the old host keeps its keys until 2 minutes after the new release took the authority, when it no longer serves governed requests.
- **When the boot pass fails: about 1 to 1.5 minutes.** The host publishes without keys (one attempt, at most `PROVISIONING_BUDGET`, two minutes), and the healing loop issues the keys on its first step about a minute later.
- **Liveness unreadable:** revocations are not noticed until the read works again, but keys are still rotated before they end; the failed read is logged once per streak.
- **Keys reported revoked again and again:** renewals back off to 2, 4, 8 and then 15 minutes, and the log names how many came in a row.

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

The fail-closed Action authorization rollout uses an explicit expand/provision/verify/deploy gate:

1. prepare the candidate application/release artifact for the operator command while the previous runtime remains active; this is separate from the PostgreSQL migration artifact;
2. ensure the fixed stage contexts and their Tenant membership relationships already exist;
3. provision the stage Action grants from the canonical access catalog (`pnpm authorization:catalog:artifact` / `pnpm authorization:catalog:report`) in the stage-gated artifact. It publishes the compatible schema and membership-set executor grants for every `tenant_membership_default` Action across the fixed stage Tenants. For every `explicit` Action it writes direct executor grants for the accounts whose `grants.explicitActions` in the operator stage accounts file name it ([ADR-0028](../../../docs/adr/0028-stage-accounts-from-operator-data.md)); set `ONTOS_STAGE_ACCOUNTS_FILE` for the run;
4. verify every default Action for the fixed stage Principals and the non-member denial. Verify every explicit Action as allowed for its grantees and denied for every other fixed account and the non-member. Verify that no fixed Principal can access the other fixed Tenant;
5. only then deploy the runtime that treats missing `action#execute` permission as denial;
6. smoke one provisioned Action and one deliberately unconfigured Action denial.

The command is operator-invoked, idempotent, accepts no scope arguments, and must not be attached to PostgreSQL migrations, SpiceDB startup, application startup, or automatic deployment. A failure or catalog mismatch blocks promotion. Rollback restores the previous application artifact while leaving the additive schema and relationships in place.

Provisioning is additive, not stale-grant reconciliation. Before narrowing an Action from `tenant_membership_default` to `explicit`, the operator must prepare its intended narrow grants, remove the obsolete `action:<encoded-key>#executor@tenant:<fixed-tenant>#member` relation for each affected fixed Tenant, and verify both the intended allowed Principal and a Tenant member who must now be denied. Removed Actions and revoked role/workload assignments likewise require an explicit, reviewed removal of their obsolete executor relations. Derive Action object IDs with `toSpiceDbActionObjectId`; never delete unrelated tuples or rely on rerunning `TOUCH` to revoke access. Record and verify this policy-data transition before promotion. An application rollback must not silently restore a revoked grant; any policy restoration needs its own reviewed decision. The fixed environment's provisioning input records at least one allowed and one denied Principal assertion for every `explicit` Action. On stage those assertions and grants are derived from the operator stage accounts file, the same data the bootstrap writes; grant data may name only accounts in the file and current `explicit` Actions, and a direct grant may name only a fixed Principal with an allowed assertion. Development has no explicit policy, so it still fails while the catalog has `explicit` Actions. Promotion verifies every fixed context plus the representative non-member for each `tenant_membership_default` Action; it verifies only those recorded per-Action assertions for an `explicit` Action. Missing, duplicate, unknown, allow-only, or deny-only explicit assertion sets fail before schema or relationship writes.

### Access catalog release

The approved Application Composition determines the global [authorization catalog](./AUTHORIZATION.md). Installation affects use. Bootstrap pins the current release, creating the first release only if none exists. Later publication records Access changes in Novinky. Publishing alone never grants access. The accepted [Full access amendment](../../../docs/adr/0030-granular-authorization.md#accepted-amendment-full-access-follows-future-permissions) requires the separate verified release-follow step for the original unchanged Full access Role after approved compatible publication; other Roles retain explicit Adoption. Verify actual resulting Role revisions and projection, including partial handoff and retry, on the final combined build. The live command then follows unchanged full-access Roles and removes explicitly retired capabilities from every Role. Review `topology/access-catalog-retirements.json` with the catalog: each retirement names the key, module, reason and retiring change. Keep it until no environment can still hold the capability. An explicit retirement can publish with `--keep-superseded`. A removal without lineage or retirement can publish without that flag, but does not retire the capability from Roles.

**Build and retain evidence.** Run `mise exec -- pnpm authorization:catalog:artifact:check` before building. The committed `topology/authorization-catalog.json` supplies declaration data. Each generated deployment contract pins the SHA-256 of that owner's decoded declarations, including the owner ID and even an explicitly empty set. The Shell runtime contract pins Shell and Core together. Keep the original inventory with each immutable release. The approved Composition binds these pins to exact deployments through their contract documents and the observed Shell runtime.

- For the first upgrade from contracts without pins, deploy readers supporting the optional fields before promoting contracts that carry them. Build and approve all previously unpinned owners and Shell through the existing release process. The catalog publisher refuses a missing pin. Keep existing database history intact.
- A selective build retains the original approved deployment and contract of each unchanged owner. If the current inventory differs from that owner's pin, ship its original inventory at `app/topology/authorization-catalog/<accessCatalogSha256>.json` on the publisher and bootstrap host. The owner slice must match independently. Missing or conflicting evidence stops publication. Only an explicit change to approved membership can drop an owner.
- Keep the administrative identity and approval source on the target environment. Use the existing active source (`ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL` and its read credential when required) or pass `--approved-snapshot <path>` to the CLI with the complete captured active snapshot. A supplied file still undergoes lease, contract and revision validation. The target database must hold that exact active, unexpired Composition revision. The shared runtime role has SELECT only on the release tables.

**Publish last.** The migrator applies additive migrations and uses `--check --keep-superseded` for a read-only reminder. The check sees the active Composition at that instant. An unavailable source or a still-active predecessor cannot prove a forthcoming release is current. Promote the approved Composition, verify all serving instances have the intended builds and repeat the check on that revision.

Stage has no separate migrator service: the app host runs `scripts/run-zerops-migrator.mjs` once on every start (see [Composition and authority](#composition-and-authority)), so that start only checks and never publishes. Publish after the new `app` container answers `/_host/ready` and the smoke checks pass, by hand in that container with its own `node` (the release ships no pnpm or mise toolchain). The container already provides `DATABASE_ADMIN_URL`, the runtime `DATABASE_URL` and the SpiceDB transport the follow step uses. The approval source is the snapshot the host serves to its own processes on the loopback-only control port:

```sh
cd /var/www/app && ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=http://127.0.0.1:3001/_host/composition \
  node scripts/authorization-catalog-publish.mts --keep-superseded --application-live
```

The workstation equivalent uses `mise exec -- pnpm authorization:catalog:publish --keep-superseded --application-live` from `app/`. The flag attests that rollout finished. Approval and actual target checks remain mandatory. Keep the attempt ID, Composition revision, Shell build marker and returned catalog ID with the promotion evidence. Different builds may publish identical canonical content.

Every deploy whose committed catalog or retirements changed owes this publication. Until it runs, unchanged "Plný přístup" Roles do not gain the new capabilities, and the demo scripts that write reviewed roles against the newest release (`scripts/demo/erp-editor-grants.mts` on app start, the `symmy-demo-*-authority` and `akros-staff-scope` operators) see the previous one: restart the app after publishing so the start-up grants run against it.

On DEV the Zerops Dev Deploy workflow publishes itself, as the first step once the delivery's verify proves DEV serves the release and before any step that calls a governed API (the Commerce portal reconcile lists managed API keys, a read with field groups). That step first records the field paths of earlier releases from every sales-stable tag's catalog (`ops/zerops-stable/gha-bootstrap.mjs access-history`, `--historical-declarations` below), then `gha-bootstrap.mjs access-release` runs the publish command above in the `app` container over `ssh app` and `scripts/demo/erp-editor-grants.mts` against the published release, so a DEV delivery needs no publication by hand and no restart. `mode=access-release` repeats that step on the serving release. The operator scripts that write reviewed roles (`akros-staff-scope`, the `symmy-demo-*-authority` scripts) stay operator steps in their verify mode.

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

The operator supplies every stage Tenant, account, and grant in a JSON file outside the repository and names it with `ONTOS_STAGE_ACCOUNTS_FILE`. The command (`node scripts/bootstrap-stage-accounts.mts` in the Shell, also `mise exec -- pnpm --filter shell-super-app stage:bootstrap-accounts`) is the dry run unless its one argument is `--commit` ("Running it on stage" below). It fails when the variable is unset, the file cannot be read, the file is readable by group or others, or it does not match this shape. Errors never echo file values, and output names accounts but never passwords. A failed run prints `Stage accounts bootstrap failed (<code>): <reason>`; a refusal of the run keeps the code Core decided it under (`stage_last_administrator`, `stage_connected_app_not_administered`, `stage_context_bootstrap_failed`), so it is never reported as a persistence failure.

```json
{
  "schemaVersion": 2,
  "tenants": [
    {
      "tenantId": "<uuid>",
      "slug": "<lowercase-slug>",
      "displayName": "<name>",
      "defaultLocale": "<locale>",
      "moduleKey": "<base module key declared by the composition>",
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
      ],
      "workloads": [{ "principalId": "<uuid of an account of this Tenant>", "workloadKey": "<declared workload key>" }]
    }
  ],
  "attachedLogins": [
    {
      "tenantId": "<uuid>",
      "principalId": "<uuid>",
      "authBindingId": "<uuid>",
      "email": "<email>",
      "displayName": "<name>"
    }
  ],
  "retiredPrincipals": [{ "tenantId": "<uuid>", "principalId": "<uuid>", "email": "<email>" }],
  "retiredTenants": [{ "tenantId": "<uuid>", "legalEntityId": "<uuid>", "principalIds": ["<uuid>"] }],
  "retiredAccountEmails": ["<email>"]
}
```

- Every Tenant, slug, legal entity, module state, Principal, binding, and email must be unique; unknown keys are rejected. Every UUID is read in lowercase, so two spellings of one id are the same id. `tenants` may be empty when the file only attaches or retires logins; every Tenant it lists is reconciled in full, including its owner's password.
- `grants.owner` names the one account that owns the Tenant: `bootstrapTenantAccess` creates the Tenant's scopes, its owner's memberships and the "Plný přístup" role assigned to it in every scope. `grants.roles` lists what a further account holds beside its membership; `full_access` is the only role the file may name today. Nothing assigns rights by account kind, and no account receives a blanket grant: a capability a module ships later arrives through Novinky and an explicit adoption, never by rebuilding the release a role is pinned to.
- `workloads` (optional) registers the trusted machine workloads of one Tenant (O73): each entry names a Principal of that Tenant and one `<module>.<workload-name>` key a carrier declares with `accessWorkload`. A workload that is not registered is refused, so a service principal never acts on the strength of its kind. The accepted keys are listed under [Stage workload bindings and enrollment](#stage-workload-bindings-and-enrollment).
- `attachedLogins` (optional) gives an existing login a Principal of its own in an existing, active Tenant that the file does not list: a human Principal and a `better_auth` staff binding to the login's Better Auth user, found by email (exactly one, not banned). Only a Principal and a binding that both do not exist yet are created. A rerun recognises the pair it created by the Principal and binding ids the file names: the Principal exactly as created and active, its binding of this login in this Tenant exactly as created and active, and no other binding of the login in the Tenant; whatever else that Principal has gained since (an app its person connected in the Tenant) does not change that, so the rerun writes nothing for the attachment and goes on. Any other existing Principal or binding is refused, so no login is ever added to somebody else's Principal. The login, its password and the Tenant's release stay unchanged, and the Principal holds no access until the Tenant's administrator grants it through People.
- `retiredPrincipals` (optional) ends one person's sign-in to a Tenant that stays active. `email` names the login that signs in as that Principal (exactly one Better Auth user): the Principal must hold a live (`active`) staff binding of that login and, beside its connected apps, no binding of any other login or credential, or the entry is refused; a historical binding of the login is not enough. Only a rerun finds the Principal without one, archived with every binding revoked and one of them the login's. A Tenant owner, a co-owner included, is refused: ownership moves only through People. The departure is the one the People "person leaves" command plans, run as the Tenant's one live owner acting for the stage operator (ADR-0028), so every membership it ends records that owner as `ended_by` and the reason "Ended by the tenant owner through the stage accounts bootstrap…"; a Tenant without exactly one such owner is refused: an active person whose ownership row and tenant membership path have both started and not run out at the decision time. Under the Tenant's People lock the tenant membership ends with every membership, assignment (delegated ones included), managed delegation and administration that stood on it, and the last administrator of the Tenant or of a company is refused because the file names no successor; an administrator counts as one who stays only when, at the decision time, their administration row has started and not run out, their membership path is live and they are an active person. The decision time is taken after the run holds every lock it waits for, so nothing that runs out while the run waits counts. Before anything is written, every scope (the Tenant or a company) where a leaver holds administration must keep somebody who effectively administers it at the decision time, decided by Core's live rule (`administersScope`) with every leaver of the file excluded: an active person with a started, unexpired administration (their own `access_admin` row there, or Tenant ownership), a live membership path and no suspension in that company; otherwise the file is refused with `stage_last_administrator` naming the scope. A Tenant owner suspended in a company does not administer it, so the acting owner does not stand in for a company administrator there, and two leavers never count each other. The membership rows of the administrators who stay are share-locked with their Principal rows, so no suspension or end of their administration commits before the run does. The person's company directory memberships end as `departed`, exactly the bindings the run read are revoked (each by compare-and-set on its revision) and the Principal is archived. Connected apps (the OAuth connections the person approved, `core.oauth_connection_grants` acting as them) do not refuse the departure. Every `oauth_grant` binding whose grant acts as the person and names that binding back is revoked with the login's binding, a `disabled` one too: Odpojit in the product only disables the binding, and Core's binding writers may enable a disabled binding again while its Principal is active. A connected app that is still live (an `active` grant, or a `draft` consent the person has not finished) is ended in the same transaction through Core's grant transition, as a company administrator's Odpojit ends somebody else's connection, and so only in a company the acting owner effectively administers at the decision time, by the rule of the last-administrator check (`administersScope`): a live app in a company the owner does not administer (a Tenant owner suspended there) refuses the file with `stage_connected_app_not_administered`, naming the app's client and the company, and the move transaction writes nothing. An active grant becomes `revoked` with reason `admin`, a draft `denied`, both attributed to the acting owner. For exactly the grants the run moves from `active` to `revoked`, the same transaction records the product's `oauth.connection.revoked` event as an administrator's revocation records it (the product's row builder, the acting owner as actor in the app's company, reason `admin` and a note naming the stage accounts bootstrap), so the event commits with the revocation or not at all; the administrators' connection notes show it. A draft the run denies and a grant that had already ended (an older administrator revocation included, whatever it recorded) record nothing. A rerun archives nothing again, yet it still ends a connected app of the archived person that went live since (a late draft consent is denied; a grant it moves from `active` itself is recorded), and both its rehearsal and its real run print every such write. The run prints every app it ended: client name and id, the status it found and when it was last used. After the commit the Shell finishes each ending as the product's revocation does after its own commit: it deletes the Better Auth tokens and consent of every connected app of the people it retired, by grant id, so no refresh token of an ended grant keeps minting access tokens (another grant of the same login, such as one it connected as its new Principal, keeps its own). Until that clean-up has run, a refresh of an ended app still succeeds and yields a token that every data endpoint (MCP) refuses: the OAuth server's refresh and UserInfo endpoints do not check that the grant is still active, as after the product's own disconnect. The connected app of a retired person stops at its next request and must be reconnected in the new Tenant; a rerun after a crash finishes the token deletion. An `oauth_grant` binding that no grant of the person names still refuses the entry as "another login or credential". A Principal that still granted or manages a live delegation, holds a team place or operates a live agent connection is refused until that is ended through People; so are a non-human Principal, an active account, an attached login and a Principal of a retired Tenant.
- All attached logins and retired Principals of one file commit in one move transaction, after every refusal has been decided, so a refused entry makes that transaction write nothing for any of them. That is all a refusal promises: before the move transaction the Shell has already reconciled the Better Auth accounts the file lists (created users, reset passwords, verified emails) and run the read-only pre-step below, whose token and consent deletion a refused file does not undo. The run locks each leaver's connected apps first, as Core's revocation and a first approval lock the grant before the person's rows, then the Principal row before it reads anything else about it: a personal key, a staff binding or an agent connection written for that Principal meanwhile waits for the run to commit and is then written on the archived Principal. A reconnect does not follow that order: approving a draft locks the draft, then the person's rows, then the older active grant of the same client it supersedes, while the run may hold that older grant and wait for the draft or the person's row. The two can deadlock; PostgreSQL then aborts one of them, and when it is the run, its move transaction writes nothing and the same file is run again. An approval during the run ends in one of four ways: a draft the run locked is denied by the run, and its approval finds no draft left; a draft the run read while a first approval held its lock makes the run wait on that lock, and once the approval commits the run reads the grant as `active` with its binding and ends it as an administrator revocation, with its event; the approval of a draft created after the run's locking read of the grants waits for the person's row and then finds the person archived; and only a draft created after that locking read and approved before the run locks the Principal leaves a binding that no grant the run read names, so the run refuses the file as another credential, its move transaction writes nothing, and the same file is run again. A consent the person starts during the run stays a draft that can never be approved (approval needs an active Principal) and expires after 30 minutes. Such a row is inert (sign-in, key verification, the request context and agent requests all refuse an archived Principal), and the run never revokes it, because it never read it. The credential writers belong to Core auth, so the run does not stop them. **Run it in a quiet window:** drain the identity and access writers (no personal key, binding or agent connection being created or changed in the affected Tenants) and make sure nobody is using the affected logins.
- A late row matters only to a rerun. An active late row makes a rerun of the same file refuse the entry: a binding as "another login or credential", a connection as "a live agent connection". A rerun is needed only when the first run stopped between its commit and the reconcile or the clean-up of connected apps. To recover, end the late row through its governed command as a Tenant administrator, then rerun the file. For a personal key or another binding, use `core.identity.change-principal-binding-status` (access `core.identity.principal-binding.change-status`) with `requestedStatus: "revoked"`, the binding id and its current revision. For an agent connection, use the company administrator's Odpojit in connected applications (`revokeConnection`, access `core.identity.oauth-connection.administer`), with a reason. It ends the OAuth grant and its connection. A late agent connection whose OAuth grant is still in draft cannot be ended by the company administrator's Odpojit and blocks a rerun until it expires, another reason to run in a quiet window. Before the run, list each leaver's unrevoked bindings and connected apps read-only. Every unrevoked binding must be the login's own or an `oauth_grant` binding whose grant in `core.oauth_connection_grants` acts as the leaver (`acting_principal_id`) and names that binding (`auth_binding_id`); anything else (a personal key, another login) is refused and must be ended first as described above. The grants still `active` or `draft` are the connected apps the run will end; check that the acting owner administers the company of each (`legal_entity_id`), and tell the person beforehand, since the client stops working at its next request. Never edit these rows by hand. The Tenants people left are then reconciled; when a run stops between that commit and the reconcile, running the same file again finds every move already made, writes nothing, and completes the reconcile. When it stops before the clean-up of connected apps, the same file finishes it through a read-only pre-step that runs before the move transaction: it selects the people the file names who are archived, with every binding revoked, one of them the login's, and nothing live, and deletes only the Better Auth tokens and consent of their grants, by grant id. A retirement is one transaction that also archives the Principal, so an archived Principal of the file whose bindings are all revoked has completed it; and deleting the tokens of grants that have all ended is idempotent, and harmless even for a Principal archived by other means. No receipt table records a departure. The pre-step runs whatever the run then decides about the rest of the file, so a refusal of the rest does not keep it from finishing. Attach the login's new Principal and retire its old one in the same file to move a login between Tenants.
- The reconcile of a Tenant a person left is the single Core writer's, and it projects the Tenant whole: any access change of anybody else in that Tenant that a People command committed and never projected is published by the same run. Before the run, make sure no People change in that Tenant is waiting for its projection (a People command that reported a projection failure after its commit); the run would publish it together with the departure.
- `retiredTenants` (may be empty) lists former stage Tenants. The bootstrap revokes their bindings, archives their rows, and reconciles the intent that carried their authority, so the projection of it goes with it.
- `retiredAccountEmails` (may be empty) lists former stage accounts. The bootstrap bans each one, ends its sessions and removes its password credential. Retired data must not overlap an active Tenant, Principal, or email.
- Use 12–128 characters (Better Auth counts UTF-16 code units) for new or changed passwords. An existing matching 8–11 character password can still sign in and rerun bootstrap unchanged. Replace it in the operator file before recreating the account.
- Both the dry run and `--commit` check passwords that would be written. A rejection stops the run before new retirements; earlier credential changes in a real run are not rolled back. For urgent retirements, keep the remaining accounts' matching passwords, rehearse, commit and verify the retirements before adding accounts or rotating passwords.
- Keep the file mode `600`. Rerunning with a changed password resets that account's password and ends its sessions. The bootstrap is insert-only: it never revives a membership, an assignment or a role an administrator ended, and removing a grant from the file does not revoke it.

The bootstrap's Core work connects with the runtime identity (`DATABASE_URL`), not the administrative one: every scope it installs is a session-setting scope its enrollment must name, and the identity rows and revocation events it writes are the shared runtime's own. The one exception is the first access catalog release of an empty installation: the runtime role only reads releases (`scripts/postgres/runtime-role-grants.mts`), so the run publishes it over `DATABASE_ADMIN_URL`, outside any tenant scope. Its Better Auth store connects with `DATABASE_ADMIN_URL`. The two URLs must be distinct logins (the runtime login is never `postgres`) of the same server, port and database, read exactly as the PostgreSQL driver connects with them: a URL with a query parameter that would override its user, server or database (`dbname`, `database`, `db`, `host`, `hostaddr`, `port`, `user`) is refused, and the host and database name are compared as the driver decodes them (`%64b18` is `db18`; `//ontos` names the database `/ontos`, not `ontos`). Anything else is refused with `stage_accounts_configuration_invalid` before either pool opens. Each client confirms on its first statement only that its session is the login its own URL names, so that check cannot notice the two URLs swapped between the clients. Three things keep them apart: the one composition in the script (`makeStageAccountsRuntime`), which builds Core from `DATABASE_URL` and Better Auth from `DATABASE_ADMIN_URL`, the engine transport and the access writers, and which no caller wires differently; the integration test, which builds its run through that function and asserts that Better Auth's `session_user` is the administrative login and Core's the runtime login; and Core's role check whenever it installs a scope (`scoped-transaction.ts`), which fails closed for any role but the session-setting one its enrollment names, so Core handed the administrative URL refuses before it reads or writes a tenant row.

Every pool the command opens is its own, whatever `ONTOS_DATABASE_POOL_SHARED` says. The `app` container sets it to `true` for the app host, which alone installs the registry shared pools draw from and turns sharing off for every finite child it starts (`finiteProcessEnvironment` in `scripts/zerops/app-host.mts`). The operator command runs beside that host, not as its child, so `makeStageAccountsRuntime` applies the same rule itself; without it every client fails with "Shared database pools require a scoped process host registry" before its first statement. The integration test runs the composition with the variable set to `true`.

#### Stage workload bindings and enrollment

A workload key lets one principal run the carriers that declare it. A key in this document is a value the
parser or an Action accepts; it says nothing about the bindings a deployment holds.

The optional `workloads` list of a Tenant entry is `[{ "principalId": "<uuid>", "workloadKey": "<key>" }]`.
`principalId` must be the principal of an account of the same entry, each pair may appear once, and the bootstrap
writes the binding after the Tenant's identity rows and access. It creates no credential and no principal of
another kind. A rerun keeps an existing binding; if a declared binding has been revoked, the run is refused and
never revives it. The accepted keys are exactly the workload keys the reviewed composition's carriers declare with
`accessWorkload`: the bootstrap reads them as data from `declaredWorkloadKeys` in the committed
`topology/authorization-catalog.json` (`stageDeclaredWorkloadKeys` in `apps/shell-super-app/scripts/bootstrap-stage-accounts.mts`),
and `parseStageAccountsFile` in `packages/core-runtime/src/install/stage-accounts-file.ts` refuses any other key.
Core itself knows no deployment's workload keys. An artifact without that list fails the run instead of admitting a
workload nobody declared, and a stale artifact is caught by `pnpm authorization:catalog:artifact:check`, not by the
bootstrap. A new module's workload (for example `commerce.storefront-registry.address-reader`, which Storefront
Registry declares through its address read) is accepted once the regenerated artifact lists it.

A Core system workload key is refused by name, and the whole file with it:

<!-- core-system-workload-keys -->

```text
core.media.integrity
```

Only `core.identity.change-system-workload-enrollment` binds it: a tenant administrator runs it with `ENROLL` for the
module and the key (see [Core Media](CORE_MEDIA.md#enrolling-the-integrity-principal)). The same
Action enrolls the system workloads an installed module declares in its manifest.

| Value                                                                   | Who provides it                                                                           |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Tenant, legal entity, accounts and their ids, `workloads` entries       | The operator, in the accounts file                                                        |
| Identity rows, access intent, SpiceDB projection, the declared bindings | Core, during the stage bootstrap                                                          |
| The `system` principal of an enrolled workload and its bindings         | Core, when the enrollment Action runs                                                     |
| Module credentials                                                      | The platform, with no human step ([Module credentials](#module-credentials-and-bindings)) |
| Integration principals' managed API keys, secrets and environment       | Provisioned outside the bootstrap by a human operator                                     |

Every later canonical state change uses a typed Action.

#### Running it on stage: export, rehearse and check, commit, verify, remove the file

The command runs by hand in the `app` container, from the Shell's directory, with the container's `node`. The container already provides `DATABASE_URL`, `DATABASE_ADMIN_URL`, `ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage`, `SPICEDB_ENDPOINT=spicedb:50051`, `SPICEDB_CA_CERT`, `SPICEDB_PRESHARED_KEY` and the pool settings `ONTOS_DATABASE_POOL_MAX_CONNECTIONS`, `ONTOS_DATABASE_POOL_IDLE_TIMEOUT_MILLIS` and `ONTOS_DATABASE_POOL_MIN_CONNECTIONS`; its `ONTOS_DATABASE_POOL_SHARED=true` is overridden by the command, so the operator sets nothing for the pools. With the three below, these are every variable the command's configuration reads. The operator sets:

- `ONTOS_STAGE_ACCOUNTS_FILE`: the operator file, mode `600`, outside the release tree.
- `BETTER_AUTH_URL`: the origin the app host hands the Shell, which it derives from `ONTOS_PUBLIC_ORIGIN` and lets no stored value override, so `$ONTOS_PUBLIC_ORIGIN`.
- `BETTER_AUTH_SECRET`: the Shell's own entry of `ONTOS_OWNER_SECRETS_JSON` (key `shell-super-app`), which the host hands only to the Shell process. Read it into the variable without printing it; the line below prints nothing, and on any failure the variable stays empty and the command refuses with `BETTER_AUTH_SECRET is required`.

Without an argument the command is the dry run, which writes nothing; `--dry-run` says the same explicitly. Only the one argument `--commit`, spelled exactly so, is the real run. The command line is read before the command reads the file or opens a connection, and any other command line (`--commit=true`, `--commit=false`, `--no-commit`, `--dry-run` together with `--commit`, a repeated flag, a stray argument, `--help`) is refused with exit 1 and a line naming the two valid ones, so no spelling of a flag starts the real run by itself. Node first prints a `MODULE_TYPELESS_PACKAGE_JSON` warning; it is harmless.

**Quiet window.** Steps 2 to 4 run in one quiet window: drain the identity and access writers of the affected tenants and make sure nobody uses the affected logins (the move transaction above says why). The dry run is the real move transaction rolled back, so it holds the real run's locks for as long as that transaction runs, about a second: each affected tenant's People lock, the leavers' grants, Principal rows, bindings and agent connections, and share locks on the administrators who stay. A reconnect during it can deadlock with it exactly as with the real run, and the dry run is then simply run again. **Nobody reconnects an app of a moved login**, in either tenant, until the real run of step 3 has reported success.

Each step is its own block: paste one, read what it prints, and go on only as the step says.

1. **Export** the configuration, in the Shell's directory:

   ```sh
   cd /var/www/app/apps/shell-super-app
   umask 077  # the operator file is written with mode 600
   # write the operator file to /tmp/stage-accounts.json
   export ONTOS_STAGE_ACCOUNTS_FILE=/tmp/stage-accounts.json
   export BETTER_AUTH_URL="$ONTOS_PUBLIC_ORIGIN"
   export BETTER_AUTH_SECRET="$(node -e 'try { process.stdout.write(JSON.parse(process.env.ONTOS_OWNER_SECRETS_JSON)["shell-super-app"].BETTER_AUTH_SECRET) } catch { process.exit(1) }')"
   ```

2. **Rehearse**, the command's default, which writes nothing:

   ```sh
   node scripts/bootstrap-stage-accounts.mts
   ```

   The dry run makes every read and refusal of the real run, in its order, then runs the real move transaction (the same People locks, row locks, reads, decision and writes) and rolls it back instead of committing it. It prints, per person the file retires, the bindings it would revoke counted by provider, subject and the status it read, the memberships, assignments, delegations, team places and directory rows it would end and the audit events it would record, and each connected app it would end with its client name and id, the status it found and its last use; a person an earlier run of the file retired already is printed as such, with every write the replay still makes (it archives nothing again, yet it ends a connected app that went live since, such as a late draft consent it denies); per attached login, the Principal and binding it would create (or that it finds them created already); the total of audit events; then one `Dry run skipped …` line for every write of the real run outside that transaction, each of which it does not make: the pre-step's deletion of Better Auth tokens and consent (its read runs), the reconciliation of the file's Better Auth accounts (their reads and refusals run; the line says whether the run would create the user, replace its password and end its sessions, or mark its email verified), the deletion of tokens and consent after the commit, the authorization reconcile of each tenant somebody leaves, every tenant and retired tenant of the file, and every ban of a retired account; and last, that nothing was written and the real run's command line. A refusal is printed exactly as the real run prints it, and exits 1. Nothing persists: the move transaction's rows roll back with it (a rolled-back insert can at most consume a sequence value), it writes nothing to SpiceDB, and no write outside it runs. A refusal the real run can only meet after its move transaction (reconciling a tenant the file lists, retiring a tenant, an engine failure during a reconcile) is not shown.

   **Check the printed plan against what the move is meant to do before going on**, line by line: exactly the people who leave, each with the bindings, memberships, assignments, directory rows, audit events and connected apps expected of them; exactly the logins attached, each to the tenant, Principal and binding the file names; and no refusal (`Stage accounts bootstrap failed (<code>): …`, exit 1). Anything else stops here: resolve what it names (through People or the governed commands above) and rehearse again. Do not edit the file after this check.

3. **Commit**, only when the plan of step 2 matched:

   ```sh
   node scripts/bootstrap-stage-accounts.mts --commit; STAGE_ACCOUNTS_COMMIT_EXIT=$?
   ```

   The real run decides again under its own locks, so it may still refuse what changed since the rehearsal. It prints each attached login, each departure with every write it made, and each connected app it ended. It succeeded only when it exits 0 and prints no `Stage accounts bootstrap failed` line.

4. **Verify** with the rehearsal of the same, unchanged file:

   ```sh
   node scripts/bootstrap-stage-accounts.mts; STAGE_ACCOUNTS_VERIFY_EXIT=$?
   ```

   After a real run that succeeded it prints every Principal as retired already and every login as attached already, each writing nothing, and no refusal. Only then does the quiet window end and may people reconnect their apps in the new tenant.

   **Rerun rule.** The real run is run once. When it failed or was interrupted, this rehearsal tells what it left. When it prints every Principal as retired already and every login as attached already, the move transaction committed: run step 3 again with the same, unchanged file, which writes nothing more of the moves (a replay still ends, and prints, a connected app that went live since) and finishes what is left: the reconcile of the tenants people left and the token clean-up. An attached login's replay finds its Principal and binding by the ids the file names, so an app its person reconnected meanwhile does not refuse the rerun, though nobody should reconnect before step 3 succeeds. When the rehearsal prints the moves again, nothing of them was written: resolve what the failure named, then go back to step 2. Never edit the file between a run that may have committed and its rerun: it is what the rerun recovers from.

5. **Remove the file**, only after the real run of step 3 exited 0 and step 4 printed the completed state and no refusal. Step 4 alone is not enough: it prints the moves as completed also after a real run whose reconcile or token clean-up failed, and the file is what the rerun recovers from. The block keeps the file unless both steps recorded exit 0 in this shell, so pasting it early removes nothing:

   ```sh
   if [ "${STAGE_ACCOUNTS_COMMIT_EXIT:-1}" = 0 ] && [ "${STAGE_ACCOUNTS_VERIFY_EXIT:-1}" = 0 ]; then rm /tmp/stage-accounts.json; else echo 'kept: the real run and its verification have not both exited 0'; fi
   ```

Every later canonical state change uses a typed Action.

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
- Shell/Core SSR renders stable framing and typed placeholders. Any future MicroVertical SSR runs in a MicroVertical-owned isolated process, not the Shell/Core Node.js process. On Zerops stage the owners run in one owners process beside the Shell process in the same container, reached over loopback. Module code still never runs inside the Shell process (see [Stage on Zerops](#stage-on-zerops)).
- Every app owns a CSS prefix/namespace. A Shell or MicroVertical build must not scan, erase, or collide with another delivery unit's utility classes.
- A remote is healthy only when its manifest, remote entry, chunks, shared runtime, localized page, and Shell integration all load successfully.

## Release sequence

Use this sequence for a new or changed MicroVertical:

1. **Plan:** generate the impacted delivery-unit graph from topology and capture compatibility, migration, flag, smoke, and rollback declarations.
2. **Preflight:** validate configuration and record last-known-good artifacts.
3. **Build:** produce and verify immutable target-shaped artifacts.
4. **Migrate:** expand PostgreSQL, refresh grants, verify schemas, then compatibly update SpiceDB and complete any required operator-controlled relationship provisioning before deploying a fail-closed consumer.
5. **Deploy providers:** deploy affected MicroVerticals in dependency order, initially dark.
6. **Expose providers:** verify readiness, module manifest, BFF, remote assets, and public endpoint. Stage public subdomains are declared at service creation in `zerops-import.yaml`, never re-enabled per deploy.
7. **Promote composition:** validate and explicitly promote one immutable candidate revision. A compatible MicroVertical update or installation does not redeploy Shell.
8. **Smoke:** open a new browser document pinned to that revision and execute the authenticated distributed smoke suite.
9. **Canary:** activate the selected module—and its explicit implementation once supported—plus affected Storefront Clients for one approved tenant/cohort.
10. **Observe:** hold expansion until the canary window and required signals are healthy.
11. **Expand:** activate additional tenants gradually.
12. **Close:** record deployed digests, smoke evidence, and the new last-known-good set.

Do not report release success before all required smoke checks pass.

### Deploy target per environment

Stage is the only deployed environment. `.github/workflows/zerops-stage.yml` deploys it from `demo/sales-crm` into the GitHub environment `stage-edge` (see [Stage on Zerops](#stage-on-zerops)). `main` deploys nothing: `ultramodern-workspace-gates.yml` only runs the gates. There is no production deploy path; a production project needs its own deploy workflow, its own `migrator` identity secrets, gateway key pair, auth origin and SpiceDB TLS pairs, and its own enforced authorization evidence and context (see [Fail-closed authorization promotion](#fail-closed-authorization-promotion)) before anything deploys to it.

`zerops.yaml` describes stage: SpiceDB, the storefront and the one application container (`app`), which runs the owner migrations, every owner and the Outbox Worker host. `zerops-import.yaml` lists the services those setups deploy. Every service runs a single container.

Outbox Workers run in the app container's one Outbox Worker host process, which runs only the workers of the units the deployment serves (`ONTOS_OUTBOX_HOST_SERVED_UNITS`). `scripts/zerops/build-app.sh` bundles it under the release identity each hosted owner's build names, and the workspace gates prove that bundle against a freshly migrated database before any deploy (`scripts/prove-outbox-worker-host-artifact.sh`).

### SpiceDB TLS

Every runtime reaches SpiceDB over TLS gRPC and pins `SPICEDB_CA_CERT`, which `zerops.yaml` takes from the `spicedb` service's `SPICEDB_GRPC_TLS_CERT` secret; there is no plaintext mode. `scripts/run-zerops-spicedb.sh` starts SpiceDB only when its four TLS secrets exist on the `spicedb` service: the gRPC pair (`SPICEDB_GRPC_TLS_CERT`, `SPICEDB_GRPC_TLS_KEY`), a self-signed certificate for `spicedb`, `localhost` and `127.0.0.1`, and the HTTP gateway pair (`SPICEDB_HTTP_TLS_CERT`, `SPICEDB_HTTP_TLS_KEY`). A human operator creates missing pairs as sensitive service secrets; no script provisions them. `generateGrpcMaterial` in `scripts/ops/spicedb-tls.mts` produces a gRPC pair of the required shape (named-curve P-256, never a CA), which `pnpm spicedb:tls:local` also uses for the local development pair.

### Adding a vertical

The app host serves the Shell plus every module of `topology/application-release-intent.json`, and the STABLE release (`zerops-stage.yml`, from the gates' `stage-units` builds) ships exactly those units, so adding the vertical's module to the release intent is what puts it on stage. In the same pull request:

1. Add the vertical's module to `topology/application-release-intent.json`.
2. Add its unit to one shard of the `node-artifact-build` job in `ultramodern-workspace-gates.yml`; `Repository Tooling Tests` fails until it does.
3. Add its owner secrets, if it has any, to its `appId` entry in `DEMO_IMMUTABLE_RELEASE_SECRETS` before the deploy (see [Order-flow owner credentials](#order-flow-owner-credentials)).

A vertical needs no new GitHub variables, no Zerops service and no Cloudflare configuration.

Payment is not in the release intent, so stage builds and serves no Payment owner; the migrator still applies its schema. Main's release intent leaves it out too, and its cross-owner evidence ports and `payment.source-ingress` workload have no stage provider yet. No other owner calls Payment, so only Payment's own features are unavailable.

Promotion is left out of the release intent on the same terms: main's release intent omits it, and the migrator applies its `promotion` schema. Pricing treats an uninstalled Promotion module through its existing not-installed fence, so promotion contributions are unavailable and nothing else changes.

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

The push that lands the commit deploys nothing. `queue-proof` looks for a successful `merge_group`
run of the workflow on that commit; when one exists every gate job is skipped and `Workspace gates`
passes on that proof. A commit without one (a dispatch on a commit pushed before the queue) runs the
gates.

`demo/sales-crm` has no merge queue. A push to it skips its gates on the same `queue-proof` job when a
successful `candidate/*` dispatch of the workflow ran on that exact commit with `base-ref` `demo/sales-crm`
and compared with the commit the push starts from, and that commit's own push run is green. The
candidate's plan records what it compared with in its `ci-comparison` artifact;
`scripts/ci/commit-proof.sh` reads it, and its log and step summary name the proving run.

Stage deploys from `demo/sales-crm` (`zerops-stage.yml`), never from `main`.

## Demo branch divergence from main

When `main` merges into `demo/sales-crm`, main's design wins except for these recorded exceptions:

1. Owner-action approvals and agent proposals, including the AI staleness comparators.
2. The optional `mcp` key in module manifests.
3. Staged prepare/load/finish reads (helpers with the `Staged` suffix).
4. Owner-declared Search presentation.
5. Build-time public components.
6. The module-declared external identity provider (Customer Context portal auth).
7. Demo capability issuers.
8. Manifest-declared registered-workload calls.
9. Declared in-transaction evidence calls. The demo's transaction I/O guard refuses remote I/O inside every governed read and Action transaction, but main's source-evidence design makes its owner proof reads (current Privacy, Party, Customer Profile and source facts) from inside the owner write or read transaction. Its request can only be derived there, from sealed invocation facts (the current invocation and its idempotency key, the admitted workload) and from correlation and replay lookups. Those proof calls are declared at their call sites with `declaredEvidenceCallInsideTransaction`, from one registry per owner (`src/declared-evidence-calls.ts`). Inside a declared call the remote refusals are lifted and a second pool connection is still refused. `scripts/tests/declared-evidence-calls-ratchet.test.mts` pins the 26 declarations by value and every file that uses one (and how often), so the number can only go down:
   - Assortment (4): `assortment.symmy-rule-fixture-owner-currentness` (its owner authorization overlay for the enrolled Symmy rule fixture import reads current Catalog, Customer Context, Market Catalog and Storefront Registry facts); `assortment.proposed-product-currentness` and `assortment.proposed-binding-scope-currentness` (the overlay of a proposed VISIBILITY PRODUCT Rule or SHARED B2C Binding reads the current Catalog Product, Market Catalog and Storefront Registry application); `assortment.proposed-counterparty-currentness` (the overlay of a proposed Closed Boundary reads Party Registry's current Counterparty of the selected company, the 26th declaration, added when main published that contract).
   - Party Registry (3): `party.client-source-privacy`, `party.client-source-organization-privacy`, `party.legacy-ico-privacy`.
   - Privacy (9): `privacy.organization-ico-owner-facts`, `privacy.organization-profile-ico-owner-facts`, `privacy.organization-business-owner-context`, `privacy.organization-business-owner-facts`, `privacy.organization-source-owner-facts`, `privacy.organization-profile-owner-facts`, `privacy.organization-party-record-facts`, `privacy.customer-intake-owner-context`, `privacy.source-person-party-owner`.
   - Symmy (2): `symmy.customer-intake-privacy`, `symmy.retention-privacy-current` (both retention checks, before and after the source fence cancellation wait).
   - Customer Context (8): `commerce.organization-business-eligibility`, `commerce.source-processing-eligibility`, `commerce.source-counterparty-admission`, `commerce.source-person-admission`, `commerce.organization-profile-ico-eligibility`, `commerce.counterparty-organization-ico-facts`, `commerce.counterparty-migration-correlation`, `commerce.legacy-ico-inventory`.

   Known follow-ups:
   - Three Privacy declarations wrap an injected owner-provider seam that no production layer provides (`OrganizationBusinessFactsOwner`, `OrganizationIcoFactsOwner`, `OrganizationProfileIcoFactsOwner` in `organization-business-applicability.service.ts`, `organization-ico-applicability.service.ts` and `organization-profile-ico-applicability.service.ts`). They exist so main's integration tests, whose injected providers fetch, pass under the guard; they go once those test fakes stop doing remote I/O inside the read.
   - A fiber forked as a daemon, or a finalizer registered on an outer scope, from inside a declared call would inherit the lifted state. No wrapped code does this today; the follow-up is a guard test for it and clearing the lifted state by identity when the declared effect exits, a guard change that needs its digest re-pinned and a re-review.

   What removes each: staging that proof in the operation's prepare step (or a read's finish step) and revalidating it against transaction-local owner state, once Core exposes the sealed invocation facts to preparation. Privacy's read-only proofs can move first: their requests need no sealed facts (branch `fix/merge4-a2-restaging-20261114` holds a first attempt).

10. Lint suppression counts. Main still fails the Quality Audit workflow on an increase; the demo reports changes, totals, and GitHub Actions warnings without enforcing a count limit. Removed when main adopts report-only monitoring.
11. The demo shops' storefront routes. The AKROS and N1 shops call 26 Storefront API operations main does not have (catalog reads, Merchandise records, media and orders, inquiries, live changes and the portal account), declared in main's one-endpoint route table beside main's own, with the `portal` actor the edge admits like a guest ([inventory](COMMERCE_STOREFRONT_ADR0041_AUDIT.md#demo-trunk-operations)). The edge takes its owner delegations with its own module credential, never `ONTOS_GATEWAY_MODULE_API_KEY`.

Zerops-only deployment and its own gates: the demo keeps none of main's deploy jobs or Cloudflare/edge workflows and deploys through `zerops-stage.yml`. Its `ultramodern-workspace-gates.yml` is its own design, not main's: six build shards with a per-unit output cache whose kept units carry their proven identity, a seed database the integration rows restore, a separate seed proof, browser job and Node proof (the ten gate ids in `scripts/check-ci-gates.sh`), scheduler `needs:` instead of in-runner build waits, and changed-owner narrowing on demo pushes. Merges from main port its CI ideas into that shape instead of taking main's workflow. The deploy chain behind `MAIN_DEPLOY_ENABLED` in `ultramodern-workspace-gates.yml` and the workflows `active-application-composition-refresh.yml`, `initial-composition-cutover.yml` and `stage-edge-cost-guard.yml` are absent on purpose.

The owner generator no longer scaffolds a Cloudflare build script.

Upstream risk when the demo merges back into `main`: Tax keeps the demo's migrations `20261023223119_gateway-assertion-redemptions` and `20261030121613_gateway-assertion-redemption-main-shape` instead of main's `20261109213238_tax_gateway_assertion_redemptions`. A database that already ran main's migration would replay the demo's two by name. Reconcile the Tax migration history before that merge lands.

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

For the STABLE release, re-run the job with `gh run rerun <run id>`, or run `ops/zerops-stable/release.sh` again for the same commit. A rerun replans and selects every service, but delivery skips when stage already runs a newer commit. Do not create empty commits to retrigger a pipeline.

## Historical release evidence

Git history and regression tests own the detailed rollout-failure record. When a failure class recurs or deployment behavior changes, add a permanent automated contract test instead of extending a prose commit list.

## Fail-closed authorization promotion

Authorization changes deploy schema and data expansion first: the Contacts assertion-redemption migration and SpiceDB policy precede every provider and the Shell. Run the source-owned inventory check (`pnpm authorization:inventory:check`) and the catalog report (`pnpm authorization:catalog:report`) over one source revision. The catalog report is review evidence, not runtime policy: it lists every declaration, field group and review finding the installed modules carry, and a missing or invalid declaration fails the check. The canonical catalog artifact under `topology/` is the promotion record; keep it regenerated from the installed modules before any promotion.

`report_only` is valid only before its declared expiry and never in production. `enforced` has no expiry; `expiresAt` bounds only a report-only window. In production, `enforced` requires matching zero-impact, readiness, and negative-smoke evidence from the exact build. Development and stage may enforce without that evidence only while the compatibility baseline is empty, because enforcing then withdraws no allowance. Any present evidence must still match, and a non-empty baseline needs the full set. Stage enforces since 2026-10-01. Abort on an expired window, mixed build evidence, unresolved impact, missing policy/module/worker/issuer/replay data, or a failed negative smoke.

Production remains blocked while no approved source-controlled production context exists; the development/stage provisioner must continue rejecting production and arbitrary tenant or Action arguments. Issue #173 owns technical implementation and readiness; issue #369 owns the separate production-promotion approval gate. Issue #169 is broader review context, not approval. Their current records—not this playbook—determine whether the gates are satisfied. An implementation override never records Petr/Jiří approval or permits production enforcement. The checked-in stage context remains `pending`; code-only override is not approval. Rollback restores the prior application mode only after preserving the exact evidence and must not remove the expanded schema or durable redemption rows while old/new consumers overlap.

## Operator-only legacy completion gate

Before first authority publication, the first active-to-draining fence, a recovered migration, and a replacement pointer publication, the administrative publisher rechecks the configured retired-provider inventory and requires the published owner legacy-completion verifier. Missing verifier, incomplete observation, unknown owner database, unresolved legacy work, or failed evidence retention refuses publication. Closing new durable admission does not itself establish legacy absence.

The operator sets `ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY` to an absolute private directory. Whoever runs the publisher (an operator or separately provisioned automation; no workflow on `main` does since #1496) creates that mode-0700 directory and keeps its sanitized evidence, including failed attempts, outside the logs. The publisher retains each sanitized native identity/result observation as an exclusive mode-0600 JSON artifact there. A retained observation cannot authorize a later attempt: its live callback, exact database/system/runtime identity, native transaction and revision must match the current transition. Provider credentials and database URLs remain the existing distinct operator/runtime configuration; evidence contains no handoff payload or credentials.

Privacy observes all tenants through its deployment-only administrative verifier, with native full-visibility and READ COMMITTED checks. It holds its own dispatch/outcome table locks while Core verifies its immutable message evidence and commits the fence in a separate transaction. No raw executor crosses the published interface. Unmarked legacy obligations remain unresolved; the gateway never invents an original release, adopts work, marks delivery done, or treats a fresh environment as evidence about another environment. Current marked completion requires the exact owner handoff and immutable successful outcome.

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
running release ignores the variable, the new one blocks without it. On this line it is a value (not a
secret) in the `commerce-customer-context` owner entry (see [Order-flow owner credentials](#order-flow-owner-credentials));
add it before the first deploy of this release. Any value other than blank, `DIRECT` or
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
another seal's. On this line it is a sensitive value in the `commerce-customer-context` owner entry (see
[Order-flow owner credentials](#order-flow-owner-credentials)). Only the API uses it; the Outbox Worker host
receives it too, because it receives every owner's entries. A human operator, never an agent,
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
  `[{ "tenantId": "<uuid>", "legalEntityId": "<uuid>", "storefrontId": "<key>", "template": "https://…#{proof}" }]`,
  one entry per company and Storefront; omit `storefrontId` for Counterparty-wide invitations. `{proof}` stands
  exactly once, after the `#`; `{invitationId}` and `{proofReference}` are optional. **No claim page exists yet**
  (D24/D25), so do not set a template before one does.
- Both variables are read by the `commerce-customer-context` API; a value that is unset, unreadable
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
- Approved CS/EN wording: it is still `PENDING-APPROVER` and never activates itself.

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

Dead deliveries remain quarantined across startup and publication. They retain their attempts, reason and completion debt. The host warns without logging payloads. Tracked debt can cross only if the same workers still own settlement; a changed completion subscription requires operator action. No release retries or acknowledges a dead delivery. Check the actual outcome (including payments, invoices, orders and messages) before any explicit decision.

Inspect and resolve deliveries with the administrative database identity the publisher uses (`DATABASE_ADMIN_URL` and `DATABASE_URL`):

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
date -u; docker run --rm docker.io/library/alpine date -u
```

Rerun a real-time failure only after the clocks agree. Under load the same files can also miss their windows: run them one at a time.

A dead `communications.core.request-message-handoff` delivery leaves no evaluation in the message history, because none ran; the history shows it as Core's delivery of the message (`CORE_DELIVERY_DEAD`, step `REDRIVE_CORE_DELIVERY`, `attention: NEEDS_REEVALUATION`) to every caller who may read the history, and the dead-delivery list shows it to the operator. Redrive it once the relay's credential, binding or address is repaired; it sends nothing itself.

This release moves the pre-handoff worker from `message-intent-prepared` to `message-handoff-requested`. Let pending `prepare-message-handoff` deliveries finish before the drain. One left pending or redriven afterwards is still claimed by the worker, but its invocation is the source worker's system principal, so no owner is asked and nothing is sent: `release` such dead deliveries, do not redrive them. The relay queues an evaluation only for an intent that was never evaluated, or whose history under its type's approved recovery rule allows another attempt and has no proven stop. A pre-upgrade intent with a proven stop therefore has no route to a send; no backfill creates one. A holder of the relay's key can ask for such an evaluation at once, without Core's redelivery backoff; the rule's maximum number of submitted attempts still binds, and no second send of an accepted or unknown effect is possible.

Apply the Communications migrations before deploying the worker that uses them: the new worker calls routines the old schema does not have, so every handoff fails until then, and the old worker runs unchanged on the new schema.

## Outbox work that cannot drain, and Core's own work that crosses the boundary

Before a publication closes durable admission it asks what the drain would wait for and refuses to start when some of that work can never finish: a dead delivery; a pending delivery whose consumer module is not background-eligible in its tenant or whose tenant is not active; a delivery whose next attempt falls after the drain budget; and, as a catch-all, work nothing has picked up for longer than a whole drain budget — a due, never-attempted, unclaimed delivery, or a `processing` one whose claim lease expired that long ago. Age is measured from `available_at`, not `created_at`, so a deploy straight after a redrive is not refused for a row that has been claimable for seconds. It also refuses when an Outbox message has waited longer than a whole drain budget without being matched: the matcher keeps running while a release drains, so a freshly written message is in-flight work, but one that old means no matcher is running and the drain could never finish. Restore the running release's Outbox Worker host (it runs the matcher) and the refusal clears by itself. The refusal names every such row with its reason (`no-eligible-consumer: --tenant-id … --message-id … --worker-key … (consumer …, pending, attempts 0, available at …)`). Durable admission is unchanged and the authority stays `active`, so the running release keeps serving reads and writes. (Earlier boot steps — the migrator, workload registration, credential provisioning and the expand-only completion-schema expansion — have already run and stay applied; they are safe under the old release.)

The consumer and tenant terms are the Outbox claim's own predicates, so the drain cannot wait for work the claim would refuse for those reasons. Two of the claim's terms cannot be asked without a running host — whether each worker's intrinsic provider modules are active for the tenant, and whether any live host registers the worker key at all — and those are what the age catch-all covers: nothing has picked the row up for a whole budget, whatever the cause. Work that is genuinely in flight — claimed, or retrying inside the budget with a live consumer — is not reported and still drains.

The pre-flight fails closed: if it cannot read the outstanding Outbox work, the drain is not started (`its pre-flight could not read the outstanding Outbox work`) and the authority stays `active` with admission unchanged. A core-system delivery counts as having a live consumer only where it carries over: nothing in the authority row says whether the retiring release can claim core-system work (releases before the claim-eligibility fix never do), so a pending core-system row whose worker key's descriptor CHANGED between the releases is refused as `no-eligible-consumer` rather than waited for. A key whose descriptor is identical keeps its consumer: its attempted or redriven rows do not carry over, but they are drained like any other in-flight work. On a retiring release that does claim core-system work, the refusal for a changed descriptor is transient: its host finishes the row and the next deploy proceeds.

The pre-flight is a point in time, so the check runs again at the enter-draining fence, under the exclusive authority lock where the matcher cannot move it. The publisher first waits up to 10 seconds for the running matcher to take freshly written messages; a message still unmatched at the fence, or any delivery that arrived since the pre-flight and could never drain, refuses the drain there. Durable admission, already closed by then, is reopened for the same revision, so the authority is exactly as it was before the publication began.

A publication keeps the work that crosses out of the retiring host's hands. That host may still claim Outbox work while its release drains, so the publisher reserves the pending deliveries the next release can take (`FOR KEY SHARE` on its own session, which the claim's `SKIP LOCKED` passes over) until the promote commits or the publication ends: those with completion debt from the moment admission closes, and all of them once the phase is `draining`. The retiring host finishes what it runs and starts nothing the next release would run. Before this, a host working through a queue an import kept filling always held some delivery, and a promote needs an instant with none (STABLE, 25 December 2026: reads were refused for seven minutes, then the publication gave up).

A Symmy job may run for 12 minutes, longer than any drain, so on the canonical demo the publisher takes back the claim of a job the retiring host is running (`interruptDemoImports`). That is safe only because this worker renews its claim (`maxClaimDurationMs`, OUTBOX_WORKERS.md): its next renewal, at most a minute later, finds the claim gone and stops the handler. Nobody can claim the job before the lease it had would have ended, plus 10 seconds, so the next release never runs it beside the old handler, and an owner call the handler left in flight has lost its own two minute lease by then and is recovered, not repeated. The attempt is refunded, so releases never use up a job's attempts. The job starts again up to about three minutes after the release.

Once drained, a promote or a seal re-drains if a live host of the retiring release claimed a row that was written after the last poll. All of those re-drains share one deadline — at most one drain budget, and never past the retiring lease less 75 seconds — and after the last refused attempt the publisher gives up with a message naming the phase the authority is left in.

An `unclaimed-longer-than-budget` refusal means no process is taking that worker key: check which host should serve it. A queue of never-attempted deliveries of a worker both releases ship unchanged is not refused: it crosses to the next release (below). For a core-system key (`core.authorization.*`, `core.identity.*`) that is the app container's Outbox Worker host, which always serves the Shell's core entry; for a tenant module's key it is that owner's worker in the same host. Compare the key against `ONTOS_OUTBOX_HOST_SERVED_UNITS` at build time and the authority's `subscriptions_json`, and check whether the worker's intrinsic provider modules are active in that tenant (an inactive provider holds its work back without ever attempting it). The refusal clears by itself as soon as something claims the row — re-run `composition:drain-preflight` to confirm — and there is no override: the budget cannot be argued with, only the missing consumer fixed.

A `scheduled-beyond-budget` refusal is a delivery waiting for an attempt due after the drain budget that does **not** carry over (below). Each row names the one condition that denied it after `not carried over:`, for example `retiring authority subscriptions do not decode: <path and reason>`, `descriptor differs: <field> <old> vs <new>`, `the next release publishes no delivery terms for this key`, `payload schema hash differs: <a> vs <b>`, `attempt budget differs: <a> vs <b>`, `topic <t> carries no .v<N> version`, `completion debt of revision <r>, not of the retiring revision`, `consumer <c> is not background-eligible for tenant <t>`, or `claimed by <host> of the retiring release`. It must finish on the release that tried it. Once its cause is repaired, make it due now on the running release with the audited `node scripts/outbox-retry-pending-delivery.mts --tenant-id … --message-id … --worker-key … --operator … --reason …` (administrative database identity; it keeps the attempt count) and deploy again. Every refusal ends with `What to do:` and the action for each reason it names.

A `no-eligible-consumer` refusal blocks every deploy until it is resolved, and no command resolves it today. Resolve it by making the consumer claimable again: reactivate or install the consumer module in that tenant (`core.modules.change-tenant-module-state`, or the release module installation), or reactivate the tenant if that is the reason. There is no supported way to discard such a delivery — the dead-delivery commands only accept a `dead` row, and a pending delivery with no consumer never reaches `dead` because nothing ever attempts it. No command discards a delivery whose module is intentionally gone; that needs its own reviewed change.

### Idle work crosses the release boundary

A delivery that has already been tried and waits out its retry backoff (or waits for a deferral or scheduled wake) is idle, not in flight: no host of the retiring release runs it until its `available_at`. Waiting for it would block every release, including the one that fixes its cause, for as long as the backoff lasts (a Symmy job worker waits up to 30 minutes between attempts for about a day), and then block again once it is `dead`. So such a delivery crosses to the next release, whose own Outbox host runs its next attempt at `available_at`, once, with the attempt count it already has. It carries over only when all of this holds (`carriesOverToNextRelease` in `packages/core-runtime/src/outbox/carry-over.ts`, keys from `releaseCarryOverKeys` in `application-composition-authority.ts`):

- the subscription the retiring authority approved under its worker key is identical (consumer, entrypoint, producer, topic) to the one the next release publishes;
- the worker's **delivery terms** are identical: the SHA-256 of its payload schema's canonical JSON Schema and its `maxAttempts`. Every release publishes them with its subscriptions (module contracts carry `runtime.outboxDeliveryContracts`, written by the contract generator from the worker descriptors; the authority stores them as `delivery` beside each subscription). A changed payload schema under the same topic name, or a changed attempt budget (a lower one would mark the row dead at its next claim without running it), keeps blocking;
- the topic ends in `.v<N>`;
- the delivery is `pending` and unclaimed: attempted (due or not), scheduled for a future `available_at`, or never attempted. A claimed or `processing` delivery is in flight and drains as before, and so does a delivery an operator redrove on the retiring release. A queue of first attempts crosses because a release that had to work it off first could not publish while an import kept the queue full (STABLE, 25 December 2026);
- it has a live consumer: its module is background-eligible in its tenant and the tenant is active, the claim's own terms. A row without one is still refused by name (`no-eligible-consumer`), never parked with nobody to run it;
- its message is matched, and carries no completion debt or debt that crosses with it (below).

**Completion debt crosses with its deliveries.** A message an owner wrote with a completion declaration (every Symmy job admission does) enrolls durable work under the revision that admitted it, and that debt settles only under the authority of that same revision. It crosses when it is debt of the retiring revision and the subscription it names (producer, topic, completion consumer) runs exactly the same worker keys in both releases, every one of them carrying its tried work over; the next release then settles it exactly as the retiring one would have. Such durable work does not hold the drain, and the promote moves the message's debt and its durable work to the next revision in the promote's own transaction (`core.carry_over_outbox_completion_debt`, which refuses any other durable work of the retiring revision). Any other debt still blocks and finishes on the release that admitted it. STABLE on 17 December 2026 was refused for exactly this: three Symmy job deliveries crossed by key but their completion debt did not (`scripts/integration/outbox-release-carry-over-stable.test.mts` replays it against the authority STABLE held).

Core's own keys publish no delivery terms, so tried core work never crosses; only Core's untouched work does (below).

**The invariant it rests on** (`releaseCarryOverInvariant`, same file): tried work crosses only under an identical descriptor and identical, proven delivery terms with a live consumer, and every Outbox handler is idempotent under redelivery (OUTBOX_WORKERS.md, "Worker execution is at-least-once"). Running the next attempt on the next release is the same redelivery a lease expiry already causes; the retiring release is not running it because it is unclaimed, and from the promote on its hosts can no longer claim at all (their worker admission names the retired revision). A promote or seal re-checks the predicate under the exclusive authority lock and re-drains if a retiring host claimed the row in the meantime. `scripts/tests/outbox-release-carry-over.test.mts` pins every tenant worker's payload schema fingerprint to its topic (`scripts/tests/outbox-worker-payload-schema-pins.json`), so changing a schema without a new topic version fails CI as well as the runtime comparison.

**Authorities written before delivery terms existed** (every release before this rule, including what STABLE ran on 17 December 2026) store no terms. For them a key carries tried work over only if `PRE_TERMS_DELIVERY_PROOFS` names that exact worker and topic with the terms the next release publishes. Each entry is a checked statement that the worker's payload schema and attempt budget have been byte-identical in every release that shipped its topic; CI recomputes the terms and the source blobs on every run. Today it holds one entry, `integration.symmy.execute-symmy-job` on `integration.symmy.job-admitted.v1` (schema blob `9bea21a8…`, job id schema blob `f47a32e5…`, `maxAttempts: 60`, all identical at 93a8c77fa and today). Every other worker's tried work blocks a pre-terms authority's drain exactly as before; after one release with terms, every key compares stored terms.

**Topics without a version still block while their tried work backs off**: `commerce.order.finalization-work`, `privacy.measure.dispatched`, `privacy.retention.evaluation.requested` and `commerce.customer-context.market-bootstrap-policy.changed` (and any other unversioned topic) have no reviewed point at which their schema may change. Their refusal reads `scheduled-beyond-budget`; let the delivery finish or die on the running release, or after repairing its cause make it due now with `node scripts/outbox-retry-pending-delivery.mts`.

Every path that ends the retiring release asks the same rule against the subscriptions of the release that replaces it: the publication (`publishApplicationCompositionAuthoritySnapshot`, which derives them from the snapshot it publishes) and the schema migration (`runApplicationCompositionMigration`, whose caller passes `releaseOutboxSubscriptions` of its own snapshot).

A `dead` delivery still blocks, at the boot gate and in the pre-flight: only an operator decides between `redrive` and `release`. A `redrive` that fails again goes back to backing off and then carries over to the next release instead of blocking it (where its key qualifies), so a redrive is enough to unblock a deploy whose fix is in that deploy.

### Core's own untouched work

Core's own system work crosses the release boundary instead of blocking the drain, even when it was never attempted. A delivery carries over this way only when all of this holds: its worker key is one of `CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS`, the descriptor the retiring authority approved under that key is identical to the one this release ships, the delivery is `pending` with zero attempts and no claim, its message is matched and carries no completion debt of the retiring revision, and no `core.outbox_delivery_resolutions` row names it (a redriven delivery looks untouched, but an operator chose to run it on _this_ release, so this release drains it). The drain, the pre-flight and `composition:drain-preflight` all ask that one predicate, so what the pre-flight exempts is exactly what the drain carries over.

The descriptor equivalence proves the topic and the entrypoint — not the payload schema and not the handler body. The rest rests on the handler being a whole-tenant reconcile that ignores its message payload and is idempotent, and on one rule: **a core-system payload schema change requires a new topic version.** `scripts/tests/core-system-carry-over.test.mts` pins each core-system worker key to its versioned topic so reusing a topic for a changed shape has to be a reviewed edit. Such work is not old-release work in flight: the handler is a whole-tenant reconcile owned by Core and identical in both releases, so the next release's own Outbox host finishes it under the new authority. A core-system descriptor that changed between releases does not carry over and is drained by the release that approved it.

### First deploy with the fail-closed pre-flight

The first deploy of a release with this pre-flight refuses to start its drain, leaving the running release serving,
on any of: a `dead` delivery; a `pending` delivery with no eligible consumer (consumer module not background-eligible
in its tenant, or tenant not active); a `pending` core-system delivery whose worker key's descriptor changed between the releases (a key with an
identical descriptor stays eligible, even for an attempted or redriven row) — this refusal can be transient, since a
retiring release that claims core-system work finishes the row and the next deploy proceeds; a delivery due after the drain's deadline, including one its owner
deferred (the refusal says `deferred by its owner until …`); a delivery nothing has picked up for longer than a whole
drain budget; and an Outbox message unmatched for longer than a whole drain budget. Before pushing, run the read-only
check below, `pnpm composition:drain-preflight`, against the target environment.

### Checking before a deploy

Run this from a **built** checkout of the release you are about to deploy (it reads that release's Outbox subscriptions from its built artifacts, as `derive-built-application-composition` does, to prove which work carries over), whenever anything looks stuck, before the deploy rather than during it. It writes nothing, takes no advisory lock, and so cannot stall a running publisher or release; its verdict is advisory for that reason, and the publisher re-asks under its own publication lock before it acts. It prints identifiers, worker keys, statuses and times only, never a payload.

```sh
mise exec -- pnpm composition:drain-preflight [--budget-ms <ms>] [--limit <rows>]
```

It needs the same database identities as the dead-delivery command — `DATABASE_ADMIN_URL` and `DATABASE_URL` — and reports the authority's phase, revision and durable admission; non-terminal Outbox work counted by worker key and status; for each outstanding delivery whether the next drain would `DRAIN` it (a live consumer can claim it), `CARRY OVER` it (Core's own untouched work, with `identity=identical`) or `BLOCK` on it (with the reason), where `identity` is how that worker key compares with the retiring authority's `subscriptions_json` (`identical`: its work may carry over; `differs-or-unversioned`: approved, but the descriptor or delivery terms changed or cannot be proven, or the topic has no version; `absent`); and the verdict `a publication of this release would start its drain: yes/no`. It exits non-zero on `no`. A `BLOCK` with `identity=absent` is a delivery for a worker key the running composition no longer approves at all.

## Returning a stuck authority to `active`

A publication that ends early in or after its drain returns the authority itself before it exits: the same revision
goes from `draining` back to `active` with durable admission open, in one transaction under the exclusive authority
lock. That covers an ordinary failure — the drain budget or the old release's freshness lease expires, the
enter-draining fence refuses, a quiescence check after draining fails, a promote or seal exhausts its re-drains — and
also an interruption (the platform's SIGTERM after its readiness timeout, an outer deadline) or a defect. A failure
message ends with `The authority was returned to active with durable admission open (drain abandonment …)`; an
interruption is recorded in the ledger as one. The restore is bounded by the database (`lock_timeout` 5 s,
`statement_timeout` 10 s) and commits whole or not at all. When it fails only because a lock was not available in time
(SQLSTATE `55P03`), it tries the whole transaction again, up to four more times with a doubling backoff from 250 ms.
One attempt can wait on two locks in turn — the exclusive authority advisory lock
(`ontos.application-composition-authority`), then the authority row — each for just under 5 s, so all five attempts
take about 55 s at most; a rolled-back attempt leaves no ledger row, so a restore that succeeds is recorded once, and
one that never succeeds reports that the authority could not be returned. Every drain and re-drain therefore ends at
least 75 seconds before the retiring lease expires (and a drain does not start on a lease with less than that left):
an expired lease is never returned to `active`, so a restore that outlived it would leave the authority `draining`.

A drain also ends early on its own when it meets Outbox work it could never finish. Each poll of the Outbox wait that
finds work outstanding asks what of it can never finish before the drain's deadline: a delivery that died during the
drain, one deferred or backed off past the deadline, or one with no consumer at all stops the wait at once (`The
Application Composition drain was stopped: …`, naming the rows), and the restore above runs then rather than when the
budget expires. The poll asks less than the pre-flight, so a healthy drain is never stopped: it counts every
core-system key the retiring authority approved as consumed (a changed-descriptor row the retiring host claimed and
then retries is still in flight), and it never stops on age alone (a row that has waited long may still be claimed
before the deadline; if it is not, the deadline ends the drain as before). If that extra check cannot be read, the
poll keeps waiting and logs it once per kind of failure. The pre-flight, the fence and every poll measure the deadline
from the same moment, when the drain's budget clock started; stalled work is always aged by one whole standard drain
budget (300 s), never by what is left of a migration's budget.

What it cannot cover is a process that never runs its exit hook: a `SIGKILL`, an out-of-memory kill, a lost
container, or a database the publisher can no longer reach. Then the authority stays `draining` and an operator
returns it with the command below. A container that vanished without closing its connection can leave its database
session holding the publication lock for a while; see
[A publisher that is gone still holds the lock](#a-publisher-that-is-gone-still-holds-the-lock).

The rule, enforced by the database rather than by the caller: a revision returns from `draining` to `active` only
through a row in `core.application_composition_drain_abandonments`, and only while the authority row is exactly that
revision, `draining` and unexpired. Phases only move forward and a seal precedes every publisher-run schema
migration, so `draining` also proves that nothing was sealed and that migration never started; a `sealed` or
`migrated` revision is never returned. `draining` admits only workers — a strict subset of `active` — so the release
that held `active` retakes exactly the reads and writes it had before its drain began. A hand-written `UPDATE` of the
authority row from `draining` to `active` is refused. Owner migrations of the failed release stay applied: they ran
before the publication, are expand-only, and the old release is rehearsed against the migrated database.

The ledger is append-only and written only by the migration administrator. Each row records the revision, who
initiated it (`publisher` or `operator`), the operator name and reason, the session user, the transaction, the time
and the lease it found.

If the publisher could not return the authority (its message then names this command), or it died before it could,
use the operator command with the administrative identity (`DATABASE_ADMIN_URL` and `DATABASE_URL`):

```sh
mise exec -- pnpm composition:abandon-drain --revision <the revision the old release serves> \
  --operator <who> --reason <why>
```

- It proves no publisher is alive: on the session it holds for the whole run it takes the publication lock without
  waiting, and refuses at once (`A publisher is alive`) when another session holds it. A live publisher restores the
  authority itself when it fails. If you are sure the publisher is gone and it still refuses, see
  [A publisher that is gone still holds the lock](#a-publisher-that-is-gone-still-holds-the-lock).
- It refuses unless the authority row is exactly `--revision`, `draining` and unexpired, writes exactly one ledger
  row, and prints the abandonment's id, who recorded it, when, and the lease — never a payload.

### Plain-SQL fallback

Use this only when no publisher is alive and the command is unavailable (an image or checkout that predates it). It is
the same transition, through the same audited ledger insert: the database refuses a direct `UPDATE` of the authority
row, so there is no shorter route. Run the whole block in ONE `psql` session with the administrative identity
(`psql "$DATABASE_ADMIN_URL"`); the publication lock it takes is held by that session and released at the end.

Preconditions, all checked by the block before it writes, and all of which must hold:

- **No publisher is alive**: the session takes the environment-wide publication lock without waiting. `false` means a
  publisher holds it; it restores the authority itself when it fails, so stop and let it finish.
- **The running revision**: the authority row names the revision the OLD release serves — the one the last successful
  deploy published, still running in the old app container — never the revision of the image that just failed.
- **Phase `draining`**: an `active` row needs nothing; a `sealed` or `migrated` row is never returned (its seal precedes
  the schema migration), so stop and read the deploy log instead.
- **A valid lease**: `unexpired` must be `true`. If it is `false`, renew first (below), then run the block again.
- **The stuck delivery is known**: step 2 lists the Outbox work that kept the drain from finishing — usually one
  delivery no consumer can claim. Put its ids in the reason, and resolve it (see
  [Outbox work that cannot drain](#outbox-work-that-cannot-drain-and-cores-own-work-that-crosses-the-boundary)) before
  the next deploy, whose pre-flight would otherwise refuse on the same row.

```sql
\set ON_ERROR_STOP on
-- Never wait on a lock for long: a statement that cannot get one in 5 s fails and the block stops.
set lock_timeout = '5s';
-- 0. Prove no publisher is alive; this session holds the lock until step 4.
select pg_try_advisory_lock(hashtextextended('ontos.application-composition-publication', 0)) as no_publisher \gset
\if :no_publisher
-- 1. The authority: must be the old release's revision, 'draining', unexpired = true.
select revision, phase, durable_work_admission, valid_until, valid_until > clock_timestamp() as unexpired
  from core.application_composition_authority where authority_key = 'active';
-- 2. The work the drain was waiting for; name the stuck delivery in the reason below.
select d.outbox_delivery_id, m.tenant_id, d.outbox_message_id, d.worker_key, d.consumer_module_key, d.status,
       d.attempts_count, d.available_at, d.claim_expires_at
  from core.outbox_deliveries d join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id
  where d.status not in ('done', 'released') order by d.available_at limit 20;
-- 3. The guarded transition: one ledger row only while every precondition still holds, otherwise none.
insert into core.application_composition_drain_abandonments
  (revision, initiated_by, operator_name, reason, lease_valid_until)
select a.revision, 'operator', '<who>', '<why, naming the stuck delivery id>', a.valid_until
  from core.application_composition_authority a
  where a.authority_key = 'active'
    and a.revision = '<the revision the old release serves>'
    and a.phase = 'draining'
    and a.valid_until > clock_timestamp()
returning drain_abandonment_id, revision, recorded_by, recorded_at, lease_valid_until;
-- 4. Confirm phase = 'active' and durable_work_admission = 'open', then release the lock.
select revision, phase, durable_work_admission from core.application_composition_authority where authority_key = 'active';
select pg_advisory_unlock(hashtextextended('ontos.application-composition-publication', 0));
\else
\echo 'A publisher is alive: stop and let it finish.'
\endif
```

Step 3 must return exactly one row. No row means a precondition no longer held when it ran: nothing was written, so
read the authority row again before doing anything else. The insert's triggers re-check the same rules under the
exclusive authority lock, stamp the session user, transaction, time and the real lease (the `lease_valid_until` given
is replaced), and return the revision to `active` with durable admission open in the same statement; any refusal
there aborts the block with nothing written.

Cancelling the block (Ctrl-C), or a statement stopped by its `lock_timeout`, is always safe: each statement is its own
transaction, the insert writes its ledger row and moves the authority together or not at all, and closing the session
releases the publication lock. Read the authority row and run the block again. If you ran it interactively (`\i` or
pasted into `psql`) and it stopped on an error, the session is still open and still holds the publication lock, so
every publisher and this command now see `A publisher is alive`: quit `psql` (`\q`), or release it in that session
with `select pg_advisory_unlock_all();`, before anything else.

If it refuses because the lease has expired, **renew first, then run the command again**:

1. Restart the OLD app container — the one serving the revision in the row — and nothing else. Its host boots, finds
   the row naming its own revision, and takes the renewal path: the lease becomes fresh again and the phase stays
   `draining` (renewal never changes the phase, so the release still refuses reads until step 2). A running old host
   renews by itself, so an expired lease means its host had stopped; the restart is what brings the renewal back.
2. Confirm the row is `draining` for that revision and now unexpired
   (`select revision, phase, valid_until > clock_timestamp() as unexpired from core.application_composition_authority`),
   then run the command again. Reads return.

Do not try to recover an expired lease by deploying again: a replacement publication refuses an expired authority, and
a fresh deploy waits on the same `draining` row. A refusal for another revision or phase means the situation is not
the one this command is for; read the row before doing anything else.

### A publisher that is gone still holds the lock

A container that vanished without closing its connection — a lost host, a network cut — can leave its PostgreSQL
session alive until TCP keepalive notices, holding the publication lock. Then both the command and the plain-SQL
block answer `A publisher is alive` while the release still refuses reads. Nothing ends that session automatically;
an operator does, and only under this precondition: **the container that holds the lock is verifiably gone.**

1. Find the session holding the publication lock, with the administrative identity:

   ```sql
   with k as (select hashtextextended('ontos.application-composition-publication', 0) as key)
   select a.pid, a.usename, a.application_name, a.client_addr, a.backend_start, a.state, a.state_change
     from k, pg_locks l join pg_stat_activity a on a.pid = l.pid
     where l.locktype = 'advisory' and l.granted and l.objsubid = 1
       and l.classid = ((k.key >> 32) & 4294967295)::oid
       and l.objid = (k.key & 4294967295)::oid;
   ```

2. Confirm its container is gone. `client_addr` alone is not proof — a connection pooler, NAT or the VPN can show the
   same address for a live container — so require all of these:
   - no running container of the project has that `client_addr` (check the service's containers in Zerops), and no
     deploy or publication is in progress;
   - the session is `idle` with an old `state_change` (minutes, not seconds), AND no other session from the same
     `client_addr` and `application_name` changed state recently. The holder alone proves little: a live publisher
     holds the lock on a reserved session that stays idle while it works on its other connections, and those
     change state every few seconds as it polls (`select pid, state, state_change from pg_stat_activity where
     client_addr = '<addr>'`);
   - its `application_name` and `backend_start` match the vanished container: it connected when that container's
     publication started, and no running container started then.

   If any of these fails, treat it as a live publisher: stop, and let it finish and restore the authority itself.

3. End that one session: `select pg_terminate_backend(<pid>);`. Its open transaction, if any, rolls back, and the
   lock is released. Terminating a LIVE publisher by mistake is recoverable: it fails that deploy, its own restore
   or the next step here returns the authority, and the database-enforced abandonment rules keep the authority
   consistent whichever runs first.
4. Run `composition:abandon-drain` (or the plain-SQL block) again.

Without server keepalive settings (`tcp_keepalives_idle` and friends at their defaults), PostgreSQL may not notice a
vanished client for about two hours, so a stale session can hold the lock that long if no one ends it.
