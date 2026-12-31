import { trustedNow } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import { Array as EffectArray, DateTime, Duration, Effect, Match, Option, Predicate, Schema } from 'effect';

import { RecordInvalidationPayloadSchema } from '../../shared/action-contracts.ts';
import { changeSignals, ownerPositions, publicationTargets, refreshSchedules } from '../database/schema.ts';
import { ApplicationRefSchema } from '../domain/context.ts';
import type { ChannelPublicationDatabase } from '../database/client.ts';
import { ChannelSchema, PublicationTenantIdSchema } from '../domain/identifiers.ts';
import type { Channel } from '../domain/identifiers.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import { ChangeSignalsPort } from '../ports/change-signals.ts';
import type { ChangeRead, ChangeSignal } from '../ports/change-signals.ts';
import { OpaqueCursorSchema } from '../ports/outcomes.ts';
import type { OpaqueCursor } from '../ports/outcomes.ts';
import type { TenantPhase } from './batch.ts';
import { contained } from './contained.ts';
import { dependsOnOwner } from './invalidation.ts';
import { RefreshSystemActions } from './system-actions.ts';
import { signalIntakeWorkload } from './system-workloads.ts';
import { inTenantTransaction } from './tenant-transaction.ts';

/*
 * What Content, the Catalog, Assortment and the address owner say changed (#1722, #1739). A signal only brings the application's targets forward to a
 * full rebuild; it never narrows what is rebuilt, never proves that nothing else changed, and a lost one is found by the
 * interval. The read position is stored per owner, in the transaction that applied the page, never before. No other
 * owner offers a change feed to this module. Where owners are asked only inside a claimed delivery, the intake runs in
 * one, for the feeds of the target the delivery names.
 *
 * A read Content does not serve is never silent (#1738, #1740). A refusal ends what the dependent targets of that
 * Channel built before it, once per refusal, through the registered `record-invalidation` Action. An unanswered read
 * brings them forward once per outage, so their next build asks the owner itself. The first answered read after either
 * brings them forward again to catch up.
 */

/** The owners that state what changed and the contexts each feed is read for. The Catalog and Assortment are the Tenant's alone. */
const FEEDS = [
  { owner: 'CONTENT', scopes: ['TENANT', 'CHANNEL', 'STOREFRONT'] },
  { owner: 'CATALOG', scopes: ['TENANT'] },
  { owner: 'ASSORTMENT', scopes: ['TENANT'] },
  { owner: 'STOREFRONT_ADDRESSES', scopes: ['STOREFRONT'] },
] as const;
const SCOPES = FEEDS[0].scopes;
/**
 * The owners whose change about a whole application, or whose lost position, may have withdrawn what is already
 * published: a host, a served language or the profile of an address owner, and a public disclosure rule of Assortment,
 * which names no item, so the whole context stops until it is built again (#1738). Assortment answers a feed without a
 * stored position as changed, so what was published before its first intake stops once as well.
 */
const WITHDRAWING: ReadonlySet<string> = new Set(['ASSORTMENT', 'STOREFRONT_ADDRESSES']);
/** The most pages of one feed read in one pass; the next pass continues from the stored position. */
const PAGES_PER_PASS = 10;
/** How long one page may take before the owner counts as not answering. */
const READ_TIMEOUT = Duration.seconds(30);
/** Beside a feed's position: the owner does not serve it at the moment, and how. */
const TroubleSchema = Schema.Literals(['outage', 'refused']);
type Trouble = typeof TroubleSchema.Type;
const markOf = (key: string, trouble: Trouble) => `${key}!${trouble}`;

export interface SignalFeed {
  readonly channel: string;
  readonly storefrontAppId: string;
  readonly storefrontApplicationId: string;
}

/** The feed of one owner about one application and Channel. */
type OwnerFeed = SignalFeed & { readonly owner: (typeof FEEDS)[number]['owner'] };

/** The distinct feeds the Tenant's active targets depend on. */
export const signalFeedsOf = Effect.fn('RefreshSignals.feeds')(function* signalFeedsOf(
  transaction: LifecycleTransaction,
) {
  return yield* transaction
    .select({
      channel: publicationTargets.channel,
      storefrontAppId: publicationTargets.storefrontAppId,
      storefrontApplicationId: publicationTargets.storefrontApplicationId,
    })
    .from(publicationTargets)
    .where(
      and(eq(publicationTargets.tenantId, transaction.scope.tenantId), eq(publicationTargets.intentState, 'ACTIVE')),
    )
    .groupBy(
      publicationTargets.channel,
      publicationTargets.storefrontAppId,
      publicationTargets.storefrontApplicationId,
    );
}, withLifecyclePersistenceFailure);

const makeDue = (transaction: LifecycleTransaction, storefrontApplicationId: string) =>
  transaction
    .update(refreshSchedules)
    .set({ nextDueAt: sql`now()`, updatedAt: sql`now()`, version: sql`${refreshSchedules.version} + 1` })
    .where(
      and(
        eq(refreshSchedules.tenantId, transaction.scope.tenantId),
        sql`${refreshSchedules.targetId} in (select ${publicationTargets.id} from ${publicationTargets} where ${publicationTargets.tenantId} = ${transaction.scope.tenantId} and ${publicationTargets.storefrontApplicationId} = ${storefrontApplicationId} and ${publicationTargets.intentState} = 'ACTIVE')`,
      ),
    )
    .pipe(withLifecyclePersistenceFailure);

/** Brings forward the targets of the feed's Channel that materially depend on its owner. */
const makeDependentsDue = (transaction: LifecycleTransaction, feed: OwnerFeed) =>
  transaction
    .update(refreshSchedules)
    .set({ nextDueAt: sql`now()`, updatedAt: sql`now()`, version: sql`${refreshSchedules.version} + 1` })
    .where(
      and(
        eq(refreshSchedules.tenantId, transaction.scope.tenantId),
        sql`${refreshSchedules.targetId} in (select ${publicationTargets.id} from ${publicationTargets} where ${publicationTargets.tenantId} = ${transaction.scope.tenantId} and ${publicationTargets.storefrontApplicationId} = ${feed.storefrontApplicationId} and ${publicationTargets.channel} = ${feed.channel} and ${publicationTargets.intentState} = 'ACTIVE' and ${dependsOnOwner(transaction.scope.tenantId, feed.owner)})`,
      ),
    )
    .pipe(withLifecyclePersistenceFailure);

const storedPosition = (transaction: LifecycleTransaction, { owner, storefrontApplicationId }: OwnerFeed) =>
  transaction
    .select({ handledSequence: ownerPositions.handledSequence, resumeCursors: ownerPositions.resumeCursors })
    .from(ownerPositions)
    .where(
      and(
        eq(ownerPositions.tenantId, transaction.scope.tenantId),
        eq(ownerPositions.owner, owner),
        eq(ownerPositions.storefrontApplicationId, storefrontApplicationId),
      ),
    )
    .for('no key update')
    .pipe(
      withLifecyclePersistenceFailure,
      Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
    );

interface PageSignal {
  readonly itemKey: string | null;
  readonly observedAt: Date;
  readonly position: string;
}

/** Stores the positions and marks of one owner's feeds of an application, and how far its signals are handled. */
const storeCursors = (
  transaction: LifecycleTransaction,
  { owner, storefrontApplicationId }: OwnerFeed,
  cursors: Readonly<Record<string, string>>,
  handledSequence: number,
) =>
  transaction
    .insert(ownerPositions)
    .values({
      handledSequence,
      owner,
      resumeCursors: cursors,
      storefrontApplicationId,
      tenantId: transaction.scope.tenantId,
    })
    .onConflictDoUpdate({
      set: { handledSequence, resumeCursors: cursors, updatedAt: sql`now()` },
      target: [ownerPositions.tenantId, ownerPositions.owner, ownerPositions.storefrontApplicationId],
    })
    .pipe(withLifecyclePersistenceFailure);

/**
 * Applies one answered page in one transaction: the signals are recorded, targets are brought forward when any of them
 * is new or when the feed was not served before, and the position moves. A page read again records nothing and brings
 * nothing forward.
 */
const applyPage = (feed: OwnerFeed, key: string, signals: readonly PageSignal[], cursor: Option.Option<string>) =>
  Effect.fn('RefreshSignals.applyPage')(function* applyInTransaction(transaction: LifecycleTransaction) {
    const { tenantId } = transaction.scope;
    const { owner, storefrontApplicationId } = feed;
    const recorded =
      signals.length === 0
        ? []
        : yield* transaction
            .insert(changeSignals)
            .values(
              signals.map(({ itemKey, observedAt, position }) => ({
                handledAt: sql`now()`,
                itemKey,
                observedAt,
                owner,
                ownerPosition: position,
                scopeKind: itemKey === null ? 'APPLICATION' : 'ITEM',
                storefrontApplicationId,
                tenantId,
              })),
            )
            .onConflictDoNothing()
            .returning({ signalSequence: changeSignals.signalSequence })
            .pipe(withLifecyclePersistenceFailure);
    if (recorded.length > 0) {
      yield* makeDue(transaction, storefrontApplicationId);
    }
    const stored = yield* storedPosition(transaction, feed);
    const entries = Object.entries(Option.getOrUndefined(stored)?.resumeCursors ?? {});
    const marks: ReadonlySet<string> = new Set(TroubleSchema.literals.map((trouble) => markOf(key, trouble)));
    // The owner serves the feed again: what changed while it did not is not known, so the dependents catch up.
    if (entries.some(([name]) => marks.has(name))) {
      yield* makeDependentsDue(transaction, feed);
    }
    const kept = entries.filter(([name]) => name !== key && !marks.has(name));
    const cursors = Object.fromEntries([...kept, ...Option.toArray(cursor).map((value) => [key, value] as const)]);
    const handledSequence = Math.max(
      Option.getOrUndefined(stored)?.handledSequence ?? 0,
      ...recorded.map(({ signalSequence }) => signalSequence),
    );
    yield* storeCursors(transaction, feed, cursors, handledSequence);
    return recorded.length;
  });

/**
 * Marks the feed as not served, keeping its position. Answers whether any scope of its Channel was already marked the
 * same way, which is when the dependents have already been dealt with.
 */
const markTrouble = (feed: OwnerFeed, key: string, trouble: Trouble) =>
  Effect.fn('RefreshSignals.markTrouble')(function* markInTransaction(transaction: LifecycleTransaction) {
    const stored = yield* storedPosition(transaction, feed);
    const cursors = Option.getOrUndefined(stored)?.resumeCursors ?? {};
    const known = SCOPES.some((scope) => markOf(`${feed.channel}:${scope}`, trouble) in cursors);
    yield* storeCursors(
      transaction,
      feed,
      { ...cursors, [markOf(key, trouble)]: trouble },
      Option.getOrUndefined(stored)?.handledSequence ?? 0,
    );
    if (trouble === 'outage' && !known) {
      yield* makeDependentsDue(transaction, feed);
    }
    return known;
  });

/** Whether a refusal of the feed's Channel was already applied. */
const refusalKnown = (feed: OwnerFeed) =>
  Effect.fn('RefreshSignals.refusalKnown')(function* readMarks(transaction: LifecycleTransaction) {
    const stored = yield* storedPosition(transaction, feed);
    const cursors = Option.getOrUndefined(stored)?.resumeCursors ?? {};
    return SCOPES.some((scope) => markOf(`${feed.channel}:${scope}`, 'refused') in cursors);
  });

/**
 * A refusal ends what the dependent targets of the Channel built before it (#1724). The mark is stored only after the
 * Action took effect, so a lost or refused Action is tried again on the next pass.
 */
const applyRefusal = Effect.fn('RefreshSignals.applyRefusal')(function* applyRefusal<Failure, Requirements>(
  phase: TenantPhase<Failure, Requirements>,
  tenantId: string,
  feed: OwnerFeed,
  key: string,
  channel: Channel,
) {
  if (!(yield* phase(refusalKnown(feed)))) {
    const actions = yield* RefreshSystemActions;
    const observedAt = yield* trustedNow.pipe(Effect.orDie);
    const signalKey = `refused:${feed.owner}:${channel}:${DateTime.toEpochMillis(observedAt)}`;
    const payload = yield* Schema.decodeUnknownEffect(RecordInvalidationPayloadSchema)({
      channel,
      observedAt: DateTime.formatIso(observedAt),
      owner: feed.owner,
      reason: 'REVOCATION',
      signalKey,
      storefrontApplicationId: feed.storefrontApplicationId,
    }).pipe(Effect.orDie);
    yield* actions.recordInvalidation(
      { idempotencyKey: `channel-publication.signal:${feed.storefrontApplicationId}:${signalKey}`, tenantId },
      payload,
    );
  }
  yield* phase(markTrouble(feed, key, 'refused'));
});

/**
 * What the Channel's dependent targets built before a withdrawing change stops being served, through the registered
 * `record-invalidation` Action (#1740). It runs before the position moves, so a lost or refused Action is tried again.
 */
const applyWithdrawingChange = Effect.fn('RefreshSignals.applyWithdrawingChange')(function* applyWithdrawingChange(
  tenantId: string,
  feed: OwnerFeed,
  channel: Channel,
  change: string,
  observedAt: DateTime.DateTime,
) {
  const actions = yield* RefreshSystemActions;
  const signalKey = `scope:${feed.owner}:${channel}:${change.slice(-150)}`;
  const payload = yield* Schema.decodeUnknownEffect(RecordInvalidationPayloadSchema)({
    channel,
    observedAt: DateTime.formatIso(observedAt),
    owner: feed.owner,
    reason: 'OWNER_SIGNAL',
    signalKey,
    storefrontApplicationId: feed.storefrontApplicationId,
  }).pipe(Effect.orDie);
  yield* actions.recordInvalidation(
    { idempotencyKey: `channel-publication.signal:${feed.storefrontApplicationId}:${signalKey}`, tenantId },
    payload,
  );
});

/** What is stored of one change of an owner's page. */
const signalOf = ({ observedAt, position, scope }: ChangeSignal): PageSignal => ({
  itemKey: Match.value(scope).pipe(
    Match.tag('ChangedItem', ({ itemKey }) => itemKey),
    Match.tag('ChangedApplication', () => null),
    Match.exhaustive,
  ),
  observedAt: DateTime.toDate(observedAt),
  position,
});

/** One page of one feed. Answers where the next page starts, when the owner has more. */
const takePage = Effect.fn('RefreshSignals.takePage')(function* takePage<Failure, Requirements>(
  phase: TenantPhase<Failure, Requirements>,
  tenantId: string,
  feed: OwnerFeed,
  read: ChangeRead,
  cursor: Option.Option<OpaqueCursor>,
) {
  const changes = yield* ChangeSignalsPort;
  const key = `${feed.channel}:${read.scope}`;
  const answered = yield* changes
    .changesSince(read, Option.getOrUndefined(cursor))
    .pipe(Effect.timeoutOption(READ_TIMEOUT));
  const annotations = {
    channel: feed.channel,
    owner: feed.owner,
    scope: read.scope,
    storefrontApplicationId: feed.storefrontApplicationId,
  };
  if (Option.isNone(answered) || Predicate.isTagged(answered.value, 'Unverifiable')) {
    const reason = Option.match(answered, {
      onNone: () => 'TIMEOUT',
      onSome: (outcome) => (Predicate.isTagged(outcome, 'Unverifiable') ? outcome.reason : 'TIMEOUT'),
    });
    if (!(yield* phase(markTrouble(feed, key, 'outage')))) {
      yield* Effect.logWarning('A change feed is not answered; its dependent targets are checked again').pipe(
        Effect.annotateLogs({ ...annotations, reason }),
      );
    }
    return Option.none<OpaqueCursor>();
  }
  const outcome = answered.value;
  if (Predicate.isTagged(outcome, 'OwnerRefused')) {
    yield* Effect.logWarning('A change feed is refused').pipe(
      Effect.annotateLogs({ ...annotations, reason: outcome.reason }),
    );
    yield* applyRefusal(phase, tenantId, feed, key, read.channel);
    return Option.none<OpaqueCursor>();
  }
  if (Predicate.isTagged(outcome, 'SignalPositionLost')) {
    // Anything may have changed since the lost position: rebuild now and read from the beginning next time.
    if (WITHDRAWING.has(feed.owner)) {
      const observedAt = yield* trustedNow.pipe(Effect.orDie);
      const lost = `lost:${read.channel}:${DateTime.toEpochMillis(observedAt)}`;
      yield* applyWithdrawingChange(tenantId, feed, read.channel, lost, observedAt);
    }
    yield* phase((transaction) =>
      makeDue(transaction, feed.storefrontApplicationId).pipe(
        Effect.andThen(applyPage(feed, key, [], Option.none())(transaction)),
      ),
    );
    return Option.none<OpaqueCursor>();
  }
  const { next, resume, signals } = outcome.value;
  const withdrawing = WITHDRAWING.has(feed.owner)
    ? signals.findLast(({ scope }) => Predicate.isTagged(scope, 'ChangedApplication'))
    : undefined;
  if (withdrawing !== undefined) {
    yield* applyWithdrawingChange(tenantId, feed, read.channel, withdrawing.position, withdrawing.observedAt);
  }
  yield* phase(applyPage(feed, key, signals.map(signalOf), Option.fromUndefinedOr(next ?? resume)));
  return Option.fromUndefinedOr(next);
});

/** One feed from its stored position on, each page applied in its own transaction, up to the pass's page bound. */
const readFeed = Effect.fn('RefreshSignals.readFeed')(function* readFeed<Failure, Requirements>(
  phase: TenantPhase<Failure, Requirements>,
  tenantId: string,
  feed: OwnerFeed,
  scope: ChangeRead['scope'],
) {
  const stored = yield* phase((transaction) => storedPosition(transaction, feed));
  const cursor = Option.fromUndefinedOr(Option.getOrUndefined(stored)?.resumeCursors[`${feed.channel}:${scope}`]).pipe(
    Option.map((value) => OpaqueCursorSchema.make(value)),
  );
  // A stored target whose context no longer decodes is a defect, never a feed to guess at.
  const [application, channel] = yield* Effect.all(
    [
      Schema.decodeUnknownEffect(ApplicationRefSchema)({
        storefrontAppId: feed.storefrontAppId,
        storefrontApplicationId: feed.storefrontApplicationId,
      }),
      Schema.decodeUnknownEffect(ChannelSchema)(feed.channel),
    ],
    { concurrency: 1 },
  ).pipe(Effect.orDie);
  const read: ChangeRead = {
    application,
    channel,
    owner: feed.owner,
    scope,
    tenantId: PublicationTenantIdSchema.make(tenantId),
  };
  // Page after page while the owner has more, up to the pass's bound.
  yield* Effect.reduce(
    EffectArray.range(1, PAGES_PER_PASS),
    () => ({ cursor, done: false }),
    (state) =>
      state.done
        ? Effect.succeed(state)
        : takePage(phase, tenantId, feed, read, state.cursor).pipe(
            Effect.map((next) => ({ cursor: next, done: Option.isNone(next) })),
          ),
  );
});

/** Every owner's feeds about one application and Channel. One feed that fails is logged and does not stop the others. */
const readSignalFeed = <Failure, Requirements>(
  phase: TenantPhase<Failure, Requirements>,
  tenantId: string,
  feed: SignalFeed,
) =>
  Effect.forEach(
    FEEDS.flatMap(({ owner, scopes }) => scopes.map((scope) => ({ owner, scope }))),
    ({ owner, scope }) =>
      contained(readFeed(phase, tenantId, { ...feed, owner }, scope), 'A change feed could not be taken in'),
    { concurrency: 1, discard: true },
  );

/** One pass over every feed the Tenant's active targets depend on, under the signal-intake enrollment. */
export const intakeChangeSignals = Effect.fn('RefreshSignals.intake')(function* intakeChangeSignals(tenantId: string) {
  const actions = yield* RefreshSystemActions;
  yield* actions.enrolled(signalIntakeWorkload, tenantId);
  const feeds = yield* inTenantTransaction(tenantId, signalFeedsOf);
  const phase: TenantPhase<
    Effect.Error<ReturnType<typeof inTenantTransaction<never, never, never>>>,
    ChannelPublicationDatabase
  > = (work) => inTenantTransaction(tenantId, work);
  yield* Effect.forEach(feeds, (feed) => readSignalFeed(phase, tenantId, feed), { concurrency: 1, discard: true });
});

/**
 * The feeds of the application and Channel one target publishes, taken in by the delivery that names it, so their
 * owners are asked for that delivery. An inactive or unknown target has none.
 */
export const intakeTargetSignals = Effect.fn('RefreshSignals.intakeTarget')(function* intakeTargetSignals<
  Failure,
  Requirements,
>(phase: TenantPhase<Failure, Requirements>, tenantId: string, targetId: string) {
  const actions = yield* RefreshSystemActions;
  yield* actions.enrolled(signalIntakeWorkload, tenantId);
  const [feed] = yield* phase((transaction) =>
    transaction
      .select({
        channel: publicationTargets.channel,
        storefrontAppId: publicationTargets.storefrontAppId,
        storefrontApplicationId: publicationTargets.storefrontApplicationId,
      })
      .from(publicationTargets)
      .where(
        and(
          eq(publicationTargets.tenantId, transaction.scope.tenantId),
          eq(publicationTargets.id, targetId),
          eq(publicationTargets.intentState, 'ACTIVE'),
        ),
      )
      .pipe(withLifecyclePersistenceFailure),
  );
  if (feed !== undefined) {
    yield* readSignalFeed(phase, tenantId, feed);
  }
});

/**
 * The targets that can speak for each feed the Tenant's active targets depend on, in one stable order: the admission
 * that lets a delivery ask the owners names a target, and one whose admission fails leaves the next to speak.
 */
export const signalFeedTargetsOf = Effect.fn('RefreshSignals.feedTargets')(function* signalFeedTargetsOf(
  transaction: LifecycleTransaction,
) {
  const targets = yield* transaction
    .select({
      channel: publicationTargets.channel,
      sellingLegalEntityId: publicationTargets.sellingLegalEntityId,
      storefrontApplicationId: publicationTargets.storefrontApplicationId,
      targetId: publicationTargets.id,
    })
    .from(publicationTargets)
    .where(
      and(eq(publicationTargets.tenantId, transaction.scope.tenantId), eq(publicationTargets.intentState, 'ACTIVE')),
    )
    .orderBy(publicationTargets.id)
    .pipe(withLifecyclePersistenceFailure);
  return Object.values(EffectArray.groupBy(targets, (target) => `${target.storefrontApplicationId}:${target.channel}`));
});
