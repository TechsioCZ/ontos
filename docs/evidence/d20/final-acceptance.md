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

### Later runs of `main` on the emulator

Merge-queue runs whose artifact `core-media-evidence-1` was downloaded and read on 25 December 2026. They stand beside the
run above and do not change it. Both used the MinIO emulator, so neither says anything about a provider.

| Field                                            | 22 December 2026                                                           | 25 December 2026                                                           |
| ------------------------------------------------ | -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Commit                                           | `9da4dec866`                                                               | `6c8fa4eeed`                                                               |
| CI run, attempt 1                                | [51072686739](https://github.com/TechsioCZ/ontos/actions/runs/51072686739) | [51845804474](https://github.com/TechsioCZ/ontos/actions/runs/51845804474) |
| Record status                                    | `PASS`                                                                     | `PASS`                                                                     |
| Files, passed, failed, skipped                   | 21, 239, 0, 0                                                              | 21, 239, 0, 0                                                              |
| Content and outcome observations                 | 145 and 1449                                                               | 145 and 1449                                                               |
| Compiled Catalog chain (CH)                      | 1 passed, 78 observations                                                  | 1 passed, 78 observations                                                  |
| Settings fingerprint: chain and S3 suites        | `452f80b8e9c8`                                                             | `452f80b8e9c8`                                                             |
| Settings fingerprint: Shell suites, digest guard | `7c7b919d616b`, `d79e30cea1c2`                                             | `7c7b919d616b`, `d79e30cea1c2`                                             |
| Artifact kept until                              | 2027-03-22                                                                 | 2027-03-25                                                                 |

### Local run of the new Catalog cases, awaiting CI

`CH` now has a second half, `CH2` below, for #2362. It ran on 26 December 2026 on a developer machine: commit
`e931d6dc43` with Catalog, Market Catalog and Shell built from it, PostgreSQL, SpiceDB, the MinIO emulator and
`D20_E2E_REQUIRED=1`. Result: 1 passed, 0 failed, 0 skipped, 192 observations, every one as expected.

An earlier version of the case, at `4ccdea004a` with 207 observations, is not used as proof. It added a file
during the read that Core's answer did not cover, so the missing answer alone explained the 503. The revised
case removes a file, and Core's answer still covers the survivor. With the set revision comparison taken out
of compiled Catalog, the expected refusal shape was missing and the case failed. That log omitted the actual status.

That earlier record has no CI origin or run id and its settings are empty. Its overall verdict is `NOT VERIFIED`.
It predates checks of the forwarded 403, full assignment and target identities, and the same-id foreign tenant.

**Local rerun on 26 December 2026.** The clean build at `b5f8a8b116` used Catalog `0f08b986a0c1`,
Market Catalog `d306ad4860b1` and Shell `5020d661ef23` (build marker prefixes). The local report generated at
`2026-12-26T02:50:06.466Z` used PostgreSQL, SpiceDB, MinIO and `D20_E2E_REQUIRED=1`. Its settings fingerprint
starts with `452f80b8e9c8`. There is no CI run id.

- `catalog-chain` passed once with 283 matching observations. The empty set made no call. Delegation
  succeeded before both Core responses, 403 before the grant and 200 afterwards. Both wrong references
  yielded `RESOURCE_MISMATCH`. Removal during the read gave 503, then the survivor at set revision 3.
- The storage file passed all 100 cases across MinIO and three R2 mock configurations. On MinIO the duplicate
  upload sent 5 MiB and 1 MiB. A separate local run (`s3-8m`, settings `dce28813e7b7`) selected only the two
  create-only tests. Both passed, with 8 MiB and 1 MiB accepted for the multipart write. At each setting
  completion returned 412, preserved the original bytes and left no unfinished upload.

**CH2 promotion rule.** All CH2 results below are local checks awaiting CI. For each row QA must match the commit,
build, run and attempt to a passing `whole:core-media` run with no skips. In that run's `catalog-chain` record,
require nonempty emulator settings and their fingerprint. Check the row's case labels and expected and observed
values, including the original Core responses, injected faults and recovery reads where applicable. One green
test or a count cannot show that every branch ran.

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
  from reading the cited test within its stated scope. The run under Final proof executed an older base.
  The pull request's required checks run these suites again. A result applies only to the tested revision.
- `FAIL`: executed and violated.
- `BLOCKED`: the item asks for a real object store provider or environment, and there is none.
- `NOT VERIFIED` covers missing assertions, unit-only evidence for integrated behaviour and cases awaiting CI.

No result is a claim about Cloudflare R2, Wasabi or any other provider.

**Scope corrections, 26 December 2026.** The dated runs above keep their own results. In the case tables,
Current revision 1 applies when `AVAILABLE`. A `ready` row can still have an unavailable store or changed pin
(C2, C4). F2 starts at HTTP 200 and aborts without a clean end. Clients must discard partial bodies.
These results do not establish zero bytes before verification. Any stronger per-client guarantee awaits the
#2361 owners and evidence. K9 injected a server error, and B1 used a person without rights. The timeout log
and use of storage credentials at Core remain unverified. P6 hangs a PUT before the proxy forwards it.
A4 and A5 drop the reply after a commit. Neither shows a timeout after a committed write.

### Totals

| Issue | PASS | FAIL | BLOCKED | NOT VERIFIED | Items |
| ----- | ---- | ---- | ------- | ------------ | ----- |
| #1445 | 38   | 0    | 6       | 10           | 54    |
| #1446 | 49   | 0    | 3       | 17           | 69    |
| #1447 | 29   | 0    | 12      | 23           | 64    |
| Total | 116  | 0    | 21      | 50           | 187   |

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
| CH2 | scripts/integration core-media-catalog-handoff | Additional checks in the same case, including refusal, company and faults         |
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
| P6  | core integration upload-edge                   | recovers the same asset after a provider outage, a hang and an answer lost        |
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
| N6  | catalog unit catalog-document-current-read     | is unavailable when an assignment was removed meanwhile                           |
| N7  | catalog unit catalog-document-current-read     | asks Core for the exact assigned refs with no transaction open                    |
| N8  | catalog unit catalog-document-current-read     | fails the whole read safely when Core is absent, rejected or unavailable          |

### Catalog Current, by where each case ran

CH ran compiled Catalog against the Shell. CH2 adds the checks below. C3 and C4 use the real Shell receiver
with a substitute consumer and in-process delegation. N1 to N8 run Catalog with scripted owner answers.
N1 maps three negative states and exercises no object store. `fault` denotes controlled fault injection.
CH2 compares the requested target and full assigned reference for each entry, even without Current.
Only identity matches, outcomes and counts enter the record.

| Case                                      | Compiled Catalog                                                                        | Shell with a stand-in consumer   | Catalog unit              |
| ----------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------- | ------------------------- |
| Available, reserved only, never issued    | CH in CI, `AVAILABLE`, `CURRENT_UNVERIFIED`, `ABSENT`                                   | C3                               | N7 positive, N1 negatives |
| No assignment                             | CH2 empty set, no delegation or Core call                                               | none                             | N5                        |
| Requester may not ask for Current         | CH2 delegation succeeds, Core 403 and every file `FORBIDDEN`, then Core 200 after grant | C3 refused call                  | N2                        |
| Another company selected                  | CH2 `ABSENT`, visible for its own company or with none selected                         | C3 tenant-wide and other company | none                      |
| Core unreachable                          | CH2 fault, relay 503 without contacting Core, Catalog 503 then recovery                 | none                             | N8 scripted call failure  |
| Object store unreachable for one file     | CH2 fault, `UNAVAILABLE` alongside `AVAILABLE`, then recovery                           | C4 fault, `UNAVAILABLE`          | N1 state only             |
| Stored content replaced, same length      | CH2 fault, `CURRENT_UNVERIFIED` alongside `AVAILABLE`                                   | C4 fault, `CURRENT_UNVERIFIED`   | N1 state only             |
| Core's answer lacks one file              | CH2 fault, 503, no file named                                                           | none                             | N4                        |
| Another file or same id in another tenant | CH2 fault, `RESOURCE_MISMATCH` alongside `AVAILABLE`                                    | none                             | N3                        |
| Assignment removed during owner call      | CH2 fault, 503, next read has only the survivor at set revision 3                       | none                             | N6                        |

The emulator returns an ETag, so "content replaced" is found by the pin recorded at confirm. A file confirmed without a
pin is the subject of #2360 and is not covered here.

#### Core Media integrity (#2360, #2361): how to read the results above

**#2360 and #2361 remain pending integrated verification.** This applies to the rows on replaced content and
unavailable files above, and to every later row that cites them.

- Current and document approval require the confirmed size and positive evidence of the original object. A store
  whose ETags are not qualified through `CORE_MEDIA_S3_ETAG_IDENTITY` answers `CURRENT_UNVERIFIED`. The emulator
  proofs set it for the emulator only, which says nothing about a deployed store.
- An ordinary HEAD checks metadata only. Opening a link or reconnecting requires a new access decision.
- A 200 can precede a failed body, even if no bytes reach the client. Waiting consumers must discard incomplete
  data. A progressive renderer may already have displayed a prefix.
- A stable mismatch proved during an authorized read can lead to the integrity Action. Anonymous reads do not write
  findings. Confirm the outcome from the tenant's row, invocation and audit before retrying.
- Historical emulator evidence cannot establish deployment identity guarantees or enrollment.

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
| 10  | Size or digest mismatch prevents a complete download                                     | PASS         | P3 checks both. F2 also checks CURRENT_UNVERIFIED after a digest mismatch                                                                                               |
| 11  | One Current V1 with `revision = 1` when AVAILABLE                                        | PASS         | C1                                                                                                                                                                      |
| 12  | The Catalog port reaches the Core owner and answers AVAILABLE                            | PASS         | CH                                                                                                                                                                      |
| 13  | Owner port covers several refs and tests missing or mismatched evidence                  | NOT VERIFIED | CH covers several refs. CH2, N3 and N4 cover missing or wrong evidence                                                                                                  |
| 14  | ABSENT, FORBIDDEN, UNAVAILABLE, CURRENT_UNVERIFIED and the Catalog states                | NOT VERIFIED | CH2. OWNER_CHECK_REQUIRED gives 503. See C2, C3 and N1 to N4                                                                                                            |
| 15  | #1447 delivered evidence about the real provider                                         | BLOCKED      | no real provider or environment                                                                                                                                         |
| 16  | No invented size limit, type allowlist or mandatory scanner                              | PASS         | K4, K6                                                                                                                                                                  |
| 17  | Catalog ownership, history and upload without a business target hold                     | PASS         | CH, C1                                                                                                                                                                  |
| 18  | Results tie to a revision and configuration without secrets; unrun is not PASS           | PASS         | Historical emulator record only (Final proof)                                                                                                                           |
| 19  | No DMS store, own ACL, UI, search, preview, V2, bulk, delete or CDN                      | NOT VERIFIED | No test for store, own ACL, UI, search, preview, bulk or CDN. Only the port surface (G2) and the Current wire fields (G5) are asserted. Delete exists as #1558 disposal |
| 20  | #1445 stays open until implementation, E2E and provider evidence exist                   | NOT VERIFIED | Process rule, no test. The issue is open                                                                                                                                |

#### #1445: Scenarios

| #   | Item                                                    | Status       | Test or reason                                                                      |
| --- | ------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------- |
| 1   | E2E confirmed bytes                                     | PASS         | A1                                                                                  |
| 2   | A database row without verified bytes is not acceptance | PASS         | K3, A1                                                                              |
| 3   | Two independent uploads of one file                     | PASS         | A2                                                                                  |
| 4   | No business target required                             | PASS         | C1                                                                                  |
| 5   | Metadata during scanning                                | PASS         | H2                                                                                  |
| 6   | Metadata after failed                                   | PASS         | F2                                                                                  |
| 7   | Ordinary metadata has no storage secrets                | PASS         | K1, A1                                                                              |
| 8   | Retry of a confirmed Action                             | PASS         | A3                                                                                  |
| 9   | Unclear write at a provider timeout                     | PASS         | P6 hangs PUT, gets 503 and uploaded, then 200 on retry                              |
| 10  | Conflicting retry with other bytes                      | PASS         | A3                                                                                  |
| 11  | Metadata-only principal cannot download                 | PASS         | B1                                                                                  |
| 12  | Download permission removed                             | PASS         | B4                                                                                  |
| 13  | An authorized stream may finish                         | PASS         | B5                                                                                  |
| 14  | Foreign tenant                                          | PASS         | B1                                                                                  |
| 15  | SpiceDB unavailable                                     | PASS         | B6 (injected)                                                                       |
| 16  | SpiceDB answers DENIED or NEEDS_APPROVAL                | PASS         | B1, B3                                                                              |
| 17  | Existing metadata and provider outage                   | PASS         | F1 (injected)                                                                       |
| 18  | Provider 404 for existing metadata                      | PASS         | F1 (injected)                                                                       |
| 19  | Proven SHA-256 mismatch                                 | PASS         | F2 (injected)                                                                       |
| 20  | A real Product attachment gets Current V1               | PASS         | CH                                                                                  |
| 21  | A fallback `unavailableOwner` is not a finished binding | PASS         | CH expects AVAILABLE from Core                                                      |
| 22  | Two assigned references                                 | PASS         | CH, C1                                                                              |
| 23  | Proof for one of two assets is missing                  | NOT VERIFIED | CH2 and N4                                                                          |
| 24  | Wrong owner identity                                    | NOT VERIFIED | CH2 and N3                                                                          |
| 25  | Owner Current is forbidden                              | NOT VERIFIED | CH2, C3 (Shell refusal) and N2                                                      |
| 26  | Owner Current is unverified                             | PASS         | CH                                                                                  |
| 27  | Owner is unavailable                                    | NOT VERIFIED | CH2 and C4 inject a store outage. N1 maps the state. N8 scripts a failed owner call |
| 28  | Owner proves absence                                    | PASS         | CH                                                                                  |
| 29  | The real provider is missing                            | BLOCKED      | This is the current state; see the inventory                                        |
| 30  | A practical provider limit                              | BLOCKED      | no real provider or environment                                                     |
| 31  | Safe evidence without files or credentials              | PASS         | V2, V3                                                                              |
| 32  | Only unit tests exist                                   | NOT VERIFIED | No test tells a unit or fake-provider run from an integrated one                    |
| 33  | Only an unrelated build was proven                      | NOT VERIFIED | Reporting rule, no test                                                             |
| 34  | All mandatory parts are proven                          | BLOCKED      | #1447 provider evidence                                                             |

### #1446

#### #1446: Acceptance criteria

| #   | Item                                                                             | Status       | Test or reason                                                                                  |
| --- | -------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------- |
| 1   | Authorized single-file upload with a real object provider                        | BLOCKED      | no real provider or environment                                                                 |
| 2   | One identity; same bytes, size and SHA-256 from input to download                | PASS         | A1                                                                                              |
| 3   | Independent uploads differ; retry, conflict and timeout add nothing              | PASS         | A2, A3, A5, P6                                                                                  |
| 4   | Metadata states, no storage keys, metadata-only gets no bytes                    | PASS         | A1, H2, F2, B1                                                                                  |
| 5   | Rename has its own permission and keeps name, content, id and V1                 | PASS         | B2, B3, H1                                                                                      |
| 6   | The gate proves ALLOWED and every refusal, revoke and isolation, no bypass       | PASS         | B1, B3, B4, B6, B7, P5                                                                          |
| 7   | Running stream and new reconnect or Range                                        | PASS         | B5                                                                                              |
| 8   | A mismatch aborts the download. A provider 404 and an outage differ from absence | PASS         | F1, F2, C2                                                                                      |
| 9   | Exactly one V1 when AVAILABLE                                                    | PASS         | C1                                                                                              |
| 10  | The production Catalog port is connected to the Core owner                       | PASS         | CH                                                                                              |
| 11  | Two refs in one request, missing evidence, wrong ref, revalidation               | NOT VERIFIED | CH covers two refs. CH2, N3, N4 and N6 cover faults                                             |
| 12  | Owner states and Catalog MISMATCH and CHECK_REQUIRED                             | NOT VERIFIED | CH2 with C2, C3 and N1 to N4                                                                    |
| 13  | A new asset B changes neither P to A nor history; no business target             | PASS         | CH, C1                                                                                          |
| 14  | The emulator run records revision, run, environment, values and artifacts        | PASS         | Historical emulator record only (Final proof)                                                   |
| 15  | Provider readiness verified with #1447                                           | BLOCKED      | no real provider or environment                                                                 |
| 16  | The tests claim no DMS, V2, CDN, delete, new engine or cutover                   | NOT VERIFIED | Partial: G2, G5. #1558 added delete separately. No test for DMS, V2, new engine, CDN or cutover |
| 17  | #1446 is not closable before the evidence exists                                 | NOT VERIFIED | Process rule, no test. The issue is open                                                        |

#### #1446: D22 addendum

| #     | Item                                                                                | Status       | Test or reason                                                           |
| ----- | ----------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------ |
| D22-1 | The document owner workload gets exact bytes and link, and D22 gets the same pin    | NOT VERIFIED | Bytes and link: D1. The handoff into D22 was not checked for this record |
| D22-2 | Cross-tenant, other id, metadata-only and impersonated callers are refused          | PASS         | Core access only. D1, D2, B1                                             |
| D22-3 | Outage or revoke before a new transfer stops it; a running one follows the old rule | PASS         | Core transfer only. D2, F1, B5                                           |
| D22-4 | No new producer for unapproved attachments; approved form has owner policy          | NOT VERIFIED | No test in this record                                                   |
| D22-5 | Proof separates real Core bytes from a D22 transport double                         | NOT VERIFIED | Separate Core and simulated transport runs only                          |

**Pointer for #1682.** The joint LINK journey is `NOT RUN`. D22-2 and D22-3 cover Core controls only.
No row demonstrates recipient-exclusive access, D22 delivery or a live provider.

| Part                | Evidence and limit                                                                                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core                | D1 and D2 exercise the linked asset and module credential. D1 checks fresh session rights and revocation when opening the link.                                                                                                          |
| Catalog             | CH and CH2 read assignments and Current. [#1791](../../../app/docs/evidence/1773/1791.md) covers the disclosure gate with a substitute assignment and Core answer.                                                                       |
| D21, Communications | `communicationsProductionOwnerPortsLive` supplies `catalogDocumentOwnerTransportLive`. The `catalog-document-owner` tests exercise links, pinning and retry with substitutes for Catalog, recipient, Privacy, release and provider HTTP. |
| D22, transport      | Those tests include the Messaging Adapter with simulated provider HTTP. They establish neither a joined handoff from deployed owners nor delivery.                                                                                       |

The [approved registry](../../../app/verticals/communications/src/domain/catalog/approved-registry.ts) contains no
message type with a document policy. Once the product owner, document owner and D21 approve and activate a
LINK type, use #1409, #1791, #1666, #1667 and #1680 to follow the same document, Asset V1, revision, recipient, scope
and form through authorized Catalog and Core calls, D21 preparation and D22 entry. Verify retry cannot redirect it.
Report handoff, substituted transport and delivery separately. Ordinary upload and download can proceed independently.
No synthetic type or recipient right is added. Attachments (#1668) remain LATER.

#### #1446: Scenarios

| #   | Item                                                  | Status       | Test or reason                                                                      |
| --- | ----------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------- |
| 1   | A real confirmed file can be downloaded               | PASS         | A1                                                                                  |
| 2   | A database row alone is not E2E                       | PASS         | K3, A1                                                                              |
| 3   | Two uploads of the same name                          | PASS         | A2                                                                                  |
| 4   | Two uploads of the same bytes                         | PASS         | A2                                                                                  |
| 5   | Upload without a business target                      | PASS         | C1                                                                                  |
| 6   | Metadata of a ready asset                             | PASS         | A1                                                                                  |
| 7   | Metadata of an unfinished file                        | PASS         | A1                                                                                  |
| 8   | Metadata during scanning                              | PASS         | H2                                                                                  |
| 9   | Metadata when failed                                  | PASS         | F2                                                                                  |
| 10  | Storage internals are not public metadata             | PASS         | K1, A1                                                                              |
| 11  | Rename changes only the presentation                  | PASS         | B3, H1                                                                              |
| 12  | Retry of a succeeded Action                           | PASS         | A3                                                                                  |
| 13  | Request hash does not match                           | PASS         | A3, B8                                                                              |
| 14  | A provider timeout leaves an unclear commit           | PASS         | P6 hangs PUT. A5 loses a committed reply                                            |
| 15  | Incomplete stored content                             | PASS         | A5, C2                                                                              |
| 16  | Metadata-only does not allow download                 | PASS         | B1                                                                                  |
| 17  | Download after the permission is removed              | PASS         | B4                                                                                  |
| 18  | An authorized transfer may finish                     | PASS         | B5                                                                                  |
| 19  | New reconnect after revoke                            | PASS         | B5, F4                                                                              |
| 20  | SpiceDB returns DENIED                                | PASS         | B1                                                                                  |
| 21  | SpiceDB returns NEEDS_APPROVAL                        | PASS         | B3                                                                                  |
| 22  | SpiceDB returns UNAVAILABLE                           | PASS         | B6 (injected)                                                                       |
| 23  | Tenant isolation                                      | PASS         | B1                                                                                  |
| 24  | Cross-resource scope                                  | PASS         | B7, K2                                                                              |
| 25  | Provider does not respond during a download           | PASS         | F1 (injected)                                                                       |
| 26  | Provider returns 404 while Core metadata exists       | PASS         | F1 (injected)                                                                       |
| 27  | Proven SHA-256 mismatch                               | PASS         | F2 (injected)                                                                       |
| 28  | The test labels an injected fault                     | NOT VERIFIED | Case names say CONTROLLED FAULT INJECTION; no test asserts it                       |
| 29  | An AVAILABLE asset has V1 revision 1                  | PASS         | C1                                                                                  |
| 30  | The storage object version is not a business revision | PASS         | C1                                                                                  |
| 31  | An unfinished asset is not AVAILABLE                  | PASS         | K5, F2                                                                              |
| 32  | Catalog Product Current V1 happy path                 | PASS         | CH                                                                                  |
| 33  | The default `unavailableOwner` proves no integration  | PASS         | CH expects AVAILABLE from Core                                                      |
| 34  | A batch with two different assets                     | PASS         | CH, C1                                                                              |
| 35  | One owner proof in the batch is missing               | NOT VERIFIED | CH2 and N4                                                                          |
| 36  | The owner returns a wrong ResourceRef                 | NOT VERIFIED | CH2 and N3                                                                          |
| 37  | No Catalog assignment                                 | NOT VERIFIED | CH2 and N5                                                                          |
| 38  | Proven absence of the Core Resource                   | PASS         | CH                                                                                  |
| 39  | The owner forbids Current                             | NOT VERIFIED | CH2, C3 (Shell refusal) and N2                                                      |
| 40  | Owner or provider unavailable                         | NOT VERIFIED | CH2 and C4 inject a store outage. N1 maps the state. N8 scripts a failed owner call |
| 41  | Current is not sufficiently verified                  | PASS         | CH                                                                                  |
| 42  | Catalog has no sufficient owner result                | NOT VERIFIED | CH2 and N4                                                                          |
| 43  | A unit test with a fake provider is not E2E           | NOT VERIFIED | No test tells a unit or fake-provider run from an integrated one                    |
| 44  | The test cannot run because the Core API is missing   | NOT VERIFIED | Does not apply, the API exists. No test                                             |
| 45  | Safe and reproducible evidence                        | PASS         | V2, V3                                                                              |
| 46  | Another build does not inherit PASS                   | NOT VERIFIED | Reporting rule, no test                                                             |
| 47  | The E2E part is ready for the parent acceptance       | BLOCKED      | no real provider or environment                                                     |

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
| 8   | Corrupt downloads cannot finish. Recorded failure ends AVAILABLE                      | PASS         | F2, P3                                                                                                       |
| 9   | Same bytes come back after an outage; `failed` does not heal itself                   | PASS         | F1, P1, H3, K8                                                                                               |
| 10  | An unclear upload is recovered as the original intent                                 | PASS         | A4, A5, F3                                                                                                   |
| 11  | A succeeded Action does not rerun; another payload conflicts                          | PASS         | A3                                                                                                           |
| 12  | Retry, backoff and deadline limits read from code, config and provider contract       | NOT VERIFIED | Config only: G4, P4. No test scans for retry or backoff. No provider contract was read                       |
| 13  | A conditional temporary-object cleanup procedure is shown                             | NOT VERIFIED | Written in CORE_MEDIA.md, Recovery; never exercised                                                          |
| 14  | No deletion of confirmed bytes, no DELETE or retention workflow                       | NOT VERIFIED | #1558 has since added disposal (ADR-0042) by its own decision. No test asserts that recovery deletes nothing |
| 15  | Server-error logs carry redacted references and no bytes, credentials or URLs         | PASS         | K9                                                                                                           |
| 16  | No raw provider URL bypass; credentials grant nothing; tenants isolated               | NOT VERIFIED | P5, B1, K1 cover anonymous storage reads, people and metadata. See S34                                       |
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
| 19  | Timeout after a possible provider write                         | NOT VERIFIED | P6 hangs before forwarding. A4 and A5 cut the reply                                                              |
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
| 32  | Logging a provider timeout                                      | NOT VERIFIED | K9 logs a server error. P4 checks timeout behaviour only                                                         |
| 33  | A metadata reader sees no storage values                        | PASS         | K1, A1                                                                                                           |
| 34  | A storage credential is not a Core download permission          | NOT VERIFIED | B1 checks people without rights                                                                                  |
| 35  | A missing credential is no fallback                             | PASS         | G6, K7                                                                                                           |
| 36  | A real provider limits transfer                                 | BLOCKED      | no real provider or environment                                                                                  |
| 37  | No retry interval is documented, so none is invented            | NOT VERIFIED | No test asserts that no retry interval is invented; the test that did was pruned. Config only: G4                |
| 38  | A real limit contradicts a needed use                           | BLOCKED      | no real provider or environment                                                                                  |
| 39  | Provider and recovery are verified                              | BLOCKED      | no real provider or environment                                                                                  |
| 40  | Only a fake provider was tested                                 | NOT VERIFIED | Reporting rule, no test                                                                                          |
| 41  | Controlled fault injection is not a real incident               | NOT VERIFIED | Case names carry the label; no test asserts it                                                                   |
| 42  | Provider and Catalog Current are not integrated                 | NOT VERIFIED | Reporting rule, no test. Both exist in code                                                                      |
| 43  | A configuration change invalidates old proof                    | NOT VERIFIED | Reporting rule, no test                                                                                          |

## Open rows: owner and resume condition

Every row above that is not `PASS` is in one of these groups. Owners are roles; no person has been named. C is an acceptance
criterion, S a scenario.

| Group                              | Rows                                                                                                 | Status       | Owner                                 | Substitute used so far                                    | Resume when                                                                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real provider and environment      | #1445 C2, C9, C15, S29, S30, S34; #1446 C1, C15, S47; #1447 C1 to C5, C18, S1, S2, S5, S36, S38, S39 | BLOCKED      | Operations and QA                     | MinIO emulator and the R2-behaviour mock                  | A provider, an isolated environment and a responsible person are named for #1447, and the [runbook](../../runbooks/core-media-real-provider-acceptance.md) was run on a named build |
| Catalog cases waiting for CI       | #1445 C13, C14, S23 to S25, S27; #1446 C11, C12, S35 to S37, S39, S40, S42                           | NOT VERIFIED | QA                                    | The local run above                                       | QA checks each case under the CH2 promotion rule above                                                                                                                              |
| Timeout logs and access            | #1447 C16, S19, S32, S34                                                                             | NOT VERIFIED | QA and Core Media                     | P6 hang, K9 server error, B1 human access                 | Test a timeout after the write, redacted timeout logging and Core refusal of a storage credential alone                                                                             |
| Document in a message              | #1446 D22-1, D22-4, D22-5                                                                            | NOT VERIFIED | Product owner, document owner and D21 | Doubles on both sides of the message                      | A LINK type is approved and activated and the joint journey above runs                                                                                                              |
| Retry limits and temporary objects | #1447 C12 to C14, S27 to S31, S37                                                                    | NOT VERIFIED | Operations, with the Core Media owner | Configuration tests only; the cleanup procedure never ran | The provider's own limits were read and measured, and the cleanup procedure was approved and tried on test objects                                                                  |
| Labels of injected faults          | #1446 S28; #1447 C17, S41                                                                            | NOT VERIFIED | QA                                    | Case names; CH2 also records which gateway fault hit      | QA accepts the labels by reading them, or asks for a test                                                                                                                           |
| What was left out of scope         | #1445 C19; #1446 C16; #1447 C20                                                                      | NOT VERIFIED | QA                                    | Partial guard tests                                       | QA accepts the scope by review, or asks for a test                                                                                                                                  |
| Reporting and process rules        | #1445 C20, S32, S33; #1446 C17, S43, S44, S46; #1447 C19, C21, S3, S4, S40, S42, S43                 | NOT VERIFIED | QA                                    | None; they are rules for the reader                       | QA applies them when it signs off the issue                                                                                                                                         |

Decisions that this record needs and does not make:

- **Catalog and QA:** may #1445 accept the SDK call in place of the removed `CatalogDocumentOwnerAvailabilityPort`? The
  person directing D20 approved the deviation on 2026-11-26
  ([Core Media](../../../app/docs/architecture/CORE_MEDIA.md#recorded-decisions)); QA's acceptance is not recorded.
- **Product owner and QA:** does that day's decision about the reserve answer clarify the GOLD wording? The reserve answers
  with an id while the asset is `uploaded`. That id is a provisional reference which no reader can use. **An upload
  succeeded only when the answer is `ready`,** after the write, the read-back and the check of size and SHA-256.
- **Operations, Privacy and the data owner:** the scope of backups, acceptable loss, who restores, and how long each copy
  is kept or when it is erased (#1557, #1558, #1792). Needed before private documents, not for a run on synthetic files.
- **Restore drill (BLOCKED).** Operations and QA must demonstrate the [held restore](../../runbooks/core-media-real-provider-acceptance.md#4-restore).
  Rolling both stores back before disposal can make deleted media verify and become readable again. Require the
  complete independent record of disposals, restrictions and revocations from Operations, Privacy and the data
  owner. Replay under hold and verify again before release. The Shell restore tests simulate one store at
  a time. D27 owns the separate #2376 withdrawal and exclusion drill with D25 confirming Registry and public
  HTTP. Neither drill closes the other.
- **Production cutover** is a separate decision. No result here authorizes it.

The conditions a store and its credential must meet are in
[Core Media](../../../app/docs/architecture/CORE_MEDIA.md#before-storing-private-business-documents). No row here says that
they were met anywhere: CI and local runs use the emulator's root credential.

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
