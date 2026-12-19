---
status: accepted
---

# ADR-0042: Core Media executes content disposal and keeps a tombstone

Approved by the person directing this delivery, 2026-12-18, for
[#1558](https://github.com/TechsioCZ/ontos/issues/1558). It amends
[ADR-0031](0031-core-media-launch-single-version-current.md) on deletion only: one Media Asset still
has exactly one logical version, and there is still no version history. No Privacy and retention
owner has accepted the rules below.

## Context

Core Media stored the original bytes of every Media Asset and could not remove them. A Privacy
decision to delete content therefore had no effect to report: it stayed blocked. The Privacy context
keeps a Disposition Decision apart from the Owner Execution Outcome, and Core Media is the owner of
the stored bytes, so the effect has to be Core Media's.

## Decision

1. Core Media sets no retention period and runs no timer, expiry or purge. Content stays until an
   explicit disposal of that exact asset. Periods per kind of content are Privacy Retention Rules over
   Record Content Scopes; Core Media stores no content kind. No such period is defined here: how long
   each kind of content is kept (question 1 of #1558) waits for the Privacy and retention owner.
2. Only `DELETE` is executed. A retention expiry is a `DELETE` decision that arrives the same way.
   `ANONYMIZE` and `RESTRICT` are not offered.
3. A disposal is requested by a principal holding `core.media.asset.dispose` (critical; run, propose,
   approve). Recording its outcome needs `core.media.asset.disposal.record`; the two are granted
   together. The request asks the gate for the second permission before it writes anything: a caller
   without both gets `403` and nothing changes. A permission revoked between the two Actions leaves the
   request accepted and nothing erased. The request names the decision reference and revision and a blocker assessment. No
   assessment, or any blocker in it, refuses the request. Core Media records these references and does
   not verify them with Privacy.
4. From the moment the request is accepted the content is withheld from every reader, public delivery
   included, and the file names and external source reference are cleared. This holds whatever the
   execution outcome is later.
5. The row stays as a tombstone, and Media Links stay, so a reference resolves to disposed content and
   not to an absent asset. The sealed size, SHA-256 and derived storage key stay as evidence. A digest
   of personal content is itself minimal personal evidence, kept for this purpose only.
6. The object storage port gains one erase of one derived key. It runs with no database transaction
   open, between the request and the Action that records its proven outcome. The outcome is
   `succeeded`, `partial`, `blocked` (Object Lock or a provider refusal), `technical_failed` or
   `indeterminate`. `succeeded` requires a read back that finds nothing under the key, and a later attempt
   that learned nothing about the content does not replace it. A byte write
   that was on its way is erased by the upload edge; a status other than `succeeded` of that erasure is
   recorded through the confirm Action, under the uploader's confirm permission, and can only replace
   the record with a non-success. This is best effort: a recorded `succeeded` can still be wrong in the
   cases [CORE_MEDIA.md](../../app/docs/architecture/CORE_MEDIA.md#content-disposal) lists.
7. Core Media covers the primary object only, and every outcome says copies are not covered. It writes
   a disposal marker to the object store before erasing, so that a restored database or a restored
   object store can be reconciled: the restore verification reports content that came back and a
   recorded disposal whose marker is missing, and the disposal is executed again.
8. Any asset may carry personal data. Core Media does not inspect or classify content; Privacy and the
   business owner that uses the asset decide.

## Consequences

- An erased asset cannot be recovered through OntOS. A new upload is a new Media Asset.
- Restoring the database and the object store to a time before the erasure is not detected by Core
  Media. That needs an external record, owned with backup (#1557).
- Privacy does not dispatch measures to Core Media. An operator requests the disposal with the
  decision reference; a document Privacy adapter remains unplanned (#1441).
- The file names and the external source reference are cleared from the asset and from the saved
  rename reply, and the saved confirm and public grant replies of the asset are cleared too. Audit,
  access and disposal evidence hold none of the values in clear text. Two hashes derived from them are
  kept. The Action Invocations of the reserve and of each rename keep their request hash, a SHA-256
  that covers those values, so that a reused idempotency key stays a conflict. The audit evidence of
  each rename keeps the hash of its result, which covers the asset ref and the new name, both already
  covered by the request hash, so removing it would protect nothing. Whoever holds the database can
  test a guessed name against either: both are minimal personal evidence like the content digest.
- No host parks a proposal of a Core Media Action, so no append-only frozen command holds a name. A
  host that starts to park a rename has to decide that first. Where else a copy can or cannot exist
  is listed in [CORE_MEDIA.md](../../app/docs/architecture/CORE_MEDIA.md#copies-of-the-file-names-and-external-source-reference).

## Alternatives rejected

- **A retention engine in Core Media** (periods, timers, holds): it would copy Privacy authority.
- **Deleting the row:** historical references would read as absent and the evidence would be lost.
- **Keeping no delete:** a decision to delete could never be executed.
