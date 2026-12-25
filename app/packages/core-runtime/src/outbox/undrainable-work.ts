/**
 * What an Outbox drain would wait for and never get.
 *
 * A publication closes durable admission and moves the authority to `draining` before it waits for the Outbox to
 * empty, and from that moment the running release refuses every read and write. Waiting for work that cannot
 * finish therefore costs an outage, so a publisher asks this first and refuses to start the drain instead — the
 * authority stays `active` with its admission unchanged, and the old release keeps serving.
 *
 * What this asks, exactly:
 *
 * - It exempts precisely the rows the drain carries over ({@link carriesOverToNextRelease}), never a worker key
 *   alone: a core-system row that is claimed, attempted, unmatched, redriven or carrying completion debt blocks
 *   the drain, so it must be able to appear here.
 * - It reports a `dead` delivery, which only an operator moves.
 * - It reports a `pending` delivery whose consumer is not background-eligible in its tenant or whose tenant is not
 *   active, asked with the claim's own {@link backgroundEligibleConsumer} and {@link activeMessageTenant}.
 * - It reports a delivery whose next attempt falls after the drain budget and that does not carry over: a tried
 *   or scheduled delivery under a key whose descriptor is identical in the next release crosses the boundary.
 * - It cannot ask the claim's remaining terms without a running host: whether each worker's intrinsic provider
 *   modules are active for the tenant (`intrinsicProvidersActive`, which needs the host's registrations and the
 *   composition catalog), and whether any live host registers the worker key at all. Those are covered
 *   conservatively by age: an unclaimed, never-attempted, due delivery older than a whole drain budget has not
 *   been picked up by anything, whatever the reason, so it is reported.
 */
import { and, asc, eq, gt, lt, notInArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Duration, Effect, Schema } from 'effect';

import { outboxAttempts, outboxDeliveries, outboxDeliveryResolutions, outboxMessages } from '../db/schema.ts';
import type { CoreDbExecutor, CoreTransaction } from '../db/types.ts';
import { carriesOverToNextRelease, carryOverRowDenial } from './carry-over.ts';
import type { ReleaseCarryOverKeys } from './carry-over.ts';
import { OUTBOX_DEFERRED_ATTEMPT_MESSAGE } from './outbox-worker-deferred.ts';
import { activeMessageTenant, backgroundEligibleConsumer } from './consumer-eligibility.ts';
import type { OutboxConsumerKey } from './consumer-eligibility.ts';

/**
 * Why one delivery would never finish inside the drain's budget.
 *
 * - `dead`: only an operator redrive or release moves it; the boot gate already refuses to publish with one.
 * - `no-eligible-consumer`: its consumer module is not background-eligible in its tenant, or its tenant is not active.
 * - `scheduled-beyond-budget`: its next attempt falls after the drain budget expires.
 * - `unclaimed-longer-than-budget`: nothing has picked it up for longer than a whole drain budget.
 */
export const UndrainableOutboxReasonSchema = Schema.Literals([
  'dead',
  'no-eligible-consumer',
  'scheduled-beyond-budget',
  'unclaimed-longer-than-budget',
]);
export type UndrainableOutboxReason = typeof UndrainableOutboxReasonSchema.Type;

export interface UndrainableOutboxDelivery {
  readonly attemptsCount: number;
  readonly availableAt: Date;
  /** The one condition that kept it from crossing to the next release ({@link carryOverDenialOf}). */
  readonly carryOverDenial: string;
  readonly consumerModuleKey: string;
  /** Its owner deferred it to `availableAt` (a wake it asked for), rather than a failure backing off. */
  readonly deferred: boolean;
  readonly outboxMessageId: string;
  readonly reason: UndrainableOutboxReason;
  readonly status: string;
  readonly tenantId: string;
  readonly workerKey: string;
}

/** Enough rows to act on; the message says when there are more. */
export const UNDRAINABLE_REPORT_LIMIT = 20;

/**
 * Work nothing has picked up for longer than a whole drain budget, in the one place both the pre-flight and the
 * operator command ask it. It covers the claim terms that cannot be asked from the database alone — an inactive
 * intrinsic provider, and a worker key no live host registers.
 *
 * Age is measured by `available_at`, never `created_at`: a redrive resets a row to pending and due now while
 * keeping its original `created_at`, and a deploy straight after a documented redrive must not be refused for a
 * row that has been claimable for seconds. A `processing` row counts once its claim lease has been expired for a
 * whole budget — the claim path would hand it to a live host at once, so only a row no host takes stays stuck. A
 * worker whose handler may outlive one lease renews it up to its declared bound (`claim-renewal.ts`), so its live job
 * is not counted.
 *
 * A pending row that waits behind a delivery its own worker key is running now is a queue, not a stall: a host does
 * take that key, and the drain works the queue off once admission closes (an import writes Party search projections
 * faster than their worker runs them beside it, and on 25 December 2026 that queue refused every release on STABLE).
 * If the queue outlasts the budget, the deadline ends the drain as it ends any other.
 */
export const stalledLongerThanBudget = (budgetAgo: SQL) =>
  or(
    and(
      eq(outboxDeliveries.status, 'pending'),
      eq(outboxDeliveries.attemptsCount, 0),
      sql`${outboxDeliveries.claimedBy} is null`,
      lt(outboxDeliveries.availableAt, budgetAgo),
      sql`not exists (
        select 1 from ${outboxDeliveries} as serving
        where serving.worker_key = ${outboxDeliveries.workerKey}
          and serving.status = 'processing'
          and serving.claim_expires_at > clock_timestamp()
      )`,
    ),
    and(eq(outboxDeliveries.status, 'processing'), lt(outboxDeliveries.claimExpiresAt, budgetAgo)),
  );

/**
 * Messages nothing has matched for longer than a whole drain budget. The matcher keeps running while a release
 * drains, so a freshly written unmatched message is in-flight work and drains; one that has waited a whole budget
 * means no matcher is running, and the drain would wait for it in vain. Asked by the publisher's pre-flight and by
 * the operator command alike.
 */
export const countStalledUnmatchedMessages = Effect.fn('Outbox.countStalledUnmatchedMessages')(
  function* countStalledUnmatchedMessages(executor: CoreDbExecutor | CoreTransaction, budgetMs: number) {
    const budgetSeconds = Duration.toSeconds(Duration.millis(budgetMs));
    const [row] = yield* executor
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxMessages)
      .where(
        and(
          sql`${outboxMessages.matchedAt} is null`,
          lt(outboxMessages.createdAt, sql`clock_timestamp() - make_interval(secs => ${budgetSeconds})`),
        ),
      );
    return row?.count ?? 0;
  },
);

export interface UndrainableOutboxWorkInput extends ReleaseCarryOverKeys {
  readonly budgetMs: number;
  /**
   * Every core-system subscription the retiring authority approved, worker key paired with its consumer module. A
   * live host of that release claims these as Core's own work without a tenant module state.
   */
  readonly coreSystemConsumers: readonly OutboxConsumerKey[];
  readonly limit?: number;
  /**
   * How long the drain has left, on the publisher's own budget clock; a delivery due after that never drains.
   * Defaults to `budgetMs`: a drain starting now has its whole budget.
   */
  readonly remainingMs?: number;
}

/**
 * The one condition that keeps a reported delivery from crossing to the next release: its worker key's
 * (`workerKeyDenial`: the retiring authority does not decode, the descriptor or delivery terms differ, ...) unless the
 * key carries this kind of work over, then its row's (claimed, unmatched, completion debt, no live consumer, ...).
 */
export const carryOverDenialOf = (
  keys: ReleaseCarryOverKeys,
  row: {
    readonly attemptsCount: number;
    readonly redriven: boolean;
    readonly rowDenial: string | null;
    readonly workerKey: string;
  },
): string => {
  // Core's own untouched work crosses under the key alone; once tried, or redriven by an operator, it does not.
  if (keys.carriedOverWorkerKeys.includes(row.workerKey) && row.attemptsCount === 0) {
    return row.redriven
      ? 'an operator redrove it on the retiring release, so that release runs it'
      : (row.rowDenial ?? 'not carried over');
  }
  if (keys.carriedOverWorkerKeys.includes(row.workerKey)) {
    return "Core's own work crosses only untouched, and this delivery was already tried";
  }
  return keys.workerKeyDenial(row.workerKey) ?? row.rowDenial ?? 'its next attempt waits beyond the drain budget';
};

/**
 * The deliveries a drain starting now would wait for in vain, oldest first. Work that is genuinely in flight —
 * claimed, or retrying inside the budget with a live consumer — is not reported: that work drains.
 */
export const listUndrainableOutboxWork = Effect.fn('Outbox.listUndrainableWork')(function* listUndrainableOutboxWork(
  executor: CoreDbExecutor | CoreTransaction,
  input: UndrainableOutboxWorkInput,
) {
  const budgetSeconds = Duration.toSeconds(Duration.millis(input.budgetMs));
  const remainingSeconds = Duration.toSeconds(Duration.millis(input.remainingMs ?? input.budgetMs));
  const deadline = sql`clock_timestamp() + make_interval(secs => ${remainingSeconds})`;
  const budgetAgo = sql`clock_timestamp() - make_interval(secs => ${budgetSeconds})`;
  const carriesOver = carriesOverToNextRelease(input);
  const noLiveConsumer = or(
    sql`not (${backgroundEligibleConsumer(input.coreSystemConsumers)})`,
    sql`not (${activeMessageTenant})`,
  );
  const ineligible = and(eq(outboxDeliveries.status, 'pending'), noLiveConsumer);
  const stalled = stalledLongerThanBudget(budgetAgo);
  const rows = yield* executor
    .select({
      attemptsCount: outboxDeliveries.attemptsCount,
      availableAt: outboxDeliveries.availableAt,
      consumerModuleKey: outboxDeliveries.consumerModuleKey,
      // The deferral settles the delivery's latest attempt with this exact message; a failure records its own.
      deferred: sql<boolean>`coalesce((
          select ${outboxAttempts.errorMessage} from ${outboxAttempts}
          where ${outboxAttempts.outboxDeliveryId} = ${outboxDeliveries.outboxDeliveryId}
          order by ${outboxAttempts.startedAt} desc limit 1
        ) = ${OUTBOX_DEFERRED_ATTEMPT_MESSAGE}, false)`,
      outboxMessageId: outboxDeliveries.outboxMessageId,
      reason: sql<UndrainableOutboxReason>`case
          when ${outboxDeliveries.status} = 'dead' then 'dead'
          when ${outboxDeliveries.availableAt} > ${deadline} then 'scheduled-beyond-budget'
          when ${ineligible} then 'no-eligible-consumer'
          else 'unclaimed-longer-than-budget' end`,
      redriven: sql<boolean>`exists (select 1 from ${outboxDeliveryResolutions} where ${outboxDeliveryResolutions.outboxDeliveryId} = ${outboxDeliveries.outboxDeliveryId})`,
      rowDenial: carryOverRowDenial(input),
      status: outboxDeliveries.status,
      tenantId: outboxMessages.tenantId,
      workerKey: outboxDeliveries.workerKey,
    })
    .from(outboxDeliveries)
    .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
    .where(
      and(
        notInArray(outboxDeliveries.status, ['done', 'released']),
        // Exactly the rows the drain carries over are exempt, and only those.
        carriesOver === undefined ? undefined : sql`not ${carriesOver}`,
        or(eq(outboxDeliveries.status, 'dead'), gt(outboxDeliveries.availableAt, deadline), ineligible, stalled),
      ),
    )
    .orderBy(asc(outboxDeliveries.createdAt), asc(outboxDeliveries.outboxDeliveryId))
    .limit(input.limit ?? UNDRAINABLE_REPORT_LIMIT);
  return rows.map(({ redriven, rowDenial, ...row }): UndrainableOutboxDelivery => ({
    ...row,
    carryOverDenial: carryOverDenialOf(input, { ...row, redriven, rowDenial }),
  }));
});

/** The reason, with why a delivery is due too late when its own owner asked for that wake. */
const describeReason = (delivery: UndrainableOutboxDelivery) =>
  delivery.reason === 'scheduled-beyond-budget' && delivery.deferred
    ? `${delivery.reason} (deferred by its owner until ${DateTime.formatIso(DateTime.makeUnsafe(delivery.availableAt))})`
    : delivery.reason;

/** One reported delivery, for an operator. */
const describeUndrainableDelivery = (delivery: UndrainableOutboxDelivery) =>
  `${describeReason(delivery)}: --tenant-id ${delivery.tenantId} --message-id ${delivery.outboxMessageId} --worker-key ${delivery.workerKey} (consumer ${delivery.consumerModuleKey}, ${delivery.status}, attempts ${String(delivery.attemptsCount)}, available at ${DateTime.formatIso(DateTime.makeUnsafe(delivery.availableAt))}; not carried over: ${delivery.carryOverDenial})`;

/**
 * The supported operator action for each reason, named once per refusal. A row is only ever reported when it does
 * not carry over, so the `scheduled-beyond-budget` action says why an idle row could not cross the boundary.
 */
const UNDRAINABLE_REMEDIES = {
  dead: 'redrive it once its owner is healthy, or release it once its effect is settled by hand: `pnpm outbox:dead-delivery redrive|release --tenant-id … --message-id … --worker-key … --operator … --reason …`; a redriven delivery that fails again and backs off carries over to the next release',
  'no-eligible-consumer':
    'make its consumer claimable again: activate the consumer module in that tenant or reactivate the tenant',
  'scheduled-beyond-budget':
    'it waits for an attempt due after the drain budget and cannot cross to the next release for the reason named on its row; once that cause is repaired, make it due now on the running release with `node scripts/outbox-retry-pending-delivery.mts --tenant-id … --message-id … --worker-key … --operator … --reason …` and deploy again, or wait until it finishes or is dead and resolve it with `pnpm outbox:dead-delivery`',
  'unclaimed-longer-than-budget':
    'no host takes this worker key: restore the Outbox Worker host that serves it (see DEPLOYMENT.md, "Outbox work that cannot drain")',
} as const satisfies Readonly<Record<UndrainableOutboxReason, string>>;

/** One operator-readable line naming every reported row and the supported action, or `''` when the drain can finish. */
export const describeUndrainableOutboxWork = (deliveries: readonly UndrainableOutboxDelivery[]): string => {
  if (deliveries.length === 0) {
    return '';
  }
  const more =
    deliveries.length === UNDRAINABLE_REPORT_LIMIT
      ? ` (first ${String(UNDRAINABLE_REPORT_LIMIT)}; \`pnpm composition:drain-preflight\` shows the current state)`
      : '';
  const reasons = [...new Set(deliveries.map(({ reason }) => reason))];
  const remedies = reasons.map((reason) => `${reason}: ${UNDRAINABLE_REMEDIES[reason]}`).join('; ');
  return `Outbox work that this drain could never finish${more}: ${deliveries.map(describeUndrainableDelivery).join('; ')}. What to do: ${remedies}.`;
};
