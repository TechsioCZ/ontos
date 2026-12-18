# #1283 MicroVertical dependency map

This is **pinned source evidence** for #1094/#1283 at `ed7ecb1fcf395ccfbffab7c2bff3edf0c0c15a2f`, collected on 29 October 2026. It is not a new registry, live environment inventory, product authority or production acceptance report. Current rules remain in the routed architecture/context documents; current scope remains in the owning issues.

The [machine-readable map](dependency-map.json) records every one of the 22 normalized cross-business static import directions (210 occurrences), all exact source path/line references and public specifiers, fourteen explicit package/module/deployment identities, thirteen reviewed release-intent members, and the source headers of all 34 workers. Build/import reachability is separate from synchronous public calls, Outbox subscriptions and Core infrastructure.

## Identity and state

Module identity is read from each package's `modernjs.ontosModule.moduleId`; deployment identity is read from `modernjs.appId`. Do not derive either from the package path. The current representation has one implicit standard implementation; this map does not add a serialized implementationId. A private build change does not create another owner, Resource identity or grant.

The pinned release intent excludes Availability. That is a reviewed publication input, **not observed active Composition membership**. Source existence, private registration/default assembly, deployed artifact, active Composition membership, Tenant Module State, operation availability and Current Permission remain separate columns. Unobserved live columns are NOT_VERIFIED in the JSON; no generic active state stands in for them.

Exact public export/schema source is recorded per edge. Existing v1 operation identifiers retain their meaning; deployment manifest schema-format equality alone does not prove semantic compatibility. #1287 must prove actual required/provided semantics without inventing a generic version platform.

Composition Revision identifies the immutable assembly. Its Observation Snapshot carries observedAt/validUntil. Neither is a business Effective Period or an Accepted Order Snapshot. Refreshing deployment observation does not revive an ended assignment or revoked Permission.

## Required-operation classification

The JSON's separate `synchronousOperations` inventory records **30 consumer-specific public operations** with exact public operation/client identities, branch and absence semantics, typed consumer failures, target/scope/provenance, actual adapter/factory/mount anchors and provider permission declarations where resolved. `synchronousOperationVariants` adds seven distinct evidence-replay/final-fence paths. These rows deliberately distinguish mounted browser defaults, configured API-key issuers, unavailable context/issuer defaults, source-only adapters and unmounted native Actions. Missing exact provider target details have an individually named source check; they are not treated as known permissions.

Important source limits: Pricing's separate same-Principal purchase-context issuer has an unavailable default; its CCC final-fence methods stop at an always-failing singleton verification gate before the inner group replay. Pricing's native read explicitly supplies only the CCC group credential layer, while its Action runtime supplies four owner credential layers. CCC Quantity has a mounted configuration layer but no production adapter caller and an unavailable authoritative Cart-context factory. These are actual source assembly distinctions, not generic provider outages or successful runtime integrations.

The JSON contains all source occurrences. This table gives the decision-relevant meaning of the synchronous owner boundaries and schema-only relationships; each actual branch retains its owning contract and declared error.

| Consumer → provider                  | Required evidence / legitimate independence                                                                                                                     | Implementation owner                   |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Catalog → Party                      | PARTY Manufacturer requires exact authoritative Party detail; LEGAL_ENTITY instead uses the governed Core Legal Entity read                                     | #1284/#1287                            |
| CCC → Party                          | Guest/retail identity and PARTY_BACKED postal facts require Party; COMMERCE_ONLY address is independent                                                         | #1284/#1287                            |
| CCC → Market                         | Market Bootstrap needs eligible-tuple/Market resolution evidence; outage cannot pick an arbitrary Market                                                        | #1284/#1287                            |
| CCC → PriceGroup                     | Complete Current assignment set: zero may yield NONE; one requires Current catalog validation; multiple is inconsistent; outage/incomplete evidence is not NONE | #1287                                  |
| CCC → Pricing                        | Supported currency/decision facts retain owner currentness/completeness                                                                                         | #1287/#1288                            |
| CCC → PaymentTerm                    | Applicable entitlement/resolution branches retain Current catalog authority                                                                                     | #1287; retirement #1140/#1143 separate |
| CCC → Catalog                        | Public Quantity contract/adapter and Selection/revision schemas; dormant default wiring is a cleanup candidate, not permission to delete the contract           | #1288                                  |
| Market → Storefront                  | Association administration requires Current exact Storefront scope; unrelated Market Reads do not                                                               | #1285/#1287                            |
| Market → CCC                         | Retirement assessment/reserve requires complete Current installed-reference-owner evidence, including suspended or unavailable installed owners                 | #1285/#1287                            |
| PaymentTerm → CCC                    | Existing affected-use/reserve public contracts remain separately owned adoption                                                                                 | #1140/#1143; mapping #1287             |
| Assortment → CCC                     | Public complete Current membership/verification contract; adoption remains #692                                                                                 | #1287; #692 separate                   |
| Inventory → Catalog                  | Public Selection/Product Unit stock-demand/binding vocabulary; an import alone is not a new runtime call                                                        | #1287                                  |
| Inventory → CCC                      | Exact relevant Position-set purchase-context types/verification; distinct from the Reservation context producer and #1286 port                                  | #1038/PR #1144; #1286/#1287 mapping    |
| Pricing → Catalog                    | Applicable Selection/quantity-basis/purpose-equivalence/fee-target branches require exact owner evidence                                                        | #1287                                  |
| Pricing → CCC/Market/PriceGroup      | Applicable subject/context, PriceGroup resolution, Current Market and compatibility/final-fence evidence                                                        | #1287                                  |
| Availability → Inventory/Catalog/CCC | Source public schemas/contracts exist; no production adoption or #874 activation follows                                                                        | #874 separate                          |
| Party/CCC → Privacy                  | Published handoff, dispatched schemas and public completion clients; execution stays recipient-local                                                            | #1258 baseline; #1287 metadata         |

Every receiving boundary retains independently checked trusted Principal/Tenant/SLE, exact target, normal Module State, permission, provenance and currentness/completeness. A transport credential or permission definition is not a grant. A provider-required fact cannot become complete empty data, NONE, business allow or a fallback seller on outage.

Reciprocal CCC↔Market and CCC↔Pricing edges describe distinct operations. They do not prove an intrinsic installation cycle. Intrinsic install/activation requirements must come from accepted declarations, not imports or HTTP direction.

The source-resolved Party and Market clients in the #1284 adapters still select browser credential acquisition. Current factories must be corrected through approved server issuance with the original acting Principal and admitted revision; a broader fixed service key is not an implicit substitute. Native Market API assembly at this baseline exposes reads/readiness; existence of Action helpers does not prove mounted administration Actions.

## Outbox graph and Core infrastructure

There are 34 registered workers across five owners: Party 16, CCC 9, PriceGroup 1, Inventory 6 and Privacy 2. Thirty-one subscriptions are owner-local. The three cross-owner subscriptions are:

| Producer / topic                                | Consumer / worker                                          | Source                                                                        |
| ----------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| privacy.core / privacy.measure.dispatched       | party.registry / execute-privacy-measure-worker            | Party src/workers/execute-privacy-measure.worker.ts; published Privacy schema |
| privacy.core / privacy.measure.dispatched       | commerce.customer-context / execute-privacy-measure-worker | CCC src/workers/execute-privacy-measure.worker.ts; published Privacy schema   |
| party.registry / party.registry.party-merged.v1 | commerce.customer-context / reconcile-party-merge          | CCC src/workers/reconcile-party-merge.worker.ts; published Party schema       |

The Party Merge subscription remains a retained/dormant contract: source registration and merge-readiness do not establish a completed production Merge Action. Neither producer absence in current source nor a stopped process proves zero historical messages or obligations. #186/#327 own activation.

Core owns exact producer/topic matching against the complete Composition subscription catalog, consumer-state-gated claim, leases, attempt clocks, retries, checkpoints and trusted worker context. Owner registrations and handlers remain private. The current runtime captures a clock per delivery (#1234 source evidence), resolves a private handler only after eligible claim, and retains the admitted revision. Source Action/completion identity must remain exact; #1258 actual drain/crash acceptance is not inferred from a helper or unmerged PR.

Source anchors: core-runtime/src/outbox/process.ts, repository.ts, runtime.ts and completion-publication.ts. The generated outbox-worker-host.generated.mts derives five owner entries. Host and dedicated modes both keep workers on Zerops; OUTBOX_WORKER_MODE is independent from DEPLOY_TARGET. The shared host has separate owner runtimes but one shared process/scope: a loop failure can stop its siblings. This residual failure domain is not dedicated production isolation or proof of separate DB roles.

## Metadata findings and cleanup candidates

- Party's twelve public Privacy imports are absent from its package dependency metadata, though its TS references include Privacy.
- CCC's thirteen public Privacy imports are absent from both package dependency and TS-reference metadata.
- These are source-proven build-map discrepancies, not demonstrated private-import breaches. Preserve them in #1287 impact/declaration work and assess the actual #1215/#1258 baseline before changing metadata.
- Six design-token TS references have no token import/CSS use in the source census: CCC, PaymentTerm, PriceGroup, Pricing, Storefront and Tax. They are #1288 candidates; actual affected typecheck/build is still NOT_VERIFIED. Preserve real browser token consumers.
- Six owner→extracted-contract directions are same-owner relationships, not cross-business dependencies: Pricing, PriceGroup, PaymentTerm and Storefront to their respective contract packages, and CCC to its two retirement contract packages.

## Absence, bounded Inventory and remaining gates

The CCC Composition absence helper uses historical UNIMPLEMENTED text in sourceId/digest while proving absence from the approved Composition. Preserve exact sourceId, generation, ownerRevision and digest. Present+suspended, present+unavailable, never-used absent owner and previously used owner with historical obligations are not interchangeable.

The existing InventoryReservationCommerceContextAuthorityPort defaults to typed unavailable before new Reservation/backend effects. #1286 is scoped to deliver its bounded Inventory-owned context validation/fail-closed/owner tests. Shape or CURRENT_OWNER_VERIFIED literal is not provenance, and equal stock-sharing scope does not grant two Principals equal permission.

The existing read-only roadmap handoff remains [#253, comment 5661414584, step 29](https://github.com/TechsioCZ/ontos/issues/253#issuecomment-5661414584): later Cart/Commerce work identifies the real producer; step 34/#877 proves public producer → Inventory Action → selected Reservation Authority. This map neither edits the roadmap nor activates that work. #174 DB pilot, #692, #1140/#1143, #186/#327, #874 and #892 remain separately scoped.

#1294 retains the accepted MIN active-refresh scope and truthfully reports shared observation/expiry effects. #174 alone does not block bounded #1094 acceptance, but implemented database safeguards remain mandatory and universal isolation/production security is not claimed.

## Evidence level, delta and verification handoff

- Baseline local and remote main: ed7ecb1fcf395ccfbffab7c2bff3edf0c0c15a2f; issue bodies/status gates were refetched and all fifteen children remained OPEN + specified + status:now.
- PR #1325 remains open/unmerged at bf90cdf5cab6e9bd824736d1d52f6b9b536fca5d. No claim from that PR is treated as delivered current behavior.
- Independent read-only build/import and Outbox scouts checked the same baseline, package exports and registrations. Source inventory is complete for the recorded static forms; dynamic import/SQL and live state remain explicitly unproven.
- Actual sandbox preparation, local owner migrations/bootstrap and exact DB schema verification completed after installing missing OpenSSL. This proves the local setup, not production behavior or any #1284–#1297 acceptance.
- No application behavior test has yet run for this map. Documentation/census integrity checks prove paths, counts, identities and coverage only.
- Every JSON edge carries a concrete runtime verification handoff. Owning issues must trace actual registration/default factory and run their required positive/negative/currentness/permission/fault/retry/native-provider evidence before runtime delivery is claimed.
- Relevant #1215 merge changes require a targeted affected-row delta and rebaseline. #1297 reconciles the final map against delivered declarations, actual membership/build counts and all six DM findings.

W00 BDD coverage: reciprocal-call classification, independent state columns, build versus business identity, bounded port/deferred producer distinction, required-fact failure truthfulness and current-main stabilization delta are explicit above and in the JSON. All runtime availability, live grant, staging and production dimensions remain NOT_VERIFIED until their owning checks execute.

## Post-baseline main delta — 29 October 2026

A final fetch observed main `e934cb32861877da450f0de2b14a0af84794daf9`, 18 commits/78 changed files after the source census. All fourteen package module/deployment identities were rechecked and agree. The source anchors/counts above deliberately retain their original census SHA.

The delta upgrades UltraModern/Effect/compiler and security dependencies, separates crypto-only owner imports from Node HTTP initialization, and repairs mapped SQL transaction recovery/tagged Outbox finalizer failures. Preserve those fixes during the next implementation rebaseline. The exact Shell issuer, source-proof provenance, gateway and affected Catalog/CCC adapter files are byte-unchanged, so the missing actor-preserving exchange prerequisite remains. No new deployed owner identity was introduced.

PR #1325 remains open/unmerged; its latest observed head is `4ae2c34f5a6aa91da28108c70b80d1a4144208e3`. Its claims remain unshipped evidence. Before business changes, synchronize branch/runtime to current main and rerun affected gates. Executed checks on this map branch cover the retained census baseline, not the newer dependency cohort.

## Implementation deltas — 31 October 2026

The original census above and its source counts remain pinned historical evidence. The JSON's
`implementationDeltas` records the following later delivered or in-progress slices without
relabeling the original anchors, observed membership, grants or availability as current facts.

- #1284 at `b6203518e`, draft [PR #1345](https://github.com/TechsioCZ/ontos/pull/1345): the approved Catalog/CCC server transports now preserve original P through the existing bounded issuer. Source workload authentication remains distinct from independent receiving permissions. The executed proof and remaining postal-Read qualifications are in [server-client-relay.md](server-client-relay.md).
- #1285 at `6b32c593f`, draft [PR #1348](https://github.com/TechsioCZ/ontos/pull/1348), with main integrated by normal merges from `72149af1c`: all eight native Market business Actions and default retirement assembly are implemented and independently reviewed. Actual public Storefront validation and CCC assessment/reserve/recovery preserve actor, revision, audit and original-effect identity. Installed CCC suspension blocks retirement; never-used absent future owners remain absent. Shell/Storefront/CCC are explicitly qualified native fixture deployments. Pricing is an actual downstream regression. Full local checks/build pass; no production activation or merged-PR claim is made.
- #1286: the registered Inventory consumer Action, existing qualified proof port, typed unavailable default and original-effect recovery have bounded executed owner-level acceptance. Neither a separately versioned port nor a production producer operation exists. See [inventory-context-port.md](inventory-context-port.md); the #253/29 → #877/34 handoff remains.
- #1287 at schema checkpoint `1955e25d1` is in progress. Exact Action/Read operation-version claims and owner-authored requirements now have validated declaration/projection support. Actual owner declarations and lifecycle/entrypoint enforcement are not yet accepted. A concrete CCC→PriceGroup configured-key Principal substitution and source/target LE-scope conflict has a separately reviewed proposal pending human approval; no new enrollment or projection is implemented.

The current main was refetched as `72149af1c` before #1287. These deltas do not recompute the old
22-direction/210-occurrence census, claim a current owner/member count, or turn fixture execution
into production availability. #1297 still reconciles the final actual map and measured composition.

## Final-source reconciliation — 3 November 2026

This source reconciliation is pinned to `373122971e9a6cc75ccd4b22fcc878623d7effca`, integrating main
`78573bef21445c3229672b24a3257c860c3309d0` and the reviewed #1296 source `cb99499d53347e0622646243f530864ffea9e389`.
The earlier census, anchors, counts and implementation deltas remain historical. Their in-progress,
browser-default and pending-relay-approval qualifications do not describe this source checkpoint.
The JSON's `finalSourceReconciliation` contains exact source and existing local receipt references.
This update records source facts; it does not rerun earlier tests or claim that their results apply
to the newly integrated main without the current #1297 checks.

### Source owners, reviewed intent and workers

The current source has **16 business owners**. The original fourteen package/module/deployment
identities are unchanged; `@app/commerce-cart` (`commerce.cart`, deployment `commerce-cart`) and
`@app/commerce-order` (`commerce.order`, deployment `commerce-order`) add source owners. The reviewed
release intent remains exactly **13 members**, excluding Availability, Cart and Order. Source
existence, a generated worker entry and a reviewed publication input do not establish observed
installation, Tenant Module State, activation, a running deployment or operation availability.

There are **35 registered worker source headers across six owners**: Party16, CCC9, PriceGroup1,
Inventory6, Privacy2 and Order1. The addition is `commerce.order.finalize-order-work`, producer
`commerce.order`, topic `commerce.order.finalization-work`; it is owner-local. The original three
cross-owner subscriptions are unchanged. The generated host now contains six owner entries.
Host/dedicated remains independent from the business deployment target and retains its documented
shared-process failure domain; these counts establish no new deployed worker or business activation.

### Actual conditional declarations and compatibility

Nine owner declarations provide **36 concrete public operation claims** and **51 conditional
requirements**, all with empty intrinsic requirement lists. The counts are:

| Declaring owner | Provided claims | Conditional requirements |
| --------------- | --------------: | -----------------------: |
| Catalog         |               5 |                        3 |
| CCC             |              10 |                       17 |
| Market          |              13 |                        8 |
| Party           |               3 |                        1 |
| PriceGroup      |               1 |                        0 |
| Storefront      |               1 |                        0 |
| Pricing         |               1 |                       20 |
| PaymentTerm     |               1 |                        2 |
| Privacy         |               1 |                        0 |

The initial #1287 step3 receipt counted47 requirements. The additional four are CCC's
`assign-customer-price-group-catalog`, `assign-counterparty-price-group-catalog`,
`migrate-customer-price-group-catalog` and `migrate-counterparty-price-group-catalog`, each prefixed
`commerce.customer-context.requirement.`. Their condition is
`commerce.customer-context.condition.price-group-catalog-compatibility-required`; the provider is
`pricing.price-group-catalog.api.validate-price-group-compatibility`, version1. These are conditional
operation requirements, not new installation edges. Concrete Action/Read operation versions supply
compatibility evidence; manifest format equality or a new build marker does not.

Catalog PARTY and CCC Party-origin conditions remain distinct from LEGAL_ENTITY and COMMERCE_ONLY.
Complete zero PriceGroup assignments may yield NONE; incomplete, unavailable or multiple assignments
may not. Market association, retirement, original-effect recovery and accepted owner-issued evidence
retain their own Current/completeness conditions. Reciprocal CCC/Market operations do not form an
intrinsic cycle. Party's declaration now lives in `vertical.runtime-declaration.ts`, composed by its
`vertical.manifest.ts`; the JSON points to the actual declaration.

The bounded Catalog/CCC, Market and CCC→PriceGroup relay decisions have been approved and
implemented. CCC's PriceGroup issuer now relays the verified receiving assertion and admitted
revision through the existing issuer, preserving the original actor and the approved scope
projection. Independent receiving permissions, target checks and authoritative owner facts remain
necessary. The earlier “approval pending/no enrollment” statement is retained only as historical
evidence; it is not a new approval request or a claim that every deployed environment is configured.

### Additional source directions and current assembly

Cart adds public source directions to Catalog, CCC and Pricing. Order adds directions to Cart,
Pricing, CCC, PaymentTerm and Tax. CCC also references Cart and Order public contracts/clients.
The JSON records exact source files for these ten directions. Schema imports, public client source
and default wiring are classified separately from actual installed runtime requirements; no
Cart/Order adoption, intrinsic requirement or parked-capability activation follows. The original
22-direction/210-occurrence census is not relabeled as a new comprehensive current import census.

The bounded Catalog/CCC server defaults are qualified by the existing [relay evidence](server-client-relay.md)
and #1287 receiving receipts. Pricing's current `api/index.ts` composes evaluation, ordinary
publication and owner final-fence factories for Actions, with four owner credential layers; its
current Pricing Read route explicitly supplies the evaluation/publication/final-fence layers.
The old blanket browser/Read assembly descriptions are superseded by these source facts and the
qualified #1291 default-factory/receiving receipts, not by an assumed usable credential or live grant.

The #1288 metadata cleanup is present: Party and CCC declare their Privacy package dependencies;
Party retains its Privacy TS reference and CCC has none. The six cited unused design-token references
are absent. No new reference requirement is inferred from this observation. The bounded Inventory
port and its unavailable default remain distinct from a separately deployed production producer;
the #253/29 → #877/34 handoff and other deferred adoptions remain unchanged.

### Existing reviewed local delivery receipts

These deliveries are complete at their recorded sources. Their PRs and local execution receipts
provide provenance; this table does not assert merge state or a new integrated/staging test result.

| Issue | Delivery                                               | Qualified local scope                                                                                       |
| ----- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| #1287 | [PR1351](https://github.com/TechsioCZ/ontos/pull/1351) | Declarations, lifecycle/entrypoint closure, approved relay and genuine native receiving.                    |
| #1288 | [PR1352](https://github.com/TechsioCZ/ontos/pull/1352) | Dependency cleanup, public-document equivalence and retained dormant contracts.                             |
| #1289 | [PR1356](https://github.com/TechsioCZ/ontos/pull/1356) | Boundary enforcement, valid/invalid controls and isolated native source verification.                       |
| #1290 | [PR1357](https://github.com/TechsioCZ/ontos/pull/1357) | Assortment target/permission closure and native grant revocation.                                           |
| #1291 | [PR1358](https://github.com/TechsioCZ/ontos/pull/1358) | Owner permission/default-factory closure and native receiving.                                              |
| #1292 | [PR1366](https://github.com/TechsioCZ/ontos/pull/1366) | Selective immutable release, complete membership and B/T guards.                                            |
| #1293 | [PR1365](https://github.com/TechsioCZ/ontos/pull/1365) | Scoped migration selection with retained global lock/admission/drain/seal and legacy completion guarantees. |
| #1294 | [PR1370](https://github.com/TechsioCZ/ontos/pull/1370) | Accepted MIN refresh, permission/open/finite cases and unchanged observation TTL/trust.                     |
| #1295 | [PR1374](https://github.com/TechsioCZ/ontos/pull/1374) | Fair loading, cancellation and cache identity; qualified native proof.                                      |
| #1296 | [PR1376](https://github.com/TechsioCZ/ontos/pull/1376) | Local render boundary, actual Chromium and native clone.                                                    |

Current integrated checks, both actual supported staging targets and joint browser R2 acceptance
remain #1297 work. Source reconciliation and earlier local PASS receipts establish no staging or
production rollout, installed membership, live Permission, business activation or universal isolation.

## Graph kinds on the merged tree (#1801) — 10 December 2026

This section reads source at `2a54e9ba68`, and package manifests also at the audit pin `e204e62807`. The earlier sections stay as historical evidence. The JSON's `graphKinds` holds the full output of [the generator](../1773/1801-dependency-graphs.mjs). Each graph answers a different question; **they are not unioned into a runtime graph**, and a component in one of them is not a defect in another. Nothing was built, started or called.

| Graph                | Condition for an edge                                                                   | Components larger than one                                             | What it does not show (counter-evidence)                                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.prod`       | `dependencies`, `peerDependencies` or `optionalDependencies` between workspace packages | One of 8, at both revisions                                            | No runtime wait, build or start failure, or redeploy duty                                                                                                                                             |
| `package.prod+dev`   | The above plus `devDependencies`                                                        | One of 12, at both revisions; the dev graph alone has none             | Test and tooling reach only for the added edges                                                                                                                                                       |
| file / type / value  | `import` or `export … from` in runtime sources, type-only told apart                    | Package level: the same 8. File level: no value cycle crosses packages | No relative import between runtime sources of two packages except one in `shared-contracts` build tooling; every `@app/*` specifier resolves through a package export                                 |
| Effect init          | Files a server entrypoint evaluates through static value imports                        | Not a cycle graph                                                      | From another owner's `src/` only `src/api` (public clients) is reached; no foreign action, persistence, service or worker. Layers were not built or run                                               |
| operation call       | Declared conditional requirement of a manifest, to another module                       | One of 10 modules                                                      | Each edge is one operation under its own condition, not a call that happens or an installation order                                                                                                  |
| intrinsic activation | `requirements.intrinsic`                                                                | None: no edge in any of the 22 manifests                               | `assertAcyclicDependencies` rejects a true cycle ([`application-composition.ts`](../../../packages/core-runtime/src/modules/application-composition.ts)); reciprocal conditional calls stay out of it |
| outbox               | Worker header whose producer differs from its owner                                     | None                                                                   | 36 of 41 workers are owner-local; no delivery was observed                                                                                                                                            |
| release admission    | Candidate validation of the complete release                                            | Not a module graph                                                     | A refused candidate does not invalidate or restart the active release                                                                                                                                 |

### Package components and the Cart mixed edge

Production (8): `assortment`, `catalog`, `commerce-customer-context`, `inventory`, `party-registry`, `pricing`, `privacy`, `symmy-integration` (all `@app/`). Production plus dev (12) adds `commerce-cart`, `commerce-market-catalog`, `payment`, `shell-super-app`.

Workspace declarations counted from `apps/`, `verticals/` and `packages/`: 197 production and 8 dev at the audit pin, 243 and 8 now. The audit published 207 and 19. Its components are reproduced; its edge counts are not, and its counting rule was not available.

`commerce-cart` → `commerce-customer-context` is a **production** edge: Cart's finalize contract takes the purchase approval request reference and calls the public order-service approval evidence client. `commerce-customer-context` → `commerce-cart` is a **dev** edge only: one integration test and its support file call the public Cart client. It is a mixed projection of two source-only facts, not a production cycle between the two, and not an intrinsic dependency.

### Operation calls

40 module directions come from 311 declared requirements (151 registered workload calls are counted separately and are not requirements). Eight module pairs point both ways: Customer Context with Market, Pricing, Communications, PaymentTerm and Privacy; Privacy with Communications, Party and Symmy. Each side is a different operation with its own condition (`graphKinds.result.operationCall.declarations`). The declaring consumer owns the condition; the provider owns the operation. Shell is not a module here.

### Effect init and outbox

Server entrypoints and outbox hosts of Shell, Symmy, Customer Context, Pricing, Privacy and others load other owners' public clients at start. That is code in the same artifact, not a call to the provider.

| Producer topic                                      | Consuming owners                               |
| --------------------------------------------------- | ---------------------------------------------- |
| `privacy.measure.dispatched` (`privacy.core`)       | Customer Context, Party, Communications, Symmy |
| `party.registry.party-merged.v1` (`party.registry`) | Customer Context                               |

### Release admission

The reviewed intent lists 14 modules (13 when the 3 November section was written; Symmy is the addition). A candidate takes fresh receipts for changed slots and exact retained receipts for the others, then is validated as a whole. The UI-kit prerequisite is a strict singleton: a remote that loads the kit must declare the Shell's version with no remote fallback (`governedSingletons` in `scripts/active-application-composition.mts`, `assertShellCompatibility` in `application-composition.ts`). Executed unit witnesses and their limits are in [the #1801 receipt](../1773/1801.md). Bootstrap, worker, drain and provider receipts are separate and are not covered here.

### Installer, owner and workload enrollment (#1809, #1283)

Three different things meet in a stage run, and none stands for another:

- **Installer identity**: the operator and the privileged database role that run the stage context
  bootstrap (`packages/core-runtime/src/install/stage-context-bootstrap.ts`). It is not a principal and holds
  no tenant permission.
- **Owner binding**: the owner principal's `kind='owner'` membership and its assignments for the
  bootstrapped scopes. A rerun reuses them only while they are active and unexpired; a revoked or ended
  owner is refused with a typed failure and is never revived.
- **System workload enrollment**: bound only afterwards by the tenant-administrator Action
  `core.identity.change-system-workload-enrollment`. A stage run writes the declared workload bindings; it
  does not enrol a system principal.

### Owner verdicts

All three are **KEEP**, decided by the product owner on 2026-12-10 (see [the #1801 receipt](../1773/1801.md#product-owner-decision-2026-12-10)). The recommendation column below is what was approved; no code, schema or dependency changed with the decision.

| Question                                                        | Facts                                                                                                                                                                                                                                                                                                  | Recommendation                                              | Who decides                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ----------------------------------------- |
| Party wire normalizer (`A42-01`)                                | `normalizeOfficialIdentifier` is pure (padding, trimming, case), exported as `@app/party-registry/domain/identifier-contracts`, unchanged since the audit pin. Customer Context calls it in two files and Symmy now in one. A search of those two sources found no copy of Party tables or SQL on them | Keep it public                                              | Party Registry                            |
| CCC/Pricing codec parity (`A42-02`, `39:66:OWNER-CODEC-PARITY`) | Parity witness and ten value-set differences in [the receipt](../1773/1801.md#differences-for-the-part-b-owner-verdict). The parity test was rerun in review at `2a54e9ba68` with no failures. No issued version is shown to hit a difference                                                          | No schema change until an owner names such a version        | Customer Context and Pricing              |
| Cart mixed edge (`39:68`)                                       | Above                                                                                                                                                                                                                                                                                                  | Keep: public contract in production, test-only reverse edge | Cart, Customer Context, Core Architecture |

### Limits

Imports are read statically; the 48 dynamic imports are counted apart and are in no component. SQL, database grants, TypeScript project references and Effect Layer construction at run time are not graphed here. Manifests were evaluated with component files replaced by empty functions.
