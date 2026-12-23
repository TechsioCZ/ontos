# D20 final acceptance continuation

Implementation base: `c48468c418` on `main`, 18 December 2026, continued through the specification
audit of 19 December 2026. This continues the local `feat/d20-document-owner-access` work against
current code; it does not replay its obsolete owner-key API, generic link Actions, or migrations.

## Delivered delta

- Reserve, byte PUT and confirm accept native tenant `integration` and `service` API keys through the
  existing key verifier, binding resolver and governed Core operation lifecycle. A supplied key never
  falls back to a session. Machine origin is provenance, not a permission or a Core system attestation.
- Metadata admits a machine only for its own uploads, under the separate
  `core.media.own-upload-metadata` permission. Rename and ordinary download keep their admission.
- An operator command, `pnpm core-media:integration`, grants and ends the upload and the metadata
  workload on an existing machine principal ([Core Media](../../../app/docs/architecture/CORE_MEDIA.md#entrypoints-and-declaration-keys)).
- The byte PUT decides the confirm permission before it writes any byte.
- A key that is not accepted answers with an API-key problem, not a request for a Shell session
  ([errors](../../../app/docs/architecture/ERRORS.md)).
- Codesmith `scaffold action-http --scope core` and `scaffold:module-api -- --core` have `--principal-resolver`;
  the default stays session authentication. A full regeneration of the asset-metadata route still
  differs in the layers slot, because `main` wraps that group for the restore hold.
- The Core Media proof reports expected and observed fingerprints and outcomes and rejects malformed
  or mismatched evidence. Its gate requires
  observations from every case of the files a run declares; 20 files are designated as observing.
- Module owner bundles moved to the owning vertical's `.codex/module-contract-bundles`, and the
  module-contract source walk skips that directory, so a lint run no longer reads a bundle that
  generation is removing.
- An earlier rework of the constructor-import lint analyzer was reverted. The four inline
  `moduleCredentialLayer` provides in `api/index.ts` are now one, which the rule on `main` accepts.

## Issue disposition

All 13 open D20 issues were reviewed against current implementation. This is a review count,
not a claim that every criterion has operational acceptance.

| Issue | Disposition                                                                                                         |
| ----- | ------------------------------------------------------------------------------------------------------------------- |
| #1428 | Aggregate; remains open while the external acceptance below is unverified.                                          |
| #1429 | Existing Media Asset identity and accepted ADR-0031 retained. No second document store.                             |
| #1430 | Separate own-upload metadata permission for integration and service keys; human metadata rights remain separate.    |
| #1432 | Existing reserve, stream and confirm lifecycle extended to native machine HTTP ingress, with operator provisioning. |
| #1433 | Machine origins use the same byte verification and confirm lifecycle; no bulk importer added.                       |
| #1434 | Existing integrity and recovery, and the administrator-enrolled integrity principal, retained.                      |
| #1435 | Existing Core authorization retained; credentials do not grant rights themselves.                                   |
| #1436 | Gate and row-owner checks retained; key, session, scope and revocation controls added.                              |
| #1442 | Existing Current and exact Catalog document-link contract retained; obsolete generic link and unlink not restored.  |
| #1443 | The existing Catalog and D21 path replaces the saved branch's test-owner design.                                    |
| #1445 | Open. Status per criterion and scenario below.                                                                      |
| #1446 | Open. Status per criterion and scenario below.                                                                      |
| #1447 | Open. Status per criterion and scenario, and the provider inventory, below.                                         |

## External acceptance

The owner authorized creating a disposable real object-store environment. Wrangler reported no
Cloudflare account authenticated, and no authenticated account access was available. No bucket was
created, no production data was touched, and no real-provider upload or restore was run. The MinIO
emulator and the R2-behaviour mock are not providers.

#1557 (backup of the object store) is open. [Core Media](../../../app/docs/architecture/CORE_MEDIA.md#retention-erasure-and-backup-rules-1557-1558)
holds interim rules that an implementing agent decided under owner delegation; the product-owner
decision the issue asks for has not been taken. This work creates no backup service, retention policy
or operator commitment. #253 and closed issues were not modified, no issue was created and no
execution-status label was changed.

## Proof runs

### Final proof

This run executed revision `206682eec4`, on `main` at `897787d26e`. The branch was rebased afterwards onto a `main`
that pruned tests (among them the recovery source guards); the run did not execute the current tree. The case tables
below were re-checked against the current tree by reading the tests.

| Field                                                                                      | Value                                                                                                    |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Revision                                                                                   | `206682eec4` (CI merge commit `e02d656d9d`)                                                              |
| CI run                                                                                     | [50562088834](https://github.com/TechsioCZ/ontos/actions/runs/50562088834), 57 checks passed, 12 skipped |
| Evidence artifact                                                                          | `core-media-evidence-1` of that run, kept until 2027-03-20; status `PASS`                                |
| Files, passed, failed, skipped                                                             | 20, 237, 0, 0                                                                                            |
| Content and outcome observations                                                           | 142 and 1445                                                                                             |
| Provider-integration cases: total, against the R2-behaviour mock, against MinIO, in-memory | 164, 111, 42, 11                                                                                         |
| Core unit and integration suites, scripts and Catalog unit tests                           | Passed in the same run                                                                                   |

### Before the audit remediation

CI run [50468505549](https://github.com/TechsioCZ/ontos/actions/runs/50468505549), head `8836f333e3`,
artifact `core-media-evidence-1`: 17 files, 201 passed, 0 failed, 0 skipped, 12 content and 55 outcome
observations. Of its 147 provider-integration cases, 102 ran against the R2-behaviour mock, 34 against
the MinIO emulator and 11 against the in-memory store. It predates the changes above and the current
evidence gate, so it is not proof for them.

## Case status

#1446 D.18 asks for one status per case. The items are read from the issue bodies and their GOLD and
addendum comments; the wording here is a short English label, the issue text binds.

- `PASS`: the named test asserts the item. Shell suites run the real Shell routes, Core's gate,
  SpiceDB, PostgreSQL and the MinIO emulator. The composed proof is those suites, the compiled Catalog
  chain and five S3 suites; other Core, Catalog and script tests run outside it. A `PASS` here comes
  from reading the test on this tree; the run under Final proof executed an older base. The pull request's required
  checks run these suites again, and a `PASS` does not hold for a revision on which they fail.
- `FAIL`: executed and violated.
- `BLOCKED`: the item asks for a real object store provider or environment, and there is none.
- `NOT VERIFIED`: no test asserts the whole item. Where only a unit test exists for an integrated
  behaviour, the reason says "unit only".

No result is a claim about Cloudflare R2, Wasabi or any other provider.

### Totals

| Issue | PASS | FAIL | BLOCKED | NOT VERIFIED | Items |
| ----- | ---- | ---- | ------- | ------------ | ----- |
| #1445 | 38   | 0    | 6       | 10           | 54    |
| #1446 | 49   | 0    | 3       | 17           | 69    |
| #1447 | 33   | 0    | 12      | 19           | 64    |
| Total | 120  | 0    | 21      | 46           | 187   |

### Tests named below

`e2e x` is `app/apps/shell-super-app/tests/integration/core-media-e2e-x.test.ts`; `core integration x` and
`core unit x` are `core-media-x.test.ts` under `app/packages/core-runtime/tests/`; `scripts/... x` is
`x.test.mts` under `app/`; `catalog unit x` is under `app/verticals/catalog/tests/unit/`.

| Key | Suite                                          | Case (its start)                                                                  |
| --- | ---------------------------------------------- | --------------------------------------------------------------------------------- |
| A1  | e2e acceptance-1-3                             | row 2: an authorized download returns the very bytes that were stored             |
| A2  | e2e acceptance-1-3                             | row 1: two files with the same name and the same bytes are two assets             |
| A3  | e2e acceptance-1-3                             | row 3: repeating the same attempt does not double the effect                      |
| A4  | e2e acceptance-1-3                             | row 3: when the provider answer is lost after the write                           |
| A5  | e2e acceptance-1-3                             | row 3: an outcome that stays uncertain is never reported as success               |
| B1  | e2e acceptance-4-5                             | row 4: DENIED, metadata-only and a foreign tenant keep both                       |
| B2  | e2e acceptance-4-5                             | row 4: a download-only grant is not a metadata grant                              |
| B3  | e2e acceptance-4-5                             | row 4: NEEDS_APPROVAL parks a rename of a proposer                                |
| B4  | e2e acceptance-4-5                             | row 4: a stale permission is no grant                                             |
| B5  | e2e acceptance-4-5                             | row 4: a transfer already authorized may finish after the revoke                  |
| B6  | e2e acceptance-4-5                             | row 4: SpiceDB UNAVAILABLE keeps both the metadata and the bytes back             |
| B7  | e2e acceptance-4-5                             | row 4: a foreign principal naming this tenant in the reference                    |
| B8  | e2e acceptance-4-5                             | row 5: a new upload never updates or overwrites an earlier asset                  |
| C1  | e2e current                                    | row 6: an authorized, confirmed asset has exactly one Current V1                  |
| C2  | e2e current                                    | row 7: a refused, absent, foreign, unconfirmed, size-changed or unreachable asset |
| C3  | e2e catalog-handoff                            | Core answers the exact refs through the SDK route                                 |
| C4  | e2e catalog-handoff                            | a swapped object, a failed asset and an unreachable store are never AVAILABLE     |
| CH  | scripts/integration core-media-catalog-handoff | D20 handoff: Catalog's own document Current read is answered by Core              |
| F1  | e2e recovery-faults                            | a provider outage during a download is a request-level UNAVAILABLE                |
| F2  | e2e recovery-faults                            | a ready asset whose stored bytes are replaced is never delivered                  |
| F3  | e2e recovery-faults                            | a database that refuses the confirm write after the bytes are stored              |
| F4  | e2e recovery-faults                            | a reconnect decides the confirm capability afresh                                 |
| F5  | e2e recovery-faults                            | concurrent recovery of one uncertain upload                                       |
| H1  | e2e http-routes                                | a client runs the whole flow through the routes                                   |
| H2  | e2e http-routes                                | a scanning asset passes the real metadata gate as unverified content              |
| H3  | e2e http-routes                                | the confirm route proves bytes that are not the declared content                  |
| D1  | e2e document-download                          | the Catalog deployment's credential gets exactly the linked asset                 |
| D2  | e2e document-download                          | a Catalog credential whose Core principal, binding or tenant is no longer live    |
| K1  | core integration metadata-rename               | reads a ready asset with its sealed size and digest                               |
| K2  | core integration authorization                 | a foreign tenant and a foreign company get nothing                                |
| K3  | core integration acceptance-pg                 | never makes a usable asset of an external URL                                     |
| K4  | core integration acceptance-pg                 | takes any recorded type to ready                                                  |
| K5  | core integration acceptance-pg                 | answers a failed, scanning or uploaded asset as not confirmed                     |
| K6  | core integration upload                        | refuses a size the object store can never write                                   |
| K7  | core integration upload                        | refuses a reservation on a host with no object store                              |
| K8  | core integration recovery                      | closes the original intent as failed on proven wrong bytes (in-memory store)      |
| K9  | core integration recovery                      | logs only redacted references and categories                                      |
| K10 | core integration recovery                      | never changes a ready asset for an outage, however often it repeats               |
| P1  | core integration recovery-s3                   | verifies a stored object, and an outage of any kind is unavailable                |
| P2  | core integration recovery-s3                   | answers a provider 404 as a missing object                                        |
| P3  | core integration recovery-s3                   | delivers exactly the confirmed bytes, aborts corrupt ones                         |
| P4  | core integration s3-storage                    | a hung provider times out only when the deployment configures a timeout           |
| P5  | core integration s3-storage                    | does not hand bytes to a caller that only knows the object key                    |
| G2  | core unit object-storage                       | has one way to remove bytes, the erase of one key                                 |
| G4  | core unit s3-config                            | accepts the optional part size and timeout only as explicit values                |
| G5  | core unit current-guards                       | carries only owner-qualified refs, states and the constant revision               |
| G6  | core unit acceptance-unconfigured-storage      | answers a Current stat, a full verification                                       |
| V1  | scripts/tests ci-core-media-proof              | records a pass only when every declared file ran                                  |
| V2  | scripts/tests ci-core-media-proof              | fails on an observation that could carry a URL, a key or bytes                    |
| V3  | scripts/tests ci-core-media-proof              | requires every case, runs the digest guard ... and records no credential          |
| N1  | catalog unit catalog-document-current-read     | keeps every non-AVAILABLE owner state as itself                                   |
| N2  | catalog unit catalog-document-current-read     | reports FORBIDDEN for every ref                                                   |
| N3  | catalog unit catalog-document-current-read     | reports RESOURCE_MISMATCH for the entry that answers another ref                  |
| N4  | catalog unit catalog-document-current-read     | keeps the assignment with no proof OWNER_CHECK_REQUIRED                           |
| N5  | catalog unit catalog-document-current-read     | makes no owner call for a foreign tenant, an empty set                            |

### #1445

#### #1445: Acceptance criteria

| #   | Item                                                                                     | Status       | Test or reason                                                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | #1443 delivered upload, metadata, download, Current V1 and the Catalog binding           | PASS         | CH, H1. The port named in #1443 was removed; its adapter is the binding (recorded deviation)                                                                            |
| 2   | Recorded E2E run with real API, scope, database, storage and SpiceDB                     | BLOCKED      | no real provider or environment (storage)                                                                                                                               |
| 3   | One upload stores the bytes, one id, download matches size and SHA-256                   | PASS         | A1. The id is issued at reserve while `uploaded` (recorded decision)                                                                                                    |
| 4   | Metadata covers `uploaded`, `scanning`, `ready`, `failed` and no storage internals       | PASS         | A1, H2, F2, K1. `scanning` is set by SQL; nothing produces it                                                                                                           |
| 5   | Independent uploads of one file get different ids                                        | PASS         | A2, B8                                                                                                                                                                  |
| 6   | Retry, `succeeded`, hash conflict and uncertain write without a duplicate                | PASS         | A3, A5                                                                                                                                                                  |
| 7   | Metadata-only, DENIED, NEEDS_APPROVAL, UNAVAILABLE, revoke, scope and tenant fail closed | PASS         | B1, B3, B4, B6, B7, K2                                                                                                                                                  |
| 8   | A new request is authorized again; a running transfer may finish                         | PASS         | B5                                                                                                                                                                      |
| 9   | Real provider outage and unverified bytes cause no false state                           | BLOCKED      | no real provider or environment. Injected faults on the emulator: F1, A5                                                                                                |
| 10  | A proven size or SHA-256 mismatch stops delivery and AVAILABLE                           | PASS         | F2, P3                                                                                                                                                                  |
| 11  | Every ready asset has one Current V1, `revision = 1`                                     | PASS         | C1                                                                                                                                                                      |
| 12  | The Catalog port reaches the Core owner and answers AVAILABLE                            | PASS         | CH                                                                                                                                                                      |
| 13  | Owner port covers several refs and tests missing or mismatched evidence                  | NOT VERIFIED | Several refs: CH. Missing and mismatch are unit only: N3, N4                                                                                                            |
| 14  | ABSENT, FORBIDDEN, UNAVAILABLE, CURRENT_UNVERIFIED and the Catalog states                | NOT VERIFIED | Core side: C2, C3. Catalog FORBIDDEN, UNAVAILABLE, MISMATCH, CHECK_REQUIRED are unit only: N1 to N4                                                                     |
| 15  | #1447 delivered evidence about the real provider                                         | BLOCKED      | no real provider or environment                                                                                                                                         |
| 16  | No invented size limit, type allowlist or mandatory scanner                              | PASS         | K4, K6                                                                                                                                                                  |
| 17  | Catalog ownership, history and upload without a business target hold                     | PASS         | CH, C1                                                                                                                                                                  |
| 18  | Results tie to a revision and configuration without secrets; unrun is not PASS           | PASS         | Final proof below                                                                                                                                                       |
| 19  | No DMS store, own ACL, UI, search, preview, V2, bulk, delete or CDN                      | NOT VERIFIED | No test for store, own ACL, UI, search, preview, bulk or CDN. Only the port surface (G2) and the Current wire fields (G5) are asserted. Delete exists as #1558 disposal |
| 20  | #1445 stays open until implementation, E2E and provider evidence exist                   | NOT VERIFIED | Process rule, no test. The issue is open                                                                                                                                |

#### #1445: Scenarios

| #   | Item                                                    | Status       | Test or reason                                                   |
| --- | ------------------------------------------------------- | ------------ | ---------------------------------------------------------------- |
| 1   | E2E confirmed bytes                                     | PASS         | A1                                                               |
| 2   | A database row without verified bytes is not acceptance | PASS         | K3, A1                                                           |
| 3   | Two independent uploads of one file                     | PASS         | A2                                                               |
| 4   | No business target required                             | PASS         | C1                                                               |
| 5   | Metadata during scanning                                | PASS         | H2                                                               |
| 6   | Metadata after failed                                   | PASS         | F2                                                               |
| 7   | Ordinary metadata has no storage secrets                | PASS         | K1, A1                                                           |
| 8   | Retry of a confirmed Action                             | PASS         | A3                                                               |
| 9   | Unclear write at a provider timeout                     | PASS         | A5 (injected)                                                    |
| 10  | Conflicting retry with other bytes                      | PASS         | A3                                                               |
| 11  | Metadata-only principal cannot download                 | PASS         | B1                                                               |
| 12  | Download permission removed                             | PASS         | B4                                                               |
| 13  | An authorized stream may finish                         | PASS         | B5                                                               |
| 14  | Foreign tenant                                          | PASS         | B1                                                               |
| 15  | SpiceDB unavailable                                     | PASS         | B6 (injected)                                                    |
| 16  | SpiceDB answers DENIED or NEEDS_APPROVAL                | PASS         | B1, B3                                                           |
| 17  | Existing metadata and provider outage                   | PASS         | F1 (injected)                                                    |
| 18  | Provider 404 for existing metadata                      | PASS         | F1 (injected)                                                    |
| 19  | Proven SHA-256 mismatch                                 | PASS         | F2 (injected)                                                    |
| 20  | A real Product attachment gets Current V1               | PASS         | CH                                                               |
| 21  | A fallback `unavailableOwner` is not a finished binding | PASS         | CH expects AVAILABLE from Core                                   |
| 22  | Two assigned references                                 | PASS         | CH, C1                                                           |
| 23  | Proof for one of two assets is missing                  | NOT VERIFIED | Unit only: N4                                                    |
| 24  | Wrong owner identity                                    | NOT VERIFIED | Unit only: N3                                                    |
| 25  | Owner Current is forbidden                              | NOT VERIFIED | Core refusal: C3. Catalog result unit only: N2                   |
| 26  | Owner Current is unverified                             | PASS         | CH                                                               |
| 27  | Owner is unavailable                                    | NOT VERIFIED | Core answer: C4. Catalog result unit only: N1                    |
| 28  | Owner proves absence                                    | PASS         | CH                                                               |
| 29  | The real provider is missing                            | BLOCKED      | This is the current state; see the inventory                     |
| 30  | A practical provider limit                              | BLOCKED      | no real provider or environment                                  |
| 31  | Safe evidence without files or credentials              | PASS         | V2, V3                                                           |
| 32  | Only unit tests exist                                   | NOT VERIFIED | No test tells a unit or fake-provider run from an integrated one |
| 33  | Only an unrelated build was proven                      | NOT VERIFIED | Reporting rule, no test                                          |
| 34  | All mandatory parts are proven                          | BLOCKED      | #1447 provider evidence                                          |

### #1446

#### #1446: Acceptance criteria

| #   | Item                                                                             | Status       | Test or reason                                                                                  |
| --- | -------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------- |
| 1   | Authorized single-file upload with a real object provider                        | BLOCKED      | no real provider or environment                                                                 |
| 2   | One identity; same bytes, size and SHA-256 from input to download                | PASS         | A1                                                                                              |
| 3   | Independent uploads differ; retry, conflict and timeout add nothing              | PASS         | A2, A3, A5                                                                                      |
| 4   | Metadata states, no storage keys, metadata-only gets no bytes                    | PASS         | A1, H2, F2, B1                                                                                  |
| 5   | Rename has its own permission and keeps name, content, id and V1                 | PASS         | B2, B3, H1                                                                                      |
| 6   | The gate proves ALLOWED and every refusal, revoke and isolation, no bypass       | PASS         | B1, B3, B4, B6, B7, P5                                                                          |
| 7   | Running stream and new reconnect or Range                                        | PASS         | B5                                                                                              |
| 8   | Outage and 404 differ from absence; mismatch stops delivery                      | PASS         | F1, F2, C2                                                                                      |
| 9   | Exactly one Current V1                                                           | PASS         | C1                                                                                              |
| 10  | The production Catalog port is connected to the Core owner                       | PASS         | CH                                                                                              |
| 11  | Two refs in one request, missing evidence, wrong ref, revalidation               | NOT VERIFIED | Two refs: CH. Missing and wrong ref unit only: N3, N4                                           |
| 12  | Owner states and Catalog MISMATCH and CHECK_REQUIRED                             | NOT VERIFIED | Core side: C2, C3. Catalog side partly unit only: N1 to N4                                      |
| 13  | A new asset B changes neither P to A nor history; no business target             | PASS         | CH, C1                                                                                          |
| 14  | The real run is documented with revision, run, environment, values and artifacts | PASS         | Final proof below                                                                               |
| 15  | Provider readiness verified with #1447                                           | BLOCKED      | no real provider or environment                                                                 |
| 16  | The tests claim no DMS, V2, CDN, delete, new engine or cutover                   | NOT VERIFIED | Partial: G2, G5. #1558 added delete separately. No test for DMS, V2, new engine, CDN or cutover |
| 17  | #1446 is not closable before the evidence exists                                 | NOT VERIFIED | Process rule, no test. The issue is open                                                        |

#### #1446: D22 addendum

| #     | Item                                                                                | Status       | Test or reason                                                           |
| ----- | ----------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------ |
| D22-1 | The document owner workload gets exact bytes and link, and D22 gets the same pin    | NOT VERIFIED | Bytes and link: D1. The handoff into D22 was not checked for this record |
| D22-2 | Cross-tenant, other id, metadata-only and impersonated callers are refused          | PASS         | D1, D2, B1                                                               |
| D22-3 | Outage or revoke before a new transfer stops it; a running one follows the old rule | PASS         | D2, F1, B5                                                               |
| D22-4 | No new producer for unapproved attachments; approved form has owner policy          | NOT VERIFIED | No test in this record                                                   |
| D22-5 | Proof separates real Core bytes from a D22 transport double                         | NOT VERIFIED | No D22 transport run in this record                                      |

#### #1446: Scenarios

| #   | Item                                                  | Status       | Test or reason                                                   |
| --- | ----------------------------------------------------- | ------------ | ---------------------------------------------------------------- |
| 1   | A real confirmed file can be downloaded               | PASS         | A1                                                               |
| 2   | A database row alone is not E2E                       | PASS         | K3, A1                                                           |
| 3   | Two uploads of the same name                          | PASS         | A2                                                               |
| 4   | Two uploads of the same bytes                         | PASS         | A2                                                               |
| 5   | Upload without a business target                      | PASS         | C1                                                               |
| 6   | Metadata of a ready asset                             | PASS         | A1                                                               |
| 7   | Metadata of an unfinished file                        | PASS         | A1                                                               |
| 8   | Metadata during scanning                              | PASS         | H2                                                               |
| 9   | Metadata when failed                                  | PASS         | F2                                                               |
| 10  | Storage internals are not public metadata             | PASS         | K1, A1                                                           |
| 11  | Rename changes only the presentation                  | PASS         | B3, H1                                                           |
| 12  | Retry of a succeeded Action                           | PASS         | A3                                                               |
| 13  | Request hash does not match                           | PASS         | A3, B8                                                           |
| 14  | A provider timeout leaves an unclear commit           | PASS         | A5 (injected)                                                    |
| 15  | Incomplete stored content                             | PASS         | A5, C2                                                           |
| 16  | Metadata-only does not allow download                 | PASS         | B1                                                               |
| 17  | Download after the permission is removed              | PASS         | B4                                                               |
| 18  | An authorized transfer may finish                     | PASS         | B5                                                               |
| 19  | New reconnect after revoke                            | PASS         | B5, F4                                                           |
| 20  | SpiceDB returns DENIED                                | PASS         | B1                                                               |
| 21  | SpiceDB returns NEEDS_APPROVAL                        | PASS         | B3                                                               |
| 22  | SpiceDB returns UNAVAILABLE                           | PASS         | B6 (injected)                                                    |
| 23  | Tenant isolation                                      | PASS         | B1                                                               |
| 24  | Cross-resource scope                                  | PASS         | B7, K2                                                           |
| 25  | Provider does not respond during a download           | PASS         | F1 (injected)                                                    |
| 26  | Provider returns 404 while Core metadata exists       | PASS         | F1 (injected)                                                    |
| 27  | Proven SHA-256 mismatch                               | PASS         | F2 (injected)                                                    |
| 28  | The test labels an injected fault                     | NOT VERIFIED | Case names say CONTROLLED FAULT INJECTION; no test asserts it    |
| 29  | A confirmed asset has V1 revision 1                   | PASS         | C1                                                               |
| 30  | The storage object version is not a business revision | PASS         | C1                                                               |
| 31  | An unfinished asset is not AVAILABLE                  | PASS         | K5, F2                                                           |
| 32  | Catalog Product Current V1 happy path                 | PASS         | CH                                                               |
| 33  | The default `unavailableOwner` proves no integration  | PASS         | CH expects AVAILABLE from Core                                   |
| 34  | A batch with two different assets                     | PASS         | CH, C1                                                           |
| 35  | One owner proof in the batch is missing               | NOT VERIFIED | Unit only: N4                                                    |
| 36  | The owner returns a wrong ResourceRef                 | NOT VERIFIED | Unit only: N3                                                    |
| 37  | No Catalog assignment                                 | NOT VERIFIED | Unit only: N5                                                    |
| 38  | Proven absence of the Core Resource                   | PASS         | CH                                                               |
| 39  | The owner forbids Current                             | NOT VERIFIED | Core refusal: C3. Catalog result unit only: N2                   |
| 40  | Owner or provider unavailable                         | NOT VERIFIED | Core answer: C4. Catalog result unit only: N1                    |
| 41  | Current is not sufficiently verified                  | PASS         | CH                                                               |
| 42  | Catalog has no sufficient owner result                | NOT VERIFIED | Unit only: N4                                                    |
| 43  | A unit test with a fake provider is not E2E           | NOT VERIFIED | No test tells a unit or fake-provider run from an integrated one |
| 44  | The test cannot run because the Core API is missing   | NOT VERIFIED | Does not apply, the API exists. No test                          |
| 45  | Safe and reproducible evidence                        | PASS         | V2, V3                                                           |
| 46  | Another build does not inherit PASS                   | NOT VERIFIED | Reporting rule, no test                                          |
| 47  | The E2E part is ready for the parent acceptance       | BLOCKED      | no real provider or environment                                  |

### #1447

#### #1447: Acceptance criteria

| #   | Item                                                                                  | Status       | Test or reason                                                                                               |
| --- | ------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------ |
| 1   | Inventory of real environments, unknown fields marked                                 | BLOCKED      | no real provider or environment. The inventory below is all `UNKNOWN`                                        |
| 2   | Proven authorized Core write and later read at the provider                           | BLOCKED      | no real provider or environment                                                                              |
| 3   | Effective provider settings and version behaviour fit `core.media_assets`             | BLOCKED      | no real provider or environment                                                                              |
| 4   | The provider stores and returns the same bytes, not only an ACK                       | BLOCKED      | no real provider or environment. Emulator: A1, A5                                                            |
| 5   | Real operating limits of the tested configuration                                     | BLOCKED      | no real provider or environment                                                                              |
| 6   | Timeout, 5xx and network errors are UNAVAILABLE, never `ready` to `failed`            | PASS         | P1, P4, F1, C2                                                                                               |
| 7   | A provider 404 is not ABSENT                                                          | PASS         | F1, P2                                                                                                       |
| 8   | Proven corruption blocks bytes and Current and marks `failed`                         | PASS         | F2, P3                                                                                                       |
| 9   | Same bytes come back after an outage; `failed` does not heal itself                   | PASS         | F1, P1, H3, K8                                                                                               |
| 10  | An unclear upload is recovered as the original intent                                 | PASS         | A4, A5, F3                                                                                                   |
| 11  | A succeeded Action does not rerun; another payload conflicts                          | PASS         | A3                                                                                                           |
| 12  | Retry, backoff and deadline limits read from code, config and provider contract       | NOT VERIFIED | Config only: G4, P4. No test scans for retry or backoff. No provider contract was read                       |
| 13  | A conditional temporary-object cleanup procedure is shown                             | NOT VERIFIED | Written in CORE_MEDIA.md, Recovery; never exercised                                                          |
| 14  | No deletion of confirmed bytes, no DELETE or retention workflow                       | NOT VERIFIED | #1558 has since added disposal (ADR-0042) by its own decision. No test asserts that recovery deletes nothing |
| 15  | Logs correlate and name the error without bytes, credentials or URLs                  | PASS         | K9                                                                                                           |
| 16  | No raw provider URL bypass; credentials grant nothing; tenants isolated               | PASS         | P5, B1, K1                                                                                                   |
| 17  | Fault testability prepared and injected faults labelled                               | NOT VERIFIED | Faults run in F1, P1, P4; no test asserts the labels                                                         |
| 18  | Revision, environment, fingerprint and observed provider behaviour recorded           | BLOCKED      | no real provider or environment                                                                              |
| 19  | #1443, #1446 and #1445 keep their own parts                                           | NOT VERIFIED | Ownership rule, no test                                                                                      |
| 20  | No new module, unproven provider, ACL, V2, UI, CDN, limit, scanner, delete or cutover | NOT VERIFIED | Partial: G2, G5, K4. Delete exists only as #1558 disposal                                                    |
| 21  | GOLD is not readiness; the issue is not closed without evidence                       | NOT VERIFIED | Process rule, no test. The issue is open                                                                     |

#### #1447: Scenarios

| #   | Item                                                            | Status       | Test or reason                                                                                                   |
| --- | --------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| 1   | Provider documented for a real environment                      | BLOCKED      | no real provider or environment                                                                                  |
| 2   | Provider not identified                                         | BLOCKED      | This is the current state; see the inventory                                                                     |
| 3   | Only the Media Assets schema exists                             | NOT VERIFIED | Reporting rule, no test. An adapter exists                                                                       |
| 4   | The Shell attachment route returns unavailable                  | NOT VERIFIED | Reporting rule, no test                                                                                          |
| 5   | Valid connectivity confirms read and write at the real provider | BLOCKED      | no real provider or environment                                                                                  |
| 6   | A complete object is confirmed `ready`                          | PASS         | A1                                                                                                               |
| 7   | A provider ACK alone is not enough                              | PASS         | A5                                                                                                               |
| 8   | A technical storage version is not a business V2                | PASS         | C1                                                                                                               |
| 9   | New bytes do not replace the original file                      | PASS         | B8                                                                                                               |
| 10  | Provider read times out                                         | PASS         | P1, P4                                                                                                           |
| 11  | Provider returns a server error                                 | PASS         | P1                                                                                                               |
| 12  | Long unavailability does not become `failed`                    | PASS         | K10, F1                                                                                                          |
| 13  | Provider returns 404                                            | PASS         | F1                                                                                                               |
| 14  | The provider returns and the same bytes verify                  | PASS         | P1, F1, C4                                                                                                       |
| 15  | SHA-256 does not match                                          | PASS         | F2                                                                                                               |
| 16  | Stored size does not match                                      | PASS         | P2, P3                                                                                                           |
| 17  | A restored network does not repair `failed`                     | PASS         | H3, K8                                                                                                           |
| 18  | Bytes cannot be read, so corruption is not proven               | PASS         | P1, F1                                                                                                           |
| 19  | Timeout after a possible provider write                         | PASS         | A4, A5                                                                                                           |
| 20  | Provider has the object, database commit unclear                | PASS         | F3                                                                                                               |
| 21  | The original operation can be completed                         | PASS         | A5, F3                                                                                                           |
| 22  | The original intent cannot be completed                         | PASS         | H3, K8                                                                                                           |
| 23  | The result is still unclear                                     | PASS         | A5                                                                                                               |
| 24  | Retry of a succeeded Action                                     | PASS         | A3                                                                                                               |
| 25  | Retry with changed bytes                                        | PASS         | A3                                                                                                               |
| 26  | Two concurrent retries                                          | PASS         | F5                                                                                                               |
| 27  | An identified abandoned temporary object is cleaned up          | NOT VERIFIED | Operator procedure, never run                                                                                    |
| 28  | An unclear original Action blocks cleanup                       | NOT VERIFIED | No cleanup code exists; no test                                                                                  |
| 29  | A shared confirmed asset is not deleted                         | NOT VERIFIED | No test that no cleanup removes it; the test that did was pruned. Disposal needs an accepted decision, unit only |
| 30  | A historical accepted file is protected                         | NOT VERIFIED | No test that no cleanup removes it; the test that did was pruned. Disposal needs an accepted decision, unit only |
| 31  | Cleanup meets unverified retention protection                   | NOT VERIFIED | No cleanup code exists; no test                                                                                  |
| 32  | Logging a provider timeout                                      | PASS         | K9                                                                                                               |
| 33  | A metadata reader sees no storage values                        | PASS         | K1, A1                                                                                                           |
| 34  | A storage credential is not a Core download permission          | PASS         | B1                                                                                                               |
| 35  | A missing credential is no fallback                             | PASS         | G6, K7                                                                                                           |
| 36  | A real provider limits transfer                                 | BLOCKED      | no real provider or environment                                                                                  |
| 37  | No retry interval is documented, so none is invented            | NOT VERIFIED | No test asserts that no retry interval is invented; the test that did was pruned. Config only: G4                |
| 38  | A real limit contradicts a needed use                           | BLOCKED      | no real provider or environment                                                                                  |
| 39  | Provider and recovery are verified                              | BLOCKED      | no real provider or environment                                                                                  |
| 40  | Only a fake provider was tested                                 | NOT VERIFIED | Reporting rule, no test                                                                                          |
| 41  | Controlled fault injection is not a real incident               | NOT VERIFIED | Case names carry the label; no test asserts it                                                                   |
| 42  | Provider and Catalog Current are not integrated                 | NOT VERIFIED | Reporting rule, no test. Both exist in code                                                                      |
| 43  | A configuration change invalidates old proof                    | NOT VERIFIED | Reporting rule, no test                                                                                          |

## Provider inventory (#1447 scope 1)

No real provider was identified, so every provider field is unknown. The last column says what the
source code does, which is not evidence about a provider.

| Field                                                  | Real environment         | What the source says                                                                                 |
| ------------------------------------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| Provider type                                          | `UNKNOWN / NOT VERIFIED` | An S3-compatible adapter (SigV4) behind the `ObjectStorage` port                                     |
| Environment                                            | `UNKNOWN / NOT VERIFIED` | No environment with a real provider was inspected                                                    |
| Storage location or namespace                          | `UNKNOWN / NOT VERIFIED` | Configured per deployment; one bucket, fixed Core key prefix                                         |
| Region                                                 | `UNKNOWN / NOT VERIFIED` | Read from `CORE_MEDIA_S3_REGION`                                                                     |
| Addressing                                             | `UNKNOWN / NOT VERIFIED` | `path` or `virtual-host`                                                                             |
| Configuration method                                   | `UNKNOWN / NOT VERIFIED` | `CORE_MEDIA_S3_*` keys from the platform secret and configuration path                               |
| Core runtime consumer and connectivity                 | `UNKNOWN / NOT VERIFIED` | Only the Shell holds the store credential                                                            |
| Credential scope, rotation, provider-side encryption   | `UNKNOWN / NOT VERIFIED` | Requirements are listed in Core Media; none was checked                                              |
| Write and later read                                   | `UNKNOWN / NOT VERIFIED` | Port operations `put`, `get`, `stat`, `holds`, `erase` (disposal only); no URL                       |
| Create-only writes                                     | `UNKNOWN / NOT VERIFIED` | Declared by `CORE_MEDIA_S3_CONDITIONAL_CREATE`, not detected                                         |
| Object version or ETag behaviour                       | `UNKNOWN / NOT VERIFIED` | Version id, else ETag, kept as a technical pin                                                       |
| Object, part and request limits                        | `UNKNOWN / NOT VERIFIED` | S3 protocol: 10,000 parts of at most 5 GiB. Not a product limit                                      |
| Duration, network and ingress limits                   | `UNKNOWN / NOT VERIFIED` | Deployed Worker limits are not measured                                                              |
| Error responses                                        | `UNKNOWN / NOT VERIFIED` | Unavailable, missing object and proven corruption are distinct outcomes                              |
| Retry, backoff and timeout                             | `UNKNOWN / NOT VERIFIED` | The adapter retries nothing; a request timeout only if configured                                    |
| Recovery and cleanup at the provider                   | `UNKNOWN / NOT VERIFIED` | Recovery reads the object back; cleanup is an operator procedure, never run; disposal erases one key |
| Version evidence (revision, configuration fingerprint) | `UNKNOWN / NOT VERIFIED` | The CI record fingerprints emulator settings only                                                    |
| Readiness                                              | `BLOCKED`                | No account for a real provider                                                                       |
