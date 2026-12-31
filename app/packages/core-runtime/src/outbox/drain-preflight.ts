/**
 * What a publication's Outbox drain would do with each piece of outstanding work, as diagnostics.
 *
 * This is advisory only and takes no lock: it never stalls a running publisher, and a publisher re-asks the same
 * questions under its own publication lock before it writes anything. It reads no payload and no personal data —
 * only identifiers, worker keys, statuses and times.
 */
import { and, asc, eq, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import { Duration, Effect, Schema } from 'effect';

import { outboxDeliveries, outboxDeliveryResolutions, outboxMessages } from '../db/schema.ts';
import type { CoreDbExecutor } from '../db/types.ts';
import { carriesOverToNextRelease, carryOverRowDenial } from './carry-over.ts';
import type { ReleaseCarryOverKeys } from './carry-over.ts';
import { carryOverDenialOf, stalledLongerThanBudget } from './undrainable-work.ts';
import { activeMessageTenant, backgroundEligibleConsumer } from './consumer-eligibility.ts';
import type { OutboxConsumerKey } from './consumer-eligibility.ts';

/**
 * How one outstanding delivery meets the next release's drain.
 *
 * - `drain`: a live consumer can claim it, so the retiring release finishes it inside the drain.
 * - `carry-over`: Core's own untouched work, or any unclaimed work already tried or scheduled for later, under a
 *   proven-identical descriptor; it crosses the boundary and the next release's host runs it.
 * - `block`: neither, so the drain would wait for it and never get it.
 */
const CARRY_OVER = 'carry-over';
export const DrainWorkOutcomeSchema = Schema.Literals(['drain', CARRY_OVER, 'block']);
export type DrainWorkOutcome = typeof DrainWorkOutcomeSchema.Type;

export interface DrainWorkRow {
  readonly attemptsCount: number;
  readonly availableAt: Date;
  readonly beyondBudget: boolean;
  /** The shared carry-over predicate, evaluated by the database on this row. */
  readonly carriesOver: boolean;
  /** When it does not carry over, the one condition that denied it (`carryOverDenialOf`). */
  readonly carryOverDenial: string;
  readonly claimed: boolean;
  readonly consumerModuleKey: string;
  readonly eligible: boolean;
  readonly matched: boolean;
  readonly outboxMessageId: string;
  readonly status: string;
  readonly tenantId: string;
  readonly trackedRevision: string | null;
  /** Nothing has picked it up for longer than a whole drain budget. */
  readonly unclaimedTooLong: boolean;
  /** Its next attempt is still in the future. */
  readonly waiting: boolean;
  readonly workerKey: string;
}

export const DRAIN_PREFLIGHT_ROW_LIMIT = 200;

/**
 * Every non-terminal delivery with the facts the drain decides on. `coreSystemWorkerKeys` are the core-system keys
 * the retiring authority approved, which is what {@link backgroundEligibleConsumer} treats as Core's own work.
 */
export const listDrainWork = Effect.fn('Outbox.listDrainWork')(function* listDrainWork(
  executor: CoreDbExecutor,
  input: ReleaseCarryOverKeys & {
    readonly budgetMs: number;
    readonly coreSystemConsumers: readonly OutboxConsumerKey[];
    readonly limit?: number;
  },
) {
  const budgetSeconds = Duration.toSeconds(Duration.millis(input.budgetMs));
  const deadline = sql`clock_timestamp() + make_interval(secs => ${budgetSeconds})`;
  const budgetAgo = sql`clock_timestamp() - make_interval(secs => ${budgetSeconds})`;
  const carriesOver = carriesOverToNextRelease(input);
  const rows = yield* executor
    .select({
      attemptsCount: outboxDeliveries.attemptsCount,
      availableAt: outboxDeliveries.availableAt,
      beyondBudget: sql<boolean>`${outboxDeliveries.availableAt} > ${deadline}`,
      carriesOver: carriesOver === undefined ? sql<boolean>`false` : sql<boolean>`coalesce(${carriesOver}, false)`,
      claimed: sql<boolean>`${outboxDeliveries.claimedBy} is not null`,
      consumerModuleKey: outboxDeliveries.consumerModuleKey,
      eligible: sql<boolean>`(${backgroundEligibleConsumer(input.coreSystemConsumers)}) and (${activeMessageTenant})`,
      matched: sql<boolean>`${outboxMessages.matchedAt} is not null`,
      outboxMessageId: outboxDeliveries.outboxMessageId,
      redriven: sql<boolean>`exists (select 1 from ${outboxDeliveryResolutions} where ${outboxDeliveryResolutions.outboxDeliveryId} = ${outboxDeliveries.outboxDeliveryId})`,
      rowDenial: carryOverRowDenial(input),
      status: outboxDeliveries.status,
      tenantId: outboxMessages.tenantId,
      trackedRevision: outboxMessages.completionOriginalRevision,
      unclaimedTooLong: sql<boolean>`coalesce(${stalledLongerThanBudget(budgetAgo)}, false)`,
      waiting: sql<boolean>`${outboxDeliveries.availableAt} > clock_timestamp()`,
      workerKey: outboxDeliveries.workerKey,
    })
    .from(outboxDeliveries)
    .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
    .where(notInArray(outboxDeliveries.status, ['done', 'released']))
    .orderBy(asc(outboxDeliveries.createdAt), asc(outboxDeliveries.outboxDeliveryId))
    .limit(input.limit ?? DRAIN_PREFLIGHT_ROW_LIMIT);
  return rows.map(({ redriven, rowDenial, ...row }): DrainWorkRow => ({
    ...row,
    carryOverDenial: carryOverDenialOf(input, { ...row, redriven, rowDenial }),
  }));
});

/** Non-terminal Outbox work counted by worker key and status; no identifiers, so it is safe to print in full. */
export const countDrainWork = Effect.fn('Outbox.countDrainWork')(function* countDrainWork(executor: CoreDbExecutor) {
  return yield* executor
    .select({
      count: sql<number>`count(*)::int`,
      status: outboxDeliveries.status,
      workerKey: outboxDeliveries.workerKey,
    })
    .from(outboxDeliveries)
    .where(notInArray(outboxDeliveries.status, ['done', 'released']))
    .groupBy(outboxDeliveries.workerKey, outboxDeliveries.status)
    .orderBy(asc(outboxDeliveries.workerKey), asc(outboxDeliveries.status));
});

/** Messages still waiting to be matched; any one of them blocks a drain on its own. */
export const countUnmatchedMessages = Effect.fn('Outbox.countUnmatchedMessages')(function* countUnmatchedMessages(
  executor: CoreDbExecutor,
) {
  const [row] = yield* executor
    .select({ count: sql<number>`count(*)::int` })
    .from(outboxMessages)
    .where(isNull(outboxMessages.matchedAt));
  return row?.count ?? 0;
});

/**
 * How the drain would treat one row, by exactly the conditions the drain predicate applies: Core's own untouched
 * work under a carried-over key crosses the boundary, work with a live consumer drains, the rest blocks.
 */
export interface DrainWorkVerdict {
  readonly outcome: DrainWorkOutcome;
  readonly why: string;
}

export const classifyDrainWork = (row: DrainWorkRow): DrainWorkVerdict => {
  if (row.carriesOver && row.status === 'dead') {
    return { outcome: CARRY_OVER, why: 'quarantined; check outcome before explicit operator action' };
  }
  if (row.carriesOver) {
    const firstAttempt =
      row.trackedRevision === null
        ? 'unclaimed first attempt under a proven-identical descriptor; the next release runs it'
        : 'unclaimed first attempt with transferable completion debt under identical delivery terms';
    return {
      outcome: CARRY_OVER,
      why:
        row.attemptsCount === 0 && !row.waiting
          ? firstAttempt
          : 'tried or scheduled and not running, under a proven-identical descriptor; the next release runs its next attempt',
    };
  }
  if (row.status === 'dead') {
    return { outcome: 'block', why: 'dead; only an operator redrive or release moves it' };
  }
  if (row.beyondBudget) {
    return {
      outcome: 'block',
      why: `its next attempt falls after the drain budget; not carried over: ${row.carryOverDenial}`,
    };
  }
  if (!row.eligible && row.status === 'pending') {
    return {
      outcome: 'block',
      why: 'no eligible consumer: its consumer module is not background-eligible in its tenant, or its tenant is not active',
    };
  }
  if (row.unclaimedTooLong) {
    return { outcome: 'block', why: 'nothing has picked it up for longer than a whole drain budget' };
  }
  if (!row.matched) {
    return { outcome: 'block', why: 'its message is not matched yet' };
  }
  return { outcome: 'drain', why: 'a live consumer can claim it' };
};

/** Whether the retiring authority approved this delivery's worker key, and whether this release matches it. */
export const describeWorkerKeyIdentity = (
  workerKey: string,
  sets: ReleaseCarryOverKeys & {
    readonly approvedWorkerKeys: readonly string[];
  },
): string => {
  if (sets.carriedOverWorkerKeys.includes(workerKey) || sets.idleCarriedOverWorkerKeys.includes(workerKey)) {
    return 'identical';
  }
  return sets.approvedWorkerKeys.includes(workerKey) ? 'differs-or-unversioned' : 'absent';
};

/** Non-terminal deliveries whose message carries completion debt; it crosses only with deliveries that carry over. */
export const countTrackedDebt = Effect.fn('Outbox.countTrackedDebt')(function* countTrackedDebt(
  executor: CoreDbExecutor,
) {
  const [row] = yield* executor
    .select({ count: sql<number>`count(*)::int` })
    .from(outboxDeliveries)
    .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
    .where(
      and(
        notInArray(outboxDeliveries.status, ['done', 'released']),
        isNotNull(outboxMessages.completionOriginalRevision),
      ),
    );
  return row?.count ?? 0;
});

/** What a publication of this release would do with the authority as it stands, from the facts each path checks. */
export interface PublicationVerdictInput {
  /** Deliveries the publisher's own pre-flight would refuse (the `active` path). */
  readonly deliveriesRefused: number;
  /**
   * What a promote of a `migrated` authority blocks on, counted with `requireDrainedWork`'s own predicates
   * (`countDrainBlockers`): durable owner workflows, unmatched messages, and deliveries that do not carry over.
   */
  readonly drainBlockers: { readonly deliveries: number; readonly durable: number; readonly unmatched: number };
  readonly phase: 'active' | 'draining' | 'sealed' | 'migrated';
  /** Messages no matcher has taken for a whole drain budget (what the `active` pre-flight refuses on). */
  readonly stalledMessages: number;
  /** Messages not matched yet; on the `active` path the publisher waits for the running matcher to take them. */
  readonly unmatched: number;
}

export interface PublicationVerdict {
  readonly line: string;
  readonly proceeds: boolean;
}

/**
 * The verdict per phase, applying each publication path's own rule:
 * - `active` runs the pre-flight: it refuses on a delivery that could never drain or a message unmatched for a
 *   whole budget. A fresh unmatched message is waited for (the running matcher takes it) before the fence
 *   re-checks under the exclusive lock.
 * - `migrated` promotes without a drain; its `requireDrainedWork` blocks on any durable workflow, any unmatched
 *   message, and any delivery that does not carry over.
 * - `draining` resumes a drain the running release already refuses reads for; `sealed` is refused outright.
 */
export const publicationVerdict = (input: PublicationVerdictInput): PublicationVerdict => {
  if (input.phase === 'draining') {
    return {
      line: 'this authority is draining: the running release already refuses reads, and a publication would resume its Outbox drain rather than run this pre-flight. Follow "Returning a stuck authority to active" in docs/architecture/DEPLOYMENT.md.',
      proceeds: false,
    };
  }
  if (input.phase === 'sealed') {
    return {
      line: 'this authority is sealed: a replacement publication is refused outright until a migration completes.',
      proceeds: false,
    };
  }
  if (input.phase === 'migrated') {
    const { deliveries, durable, unmatched } = input.drainBlockers;
    const proceeds = deliveries === 0 && durable === 0 && unmatched === 0;
    const blockers = `${String(deliveries)} delivery(ies) that do not carry over; ${String(durable)} durable workflow(s); ${String(unmatched)} unmatched message(s)`;
    const answer = proceeds ? 'yes' : `no (${blockers})`;
    return {
      line: `a publication of this release would promote without a drain (the authority is migrated); its promotion check would pass: ${answer}`,
      proceeds,
    };
  }
  const blockers = [
    ...(input.deliveriesRefused === 0 ? [] : [`${String(input.deliveriesRefused)} delivery(ies) would be refused`]),
    ...(input.stalledMessages === 0
      ? []
      : [`${String(input.stalledMessages)} message(s) unmatched for longer than the drain budget`]),
  ];
  const proceeds = blockers.length === 0;
  const answer = proceeds ? 'yes' : `no (${blockers.join('; ')})`;
  const waits =
    proceeds && input.unmatched > 0
      ? ` (it first waits for the running matcher to take ${String(input.unmatched)} unmatched message(s))`
      : '';
  return { line: `a publication of this release would start its drain: ${answer}${waits}`, proceeds };
};
