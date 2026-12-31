# Zerops sales deployment tooling (legacy `stable` names)

The live role reversal is complete and API-verified: **OntOS - STABLE** is project `t1ljmn3DRDafgi8AuPvhdQ` at `https://ontos-stage.web-revolution.cz`; preserve its current runtime. **OntOS - DEV** is project `TMULOfPyTFWAKabzFcvANQ` at `https://ontos.web-revolution.cz`.
See [Environment roles](ENVIRONMENT-ROLES.md) for the delivery decision and activation checks. This directory, `sales-stable` secrets and release tags retain legacy names; they do not identify the preserved stable project.

## Startup and interrupted work

Keep access proof, schema compatibility and publication on the readiness path. Run optional, idempotent fixture work after readiness, retry failures in the background and stop retries on supersession.
A worker must recover from durable state after a lost lease, even on its last retry. Before repeating an external effect, prove its outcome with the owner or reuse the same provider-guaranteed idempotency key; never infer non-delivery from a timeout.

## Preserved STABLE: upgrade the storefront owner map before the next app release

Use the verified, complete private JSON owner map for `stage-edge` (not DEV's bootstrap file).
The purchasing key seals Customer Context references used by `GET /storefront/v1/markets`;
the independent cursor key protects Product list pagination, not the markets request.
After the presentation, with no release in flight, check the app for direct settings of either key.
Preserve any such value under its owner in the private source before extending it. The preflight rejects
conflicting or ambiguous direct settings. Prepare and retain one upgraded copy:

```sh
node ops/zerops-stable/stage-storefront-keys.mjs extend /private/current.json /private/extended.json
# Only after checking the source against the installed STABLE app and approving the release:
gh secret set DEMO_IMMUTABLE_RELEASE_SECRETS -R TechsioCZ/ontos --env stage-edge < /private/extended.json
```

Keep both files outside the checkout with mode 0600. The offline command adds only missing keys,
never overwrites a file and rejects malformed or shared keys. Retry from the extended copy, not the old one.
Do not edit Zerops separately: the existing app delivery syncs the whole GitHub value, then restarts the host.
The dispatch checks both keys before VPN/login changes and refuses a migration that would replace an installed
setting. Later releases must retain every setting and both storefront key values. After app delivery it checks
B2C markets as each storefront, including an active, priced AKROS market. This server-to-server proof
uses no browser Origin and does not check or change CORS grants.
A green website or legacy catalog relay alone is not proof. No accounts, bindings or orders are created by this check.

## Preserved STABLE: the Commerce portal converges on every release

Before the app push the same script prepares the portal's settings (`STAGE_PORTAL_PHASE=prepare`), which needs a sign-in
to the running app. When no app answers for a whole minute (502, 503, 504 or no answer), there is nothing to prepare
against and the push is what ends the outage: the step prints a warning, changes nothing, and the app keeps the portal
settings it already holds. The activation after the push proves them against the new app as always. If the portal still
needed a change, that activation fails the delivery although the app serves; deliver once more and it is prepared.

A customer's enrollment that ends FAILED right after a successful sign-in can mean Core refused the portal's binding
read (HTTP 403) because the tenant's portal key belongs to a legacy portal principal of an earlier release (or to no
live key at all). `zerops-stage.yml` therefore runs `stage-commerce-portal.mjs` after every delivery, the same reconcile DEV's
install runs (`gha-bootstrap.mjs commerce-portal`): per storefront tenant a `commerce-identity-provider` principal,
its key, the workload registration and the deployment secrets; the app restarts only on a change, and the old key is
revoked last. The old portal is found by what it is, the principal whose key `COMMERCE_TENANT_CREDENTIALS` holds,
whatever it is named; a stored key that no principal lists is dead and is replaced without a revocation. The new key
is named `portal-replaces-<first characters of the old key>`, so a run cut off before the revocation still finds the
old key. Rerunning changes nothing.

The release's owner-map sync (`stage-owner-secrets.mjs`) writes `DEMO_IMMUTABLE_RELEASE_SECRETS` to the app except the
settings that reconcile writes (`COMMERCE_TENANT_CREDENTIALS`, the portal verification grants and the Shell's external
identity deployment): the app's own values stay. Do not edit them in the GitHub map.

The `stage-edge` environment needs the secret `STABLE_BOOTSTRAP_JSON`: the bundle DEV reads (kind
`ontos.stable.bootstrap`, `projectId` STABLE's), holding only the `spec` and `accounts` of STABLE's tenants with their
owners' sign-ins. Without it the release fails at "Reconcile the Commerce portal", after the delivery. The bundle
may list a tenant whose owner signs in with a demo fixture login (the preserved demo tenant's `obchod@demo.ontos`):
the reconcile only signs in to existing accounts, while the first install (`before-app`, `after-app`) still refuses
such a login, because it would create an account with a published password.

## Preserved STABLE: Finance ledger cutover

[STABLE delivery 52837186829](https://github.com/TechsioCZ/ontos/actions/runs/52837186829) verified
`2fa5a2143953` on 30 December 2026. That release includes `20261226010521_billing-rows` and runs the
Finance migrator before readiness. The pre-cutover invoice retry check no longer applies.

**Recover forward only.** The migration verifies every reconstructed
ledger before commit and leaves `finance_states` as a read-only copy. The old release can no longer write invoices;
its reads are frozen until publication. If publication stalls, repair the refusal and finish the new release. Never
restore write grants on the copy or run the historical VAT rollback rehearsal against it.

## Preserved STABLE: dead Outbox deliveries (emergency mode)

Use it when STABLE's boot is held by dead Outbox deliveries (the app log says "Dead Outbox deliveries block this
startup"), typically after an install that left an old release's Search delivery dead. `zerops-stage.yml` mode
`outbox-dead-delivery` runs the serving release's audited tool (`pnpm outbox:dead-delivery`) on the app container
and delivers nothing. `list` is read only. `release` ends one exact delivery without delivery and records you as
operator, with the reason. The mode offers no redrive, no bulk action and no SQL.

Release, not redrive, is right for a delivery whose worker the serving (old) release cannot run: a redriven delivery
goes back to that release and dies again. A released delivery's work is not done, so **request a RECONCILE of Search
for that Tenant afterwards**.

The workflow is disabled between releases, so enable it, dispatch, wait for the run, and disable it again. Do not
disable it while `release.sh` runs, because `release.sh` disables it at its end. The mode uses the delivery's
`zerops-stage` queue. It waits while an install runs and never runs during one. A newer pending run replaces an older
pending one, whatever its mode, so dispatch only when no release is waiting.

```sh
gh workflow enable zerops-stage.yml -R TechsioCZ/ontos
gh workflow run zerops-stage.yml -R TechsioCZ/ontos --ref demo/sales-crm -f mode=outbox-dead-delivery -f action=list
gh workflow run zerops-stage.yml -R TechsioCZ/ontos --ref demo/sales-crm -f mode=outbox-dead-delivery -f action=release \
  -f tenant-id=<uuid> -f message-id=<uuid> -f worker-key=<worker key> -f reason='<one line, at most 500 characters>'
gh workflow disable zerops-stage.yml -R TechsioCZ/ontos   # once the run has completed
```

Take the three ids from the list. The runner checks every input before it connects. `list` takes no other input.
`release` needs all four: lowercase UUIDs, a worker key, and a one-line reason that is never printed. The log is
public. It shows the action, the operator, and per dead delivery its delivery id, Tenant, message, worker key,
attempts and the time it died, then the total. For a release it shows the tool's outcome line, and for a failure the
tool's error code and reason. It never shows the tool's other output. The runs are named `STABLE operator mode
outbox-dead-delivery (delivers nothing)`, and the next release's delivery plan ignores them.

## STABLE and DEV: Search runner hand-over (#1599)

The first install of a release that contains Commerce Search migration `20261220061543_runner_claim_fence` retires
the serving release's Search runner. That runner cannot work on the new Search schema: without the fence each live
runner delivery goes dead about 15 seconds after the migrations, and a dead delivery holds the publication and every
later boot. With the fence its claim (`claim_runner_lease`) answers no row: each runner delivery completes at its next
wake (30 seconds at most), nothing fails or goes dead, and nothing is left for the boot's dead-Outbox gate or the
publication's pre-flight. A turn that was running when the migrations committed fails once and completes on its retry
one second later. The new release claims through `acquire_runner_lease`. From the migrations until the restart below
each seller's index does not follow Catalog: Product search keeps answering from the index it has, leaves out
Products Catalog changed since, may answer unavailable once such a change is older than 5 minutes, and stops for a
slice whose seal ends in that time.

Before the install:

- `outbox-dead-delivery list` (STABLE above, DEV `zerops-dev.yml`) shows no dead delivery. Release an old
  `commerce.search.run-search-projection-work` delivery left dead by an earlier install; the restart below replaces it.
- Hold Catalog imports (Symmy batches, staff Product edits) from the install until the restart has run.

After the release serves, restart every seller that has Search slices with one `RECONCILE` through Search's
governed Action `request-search-projection-work` (any tuple of that seller). Search admits that Action only from the
managed API key of the seller's integration Principal bound to `commerce.search.discovery-projection`, the Principal
that enrolled it. Neither delivery pipeline holds such a key, so the restart is an operator step:

- DEV, OntOS Demo: run `demo-modules` for `commerce.search` (command in "Access modes, Demo dispatch and unsealing on
  DEV"). It rotates the Demo projection key and requests the Demo storefront's enrollment, which starts the runner; its
  turns catch up Catalog at once and its reconciliation pass follows within 15 minutes.
- Any other seller, STABLE included: its integration sends `{"kind":"RECONCILE","languageTag":…,"marketId":…,
  "storefrontAppId":…}` with its own key, as it sent its enrollment, under the idempotency key
  `search-runner-handover-<release tag>-<seller id>`. A rerun with that key replays the recorded request and queues
  nothing new; even a second request never starts a second runner for the seller.

The restart is done when `search-projection-status` (staff read in the seller's company) lists a run that started
after the install on every slice and each slice is `ACTIVE` and `READY` again. Category and Content groups answer
unavailable until that seller's group units serve.

When main's next Commerce Search migration reaches demo, the Search chain has two leaves; join them with a
snapshot-only migration as `app/docs/architecture/MERGING.md` (V27) says, never by editing either folder. The retired
`claim_runner_lease` is dropped by a release installed after one that applied the fence on STABLE and DEV: name that
release in `fenceInstalledEverywhereBy` (`verticals/commerce-search/tests/unit/database-schema-contract.test.ts`) in
the same change as the drop migration, and remove `retiredRunnerLeaseClaim` from `runRoutines`.

## DEV delivery

`zerops-dev.yml` deploys `demo/sales-crm` pushes using the existing `sales-stable` GitHub environment. Automatic delivery was verified by [run 47308251036](https://github.com/TechsioCZ/ontos/actions/runs/47308251036) at `787a33591be99495008710ebad13f93388dc05cb`, before the single-storefront consolidation.
The branch allows updates while retaining deletion/non-fast-forward protection. Preserved STABLE has no push-triggered delivery: `zerops-stage.yml` is dispatch-only and disabled in GitHub; legacy entrypoints are disabled or guarded. `release.sh [--resume] <candidate/branch | SHA on demo/sales-crm>` releases one CI-proven commit: it checks that stage-edge explicitly allows the candidate branch before landing the candidate on `demo/sales-crm` (fast-forwarding an ahead commit, or rebasing a clean, checked-out diverged candidate branch onto the current trunk and retrying), then waits for (or dispatches) the full candidate proof of that exact landed commit. A trunk push during proof leaves the proven commit as an ancestor, so it does not invalidate or block delivery. After an interruption, `bash ops/zerops-stable/release.sh --resume candidate/<branch>` reuses an exact full proof if valid; if landing changed the commit, the new SHA needs its own full proof. It stops with a link to any active delivery, ignoring only jobless queued or pending runs at least 15 minutes old. It enables the stage workflow if needed, dispatches on the candidate branch with `sha` as an identity check, waits, and prints failed jobs and steps. It disables the workflow only if it enabled it and the queue is idle. Keep the candidate branch at that commit until delivery. Use the release driver to promote a reviewed candidate instead of creating a new PR merge commit with the same tree. The automatic demo push reuses a full dispatch only after the exact SHA is green and all seven STABLE build shards are available; absent, failed, or expired proof leaves the normal push checks enabled.
These deployment checks prove release identity and availability, not authenticated account rights or external integration journeys.

## Existing DEV release machinery

The DEV workflow uses immutable `sales-stable/YYYY-MM-DD[-N]` tags from `demo/sales-crm`; existing tags never move. Its push path selects deployment automatically. Its manual interface accepts `ref` and `mode=build|deploy|verify|start|stop|accounts-plan|accounts`; `verify` requires an existing release tag and checks versions/public addresses without installing. Power controls neither build releases nor bootstrap accounts.

The first deployment initializes database roles and SpiceDB over the project VPN on the hosted runner.
It installs the app, routes its public address, creates the configured accounts and storefront identities, and then installs only the configured fronts. DEV has one storefront; the full STABLE topology remains supported separately.
The bootstrap helper activates the configured tenant modules and gives each storefront its registration, a Czech market, the association and the market settings.
Only the tenants listed in the bootstrap bundle's `salesData` get synthetic products.
Updates install the app first, followed by the fronts. App startup runs the native migrations.
`deploy.mjs build` decodes the app setup's whole `ONTOS_STOREFRONT_ROUTE_LIMITS` with the release's own `ChannelRouteLimitsSchema` (`@app/commerce-storefront-api-contracts/deployment`) before it builds anything: a missing, unknown or short route stops the release instead of answering 503 once deployed.
Before every app push the delivery adds the owner keys the repository generates (`secrets.mjs generatedOwnerKeys`, today Commerce Search's Staff preview keyring `COMMERCE_SEARCH_PREVIEW_KEYS`) that the app's `ONTOS_OWNER_SECRETS_JSON` lacks (`gha-bootstrap.mjs owner-keys`). A stored key is never replaced or printed.
Once every DEV workload runs the release, `gha-bootstrap.mjs access-release` publishes its access catalog on the app container (`authorization-catalog-publish.mts --keep-superseded --application-live`; the migrator only checks) and writes the shop operators' ERP editor roles again against the published release. Untouched full-access roles follow the release; every other role's changes wait in Novinky for its tenant owner.
On a running project the delivery then creates Commerce Search's storefront address reader for the OntOS Demo tenant while the app's owner secrets lack `ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS` (`demo-storefront.mjs address-reader`): the service Principal, its address reader workload, the Registry SEARCH grant on `ontos-demo-search` and its key. Once the key is stored the delivery restarts the app, waits for the Shell and verifies DEV again, so Search hits carry storefront links from then on.
There is no weekday restriction, maintenance-approval requirement, or mandatory custom backup rehearsal.

A failed install stops that workflow. Read the failed step before rerunning.
Already completed pushes remain installed. A failed new build does not by itself remove the last serving Zerops version.
A successful HTTP/version check proves availability and release identity, not checkout, email delivery, or ERP synchronization.

## DEV footprint and on-demand operation

The reduced DEV config has exactly `app`, `storefront`, `spicedb` and `db18`. The common AKROS storefront archive is built once; DEV does not build or deploy the separate N1 app. After successful deployment, the known old DEV `shop` and `n1` runtimes are stopped, not deleted. Their disks, tenants, accounts and configuration are preserved.

The retained storefront at `https://ontos-akros.web-revolution.cz` uses its existing source, legal entity and managed principal. `STOREFRONT_THEME_PREVIEW_ENABLED="true"` enables server-rendered `?theme=akros|business|n1` selection and a session-local selector. These are the UI kit's real light token themes on the same storefront composition; N1's separate layout is not reproduced. Theme choice does not select a different tenant, catalog or cart.

All four explicit origin values remain auth/build identity metadata because the Shell requires them. Deployment targets, builds, routes and live probes derive from configured services, not that origin list.

The DEV resource policy is `../zerops-dev/resources.mjs`: STABLE's resource envelope — app 4..8 dedicated cores (4 at start) and 4..8 GiB, shared storefront CPU 1..1 with 0.25..1 GiB, one runtime replica, and db18 1..2 shared cores with 2..4 GiB. It validates ownership before any mutation and reads the resulting settings back. This policy does not change canonical STABLE provisioning YAML.

**Capacity testing ended 2026-12-22.** From 2026-12-12 DEV temporarily held the app at 8 dedicated cores and an 8 GiB
floor (three owner and two Shell processes, later two owner, four storefront search and two Shell processes) and db18
at four dedicated cores and 8..15 GiB. That configuration made DEV cost about twice STABLE. On 2026-12-22 DEV was
downscaled while stopped to STABLE's envelope: app 4..8 dedicated cores (4 at start) and 4..8 GiB; storefront
one shared core; db18 1..2 shared cores and 2..4 GiB without the `oltp-staging` profile. SpiceDB remains one fixed
1-core/1-GiB container. `app/scripts/zerops/http-processes.mts` now runs two owner, one storefront search and one Shell
process. `../zerops-dev/resources.mjs` carries that policy, so a delivery re-applies it and reads it back.

Explicit power operations share the deployment queue (`cancel-in-progress: false`):

```sh
# Stop the application runtimes; keep database and authorization available.
gh workflow run zerops-dev.yml --repo TechsioCZ/ontos --ref demo/sales-crm -f mode=stop
# Optional full DEV service shutdown; data and configuration are retained.
gh workflow run zerops-dev.yml --repo TechsioCZ/ontos --ref demo/sales-crm -f mode=stop -f include_datastores=true
# Wake dependencies first, then the app and retained storefront.
gh workflow run zerops-dev.yml --repo TechsioCZ/ontos --ref demo/sales-crm -f mode=start
```

A push deliberately wakes stopped DEV services before delivery. No arbitrary nightly shutdown is installed. Power operations do not change STABLE, Cloudflare gates, secrets or accounts. Stopping compute is not a zero-cost guarantee: retained storage and applicable project subscriptions remain billable. GitHub may replace pending runs; this concurrency group is not FIFO.

## Configured project and accounts

The existing config targets **OntOS - DEV**, ID `TMULOfPyTFWAKabzFcvANQ`, in BDA Platform, not preserved STABLE.
These are its configured addresses and accounts; check a verified deployment run for installation status.

| Purpose              | Address                               | Account                                                          |
| -------------------- | ------------------------------------- | ---------------------------------------------------------------- |
| Staff Shell          | https://ontos.web-revolution.cz       | `admin@ontos.web-revolution.cz`, `sales@ontos.web-revolution.cz` |
| Akros storefront     | https://ontos-akros.web-revolution.cz | `akros@ontos.web-revolution.cz` in the staff Shell               |
| Retired ŠroubShop DEV deployment | https://ontos-shop.web-revolution.cz | Existing identity/account data retained; no standalone DEV runtime |
| Retired N1 DEV deployment | https://ontos-n1.web-revolution.cz | `n1@ontos.web-revolution.cz` staff identity retained; no standalone DEV runtime |

The customer-owner accounts above are administrative accounts, not seeded storefront shoppers.
Company registration numbers are setup placeholders: `STABLE-SROUBSHOP`, `STABLE-AKROS`, and `STABLE-N1`.
Replace them with the customer's actual details before using them for legal documents.
Account passwords are private, not in this repository or workflow artifacts.
The operator's generated account files are under gitignored `app/.zerops-stable/` with owner-only permissions.

DEV and STABLE have separate login databases; a push never copies or syncs accounts.
DEV's accounts are data: the `STABLE_BOOTSTRAP_JSON` accounts file, unchanged, plus `DEV_EXTRA_ACCOUNTS_JSON` (DEV-only tenants and the modules they run).
Apply them with `mode=accounts-plan` (checked dry run, writes nothing) and then `mode=accounts` (dry run, plan check, native db18 backup, commit, verifying dry run):

```bash
gh workflow run zerops-dev.yml --repo TechsioCZ/ontos --ref demo/sales-crm -f mode=accounts-plan
gh workflow run zerops-dev.yml --repo TechsioCZ/ontos --ref demo/sales-crm -f mode=accounts
```

The run refuses an email used twice, a reused identifier, a replaced password, anybody leaving and Core's own `ontos-platform` slug.

### Access modes, Demo dispatch and unsealing on DEV

- `mode=access-check` and `mode=access-release` (zerops-dev.yml job `access`, in the delivery queue).
  They check or re-run the access catalog publication of the running release without a redeploy.
  They then record, from the catalog file of every sales-stable tag (distinct contents, oldest first), the field paths of releases published before releases carried them (`gha-bootstrap.mjs access-history`), so roles pinned on such a release keep their field-group reads.
  The run fails while a release stays without paths.
- `mode=inspect` now also lists Catalog impact counts, the Content and Commerce Search journal names, discovery slices with their lane state, group units, and Content rows per Storefront binding.
  The binding counts need the Content migration.
- `zerops-dev-demo.yml` can be dispatched with `-f request='<the JSON of ops/zerops-dev/demo-setup.request>'`.
  Empty uses the file.
- `node ops/zerops-dev/demo-storefront.mjs open-sealed --key PRIVATE.pem --input storefront-search-client.sealed.json --output ~/.config/ontos-dev/storefront-search-client.json` unseals the downloaded `storefront-search-client-sealed` artifact locally (mode 600, never overwrites).
- A `demo-modules` request for `commerce.search` with `recipient` (the base64 of an RSA public key PEM, one line) also uploads the `search-projection-key-sealed` artifact for one day.
  `node ops/zerops-dev/demo-storefront.mjs open-sealed --key PRIVATE.pem --input search-projection-key.sealed.json --output ~/.config/ontos-dev/search-projection-key.json` writes the DEV search proof's `--projection-key` file.
  Every `commerce.search` demo-modules run rotates that key, so only the newest artifact opens a working key.

```bash
gh workflow run zerops-dev.yml --repo TechsioCZ/ontos --ref demo/sales-crm -f mode=access-check
gh workflow run zerops-dev.yml --repo TechsioCZ/ontos --ref demo/sales-crm -f mode=access-release
gh workflow run zerops-dev-demo.yml --repo TechsioCZ/ontos --ref demo/sales-crm -f request='{"mode":"demo-modules","modules":"commerce.search","redrive_search":false,"release_project_refresh":"","recipient":"","release_title_rebuild":""}'
```

DEV's own service accounts (no stage people are copied) live in two DEV-only tenants:

- `ontos-platform-admin` (OntOS Platform Admin): `superadmin@`, owner with `full_access`; also the tenant for cross-tenant isolation checks.
- `ontos-demo` (OntOS Demo; modules work.tasks, demo.workforce, demo.tagging, facility.operations, demo.crm, crm.activities, demo.sales-pipeline, demo.merchandise, commerce.inventory, finance.billing, integration.symmy, and for the Order chain party.registry, commerce.customer-context, payment.term-catalog, commerce.pricing, commerce.tax, commerce.catalog, commerce.market-catalog, commerce.cart, commerce.order): `demo-owner@` (owner, `full_access`, administers access), `demo-admin@` (`full_access` without ownership, so access administration answers 403), `demo-sales@` / `demo-warehouse@` / `demo-finance@` (no accounts-file role; the owner gave each the company role Obchod / Sklad / Finance plus the tenant role "Navigace v aplikaci" through the Shell's access administration; demo-sales and demo-finance also hold the tenant role "Vyhledávání Party pro Obchod a Finance" (`party.registry.party.search` and `party.registry.party-search-identity.read`, run, all): a Party belongs to no company, so the company roles alone never let them find one in staff search), and `demo-norole@` (no role: its session is `access_blocked`).

Staff search reads (11 December 2026, #1599): the company role Sklad holds `commerce.inventory.stock-location.read` and `commerce.catalog.brand-current.read`; Obchod holds `commerce.catalog.brand-current.read`, `commerce.customer-context.saved-address.read` with its personal field group `commerce.customer-context.saved-address-detail.personal.read`, `commerce.customer-context.customer-group.read` and `commerce.customer-context.customer-profile.read` (the Saved Address owner rule now runs in Core's page statement; a role revision that still pins the retired `commerce.customer-context.staff-search-visibility.read` keeps working, but drop that cell when the role is next edited); the tenant role "Catalog LIST pro Obchod a Sklad" also holds the tenant reads `commerce.inventory.stock-location.read`, `commerce.catalog.product-unit.read`, `commerce.catalog.attribute-definition.read`, `commerce.catalog.controlled-attribute-value.read` and `commerce.catalog.product-type.read`. Order staff search (12 December 2026, #1599): the company roles Obchod and Finance hold `commerce.order.order.read` (granted by demo-owner through the role editor; demo-sales and demo-finance already hold `party.registry.party-search-identity.read` through the tenant role "Vyhledávání Party pro Obchod a Finance", which an Order's buyer-name match needs). Commerce Order and Commerce Cart run on DEV (12 December 2026): see "OntOS Demo business buyer" below. Symmy jobs in OntOS Demo (Symmy Integration and `pricing.price-group-catalog` active through `DEV_EXTRA_ACCOUNTS_JSON`) come from `app/scripts/search-dev-proof/symmy-jobs.mts`, which connects a Symmy integration as a tenant administrator does (Principal, managed API key, `productsBatch` route), admits a products batch with that key and proves staff search finds the job at once, only for holders of `integration.symmy.import-job.read` (12 December 2026: demo-owner alone; 40/40 PASS). "Plný přístup" gains every new permission through the access catalog publication the delivery runs once DEV serves the release (`gha-bootstrap.mjs access-release`); a permission removed on purpose is declared in `app/topology/access-catalog-retirements.json`, and the publication removes it from every role. Property staff search (12 December 2026, #1599; OntOS Demo activates `property.portfolio`, `property.leasing` and `legal.agreements` through `DEV_EXTRA_ACCOUNTS_JSON`): Property Portfolio indexes every listed Property, Unit and Asset (name, code, address or kind, Property, state) under `property.portfolio.property.read`, `property.portfolio.unit.read` and `property.portfolio.asset.read`, and an archive takes the record out in its commit. Property Leasing indexes every lease and stay under `property.leasing.occupancy.read`, found by its id and booking or registration sheet numbers and, through related entries, by its tenant Party's and its Unit's names. Legal Agreements indexes every Contract and Document under `legal.agreements.contract.read` and `legal.agreements.document.read`, a Contract also by its Counterparty's Party and its Unit; their old search providers and their `search-*`/`request-search-rebuild` permissions are retired. The company role Obchod holds `property.portfolio.property.read`, `property.portfolio.unit.read`, `property.portfolio.asset.read` and `property.leasing.occupancy.read`, and Finance holds `legal.agreements.contract.read` and `legal.agreements.document.read` (granted by demo-owner through the role editor, 12 December 2026). `node app/scripts/search-dev-proof/search-everything.mts property` creates one of each as demo-owner (passing the reference credentials the owners' checks spend, as the Shell does for the browser) and proves who finds them: 86/86 PASS on 12 December 2026. A deploy that changes a module's staff search registrations provisions them itself: the migrator's release step (`pnpm db:release-staff-search`) reconciles every active tenant's staff units with the release's own staff search composition, one `[release-staff-search]` line per tenant, and each owner's first build fills a new unit within 30 seconds.

CRM demo staff search (12 December 2026, #1599): CRM clients and contact persons are found under `demo.crm.client.list` and `demo.crm.contact.list` (a client by name, IČO, DIČ, e-mail, phone, address, note and its Party; a contact by name, role, e-mail, phone and its client's name), with the same record selector as the role's `demo.crm.api-records.read` cell, so a salesperson with `assigned` finds only the clients its active salesperson owns. Activities are found under `crm.activities.activity.list` (summary, kind and Party name) with the selector of the role's `crm.activities.api-records.read` cell. Opportunities are found under `demo.sales-pipeline.opportunity.list` (title, stage, amount, note and customer Party name; archived ones are not) with the selector of the role's `demo.sales-pipeline.api-records.read` cell, including its amount ceiling. Sales Insights Metrics are found under `demo.sales-insights.metric.list` (title, state and description) with the selector of the role's `demo.sales-insights.api-records.read` cell; OntOS Demo activates Sales Insights (`demo.sales-insights`, 12 December 2026, through `ops/zerops-dev/demo-setup.request` and listed in `DEV_EXTRA_ACCOUNTS_JSON`). The company roles Obchod and Finance hold `demo.sales-insights.metric.list` and `demo.sales-insights.api-records.read` (run, all; granted by demo-owner through the role editor), so demo-sales and demo-finance find Metrics. In OntOS Demo the company role Obchod holds `demo.crm.client.list`, `demo.crm.contact.list`, `crm.activities.activity.list` and `demo.sales-pipeline.opportunity.list` (run, all; granted by demo-owner through the role editor, as its records reads); `app/scripts/search-dev-proof/search-everything.mts crm` reproves it, an Activity and a Metric included. Recording an Activity checks its Party through Party Registry with the gateway context the caller sends in `x-ontos-reference-credentials` (the Activities page sends it; a caller that sends none is refused with `activity_reference_unavailable`). The legacy CRM and Opportunity search providers, their workers and their permissions (`demo.crm.search-clients.read`, `demo.crm.search-contacts.read`, `demo.crm.request-search-rebuild.write`, `demo.sales-pipeline.search-opportunities.read`, `demo.sales-pipeline.request-search-rebuild.write`) are removed and retired.

Work, people, tags and facilities in staff search (12 December 2026, #1599): Work Tasks indexes every Task under `work.tasks.task.read` (title, state, a storefront inquiry's subject and sender, description, the Task id as an exact code, and its customer's Party name), with the record selector of the role's `work.tasks.api-records.read` cell, and the company roles Obchod, Sklad and Finance hold it with `all` (granted by demo-owner through the role editor); hidden Tasks are not found. Workforce indexes employees under `demo.workforce.employee.read` (name, role, department, e-mail and phone as exact codes; `assigned` finds only one's own record), which only "Plný přístup" holds. Tagging indexes tags under `demo.tagging.tag.read` (name, labelled record kinds, description, id), which only "Plný přístup" holds. Facility Operations indexes assets, security devices, documents and meters under `facility.operations.{asset,device,document,meter}.read` (names, inventory, serial and supply-point numbers also as exact codes, categories, locations; a meter never by supplier, consumer, contract or readings), which only "Plný přístup" holds; archived assets, decommissioned devices and retired meters are not found. Workforce, Tagging and Facility Operations are active in OntOS Demo through `DEV_EXTRA_ACCOUNTS_JSON`; `node scripts/search-dev-proof/search-everything.mts work` reruns the proof and asks the Shell who holds each read.

Merchandise and Finance in staff search (12 December 2026, #1599): Merchandise indexes every order under `demo.merchandise.order.read` (found by its number, a prefix of the number and the customer's name: the storefront contact or, for a staff order, the customer Party's name under Party Registry's own rules) and every product under `demo.merchandise.product.read` (name, a prefix of its own or a variant's code), written in each command's transaction and built once per company; Finance Billing indexes every invoice under `finance.billing.invoice.read` (number, supplier or customer name, order number, company id) and every uploaded document under `finance.billing.document.read` (file name), written in the saving Action's transaction, and an invoice the won-opportunity worker drafts is written in the worker transaction that drafts it (12 December 2026: the catch-up and its `staff_indexed_revision` column are gone); their old search providers, workers and rebuild Actions are gone. The company roles Obchod and Finance hold all four reads, Sklad the order and product reads (granted by demo-owner through the role editor). OntOS Demo's company got its VAT baseline (payer from 1 January 2024, 21 % and 12 %) through `app/scripts/demo/seed-tax-baseline.mts` on 12 December 2026, so staff orders can be priced there; `node scripts/search-dev-proof/search-everything.mts merchandise` proves it (63/63 PASS on 12 December 2026).

Storefront checkout orders in staff search (12 December 2026, #1599): the AKROS and N1 tenants have proof staff added through `DEV_EXTRA_ACCOUNTS_JSON` `members` (`akros-reader@`/`n1-reader@` with Plný přístup, not owners; `akros-norole@`/`n1-norole@` without a role), and `node app/scripts/search-dev-proof/search-everything.mts storefront-orders` places a guest order through the AKROS storefront's own public checkout and proves that only akros-reader finds it, by its number, the start of its number and the checkout customer's name (N1 has no DEV runtime: the retired `n1` build's reads are refused with 403, so no N1 order can be placed on DEV).

All emails are `@ontos.web-revolution.cz`. The accounts file schema accepts only `full_access`, so business roles are tenant roles created in the Shell, not accounts-file data. Their passwords are in the operator's private `~/.config/ontos-dev/accounts.json`, never in this repository.

### OntOS Demo business buyer (Order chain)

DEV deploys `commerce-cart` and `commerce-order` (`app/topology/application-release-intent.json`, 12 December 2026). They call only Customer Context, Payment Term Catalog, Pricing, Tax, Catalog and the Shell, all deployed; Availability, Promotion, Payment, Communications and Content are not needed and not deployed. Both join the owner processes (`app/scripts/zerops/http-processes.mts`: 2 owner, 4 storefront search, 2 Shell processes) and share their process pool, so pool caps and the release's connection total did not change; after the deploy the app held about 6.1 GiB of RSS of its 8 GiB with no OOM. OntOS Demo activated the chain's modules (plan, then apply, as demo-owner through Core's module activation) with `ops/zerops-dev/demo-setup.request` (`demo-modules`), because the accounts reconcile shares the DEV delivery queue, where every demo push replaces a pending run; `DEV_EXTRA_ACCOUNTS_JSON` lists the same modules, so its next run activates nothing new.

`node app/scripts/demo/seed-dev-order-buyer.mts [--out file.json]` (from `app/`, reads `~/.config/ontos-dev/accounts.json`) creates, as demo-owner through the owners' own Actions and never SQL, what a business buyer needs before the governed Order chain (Cart → purchase proposal → approval → Pricing quotation → Tax candidate → Order) can run. It reads first and writes only what is missing; the idempotency key of every write is its exact request, so a rerun writes nothing and prints the same ids. Seeded in OntOS Demo (tenant `3f3bacd0-8dc8-4228-820a-5b245f15c8c0`), seller the OntOS Demo company `6c182746-49ca-4074-93f5-3bdfa4d6139b`:

| What | Ids and values |
| --- | --- |
| Buyer company | Party "Pekárna Novák s.r.o." `7ea719d0-a5d5-4270-850d-125085d66a44`, Counterparty (CUSTOMER of the seller) `5e7ba623-85c4-4f40-bac3-b0961f7d1d32` |
| Purchasing profile | `eb99af99-4700-449a-bc91-5c533cfd6e54` (ACTIVE); one address "Provozovna Brno", Pekařská 12, 602 00 Brno, CZ, for billing and delivery |
| Buyer | `demo-admin@` (Principal `eef6ebc3-9a02-4ba4-86d5-b4baa8c043ff`): counterparty profile.read, purchase.prepare, purchase.submit, address_book.use, history.read_own |
| Approver and administrator | `demo-owner@` (Principal `5a1a3ab2-2713-4a66-8dd8-161ad3be8e25`): access administrator (bootstrapped with its own short-lived API key, which Customer Context requires), access.read, approval.decide, purchase_limit.manage, approval_hierarchy.manage, settings.payment_terms.manage, address_book.manage, history.read_all |
| Purchase limit | 10 000 CZK (MONETARY_LIMIT on the Counterparty) |
| Approval hierarchy | `9d3b358e-984d-5586-9354-6e6ad369010e`: one level, ONE_APPROVER demo-owner, from 0 CZK, any storefront, self-approval DENY |
| Payment term | `DEMO_NET_14` `d0f23de4-2bb8-4d5c-a2ba-8d3fd91413e3` (14 days from invoice issue, semantic revision `2c64eaaf-3167-4ea7-accd-7ced7bc0a274`), entitled and preferred for the buyer; payment `NONE` |
| Tax | the seller is a VAT payer; `cz.vat.standard` 21 % and `cz.vat.reduced` 12 % (`app/scripts/demo/seed-tax-baseline.mts`) |
| Market | B2B storefront `ontos-demo-b2b`, Market `ONTOS-DEMO-B2B-CZ` `2e3f187e-edd1-5139-807d-a7ecc48ca3a9` (CZ, cs, B2B), CZK supported in Pricing |
| Products (ACTIVE, unit "Kus (pekárna)" `f0d7729d-fff9-5249-9a1a-fd8d500b2cad`) | `PEK-MOUKA-T530-25` product `fc8f43f5-ac16-462c-8222-a53b10bb5f54` variant `28c5af5d-b4b3-5f5c-91a7-c1f19d6ae4e0`, 389 CZK; `PEK-DROZDI-1` `747f6c8e-133b-4bca-8fa4-85a98eeb1e64` / `57ce8fb0-b1a8-5628-b014-eb49943ed087`, 79 CZK; `PEK-CUKR-50` `f7cb7a9b-bdea-435d-9f2b-06ae7e31e8d4` / `68fe0c50-e3ed-5b42-864d-b1a307034301`, 1 290 CZK; `PEK-MASLO-5` `caf54215-48a6-4762-ac92-ac15c4141ba8` / `cf614bc2-6b27-5916-9ff8-91b86c4a69d1`, 1 150 CZK |
| Prices | one CZK pre-tax Price per Variant, B2B scope of that Market and seller, no price group, quantity 1 of the unit: `0f3543e8-0919-5804-afd6-249753c2b952`, `a37846b3-5489-56d7-8852-e95031619c4f`, `263c44fb-50d0-5898-864b-ed00bba58275`, `3e83d14c-a775-534e-a591-7795eadfe2a8` (same order) |

An Order above 10 000 CZK needs demo-owner's approval; `counterparty.approval.request.manage` cannot be granted to anyone (Customer Context marks it neither internally grantable nor customer-delegable). Staff search finds an Order by the buyer's name "Pekárna Novák" for holders of `commerce.order.order.read` (above).

## Configure GitHub Actions

The `sales-stable` GitHub environment holds these secrets:

- `STABLE_CONFIG_JSON`: validated schema-version-1 config for the existing DEV project and service IDs, public origins, and non-secret variables.
- `STABLE_BOOTSTRAP_JSON`: the private bootstrap bundle, including database admin URL, service secrets, accounts, module selections, and opted-in synthetic data.
- `DEV_EXTRA_ACCOUNTS_JSON`: DEV-only tenants and their accounts beyond the bundle's, `{"schemaVersion":1,"kind":"ontos.dev.extra-accounts","tenants":[…],"modules":{"<slug>":["<module key>",…]}}` in the accounts file's tenant shape; `mode=accounts` activates each listed tenant's modules as its owner after the commit.
- `ZEROPS_TOKEN`: deployment access to the project.
- `CLOUDFLARE_API_TOKEN`: access to the configured zone's DNS.
- `STAGE_SMTP_PASSWORD`: legacy-named mail credential input; see the source-backed transport notes below. Its name is not proof of SMTP transport or live delivery.

Set these environment variables:

- `CLOUDFLARE_ACCOUNT_ID`: `384e8a94acf428ce447e7e73122d91d1`.
- `STABLE_CLOUDFLARE_ZONE_ID`: `61e3247600dfeae312bc4dff97237d02`.
- `ZEROPS_SHARED_IPV4`: `93.185.106.128`.

DNS uses unproxied A and AAAA records, like the existing stage delivery.
The release workflow adds Zerops HTTPS routes after the target services deploy.
[Zerops Stable Infrastructure](https://github.com/TechsioCZ/ontos/actions/workflows/zerops-stable-infra.yml) configures the DNS records independently.
The one-time credential-copy token is removed after setup; normal deploys use only the `sales-stable` secrets.

Do not regenerate the internal secret bundle for an update.
Secret synchronization refuses changed existing values unless rotation is explicitly confirmed.
Owner-secret JSON merges by owner and key, preserving the authentication secret.
Issue tenant credentials through the native identity flow; random strings are not credentials.
Configure customer Symmy access only with the customer's authorized key and target company.
For AKROS on STABLE, Symmy selects production ABRA company `AKROS` for both incoming data and outgoing orders.
Before cutover, verify the deployed AKROS suite stops at recap and no older runs are pending. Do not replay old
STABLE test orders into production. A submission can create a real received order, even with a test note.

The existing release configuration disables the demo fixture profile; changing the project's display name does not change that configuration.

## Legacy services and mail: evidence boundaries

Stopped legacy services named `migrator`, `outboxworkerhost` and `cloudflared` are not, by themselves, evidence of a broken current runtime. The [app host source](../../app/scripts/zerops/app-host.mts) runs one-shot migrations at startup and hosts the Outbox Worker as a child process inside `app`. The [historical stage workflow](../../.github/workflows/zerops-stage.yml) describes direct Zerops delivery with Cloudflare providing DNS/WAF/Access rather than a required tunnel. These sources explain why separate legacy services can remain stopped; they do not prove current process health. Do not start or delete them based on names alone.

The [deployment manifest](../../app/zerops.yaml) selects `EMAIL_PROVIDER=cloudflare-api` and maps the legacy `SMTP_PASSWORD` input to `CLOUDFLARE_EMAIL_API_TOKEN`. The [mail transport source](../../app/packages/email-delivery/src/cloudflare-api.ts) uses the Cloudflare Email Service REST API. This is source-backed configuration evidence only: neither stopped `cloudflared`, secret names, nor HTTP/version checks prove live email delivery. That requires an authorized control-inbox journey and receipt evidence; none is asserted here.

## Backups and recovery

Use the target project's native Zerops PostgreSQL backups for `db18`.
A previously reported `BACKUP_PERIOD="51 0 * * *"` is not a fresh live check or proof of a usable backup.
Confirm the project ID, actual backup completion and restore options in Zerops before a risky database change.

Restore only the explicitly authorized target database; never infer the target from legacy `stable` names or touch preserved STABLE during DEV recovery.
A database restore cannot undo email already sent or writes already made to an external ERP.
`data.mjs`, `maintenance.mjs`, and the extended journey verifier remain optional diagnostic tools.
They are not prerequisites for the Actions release and can require additional operator inputs.

## Tool reference

Run local commands from the repository root with the app dependencies installed.
Do not create another package lockfile for ops.
Keep private JSON files outside tracked paths or under gitignored `app/.zerops-stable/`.

| Tool                                                                       | Purpose                                                                                       |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `provision.mjs`                                                            | Render, create, and resolve an independent project. Paid creation requires explicit approval. |
| `bootstrap.mjs`                                                            | Prepare native account inputs and issue managed storefront keys.                              |
| `secrets.mjs`                                                              | Generate and synchronize service secrets without accidental rotation.                         |
| `initialize.mjs`                                                           | Initialize a fresh project's database roles and SpiceDB.                                      |
| `gha-bootstrap.mjs`                                                        | Run the before-app and after-app first-install phases, and DEV account reconciliation.        |
| `release.mjs`                                                              | Pin and inspect immutable annotated release tags.                                             |
| `deploy.mjs build --config CONFIG --tag TAG --output DIR`                  | Build tagged release packages.                                                                |
| `deploy.mjs install --config CONFIG --tag TAG --artifacts DIR [--execute]` | Plan or install tagged packages.                                                              |
| `deploy.mjs verify --config CONFIG --tag TAG`                              | Check running revisions and public HTTP responses.                                            |
| `verify.mjs`                                                               | Run extended customer, email, ERP, and MCP journeys with a private verification manifest.     |
| `data.mjs`, `maintenance.mjs`                                              | Optional manual export, rehearsal, recovery, and access-control operations.                   |

### AKROS B2B on the existing AKROS storefront

DEV publishes `https://ontos-akros-b2b.web-revolution.cz` on `storefront:3070` after a storefront install. The DEV access workflow runs when `ops/zerops-dev/storefront-access.request` changes; keep `akros-b2b` alone on line one and change its comment to rerun just this seed. Provision before installing the storefront so its container loads both new secrets. If provisioning finishes later, restart the existing storefront. Use the retail host for account activation only; accept the invitation on B2B. Every B2B request checks the signed-in customer's current counterparty grants (`GET /storefront/v1/me`); scope grants to `akros-b2b` or the whole counterparty. No self-registration, public feeds or sitemap.

STABLE cutover (authorized operator only; no new Zerops service):

1. In the STABLE deployment config set `variables.app.AKROS_B2B_ORIGIN` to `https://b2b.akros.cz` (or the selected STABLE HTTPS origin). Materialization adds the origin **only** to Commerce Portal trust and sets `AKROS_B2B_HOSTS` on `storefront`. The storefront supports a comma-separated list of hostnames; register and trust every origin separately if using aliases.
2. From the operator runner on that project's VPN, with its own `STABLE_BOOTSTRAP_JSON` and `ZEROPS_TOKEN` supplied by the secret store, run `node ops/zerops-dev/storefront-access.mjs --config "$STABLE_CONFIG" --only akros-b2b --b2b-origin https://b2b.akros.cz`. Verify the reported AKROS seller, `AKROS-B2B-CZ` and origin checks. This reuses the seller, creates the dedicated application and client (`AKROS_B2B_CLIENT_ID` and `AKROS_B2B_CLIENT_SECRET` on **storefront**, not shop), associates the Czech market and initializes its CZK offer from the published catalogue. Reruns retain existing offer settings. Review that offer before opening access. If group prices are imported, set `variables.storefront.AKROS_B2B_ERP_OFFERS` like `ONTOS_STOREFRONT_ERP_OFFERS`, using `channelId: B2B`, the returned market ID, and the actual seller and pricing unit. Never reuse the retail market ID.
3. Deploy the app and storefront with that config. Include the new host in maintenance protection before publishing DNS. Create an HTTPS public routing for `b2b.akros.cz`, path `/`, to the **existing** `storefront` service port `3070`. Point DNS A/AAAA at the project's Zerops shared IPv4 and project IPv6, wait for TLS, and verify `/cs` redirects to `/cs/prihlaseni`, anonymous `/api/ontos/search` returns 401, and a company grant opens the CZK catalog. Verify the retail hostname remains public. Remove routing **before** rolling back a host-aware build.

#### AKROS staff, company access and invitation prerequisites (per deployment)

1. Keep the seller's staff role separate from customer grants. Use the reviewed E-shop AKROS role in `app/scripts/demo/permissions.mts` and `akros-staff-scope.mts`: include Party customer, identity and contact reads (including `contact-point-value.read`), company/contact maintenance, and `commerce.customer-context.` capabilities `counterparty-purchasing-profile.create`, `counterparty-commerce-access.list`, `counterparty-access-invitation.create`, `counterparty-commerce-access.revoke`. Do not grant staff the bootstrap, API key management or Shell access administration. Check role changes as the tenant owner; an ordinary full-access user cannot edit roles.
2. In **Prodej → Zákazníci**, search by the complete eight-digit IČO. Confirm the organization, address and contact before choosing the counterparty. Resolve collisions manually. For ABRA use the actual Symmy `customers/batch` organization, not a second manually created customer. Symmy persists its source-qualified `customerId` on the Party and purchasing profile; neither IČO nor price group is the ERP key or evidence of B2B access. Import the matching price groups, assignments, discounts and prices separately for this B2B market and pricing unit. No group price can be proved by a no-group offer.
   - A Symmy customer group is **not** a price group. Enable `priceLists` before `priceListsBatchUpsert` and `priceListPricesBatch` for the same Symmy integration and source. On managed price writes set `priceSource.mapping.mappingContractVersion` to `v1` (not `1`) and match the Pricing source authorization. `POST /api/symmy/v1/price-lists/batch-upsert` needs a future start. Check the job for `completed_all`, wait for the start, then use the returned `GET /api/symmy/v1/price-lists` reference in `POST /api/symmy/v1/price-lists/prices/batch`. Authorize the B2B market, CZK, product/variant, unit and group in Pricing first.
   - Symmy's price list endpoint does not assign buyers. For a reviewed company use Commerce `assign-counterparty-price-group` with the current profile revision and `counterparty.settings.price_group.manage`, not a customer group membership. Verify `customer-price-group-resolution` answers `ASSIGNED` for the same group. A staff `catalog-page-prices` read with that group proves the imported amount, **not** a customer quote. Check that Merchandise offers the linked variant on the B2B market and that the signed-in cart quotes it at the group price.
3. A trusted operator provisions **one reviewed counterparty** using `node ops/zerops-dev/akros-b2b-company.mjs` (plan), then the same command with `--apply`. Pipe the JSON input from that environment's private credential store on stdin, never via command arguments or logs: `origin` (Shell HTTPS origin), `tenantId`, `legalEntityId`, `ico` (string), `counterpartyId`, `operator` and `staff`. Each account object supplies `tenantSlug` (`akros`), `principalId`, `email` and `password`; `staff` is `eshop@akros.demo`. Both sessions must already select the seller. Use the same approved operator on reruns. The operator needs the profile create, list, bootstrap, grant and self-key operations. The script uses a temporary self key for the trusted bootstrap only, revokes it, grants read to that administrator, then grants read and manage to shop staff. A conflict or revoked staff grant requires review; never replace the existing administrator. Verify **Načíst přístupy** as shop staff. No staff browser receives an operator key.
4. **Do not enable delivery until the human operator has completed the [invitation deployment requirements](../../app/docs/architecture/DEPLOYMENT.md#counterparty-invitation-proof-seal-key)**, including OD-6, registered relay and worker identities, Privacy policy, approved active Czech Communications template and sender. The operator supplies the independent `COMMERCE_INVITATION_PROOF_SEAL_KEY` and `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS` to `commerce-customer-context`. Configure `ONTOS_COMMERCE_INVITATION_COMPANY_NAMES` for this tenant/seller with the approved display name, and `ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES` for the same pair, without `storefrontId` for the counterparty-wide grant. The exact template is `https://b2b.akros.cz/cs/pozvanka/{invitationId}#proof={proof}&reference={proofReference}` (replace the origin for DEV). Never place the proof in the query. Restart the affected owners/workers and verify a real receipt; a created invitation alone is not delivery.
5. Open the mail link on B2B. An account without a password follows the link to the seller's retail registration in a new tab, verifies that same e-mail, then returns to the original B2B tab to sign in and claim. The retail site never receives the proof. Confirm a real group price on a quoted line, revoke all buyer grants as shop staff, then recheck the same B2B session and retail site. Anonymous visitors may still read the Czech information and legal pages; products, search, cart, checkout and account stay gated.
