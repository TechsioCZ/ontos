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
import type { OutboxDeliveryTerms } from '../modules/manifest.ts';
import { activeMessageTenant, backgroundEligibleConsumer } from './consumer-eligibility.ts';
import type { OutboxConsumerKey } from './consumer-eligibility.ts';

/**
 * The invariant every carry-over of tried work rests on.
 *
 * The next release runs the next attempt of a delivery the retiring release already tried. That is safe when the
 * next release decodes the stored payload exactly as the retiring one did, budgets it identically, and its handler
 * resumes from what earlier attempts stored. The first two are **proven per worker key**, not assumed: each release
 * publishes, with its subscriptions, the worker's delivery terms (`OutboxDeliveryTerms`: the SHA-256 of the payload
 * schema's canonical JSON Schema and `maxAttempts`), and a key carries tried work over only when the subscription
 * descriptor and those terms are identical in both releases. The third is the Outbox contract every handler already
 * meets: **every Outbox handler is idempotent under redelivery** (docs/architecture/OUTBOX_WORKERS.md, "Worker
 * execution is at-least-once"); a delivery whose lease expires is re-run by whichever host claims it next.
 *
 * What never carries over, because the retiring release owns it: a claimed or processing delivery (in flight: it
 * drains), a dead one (only an operator moves it), an unmatched message (only the retiring authority's subscriptions
 * decide its deliveries), a message carrying completion debt (`completion_original_revision`), and a delivery with no
 * live consumer (its module is not background-eligible in its tenant, or its tenant is not active): nobody would run
 * it in the next release either, so the pre-flight still refuses it by name.
 */
export const releaseCarryOverInvariant =
  'Tried Outbox work crosses a release only under an identical descriptor and identical delivery terms (payload schema fingerprint and attempt budget), with a live consumer; every Outbox handler is idempotent under redelivery.';

/**
 * Delivery terms proven for retiring authorities written before releases published them (every release before
 * this rule, including what STABLE ran on 17 December 2026). Each entry is a narrow, checked statement: the named
 * worker's payload schema and attempt budget have been byte-identical in every release that shipped its topic, so
 * such an authority approved exactly these terms. `scripts/tests/outbox-release-carry-over.test.mts` recomputes
 * the terms and the source blobs on every CI run; a worker absent from this list carries no tried work over from a
 * pre-terms authority, and blocks exactly as before.
 *
 * - `integration.symmy.execute-symmy-job`: the payload schema module
 *   `verticals/symmy-integration/shared/outbox/integration-symmy-job-admitted-v1.ts` has had one version since it
 *   was created (content SHA-256 `ebbb6377…8d70`, git blob `9bea21a8…`, identical at 93a8c77fa33570b0ce40f5070d4e4acbefecf2ef
 *   and today), its job id schema `shared/domain/symmy-job-identities.ts` likewise (content SHA-256
 *   `df965244…79ef`, git blob `f47a32e5…`), and the worker descriptor `src/workers/execute-symmy-job.worker.ts`
 *   (blob `98952c50ef0cd374cbf186866b1eed758f096c7d`, `maxAttempts: 60`); Effect is 4.1.4 at both commits.
 */
export const PRE_TERMS_DELIVERY_PROOFS: readonly (OutboxDeliveryTerms & {
  readonly topic: string;
  readonly workerKey: string;
})[] = Object.freeze([
  Object.freeze({
    maxAttempts: 60,
    payloadSchemaSha256: 'da959bc73288ee6133af1422825f810d4b08bbc73424f952cbbb1fdbbb61f7bf',
    topic: 'integration.symmy.job-admitted.v1',
    workerKey: 'integration.symmy.execute-symmy-job',
  }),
]);

/**
 * A topic that names its payload schema version. Only such a topic's work carries over: a topic without a version
 * (`commerce.order.finalization-work`, `privacy.measure.dispatched`, `privacy.retention.evaluation.requested`,
 * `commerce.customer-context.market-bootstrap-policy.changed`) has no reviewed point at which its schema may change,
 * so its tried work still blocks a release while it backs off.
 */
export const isVersionedOutboxTopic = (topic: string): boolean => /\.v\d+$/u.test(topic);

/** The worker keys whose descriptor the retiring authority approved exactly as the next release ships it. */
export interface ReleaseCarryOverKeys {
  /** Core-system keys with an identical descriptor: their untouched work carries over, due or not. */
  readonly carriedOverWorkerKeys: readonly string[];
  /**
   * Keys with an identical descriptor, identical proven delivery terms and a versioned topic: their tried or
   * scheduled work carries over. Core's own keys publish no delivery terms, so they are never among these.
   */
  readonly idleCarriedOverWorkerKeys: readonly string[];
  /** Core-system consumers of the next release, for the live-consumer term (see `backgroundEligibleConsumer`). */
  readonly liveCoreSystemConsumers: readonly OutboxConsumerKey[];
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
 * - **Tried or scheduled work**: an idle-carried-over key, a live consumer (its module background-eligible in an
 *   active tenant, the claim's own terms), and the delivery has already been tried (a retry backing off, **due or
 *   not**) or waits for a future wake (an owner's deferral, a scheduled message). It is unclaimed, so nothing of the
 *   retiring release is running it; the next release's host claims it at `available_at` and runs its next attempt
 *   under the same attempt count and budget. Whether it is due does not matter, so the answer cannot change while a
 *   sealed authority admits no worker: a row that carried over at the seal still carries over when the migration
 *   ends. Only an untouched, due tenant-module row (ordinary traffic) is left to the retiring release's drain.
 *
 * Every condition is load-bearing: a claim means a host of the retiring release is running it; an unmatched message
 * still owes deliveries; completion debt belongs to its revision; a row without a live consumer would be parked with
 * nobody to run it, so it stays refused by name.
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
        and exists (
          select 1 from ${outboxMessages}
          where ${outboxMessages.outboxMessageId} = ${outboxDeliveries.outboxMessageId}
            and (${backgroundEligibleConsumer(keys.liveCoreSystemConsumers)})
            and (${activeMessageTenant})
        )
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
