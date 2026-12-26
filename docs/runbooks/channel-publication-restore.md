# Runbook: Channel Publication after a database restore

Owner: `app/verticals/channel-publication`. Background:
[`CHANNEL_PUBLICATION.md`](../../app/docs/architecture/CHANNEL_PUBLICATION.md), "Refresh, workers and recovery". The
model is the one of Core Media (`CORE_MEDIA_RESTORE_HOLD`,
[`CORE_MEDIA.md`](../../app/docs/architecture/CORE_MEDIA.md), "Restore protection and reconciliation"); decided by
#2244.

A database restored from a backup can hold a target as active although it was withdrawn, deactivated or narrowed after
the backup was taken, and a published revision that still lists what an owner or the Tenant has removed since.
Channel Publication cannot see that from inside the database, so the operator announces the restore to the deployment
**before** it happens, and lifts the announcement only after checking the Tenant against its owners.

## What the hold is

`ONTOS_CHANNEL_PUBLICATION_RESTORE_HOLD` is a per-Tenant switch kept in deployment configuration, not in a table: a
restore would roll a hold row back together with the data it guards. It is a JSON list, read once when a process boots
(change it, then restart `channel-publication`, `channel-publication-worker` and `outbox-worker-host`). `zerops.yaml`
passes the `migrator` variable of the same name to all three.

| Entry                                               | Meaning                                                                                                                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"tenantId":"<uuid>"}`                             | holds that Tenant                                                                                                                                                      |
| `{"tenantId":"*"}`                                  | holds every Tenant that has no entry of its own                                                                                                                        |
| `{"tenantId":"<uuid>","reconciliationRef":"<ref>"}` | LIFTED: the reference of the reconciliation that released the Tenant (3 to 128 characters of `A-Z a-z 0-9 . _ : / # -`, no whitespace); a Tenant's own entry beats `*` |

Unset, empty or blank means no hold, the normal state of an environment nobody restored. A key that cannot be read
exactly holds **every** Tenant: bad JSON, an unknown field, a Tenant that is not a UUID, a blank or malformed
reference, a Tenant named twice, a repeated or escaped key. A mistake in the key never releases a Tenant. The process
still boots; it logs `channel-publication.restore-hold.invalid` for an unreadable key, or
`channel-publication.restore-hold.configured` with the held Tenants and each lifted Tenant with its reference, which is
the recorded trail of a lift. Each refusal logs `channel-publication.restore-hold.denied` with the Tenant and the
cause.

While a Tenant is held:

- the scheduler admits no refresh for it, and a delivered build request is not built;
- a build that is running, or that finishes after the hold took effect, checks the hold again before it stages and
  before it issues, and issues **nothing**;
- otherwise servable documents answer `503 no-store`. Existing refusals stand, including `404` for a withdrawn target;
- `status-summary` names `RESTORE_HELD`, or `RESTORE_HOLD_UNREADABLE` when the key cannot be read.

**Never held:** the Actions (withdrawal, deactivation, exclusion, override, configuration, activation), the
confirmation of a withdrawal, and the operator Reads. A withdrawal must always be possible, also on a restored
database.

## The limit of this model

The hold protects only what was announced. **Nothing detects a restore:** a database that was rolled back without the
operator setting the hold first serves and builds exactly what the restored rows say. Set the key before the restored
database serves anything (step 1). A default that holds everybody was rejected: it would stop every environment
nobody restored, and nothing in the database or outside it can tell a restored one from the original. A copy of the
cluster's files or a reload of rows is a restore for this purpose too, and so is a move to another cluster (a major
upgrade included).

Nothing in this runbook has been rehearsed against a deployed environment. The D27 tests prove the hold against a real
`pg_dump`/`pg_restore` of the test database, with test owners and a test serving boundary.

## After a restore

1. **Before anything connects to the restored database**, set the hold for the Tenants it holds, or `*` for all:
   `[{"tenantId":"*"}]`. Restart the three services. Check the log for `channel-publication.restore-hold.configured`.
   Verify the hold on every replica before it connects. Check for no scheduling, builds, staging or issuance.
   Test both otherwise servable documents and existing refusals as [described above](#what-the-hold-is).
2. From operator records (not from the restored database), list every change made after the backup was taken, and check
   the Tenant against its owners:
   - **The last trusted intent:** which targets are active, which were withdrawn or deactivated, and in which
     activation.
   - **Exclusions, overrides and configuration** changed after the backup, and which owners' facts (Catalog,
     Assortment, Availability, Content, Core Media, Registry, address owner) were revoked or narrowed since.
   - **Public addresses.** Compare reservations and aliases with the OntOS Registry. Confirm public HTTP with D25.
   - **Completeness:** whether the owners still state the Tenant's data completely.
     When something cannot be established, **the Tenant stays held**.
3. **Apply the post-backup changes through their Actions.** They are not held. Withdrawals and deactivations first,
   then exclusions, overrides and configuration. A sitemap has no operator withdrawal; if one must stop, resolve it
   with the owner that ended its eligibility.
4. **Re-activate where the intent cannot be confirmed.** If the records do not prove that the restored activation is
   the Tenant's current, authorized one, activate the target again through its Action (a new activation epoch, a new
   authorized intent) and do not rely on the restored one. A withdrawal asked for an older activation is then refused
   as `STALE_EPOCH`.
5. **Lift the hold with a reference.** Replace the Tenant's entry (or `*`) by
   `{"tenantId":"<uuid>","reconciliationRef":"<ticket or record number of steps 2 to 4>"}` and restart the three
   services. Record the approval and reconciliation separately. The logged reference alone proves neither.
6. Record ordinary and old-validator GETs immediately after restart, before the next build and after it.
   Check actual scheduling and issuance times. A withdrawn feed must stay at 404 with no further issuance.
   For an exclusion, verify that the old file stays unavailable and the fresh revision lists only eligible items.
   Repeat after delayed work finishes. Record [both #2376 runs](../../app/docs/evidence/1710/2376.md#two-independent-runs).

   **The lift itself puts restored revisions back on air.** An active target whose restored revision no reapplied
   change stopped answers with that revision (200, and 304 to an old validator) from the lift until its next issue, or
   until it is withdrawn, invalidated or past its `valid_until`. The next build is made from what the owners answer now,
   but the bytes served before it can still list what an owner has removed since the backup. A target withdrawn or
   deactivated in step 3 answers 404, and one with an exclusion applied again answers 503 until its next issue.

### Open decision: what an active target serves between the lift and its next issue

Not decided. Owner: product owner, with platform operations (#2376 asks that only a freshly built authorized revision
is issued after the restart). The behaviour above is what the code does today, not an accepted outcome.

- **Hold back the restored revision.** After a lift, a document answers 503 until its target has issued a revision after
  the lift. The lift then has to state a point in time that the restored database cannot roll back. Every document of
  the Tenant stays unavailable until its first build succeeds, and the acceptance test that expects 200 straight after a
  lift changes.
- **Leave the serving rule and stop each target by procedure.** Before step 5 the operator makes sure that no active
  target still has a servable restored revision. For a feed, deactivating it and activating it again does this today. For
  a sitemap no operator Action does: it has no operator withdrawal, and `record-invalidation` admits only the module's
  own signal intake. Without that procedure this option accepts that restored bytes are served until the next issue.

Until it is decided, keep a Tenant held when its restored revisions must not be seen, and tell whoever approves the lift
that they will be.

## Verify

- The log of each service says `channel-publication.restore-hold.configured` with the lifted Tenant and its
  reference, and no `channel-publication.restore-hold.invalid`.
- The operator Reads (`status-summary`, `problem-groups`) no longer name `RESTORE_HELD`, show new attempts for the
  Tenant's active targets, and no target you withdrew is active.
- Inspect each unresolved withdrawal path in [`operation-outcome`](../../app/docs/architecture/CHANNEL_PUBLICATION_HANDOFF.md#reading-the-outcomes).
  A feed has no Storefront relay. For a sitemap, verify `STOREFRONT_ROUTE` against the scoped relay statement
  and index. These checks cannot prove downstream deletion.

## First deployment

Nothing is needed: with the key unset there is no hold. `zerops.yaml` references the `migrator` variable
`ONTOS_CHANNEL_PUBLICATION_RESTORE_HOLD`; leave it unset or empty. The service `anchorstorage` and the directory,
marker and epoch of the earlier restore model no longer exist.
