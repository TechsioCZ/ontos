# D20 final acceptance continuation

Implementation base: `c48468c418` on `main`, 18 December 2026. This continues the local
`feat/d20-document-owner-access` work against current code; it does not replay its obsolete
owner-key API, generic link Actions, or migrations.

## Delivered delta

- Reserve, byte PUT and confirm accept native tenant integration/service credentials through the
  existing key verifier, binding resolver and governed Core operation lifecycle. A supplied key
  never falls back to a session. Machine origin is provenance, not a permission or a Core system
  attestation. Metadata, rename and ordinary download retain their existing admission.
- Codesmith Core Action HTTP generation has an explicit host-owned principal-resolver option;
  its default remains session authentication. Upload and confirm were regenerated before adapting
  their host composition.
- The Core Media proof reports expected and observed fingerprints and outcomes, rejects malformed
  or mismatched evidence, and requires observations from designated suites. Content's generic
  report behavior remains compatible. Actual Rstest JSON metadata retention was checked.

## Issue disposition

All 13 open D20 issues were reviewed against current implementation. This is a review count,
not a claim that every criterion has operational acceptance.

| Issue | Disposition                                                                                                    |
| ----- | -------------------------------------------------------------------------------------------------------------- |
| #1428 | Aggregate; remains open while the external acceptance below is unverified.                                     |
| #1429 | Existing Media Asset identity and accepted ADR-0031 retained. No second document store.                        |
| #1430 | Existing metadata behavior retained; machine metadata reads remain unsupported.                                |
| #1432 | Existing reserve/stream/confirm lifecycle extended to usable native machine HTTP ingress.                      |
| #1433 | Machine origins use the same byte verification and confirm lifecycle; no bulk importer added.                  |
| #1434 | Existing integrity/recovery and manually enrolled integrity principal retained.                                |
| #1435 | Existing Core authorization retained; credentials do not grant rights themselves.                              |
| #1436 | Gate and row-owner checks retained; key/session, scope and revocation controls added.                          |
| #1442 | Existing Current and exact Catalog document-link contract retained; obsolete generic link/unlink not restored. |
| #1443 | Existing real Catalog/D21 path supersedes the saved branch's test-owner design.                                |
| #1445 | Aggregate verification; real-provider and restore proof remain unverified.                                     |
| #1446 | Observed values added to the composed proof; exact executed results belong below.                              |
| #1447 | Existing provider adapter/restore hold retained; no real R2 or Wasabi proof claimed.                           |

## External acceptance

The owner authorized creating a disposable real object-store environment. Wrangler reported no
Cloudflare account authenticated. No authenticated account access was available.
No bucket was created, no production data was touched, and no real-provider upload or restore was
run. MinIO is emulator evidence only. #1557 is an open backup-ownership decision; this work creates
no backup service, retention policy or operator commitment. #253 and closed issues were not modified;
no issue was created and no execution-status label was changed.

## Validation

- Focused proof-record tests: 9 passed, including actual reporter metadata attachment.
- Focused Core Action HTTP generator tests: 12 passed.
- Strengthened machine ingress suite: 3 passed, zero skipped (native key resolution, tenant/company
  scope, revocation, and authorized human-key rejection).
- Analyzer validation: 582 focused cases and all 5,327 cases across 35 lint-rule files passed;
  analyzer typecheck and scoped typed lint passed. No blocking rule was disabled or downgraded.
- Candidate commit hooks: format, type-aware lint and semantic lint passed.
- `mise exec -- pnpm test:generation --pool.maxWorkers 1`: 285 passed across 18 files.
- `mise exec -- pnpm typecheck`: passed.
- `ULTRAMODERN_SOURCE_REVISION="$(git rev-parse HEAD)" mise exec -- pnpm build`: passed at
  `83f16be0c1158f624c32392176f66aa81feea7ad`, including all deployment builds and federation checks.
- `bash scripts/ci/run-core-media-proof.sh`, with disposable local PostgreSQL, SpiceDB and MinIO:
  200 passed across 17 files, zero failed or skipped; 12 observed content fingerprints and 39 observed
  outcomes. Both artifact and proof source revision were `83f16be0c1158f624c32392176f66aa81feea7ad`.
  This covers Shell (49), digest guards (3), provider integration (147), and compiled Catalog (1).
- The first composed attempt lost its Shell process with exit 139; its incomplete report was retained
  as unverified. An isolated retry of the same source and built artifacts produced the passing result above.
- `mise exec -- pnpm check --concurrency 2`: failed. The native lint and API scanners exited 139
  without diagnostics; three first-party lint-model assertions also failed. All other gate stages
  passed. The assertions exposed missing recognition of closed owner-API Layer composition; the
  analyzer repair includes both valid reproductions and rejection controls. Serial gate retry pending.

## Review

Separate evidence and machine-ingress reviews found no concrete static security defect. The machine
review requested explicit confirm, revocation between reserve and seal, and credential separation
controls; those cases were added. The person-key control additionally grants its human owner upload
and confirm rights and uses matching user provenance, preventing an unrelated denial from masking
the machine-only ingress boundary. Runtime testing additionally identified the need to provide the
existing module-credential configuration to the three ingress handlers.
