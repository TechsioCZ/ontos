/**
 * The one definition of Outbox work that may cross a release boundary.
 *
 * The drain predicate, the publisher's pre-flight and the operator's pre-flight command all ask this exact
 * question, so what the pre-flight exempts is precisely what the drain carries over. It lives in its own leaf
 * module for that reason: the authority module and the Outbox repository both depend on it, neither on the other.
 *
 * Safety does not rest on this predicate alone: see `releaseCarryOverInvariant` below.
 */
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import { outboxDeliveries, outboxDeliveryResolutions, outboxMessages } from '../db/schema.ts';

/**
 * The invariant every carry-over rests on, beyond the proven-identical descriptor.
 *
 * The descriptor equivalence proves the worker key, its consumer and entrypoint, its producer and its topic. It does
 * not prove the payload schema or the handler body. Two rules cover those:
 *
 * - **A payload schema change requires a new topic version.** Only a worker key whose topic ends in `.v<N>` carries
 *   over, so the next release decodes the message with the schema it was written with. A reused topic with a changed
 *   shape would hand the next release a message its handler decodes differently, which the descriptor cannot see.
 *   `scripts/tests/core-system-carry-over.test.mts` pins each core-system key to its topic.
 * - **Every Outbox handler is idempotent under redelivery** (docs/architecture/OUTBOX_WORKERS.md, "Worker execution
 *   is at-least-once"): a delivery whose lease expires is re-run by whichever host claims it next, so a handler
 *   already resumes from the effects it stored. Running the next attempt of an idle delivery on the next release is
 *   that same redelivery; nothing of the retiring release is still running it, because it is unclaimed.
 *
 * What never carries over, because the retiring release owns it: a claimed or due delivery (in flight: it drains),
 * a dead one (only an operator moves it), an unmatched message (only the retiring authority's subscriptions decide its
 * deliveries), and a message carrying completion debt (`completion_original_revision`: the revision that accepted it
 * settles it).
 */
export const releaseCarryOverInvariant =
  'A payload schema change requires a new topic version, and every Outbox handler is idempotent under redelivery; the carry-over proves the descriptor, not the schema or the handler.';

/** A topic the carry-over accepts: one that names its payload schema version. */
export const isVersionedOutboxTopic = (topic: string): boolean => /\.v\d+$/u.test(topic);

/** The worker keys whose descriptor the retiring authority approved exactly as the next release ships it. */
export interface ReleaseCarryOverKeys {
  /** Core-system keys with an identical descriptor: their untouched work carries over, due or not. */
  readonly carriedOverWorkerKeys: readonly string[];
  /** Every key, Core or tenant module, with an identical descriptor and a versioned topic: its idle work carries over. */
  readonly idleCarriedOverWorkerKeys: readonly string[];
}

const keyList = (workerKeys: readonly string[]) =>
  sql.join(
    workerKeys.map((workerKey) => sql`${workerKey}`),
    sql`, `,
  );

/**
 * Work the retiring revision hands to the next one. Common to both kinds: the delivery is `pending` and unclaimed,
 * and its message is matched and carries no completion debt of the retiring revision. Then either:
 *
 * - **Untouched core-system work**: a carried-over core-system key, zero attempts, and no
 *   `core.outbox_delivery_resolutions` row (a redriven delivery is also pending with zero attempts and no claim, but
 *   an operator chose to run it on *this* release, so this release drains it). Core's handler is a whole-tenant
 *   reconcile that ignores its payload, so the next release reaching the same state does not depend on it.
 * - **Idle work**: an idle-carried-over key, and the delivery has already been tried (a retry backing off, due or
 *   not) or waits for a future wake (an owner's deferral, a scheduled message). It is unclaimed, so nothing of the
 *   retiring release is running it; the next release's host claims it at `available_at` and runs its next attempt
 *   under the same attempt count. Whether it is due does not matter, so the answer cannot change while a sealed
 *   authority admits no worker: a row that carried over at the seal still carries over when the migration ends.
 *
 * Every condition is load-bearing: a claim means a host of the retiring release is running it; an unmatched message
 * still owes deliveries; completion debt belongs to its revision; an untouched, due tenant-module row is ordinary
 * traffic the retiring release drains in moments.
 */
export const carriesOverToNextRelease = (keys: ReleaseCarryOverKeys): SQL | undefined => {
  const untouched =
    keys.carriedOverWorkerKeys.length === 0
      ? undefined
      : sql`(
        ${outboxDeliveries.attemptsCount} = 0
        and ${outboxDeliveries.workerKey} in (${keyList(keys.carriedOverWorkerKeys)})
        and not exists (
          select 1 from ${outboxDeliveryResolutions}
          where ${outboxDeliveryResolutions.outboxDeliveryId} = ${outboxDeliveries.outboxDeliveryId}
        )
      )`;
  const idle =
    keys.idleCarriedOverWorkerKeys.length === 0
      ? undefined
      : sql`(
        (${outboxDeliveries.attemptsCount} > 0 or ${outboxDeliveries.availableAt} > clock_timestamp())
        and ${outboxDeliveries.workerKey} in (${keyList(keys.idleCarriedOverWorkerKeys)})
      )`;
  const clauses = [untouched, idle].filter((clause) => clause !== undefined);
  if (clauses.length === 0) {
    return undefined;
  }
  const or = sql` or `;
  const either = sql`(${sql.join(clauses, or)})`;
  return sql`(
    ${outboxDeliveries.status} = 'pending'
    and ${outboxDeliveries.claimedBy} is null
    and exists (
      select 1 from ${outboxMessages}
      where ${outboxMessages.outboxMessageId} = ${outboxDeliveries.outboxMessageId}
        and ${outboxMessages.matchedAt} is not null
        and ${outboxMessages.completionOriginalRevision} is null
    )
    and ${either}
  )`;
};
