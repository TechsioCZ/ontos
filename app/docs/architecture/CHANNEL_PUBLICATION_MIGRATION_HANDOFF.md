# Channel Publication: handoff to migration and production (#1748)

For D45 (migration rehearsal), D46 (production acceptance) and D47 (cutover and rollback). Status date: 2026-12-12, branch `feat/d27-delivery`. This is a handoff, not a migration, a cutover permission or a production acceptance.

**State in one paragraph.** D27 is built and tested locally. It is not deployed anywhere, no source is in use, and **production Channel Publication publishes nothing until the owners deliver**: its owner inputs are unbound. The public key derivation and the anonymous routes exist, need the deployment's secret and public base URL, and serve only what was issued. Acceptance #1745, #1746 and #1747 is open; no scenario is an integrated PASS.

Details live in [CHANNEL_PUBLICATION.md](CHANNEL_PUBLICATION.md) (design and decisions), [CHANNEL_PUBLICATION_HANDOFF.md](CHANNEL_PUBLICATION_HANDOFF.md) (operations and outcomes), [CHANNEL_PUBLICATION_GAPS.md](CHANNEL_PUBLICATION_GAPS.md) (owner contract matrix and open items) and the [restore runbook](../../../docs/runbooks/channel-publication-restore.md).

## Inventory

| Output                     | Capability | Configured targets | Activated | Issued                    | Recipient acknowledgement | Historic use |
| -------------------------- | ---------- | ------------------ | --------- | ------------------------- | ------------------------- | ------------ |
| XML Sitemap                | Built      | None               | None      | In scratch databases only | None                      | Unverified   |
| Google Merchant Center XML | Built      | None               | None      | In scratch databases only | None                      | Unverified   |
| Heureka XML                | Built      | None               | None      | In scratch databases only | None                      | Unverified   |
| Zboží.cz XML               | Built      | None               | None      | In scratch databases only | None                      | Unverified   |

"Unverified" means no evidence either way. A legacy template, a consent to measurement or a requested address is not evidence of use (#1719). The verification owner is the Tenant operator with the D45 rehearsal. No migration requirement follows from this table.

### Per really used source (to be filled in D45, one row per source)

No row exists, because no used source is evidenced. Each row needs:

| Field                                                  | Today                                                                                                                                                                                                                                   | Who verifies                      |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Original pickup (address, recipient account, format)   | Unknown                                                                                                                                                                                                                                 | Tenant operator, D45              |
| Target pickup (target, context, configuration version) | None configured                                                                                                                                                                                                                         | Tenant operator, D45              |
| Transition owner                                       | Not named                                                                                                                                                                                                                               | Product owner                     |
| Registration handover without collision                | One claim per registration scope; released only by `attest-registration-release`                                                                                                                                                        | Tenant operator                   |
| Last proven issuance                                   | None; read it from `status-summary` (`lastIssuance`)                                                                                                                                                                                    | Tenant operator                   |
| Last verified recipient pickup                         | None; D27 records no acknowledgement (`RECEIPT_UNKNOWN`)                                                                                                                                                                                | Tenant operator, at the recipient |
| How to recognise a stale or unavailable output         | The address answers 503 when the published revision may not be served and 404 after a withdrawal; `status-summary` states the last issuance and the latest attempt. A served file can still be behind its source until the next rebuild | Tenant operator                   |
| Recipient of operational alerts                        | None defined; the module writes logs and no metric or alert                                                                                                                                                                             | Platform operations               |

## Addresses

- **Feed or sitemap address** (contract, not served): `GET /channel-publication/public/{publicKey}`, sitemap parts `GET /channel-publication/public/{publicKey}/parts/{partName}`. `publicKey` is what `PublicKeyPort` derives for the target (`target-detail.publicDocumentKey`); only its digest is stored. No derivation is chosen and no route is bound, so no recipient URL exists and none can be given out.
- A key is no grant, no registration and no secret a recipient has to prove. It never changes the business context of a target: another context is another target.
- **Offer links and canonical pages** are the address owner's (D25). D27 writes exactly the owner's answer and builds or normalizes no URL. Two offers with one address are both left out.
- **Historic URL inventory and mapping** is D25 #1578, needed only if a real migration exists. A new Storefront without a legacy source does not wait for it.
- **Per application** (site scope with host and path prefix, preferred host per language, contract version, owner verification): all unverified; the OntOS Registry (D25) address Reads deliver them (#2244 section 3.F, #1575, #1576), and they do not exist yet. Completeness of the Storefront address inventory and completeness of the currently eligible URLs are two proofs; neither gives the other.

## Owner map

The exact operations, versions, callers, completeness and invalidation per input are the [owner contract matrix](CHANNEL_PUBLICATION_GAPS.md#owner-contract-matrix-1722). No owner admits Channel Publication today (#1722).

| Owner                               | Needed                                                          | Issue                              |
| ----------------------------------- | --------------------------------------------------------------- | ---------------------------------- |
| OntOS Registry (D25)                | Site scopes, addresses, inventory, change, recovery (Reads)     | #1575, #1576, #2244, history #1578 |
| Storefront Registry, Market Catalog | Application, Channel, audience, Market, selling legal entity    | #895 (public context)              |
| Catalog                             | All sellable Selections, identifiers, pack data, categories     | #398, #451                         |
| Content                             | Published text per scope with completeness and changes          | #1460, #2230, #2231                |
| Assortment                          | Public disclosure for publication, B2C and B2B                  | #700 (new scope needed)            |
| Core Media                          | Public, non-credential image delivery                           | D23-G08                            |
| Customer Context                    | Smallest permitted Quantity                                     | #333 (new scope needed)            |
| Pricing, Tax                        | Owner-verified public gross price                               | #895, #2232, #907                  |
| Availability                        | Current availability                                            | #874                               |
| Dispatch                            | Public dispatch fact (mandatory for Zboží.cz)                   | #2001                              |
| Core                                | Catalog release and Adoption for existing Tenants; finer access | #1553, #2223                       |

## Permissions

Three separate authorities; none implies another. No credential belongs in a handoff.

1. **Staff.** Access declarations `commerce.channel-publication.*` of the Actions and Reads, granted by Adoption into a Role revision and an Assignment. Proven for a fresh Tenant. For an existing Tenant: an operator publishes the later Catalog Release and the Tenant administrator adopts it in Novinky ([Access catalog release](./DEPLOYMENT.md#access-catalog-release)). A fresh bootstrap proves nothing about an upgrade.
2. **Internal workload.** System Principals `commerce.channel-publication.refresh-scheduler`, `revision-builder`, `signal-intake` and `withdrawal-worker`, enrolled per Tenant with `core.identity.change-system-workload-enrollment`, and their Core bindings.
3. **D27 at an external owner or Storefront.** The owner's admission of the Publication workload for its purpose and scope (#1722; for addresses the OntOS Registry Reads of #2244 section 3.F, #1575 and #1576). None exists.

Proven for an existing Tenant, locally and on the real gate: publication grants nothing; Adoption, decline and undo of the D27 capabilities through the Shell composition. Not proven: a mounted D27 operation on such a Tenant, preservation of local changes and exceptions, and the rest of the #2223 Core evidence. The permission removal and replay of #1746 ran on a fresh Tenant.

## Format limits

| Output  | Verified by D27                                                                                 | Not verified                                                    |
| ------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Sitemap | 50,000 URLs and 52,428,800 bytes per part, 50,000 parts per index; official XSD on served files | A search engine's acceptance                                    |
| Feeds   | Well formed XML, the fields the module writes, one id per offer, escaping                       | Each recipient's current mandatory fields, limits and validator |

## Operations

- **First build.** Deploy, name the Tenants in `ONTOS_CHANNEL_PUBLICATION_SCHEDULER_TENANTS`, enroll the four workloads, `create-target` with registration, `activate-feed` (a sitemap needs none). The first build is a full pass; no event stream is replayed.
- **Updates.** Interval per target (default 24 h, 15 min to 7 days, provisional), Content change feeds, invalidation statements and `request-manual-refresh` (feeds).
- **Full reconciliation.** Every pass is a full pass. A lost signal is repaired at the next interval; until then the old file is served.
- **Verify a revision.** `status-summary`: published revision, last issuance, last attempt, problems. Compare the SHA-256 of the downloaded file with the artifact digest of the published revision. A download is not an acknowledgement.
- **Stop a feed.** `deactivate-feed`, then `operation-outcome`. The answer stays `PARTIALLY_VERIFIED` while the storefront route is unproven. It removes nothing at the recipient. A sitemap has no operator stop; the system withdraws one only when the Storefront Registry states its application retired.
- **Uncertain stop or recovery.** Do not send a new request first. Read `operation-outcome` and `status-summary`, then fetch the address; then `recover-target`, which reads what happened before it asks for anything.
- **Restore.** Set `ONTOS_CHANNEL_PUBLICATION_RESTORE_HOLD` for the Tenants **before** the restore, follow the runbook, and lift each Tenant only with a reconciliation reference after checking it against its owners. A restore nobody announced is not detected. Only `pg_dump` and `pg_restore` in a local container were tested; no deployed restore was rehearsed.
- **Rollback (D47).** No historical file is kept. Going back means a new authorized intent and current owner evidence; a withdrawn feed needs a new activation. A restore nobody announced with the hold (above) is the known way an earlier revision is served again.
- **Availability risk.** Evidence without an owner's `validUntil` does not survive a failed build: the output stops (503) until a build succeeds.
- **Continuity and alerting.** The product cutline asks for continuity of used feeds and operational warnings. D27 has the issuance state and logs; no alert, no dashboard and no proof of recipient pickup. No monitoring UI was built.

## Plan and evidence matrix for H1 to H4 (DEV-10)

One plan for #1745 to #1748. **Local run** below: the delivery branch on 2026-12-12; macOS, Node 26.13.1, PostgreSQL 18.6, SpiceDB 1.57.0, libxml 2.13.9; `rstest --project integration` and `--project unit`; test owners; test-owned serving boundary. The rows state what these suites exercise; a result for one commit does not carry to the next. Suites are under `verticals/channel-publication/tests/integration/`. They run in CI through the module's `test:integration` in `scripts/ci-matrices.json`; no CI run has happened for this branch.

| Question                                                  | Fixture and path                                                                      | D27 layer (own contract test)                                                                | Integrated       | Waits for                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------- | ---------------------------------------- |
| Each feed format against the public page, public B2B      | `acceptance/feed-offers`: three targets of one application                            | Run (B2B: Heureka and Google)                                                                | BLOCKED_UPSTREAM | D25, Catalog, Pricing, Tax, Availability |
| Sitemap of a multilingual site scope                      | `acceptance/formats-and-faults`: one target, `cs` and `en`                            | Run                                                                                          | BLOCKED_UPSTREAM | D25 inventory and scopes, Content        |
| Direct load of XML links without a session                | real socket, no headers                                                               | Run for the files; offer pages not                                                           | BLOCKED_UPSTREAM | D25                                      |
| Application and host isolation                            | `acceptance/isolation-and-races`: two Tenants, two applications and hosts             | Run                                                                                          | NOT_RUN          | Deployed route                           |
| Change of Content Scope                                   | Content signal during a held build                                                    | Partly: a withdrawal for one application, not two selections of one subject by Content Scope | BLOCKED_UPSTREAM | Content #2230, #2231                     |
| Recipient collisions and concurrency                      | `isolation-and-races`: held claims, shared namespace, concurrent builds               | Run                                                                                          | NOT_RUN          | Real registration                        |
| Sitemap parts, cache and 304 invalidation                 | 50,001 addresses; conditional requests                                                | Run; no cache or proxy layer exists                                                          | NOT_RUN          | Deployed route and any edge              |
| Recovery after a lost change                              | scheduled rebuild                                                                     | Run                                                                                          | BLOCKED_UPSTREAM | Owner change contracts                   |
| Crash, lost response, restore                             | `formats-and-faults`, `acceptance/killed-worker`, `operations/lost-commit`, `restore` | Run (one killed worker process; else interrupted fibers)                                     | NOT_RUN          | Deployed environment, runbook rehearsal  |
| Staff authority, existing Tenant                          | `acceptance/authorization-replay`, `operations/operator-authorization` (SpiceDB)      | Run on a fresh Tenant                                                                        | BLOCKED_UPSTREAM | #1553, #2223                             |
| Internal workload binding                                 | `refresh/system-actions` (Core runtime, SpiceDB)                                      | Run; bindings written directly, not by enrollment                                            | NOT_RUN          | Deployed enrollment                      |
| D27 admission at an external Storefront and at the owners | none                                                                                  | Not possible                                                                                 | BLOCKED_UPSTREAM | #1722, #1575, #1576                      |

An integrated run records, per row: commit, environment, test, scope (Tenant, application, Channel, language, audience, recipient, Market, selling entity, currency), owner evidence, publication revision and digest, the observed bytes or their reference, the observed page, the outcome (PASS, FAIL, BLOCKED_UPSTREAM, NOT_RUN) and its limits. A local or CI pass is not a production pass, and a pass does not carry to a changed commit, configuration or context.

Criterion by criterion: [1745](../evidence/1710/1745.md), [1746](../evidence/1710/1746.md), [1747](../evidence/1710/1747.md), [1748](../evidence/1710/1748.md).

## Open gaps by owner and roadmap step

| Gap                                                                         | Owner                                | Needed before |
| --------------------------------------------------------------------------- | ------------------------------------ | ------------- |
| Owner reads and admission (table above)                                     | Each owner, #1722                    | D45           |
| Public route and `PublicDocumentsLive` binding; key derivation              | Channel Publication, product owner   | D45           |
| Page agreement, offer deep links, address inventory (#1745, #1747)          | D25 with Channel Publication         | D45, D46      |
| Recipient field rules and validators re-checked; real registrations         | Channel Publication, Tenant operator | D45, D46      |
| Catalog release and Adoption for existing Tenants                           | Core #1553, #2223                    | D46           |
| Alerting and its recipient; metrics; load and capacity (#1738)              | Platform operations                  | D46           |
| Restore rehearsal                                                           | Platform operations                  | D46           |
| Incremental processing (#1739, #1716 F2): a ruling or owner change coverage | Product owner, source owners         | D46           |
| Retention rules (`NOT_APPROVED`)                                            | #586, #587, #595                     | D46           |
| Historic URL inventory, only for a real migration                           | D25 #1578                            | D47           |
| Cutover and rollback of a really used source                                | D47 (#881, #905)                     | D47           |

Downstream scopes, for navigation only, none activated here: D45 #879 and #903, D46 #880, #904 and #174, D47 #881 and #905, D28.1 #1543 (CMS), D28.2 #1836 (operations screens, a separate approval).
