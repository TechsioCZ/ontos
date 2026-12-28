# Runbook: Core Media acceptance run against a real object store

For #2363 and #1447. Background: [`CORE_MEDIA.md`](../../app/docs/architecture/CORE_MEDIA.md), "S3 provider
configuration", "Provider test matrix and the opt-in real-endpoint run" and "Restore protection and reconciliation".
Results go to [D20 final acceptance](../evidence/d20/final-acceptance.md).

**Operator only. Never executed.** No provider, bucket or environment has been named. CI and agents must not run
this procedure. Success does not authorize a production cutover.

## 1. Before anything is written

Do not start while one of these is open. Record who answered each, and when.

| Needed                                                                             | From                             |
| ---------------------------------------------------------------------------------- | -------------------------------- |
| The provider, an isolated test environment and the person responsible for the run  | Operations and QA                |
| A named build that contains the changes of #2360, #2361 and #2362                  | Release owner                    |
| A bucket created for this run only, with `-d20-test` in its name, holding no data  | Operations                       |
| A credential that reaches this bucket only                                         | Operations                       |
| Separate, dedicated system principals for integrity and Catalog document downloads | Administrator of the test tenant |
| An uploader and a second, authorized reader in the same test tenant                | Administrator of the test tenant |

Use synthetic files only. Private documents also need the backup, retention and erasure decisions of #1557, #1558 and
#1792 (Operations, Privacy and the data owner).

Check the isolation and record each answer. Stop at the first "no".

1. The bucket is empty, private and blocked from public access. No other environment names it.
2. Verify the policy restricts the credential to this bucket with the [required permissions](../../app/docs/architecture/CORE_MEDIA.md#s3-provider-configuration).
   Without the list permission a provider may answer `403` for a missing object, and no erasure can be proven.
3. Encryption at rest is on for objects, replicas and backups. Record how it was checked.
4. The endpoint is the final regional `https` origin, not one that redirects.

## 2. The provider suite

It writes to the bucket and attempts to remove only the keys it recorded. Supply the credential through the shell's
secret mechanism. Never write it to a file, a command line or the record. Configure `CORE_MEDIA_S3_ENDPOINT`,
`_BUCKET`, `_REGION`, `_ADDRESSING_STYLE`, `_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY`. Before running from `app/`,
check the effective `CORE_MEDIA_S3_PART_SIZE_BYTES` (default 5 MiB). The duplicate upload sends one part plus
1 MiB. Confirm the test host and provider can handle that size.

```sh
CORE_MEDIA_S3_ALLOW_REMOTE=1 CORE_MEDIA_S3_CONDITIONAL_CREATE=supported \
  mise exec -- pnpm --filter @app/core-runtime test:s3-provider
```

Leave `D20_E2E_REQUIRED` unset. The provider's results are the suites whose title ends in
`[S3-compatible emulator (MinIO), NOT R2, or the REMOTE endpoint when opted in]`. The title is the same for both, so
confirm which store was used: the output must contain the warning `REMOTE RUN: the S3 provider suite will WRITE to the real
endpoint of configuration <fingerprint>`. Without it those suites did not run against the provider. Recorded observations
name it `remote endpoint`. The suites with `MOCK` in the title say nothing about the provider.

- **Create-only writes.** Require both duplicate refusals on existing disposable keys, one conditional PUT and one conditional multipart
  completion (`If-None-Match: *`). Record the two accepted part sizes, the completion precondition failure
  (`ObjectStorageObjectExists`), unchanged original bytes in both cases and no unfinished upload. If the multipart
  exchange is missing, leave it `NOT VERIFIED` until exercised at this setting. Record a failing test as `FAIL`.
  Diagnose access, listing and network errors separately. Only an observed replacement proves an overwrite.
  Require both proofs before deploying with `supported`. Never onboard confidential files in `unsupported` mode.
- **Object identity.** Record whether the pin comes from a version ID or an ETag, whether GET and HEAD agree and
  whether different same-length bytes change it. The small and multipart round trips assert specific unversioned
  ETag formats. Keep any failures and evaluate a versioned service separately with its actual version IDs.
- **Skipped on a real endpoint:** every `CONTROLLED FAULT` case and the recovery cases that use the fault proxy, which
  accepts only loopback, and the versioned and locked bucket cases of `core-media-s3-erase`, which create buckets of
  their own. Record them as `NOT VERIFIED` for this provider. The emulator result does not replace them.
- Keep every `S3 run cleanup` line. Each remote suite logs its own and so does each mock, so the last line may belong to a
  mock. `failed` above zero in any of them needs a check. In every case list the bucket afterwards, with versions and
  unfinished uploads: it must be empty. Remove what is left and record it.

Use only a dedicated disposable emulator for the Shell end-to-end suites and `core-media-catalog-handoff`. They
inject faults and overwrite objects. A loopback address can forward traffic elsewhere, so verify isolation separately.

## 3. The journey on the named build

Use the deployed HTTP routes, database, SpiceDB and isolated store. Record effective principals by role, tenant,
company selection, asset scope and actual Core and SpiceDB decisions for each case. Use company-less assets.

- The reserver needs upload and confirm. The second person needs download, metadata, Catalog document Current
  and Core Current. Ask Current through Catalog with the person's delegated rights. An authorized Catalog user
  assigns the document and a person with link-change and download rights links it.
- Verify exactly one active `system` principal bound only to `core.media.integrity` in this tenant (#1800).
  Verify a separate such principal for `core.media.catalog-document-download` and the installed Catalog module
  credential. Record the workload decision separately from the person's rights.

| #   | Do                                                                                                       | Expect                                                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1   | Reserve A with its size and SHA-256                                                                      | One provisional id, `uploaded`. No usable file yet                                                                           |
| 2   | Assign A as a Product or Variant document. As the reader, GET A and ask for Current before sending bytes | GET 409 and `CURRENT_UNVERIFIED` for A                                                                                       |
| 3   | As the reserver, PUT the bytes to the original id                                                        | `ready` only after read-back matches the reserved size and SHA-256                                                           |
| 4   | As the reader, download A to completion                                                                  | HTTP 200, original size and SHA-256                                                                                          |
| 5   | Re-read the same Catalog target and assignment                                                           | `AVAILABLE`, exact owner, type, tenant and asset id, revision 1                                                              |
| 6   | Repeat the same reserve as the same person with the same key and payload                                 | Original id, one asset                                                                                                       |
| 7   | Independently upload identical bytes with a new reserve key                                              | Different id, `ready`, A unchanged                                                                                           |
| 8   | Lose the answer on another upload and recover as described below                                         | One seal on the original id. The reader downloads exactly the original bytes                                                 |
| 9   | Check the linked document on A as described below (#2360)                                                | A positive control and separate refusals when proof is lost or differs                                                       |
| 10  | Interrupt store access for A, then restore it                                                            | GET 503 and Current `UNAVAILABLE`, unchanged `ready` row. Afterwards GET 200 with the original bytes and Current `AVAILABLE` |

**Lost answer (8).** Witness the provider commit. Drop the provider reply and prevent immediate read-back.
Capture the server's retryable 503 before dropping that response on the client connection. Verify the row is
still `uploaded` and an authorized GET returns 409. Restore access and have the reserver call
`POST /core/actions/confirm-asset` on the same reference with a fresh attempt key. Witness the provider GET,
size and SHA-256 comparison and one transition to `ready`. Replay that successful confirm with its key and
compare replies and row count. A disconnect before commit or after sealing cannot prove this recovery.

**Linked document (9).** Create an active `LINK` between A and the exact active `DOCUMENT` assignment through
`POST /core/actions/change-document-link`. Require a matching stored pin, Current V1 and a successful
`statOnly` check (204) from Catalog on `/core/media/document-downloads`. For disclosure, verify the HTTPS
`ONTOS_DOCUMENT_LINK_BASE_URL` and the handoff worker's `commerce.catalog.communications-document-disclosure`
binding. Require `APPROVED` for A, revision 1. A fresh open checks the person's current rights.
With length unchanged and no equivalent proof, exercise absent recorded pin, missing provider pin and changed
pin separately. Use reversible faults and record which evidence was substituted. Each must give
`CURRENT_UNVERIFIED`, no positive document check, no `APPROVED` and no write of `failed`. Restore the control.
Leave each unexercised check open, including disclosure if the authorized caller is unavailable. Do not
activate a message type for this drill.

Label cases 8, 9 (faults), 10 and the destructive cases below **controlled fault injection**. Record the largest file
tried, effective part size, durations, attempts, backoff, deadlines, timeouts and throttling. Base retry budgets,
deadlines and `CORE_MEDIA_S3_REQUEST_TIMEOUT_MS` on measurements. No business size limit follows.

## 4. Restore

Run this drill **before** leaving any file missing or failed. Follow the [Core Media restore procedure](../../app/docs/architecture/CORE_MEDIA.md#restore-protection-and-reconciliation)
for the hold, manifest, decisions and release.

1. Operations and QA record A's size and digest and prepare two more confirmed assets. Use the
   [authorized disposal procedure](../../app/docs/architecture/CORE_MEDIA.md#content-disposal) for one before
   backing up **both** stores and the other afterwards. Require `succeeded` for each and retain both decisions
   outside both stores.
2. Restore with the same endpoint and bucket under `CORE_MEDIA_RESTORE_HOLD` before serving traffic. Confirm the
   hold and check authorized download and metadata of A return 503 and Current returns `UNAVAILABLE`.
3. Export the complete tenant manifest and run `mise exec -- pnpm media:verify-restored < manifest.jsonl`.
   Expect A `verified` and the first disposal `erased`. **Rolling back both stores can lose both the second
   decision and its marker. Deleted media can then verify and become readable on release.**
4. Keep the hold if the independent record is incomplete. Operations, Privacy and the data owner must reconcile
   every disposal, restriction and revocation against it (#1557, #1558, #1792). Replay the second decision under
   hold even if that file verified. Require `succeeded`, re-export the complete manifest and rerun verification.
   Require exit 0, A `verified`, both disposals `erased` and every asset accounted for.
5. Only after reconciliation, record the release reference and lift the hold. Require a fresh authorized download
   matching A's original size and digest and fresh denials for both disposed files. Record cleanup under section 6.

The drill remains open. D27 owns the separate withdrawal and exclusion drill in #2376 with D25 confirming Registry
and public HTTP. That drill cannot establish Core Media disposal.

### Destructive cases after the drill

Use two new, confirmed throwaway files with their own Catalog assignments. Check each is `ready` and `AVAILABLE` first.

| #   | Do                                                                                    | Expect                                                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 11  | Remove only the stored object and confirm provider 404                                | GET 503, Current `CURRENT_UNVERIFIED`, unchanged `ready` row                                                                                                                                                      |
| 12  | Replace the other object with different same-length bytes and request a full download | A complete provider read proves the mismatch. The client gets no complete file. The integrity Action records it under the dedicated binding. Fresh metadata shows `failed`, Current `CURRENT_UNVERIFIED`, GET 409 |

Discard partial bodies even if HTTP started at 200. An interruption alone proves no corruption. Record any stronger
per-client guarantee separately with its owner's decision and evidence (#2361).

## 5. What to record for each case

- Commit and build, environment, provider and region, run identifier, date and operator.
- Effective configuration without secrets and its fingerprint, including the part size and timeouts. The suite
  logs the store fingerprint as `configuration <fingerprint>`.
- Expected and observed HTTP status, state, size and SHA-256, authorization outcomes and workload bindings.
  Use aliases to correlate the same target, reference, revision and attempts. Omit file bytes, credentials,
  keys, raw pins and signed URLs.
- Substitutes used and whether a fault was injected.
- `PASS`, `FAIL`, `BLOCKED` or `NOT VERIFIED`, with an owner and a resume condition for everything but `PASS`.

Write this record by hand. `scripts/ci/core-media-evidence.mts` always names the MinIO emulator as the store and takes the
commit from GitHub Actions, so its output would misname a real run.

## 6. Clean up

Dispose of the test files. Remove remaining versions, markers and unfinished uploads, record the empty inventory
and delete the bucket. Revoke the credential, remove the settings and delete the backup copies and manifests.
Record who did it and when. Disposal records and audit rows stay in the test database.
