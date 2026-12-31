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

import {
  applicationCompositionDurableWork,
  outboxAttempts,
  outboxDeliveries,
  outboxDeliveryResolutions,
  outboxMessages,
} from '../db/schema.ts';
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
 * Completion debt (`completion_original_revision`, the durable work a message enrolled for its declared consumer)
 * crosses with its deliveries, never without them: only debt of the retiring revision, and only for a subscription
 * (producer, topic, consumer) whose worker keys are exactly the same in both releases and all carry their tried work
 * over. Then the next release settles it exactly as the retiring one would have: the same subscriptions must each
 * acknowledge the message. The promotion moves the debt to the next revision in the same transaction
 * (`core.carry_over_outbox_completion_debt`), so no release ever holds debt it cannot settle.
 *
 * What never carries over, because the retiring release owns it: a claimed or processing delivery (in flight: it
 * drains), a dead one whose completion owners change, an unmatched message (only the retiring authority's subscriptions
 * decide its deliveries), completion debt of another revision or under a subscription the next release changes, and a
 * delivery with no live consumer (its module is not background-eligible in its tenant, or its tenant is not active):
 * nobody would run it in the next release either, so the pre-flight still refuses it by name.
 */
export const releaseCarryOverInvariant =
  'Tried Outbox work crosses a release only under an identical descriptor and identical delivery terms (payload schema fingerprint and attempt budget), with a live consumer, and its completion debt only under an identical subscription set; every Outbox handler is idempotent under redelivery.';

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

/** One subscription's identity as completion debt names it: the message's producer and topic, and its consumer. */
export interface CompletionSubscription {
  readonly consumerModuleKey: string;
  readonly producerModuleKey: string;
  readonly topic: string;
}

/** The worker keys whose descriptor the retiring authority approved exactly as the next release ships it. */
export interface ReleaseCarryOverKeys {
  /** Core-system keys with an identical descriptor: their untouched work carries over, due or not. */
  readonly carriedOverWorkerKeys: readonly string[];
  readonly completionCarryingSubscriptions: readonly CompletionSubscription[];
  /**
   * Keys with an identical descriptor, identical proven delivery terms and a versioned topic: their tried or
   * scheduled work carries over. Core's own keys publish no delivery terms, so they are never among these.
   */
  readonly idleCarriedOverWorkerKeys: readonly string[];
  /** Core-system consumers of the next release, for the live-consumer term (see `backgroundEligibleConsumer`). */
  readonly liveCoreSystemConsumers: readonly OutboxConsumerKey[];
  /**
   * The subscriptions whose completion debt crosses with their deliveries: every worker key the retiring authority
   * approved for that producer, topic and consumer is an idle-carried-over key, and the next release approves exactly
   * those keys for it (an added or removed worker would change what settles the debt).
   */
  readonly quarantineSubscriptions: readonly CompletionSubscription[];
  /** The revision handing over: the one the authority row names as these keys are read (`null`: no authority). */
  readonly retiringRevision: string | null;
  /**
   * The one condition that keeps a worker key's tried work from crossing (`undefined` when the key itself qualifies
   * and only the row can still deny it): a refusal names it per delivery, never a bare "no".
   */
  readonly workerKeyDenial: (workerKey: string) => string | undefined;
}

const keyList = (workerKeys: readonly string[]) =>
  sql.join(
    workerKeys.map((workerKey) => sql`${workerKey}`),
    sql`, `,
  );

/**
 * Whether the message's completion debt may cross: it is debt of the retiring revision, under a subscription whose
 * worker set is identical and carried over in both releases. Asked on `outbox_messages` in scope.
 */
const completionDebtCarries = (keys: ReleaseCarryOverKeys) =>
  keys.retiringRevision === null || keys.completionCarryingSubscriptions.length === 0
    ? sql`false`
    : sql`(
        ${outboxMessages.completionOriginalRevision} = ${keys.retiringRevision}
        and (${outboxMessages.producerModuleKey}, ${outboxMessages.topic}, ${outboxMessages.completionConsumerModuleKey}) in (${sql.join(
          keys.completionCarryingSubscriptions.map(
            ({ consumerModuleKey, producerModuleKey, topic }) =>
              sql`(${producerModuleKey}, ${topic}, ${consumerModuleKey})`,
          ),
          sql`, `,
        )})
      )`;

// A refund restores the budget, not the history. Only a redrive with no subsequent
// finished attempt still owes the operator its first run on the retiring release.
const untriedRedrive = sql`exists (
  select 1 from ${outboxDeliveryResolutions}
  where ${outboxDeliveryResolutions.outboxDeliveryId} = ${outboxDeliveries.outboxDeliveryId}
    and not exists (
      select 1 from ${outboxAttempts}
      where ${outboxAttempts.outboxDeliveryId} = ${outboxDeliveries.outboxDeliveryId}
        and ${outboxAttempts.finishedAt} > ${outboxDeliveryResolutions.recordedAt}
    )
)`;

/** Whether resetting a claim to pending would produce transferable work. This does not release a
 * claim: the drain itself always requires the delivery to already be pending and unclaimed. */
export const eligibleForCarryOverWhenPending = (keys: ReleaseCarryOverKeys, refundClaim = false): SQL | undefined => {
  const untouched =
    keys.carriedOverWorkerKeys.length === 0
      ? undefined
      : sql`(
        ${outboxDeliveries.attemptsCount} = ${refundClaim ? 1 : 0}
        and ${outboxDeliveries.workerKey} in (${keyList(keys.carriedOverWorkerKeys)})
        and exists (
          select 1 from ${outboxMessages}
          where ${outboxMessages.outboxMessageId} = ${outboxDeliveries.outboxMessageId}
            and ${outboxMessages.completionOriginalRevision} is null
        )
        and not exists (
          select 1 from ${outboxDeliveryResolutions}
          where ${outboxDeliveryResolutions.outboxDeliveryId} = ${outboxDeliveries.outboxDeliveryId}
        )
      )`;
  const idle =
    keys.idleCarriedOverWorkerKeys.length === 0
      ? undefined
      : sql`(
        ${outboxDeliveries.workerKey} in (${keyList(keys.idleCarriedOverWorkerKeys)})
        and exists (
          select 1 from ${outboxMessages}
          where ${outboxMessages.outboxMessageId} = ${outboxDeliveries.outboxMessageId}
            and (${outboxMessages.completionOriginalRevision} is null or ${completionDebtCarries(keys)})
            and (
              ${outboxDeliveries.attemptsCount} > 0 or ${outboxDeliveries.availableAt} > clock_timestamp()
              or not ${untriedRedrive}
            )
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
    exists (
      select 1 from ${outboxMessages}
      where ${outboxMessages.outboxMessageId} = ${outboxDeliveries.outboxMessageId}
        and ${outboxMessages.matchedAt} is not null
    )
    and ${either}
  )`;
};

/**
 * Work the retiring revision hands to the next one. Common to both kinds: the delivery is `pending` and unclaimed,
 * and its message is matched. Then either:
 *
 * - **Untouched core-system work**: a carried-over core-system key, zero attempts, no completion debt, and no
 *   `core.outbox_delivery_resolutions` row (a redriven delivery is also pending with zero attempts and no claim, but
 *   an operator chose to run it on *this* release, so this release drains it). Core's handler is a whole-tenant
 *   reconcile that ignores its payload, so the next release reaching the same state does not depend on it.
 * - **Unclaimed work of an unchanged worker**: an idle-carried-over key, a live consumer (its module
 *   background-eligible in an active tenant, the claim's own terms), no completion debt or debt that carries with it
 *   ({@link releaseCarryOverInvariant}). The delivery was tried (a retry backing off, **due or not**), waits for a
 *   future wake (an owner's deferral, a scheduled message), or was never tried at all. It is unclaimed, so nothing of
 *   the retiring release is running it; the next release's host claims it at `available_at` and runs its next
 *   attempt under the same attempt count and budget. Whether it is due does not matter, so the answer cannot change
 *   while a sealed authority admits no worker: a row that carried over at the seal still carries over when the
 *   migration ends. A queue of first attempts crosses too: an import writes Party search projections faster than
 *   their worker runs them beside it, and a release that had to work that queue off first never published while
 *   the import ran (STABLE, 25 December 2026). Only an untried operator redrive still drains locally: the operator chose
 *   the retiring release to run it.
 *
 * Every condition is load-bearing: a claim means a host of the retiring release is running it; an unmatched message
 * still owes deliveries; debt the next release could not settle belongs to its revision; a row without a live
 * consumer would be parked with nobody to run it, so it stays refused by name.
 */
export const carriesOverToNextRelease = (keys: ReleaseCarryOverKeys): SQL | undefined => {
  const eligible = eligibleForCarryOverWhenPending(keys);
  const parked = sql`(${outboxDeliveries.status} = 'dead' and exists (
    select 1 from ${outboxMessages} where ${outboxMessages.outboxMessageId} = ${outboxDeliveries.outboxMessageId}
      and (${outboxMessages.completionOriginalRevision} is null
        or ${outboxMessages.completionConsumerModuleKey} <> ${outboxDeliveries.consumerModuleKey}
        or ${completionDebtCarries({ ...keys, completionCarryingSubscriptions: keys.quarantineSubscriptions })})))`;
  return eligible === undefined
    ? parked
    : sql`(${parked} or (${outboxDeliveries.status} = 'pending' and ${outboxDeliveries.claimedBy} is null and ${eligible}))`;
};

/**
 * Durable work that crosses with its deliveries, as a condition on a `core.application_composition_durable_work` row:
 * the completion debt a message enrolled (`outbox:<message>:<consumer>`, under its producer and revision) whose debt
 * carries ({@link releaseCarryOverInvariant}), when at least one of its consumer's deliveries carries over and every
 * other unfinished one does too. Any other durable work still blocks the drain.
 */
export const carriedOverCompletionDebt = (keys: ReleaseCarryOverKeys): SQL | undefined => {
  const carriesOver = carriesOverToNextRelease(keys);
  if (carriesOver === undefined || keys.quarantineSubscriptions.length === 0) {
    return undefined;
  }
  const completionDelivery = sql`${outboxDeliveries.outboxMessageId} = ${outboxMessages.outboxMessageId}
    and ${outboxDeliveries.consumerModuleKey} = ${outboxMessages.completionConsumerModuleKey}`;
  // Probe the message primary key while holding the publication fence, not the whole message history
  // for each debt. Non-Outbox work yields NULL. The full work id below still proves the consumer.
  const messageId = sql`substring(${applicationCompositionDurableWork.workId} from '^outbox:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):')::uuid`;
  return sql`exists (
    select 1 from ${outboxMessages}
    where ${outboxMessages.outboxMessageId} = ${messageId}
      and ${outboxMessages.completionOriginalRevision} = ${applicationCompositionDurableWork.originalRevision}
      and ${outboxMessages.producerModuleKey} = ${applicationCompositionDurableWork.ownerModuleKey}
      and ${applicationCompositionDurableWork.workId} = 'outbox:' || ${outboxMessages.outboxMessageId}::text || ':' || ${outboxMessages.completionConsumerModuleKey}
      and ${completionDebtCarries({ ...keys, completionCarryingSubscriptions: keys.quarantineSubscriptions })}
      and exists (select 1 from ${outboxDeliveries} where ${completionDelivery} and ${carriesOver})
      and not exists (
        select 1 from ${outboxDeliveries}
        where ${completionDelivery}
          and ${outboxDeliveries.status} not in ('done', 'released')
          and not ${carriesOver}
      )
  )`;
};

/**
 * The one condition that keeps this delivery row from crossing once its worker key qualifies, as SQL text (null when
 * nothing on the row denies it). Asked on `outbox_deliveries` joined to its `outbox_messages`.
 */
export const carryOverRowDenial = (keys: ReleaseCarryOverKeys) => sql<string | null>`case
    when ${outboxDeliveries.status} <> 'pending' then 'the delivery is ' || ${outboxDeliveries.status}
    when ${outboxDeliveries.claimedBy} is not null then 'claimed by ' || ${outboxDeliveries.claimedBy} || ' of the retiring release'
    when ${outboxMessages.matchedAt} is null then 'its message is not matched yet'
    when ${outboxMessages.completionOriginalRevision} is not null
      and ${outboxMessages.completionOriginalRevision} is distinct from ${keys.retiringRevision}
      then 'completion debt of revision ' || ${outboxMessages.completionOriginalRevision} || ', not of the retiring revision'
    when ${outboxMessages.completionOriginalRevision} is not null and not ${completionDebtCarries(keys)}
      then 'completion debt of revision ' || ${outboxMessages.completionOriginalRevision} || ' for consumer ' || ${outboxMessages.completionConsumerModuleKey} || ' under a subscription whose worker keys the next release changes or does not carry over'
    when not (${backgroundEligibleConsumer(keys.liveCoreSystemConsumers)})
      then 'consumer ' || ${outboxDeliveries.consumerModuleKey} || ' is not background-eligible for tenant ' || ${outboxMessages.tenantId}::text
    when not (${activeMessageTenant}) then 'tenant ' || ${outboxMessages.tenantId}::text || ' is not active'
    when ${outboxDeliveries.attemptsCount} = 0 and ${outboxDeliveries.availableAt} <= clock_timestamp()
      and ${untriedRedrive}
      then 'an operator redrove it on the retiring release, so that release runs it'
    else null end`;
