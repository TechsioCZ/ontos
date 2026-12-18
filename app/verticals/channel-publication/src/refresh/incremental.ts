import { Array as EffectArray, Clock, Context, Duration, Effect, Option, Predicate } from 'effect';

import { ChangeSignalsPort } from '../ports/change-signals.ts';
import type { ChangeRead } from '../ports/change-signals.ts';
import type { BuildOutcome, BuildRequest } from '../ports/output-builder.ts';
import type { OpaqueCursor } from '../ports/outcomes.ts';
import { PortReuse } from '../ports/reuse.ts';
import type { ReuseSession, ReuseShelves, Shelf } from '../ports/reuse.ts';
import { FULL_RECONCILIATION_MS } from './policy.ts';

/*
 * Incremental processing over a complete baseline (#1739, #1716 F2/Q1=B). A pass keeps the Catalog answers it may take
 * over next time, with the Catalog's change position read before the first question. The next pass takes them over only
 * when the Catalog answers that nothing changed since, and each answer's own bound has not passed. The Catalog states no
 * item, so any change asks all of them again. The result is always a whole document.
 *
 * Everything else is a full pass, asking every owner again: no baseline (a first build or a restarted process), another
 * activation, a recorded invalidation, a baseline older than the full reconciliation interval, a lost or unanswered
 * change position, and a change seen while the build ran. The baseline lives in the worker process only; losing it
 * loses nothing but the optimisation. Event silence alone is never read as unchanged: only the owner's answer is.
 */

/** The most pages of one owner's changes one pass follows; more is a change that cannot be attributed. */
const PAGES_MAX = 20;
const READ_TIMEOUT = Duration.seconds(30);
/** What the Catalog states about everything since a position. */
interface Coverage {
  /** False only when the Catalog was followed to the end and named no change. */
  readonly changed: boolean;
  /** Where to ask from next time; none where the owner gave none, so the next pass cannot take its answers over. */
  readonly position: Option.Option<OpaqueCursor>;
}

interface Baseline {
  readonly activationEpoch: number;
  readonly fullAt: number;
  readonly invalidationSequence: number;
  readonly position: Option.Option<OpaqueCursor>;
  readonly shelves: ReuseShelves;
}

/** The baselines of this process, one per target. A test states its own map. */
export const IncrementalBaselines = Context.Reference<Map<string, Baseline>>(
  '@app/channel-publication/refresh/incremental/IncrementalBaselines',
  { defaultValue: () => new Map() },
);

const UNKNOWN: Coverage = { changed: true, position: Option.none() };

/** How far the reading of the changes has come; `coverage` ends it. */
interface Reading {
  readonly changed: boolean;
  readonly coverage: Option.Option<Coverage>;
  readonly cursor: Option.Option<OpaqueCursor>;
}

const readPage = Effect.fn('Incremental.readPage')(function* readPage(read: ChangeRead, state: Reading) {
  const port = yield* ChangeSignalsPort;
  const answered = yield* port
    .changesSince(read, Option.getOrUndefined(state.cursor))
    .pipe(Effect.timeoutOption(READ_TIMEOUT));
  if (Option.isNone(answered) || !Predicate.isTagged(answered.value, 'Usable')) {
    // A lost position is read again from the beginning, so the next pass has one; this pass takes nothing over.
    const lost =
      Option.isSome(answered) &&
      Predicate.isTagged(answered.value, 'SignalPositionLost') &&
      Option.isSome(state.cursor);
    return lost
      ? { ...state, changed: true, cursor: Option.none<OpaqueCursor>() }
      : { ...state, coverage: Option.some(UNKNOWN) };
  }
  const { next, resume, signals } = answered.value.value;
  const changed = state.changed || signals.length > 0;
  const coverage =
    resume === undefined ? Option.none<Coverage>() : Option.some({ changed, position: Option.some(resume) });
  return { changed, coverage, cursor: Option.fromUndefinedOr(next) };
});

/** What the Catalog of the Tenant states since a position; without one, everything counts as changed. */
const coverageSince = Effect.fn('Incremental.coverageSince')(function* coverageSince(
  { context, tenantId }: BuildRequest,
  since: Option.Option<OpaqueCursor>,
) {
  const read: ChangeRead = {
    application: context.application,
    channel: context.channel,
    owner: 'CATALOG',
    scope: 'TENANT',
    tenantId,
  };
  const start: Reading = { changed: Option.isNone(since), coverage: Option.none(), cursor: since };
  const end = yield* Effect.reduce(
    EffectArray.range(1, PAGES_MAX),
    () => start,
    (state) => (Option.isSome(state.coverage) ? Effect.succeed(state) : readPage(read, state)),
  );
  return Option.getOrElse(end.coverage, () => UNKNOWN);
});

const shelf = <Outcome>(previous: Shelf<Outcome> | undefined): Shelf<Outcome> => ({
  next: new Map(),
  previous: previous?.next ?? new Map(),
});

const sessionOf = (baseline?: Baseline): ReuseSession => ({
  shelves: {
    categories: shelf(baseline?.shelves.categories),
    description: shelf(baseline?.shelves.description),
  },
  takenOver: { count: 0 },
});

const heldCount = ({ shelves }: ReuseSession) => shelves.categories.next.size + shelves.description.next.size;

/**
 * Runs one build over the baseline of its target and keeps the next one. A build that produced no document keeps none,
 * so the next pass is full: what an unfinished pass read is no complete base.
 */
export const incrementally = Effect.fn('Incremental.build')(function* incrementally<Failure, Requirements>(
  request: BuildRequest,
  build: Effect.Effect<BuildOutcome, Failure, Requirements>,
) {
  const baselines = yield* IncrementalBaselines;
  const key = `${request.tenantId}:${request.targetId}`;
  const startedAt = yield* Clock.currentTimeMillis;
  const kept = baselines.get(key);
  // Taken out first: a build that fails or dies leaves no baseline behind.
  baselines.delete(key);
  const baseline =
    kept !== undefined &&
    kept.activationEpoch === request.activationEpoch &&
    kept.invalidationSequence === request.invalidationSequenceSeen &&
    startedAt - kept.fullAt < FULL_RECONCILIATION_MS
      ? kept
      : undefined;
  const coverage = yield* coverageSince(request, baseline?.position ?? Option.none());
  const run = (session: ReuseSession) =>
    build.pipe(
      Effect.updateService(PortReuse, () => Option.some(session)),
      Effect.map((outcome) => ({ outcome, session })),
    );
  let result = yield* run(sessionOf(coverage.changed ? undefined : baseline));
  let changedDuring = false;
  if (result.session.takenOver.count > 0) {
    // A change that arrived while the build ran may concern an answer it took over: then everything is asked again.
    changedDuring = (yield* coverageSince(request, coverage.position)).changed;
    if (changedDuring) {
      result = yield* run(sessionOf());
    }
  }
  const { outcome, session } = result;
  // A pass that took nothing over asked every owner, which is a full reconciliation.
  const full = changedDuring || session.takenOver.count === 0;
  yield* Effect.logInfo('Publication refresh read its owners').pipe(
    Effect.annotateLogs({
      held: heldCount(session),
      mode: full ? 'full' : 'incremental',
      takenOver: session.takenOver.count,
      targetId: request.targetId,
    }),
  );
  if (Predicate.isTagged(outcome, 'Built')) {
    baselines.set(key, {
      activationEpoch: request.activationEpoch,
      fullAt: full || baseline === undefined ? startedAt : baseline.fullAt,
      invalidationSequence: request.invalidationSequenceSeen,
      position: coverage.position,
      shelves: session.shelves,
    });
  }
  return outcome;
});
