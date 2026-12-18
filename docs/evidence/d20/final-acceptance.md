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

| Issue | Disposition |
| --- | --- |
| #1428 | Aggregate; remains open while the external acceptance below is unverified. |
| #1429 | Existing Media Asset identity and accepted ADR-0031 retained. No second document store. |
| #1430 | Existing metadata behavior retained; machine metadata reads remain unsupported. |
| #1432 | Existing reserve/stream/confirm lifecycle extended to usable native machine HTTP ingress. |
| #1433 | Machine origins use the same byte verification and confirm lifecycle; no bulk importer added. |
| #1434 | Existing integrity/recovery and manually enrolled integrity principal retained. |
| #1435 | Existing Core authorization retained; credentials do not grant rights themselves. |
| #1436 | Gate and row-owner checks retained; key/session, scope and revocation controls added. |
| #1442 | Existing Current and exact Catalog document-link contract retained; obsolete generic link/unlink not restored. |
| #1443 | Existing real Catalog/D21 path supersedes the saved branch's test-owner design. |
| #1445 | Aggregate verification; real-provider and restore proof remain unverified. |
| #1446 | Observed values added to the composed proof; exact executed results belong below. |
| #1447 | Existing provider adapter/restore hold retained; no real R2 or Wasabi proof claimed. |

## External acceptance

The owner authorized creating a disposable real object-store environment. Wrangler reported no
Cloudflare account authenticated. The subsequent secure account-access request was declined.
No bucket was created, no production data was touched, and no real-provider upload or restore was
run. MinIO is emulator evidence only. #1557 is an open backup-ownership decision; this work creates
no backup service, retention policy or operator commitment. #253 and closed issues were not modified;
no issue was created and no execution-status label was changed.

## Validation

- Focused proof-record tests: 9 passed, including actual reporter metadata attachment.
- Focused Core Action HTTP generator tests: 12 passed.
- Candidate commit hooks: format, type-aware lint and semantic lint passed.
- Final runtime, repository gate and build results: pending execution.

## Review

Separate evidence and machine-ingress reviews found no concrete static security defect. The machine
review requested explicit confirm, revocation between reserve and seal, and credential separation
controls; those cases were added. Runtime testing additionally identified the need to provide the
existing module-credential configuration to the three ingress handlers.
