import { Clock, Duration, Effect, Option, Ref, Result, Schema } from 'effect';

import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { Exchange, JsonBody } from './http.mts';
import { GUEST_ROUTES, Outcome, classifyAnswer, isCatchingUp, newTally, readAnswered } from './outcomes.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { awaitSettled, knownRuns, settleFields } from './projection.mts';
import type { ProjectionOperator, ProjectionWorkKind, SettleOutcome, SettleScope } from './projection.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE, refusalFields } from './seed.mts';
import { typedPrefix } from './staff.mts';

/*
 * What a Guest sees while an index drill changes Search's index state, and whether it sees the same afterwards.
 * Before a drill every probe question is asked once (a declared 503 or a lane catching up is waited out to the bound)
 * and its Products, Categories and Content are kept; after the drill the same questions must find the same. Meanwhile
 * the three Guest routes are asked for the published run Product every second: an answer may be the Product, a lane
 * catching up (no total), a declared retryable 503/504 problem or, for suggestions, any strict answer. It may never be
 * a complete answer without the Product (an outage or a lost index shown as "no results"), a 5xx Search did not
 * declare, a lost answer, a malformed answer, a refusal, or a problem that carries results.
 */

const PHASE = 'storefront';
const POLL_INTERVAL = Duration.seconds(1);
const strict = { onExcessProperty: 'error' } as const;
const listingAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema), strict);
const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResponseSchema), strict);
const suggestionsAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(StorefrontSearchSuggestionsResponseSchema),
  strict,
);
/** Members of a search result; a problem body carrying any of them discloses results. */
const RESULT_MEMBERS = ['categories', 'content', 'groups', 'items', 'products', 'total'];
const anyObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

/** The published run Product the routes are asked for: its ID and its current storefront word. */
export interface DrillProduct {
  readonly productId: string;
  readonly query: string;
}

/** One question asked before and after a drill. */
export interface DrillProbe {
  /** What the question is for, as the report names it. */
  readonly label: string;
  readonly query: string;
  /** The one record the probe is about: it must be among the answer's Categories or Products, before and after. */
  readonly target?: { readonly id: string; readonly kind: 'category' | 'product' };
}

/** What one full search answered for a probe: none when no strict HTTP 200 results answer came back. */
export interface ProbeAnswer {
  readonly categoryIds: readonly string[];
  /** No next page and an explicit total: the Products are all there are. */
  readonly complete: boolean;
  readonly contentIds: readonly string[];
  readonly productIds: readonly string[];
}

const fullQuestion = (query: string): JsonBody => ({ limit: 24, locale: STOREFRONT_LOCALE, query });

/** The Products, Categories and Content of one strict full search answer. */
export const probeAnswerOf = (answer: Exchange): Option.Option<ProbeAnswer> =>
  answer.status === 200
    ? fullAnswer(answer.body).pipe(
        Option.flatMap((page) =>
          page.state === 'results'
            ? Option.some({
                categoryIds:
                  page.categories.state === 'ready' ? page.categories.items.map((item) => item.categoryId) : [],
                complete: page.products.nextCursor === undefined && page.products.total !== undefined,
                contentIds: page.content.state === 'ready' ? page.content.items.map((item) => item.contentId) : [],
                productIds: page.products.items.map((item) => item.productId),
              })
            : Option.none(),
        ),
      )
    : Option.none();

/** Asks one probe on full search, waiting out a declared 503 or a lane catching up to the bound. */
export const askProbe = (read: GuestRead, query: string, timeout: Duration.Duration) =>
  readAnswered(read, 'full', fullQuestion(query), timeout, newTally()).pipe(
    Effect.map(({ answer }) => probeAnswerOf(answer)),
  );

export type Snapshot = ReadonlyMap<string, Option.Option<ProbeAnswer>>;

export const snapshot = (read: GuestRead, probes: readonly DrillProbe[], timeout: Duration.Duration) =>
  Effect.gen(function* takeSnapshot() {
    const answers = new Map<string, Option.Option<ProbeAnswer>>();
    for (const probe of probes) {
      answers.set(probe.label, yield* askProbe(read, probe.query, timeout));
    }
    const taken: Snapshot = answers;
    return taken;
  });

const missingFrom = (before: readonly string[], after: readonly string[]) => {
  const present = new Set(after);
  return before.filter((id) => !present.has(id));
};
const addedTo = (before: readonly string[], after: readonly string[]) => missingFrom(after, before);

/** One probe judged: its verdict and the counts that decided it. */
export interface ProbeComparison {
  readonly fields: ProofFields;
  readonly verdict: ProofVerdict;
}

const holds = (answer: ProbeAnswer, target: NonNullable<DrillProbe['target']>) =>
  (target.kind === 'category' ? answer.categoryIds : answer.productIds).includes(target.id);

/**
 * One probe after the drill against itself before it. A probe that found nothing before (or not its target) proves
 * nothing and is BLOCKED. After the drill it must find its target and every Product, Category and Content it found
 * before; a complete answer before must be the same complete set after (nothing lost, nothing revived).
 */
export const compareProbe = (
  probe: DrillProbe,
  before: Option.Option<ProbeAnswer>,
  after: Option.Option<ProbeAnswer>,
): ProbeComparison => {
  if (Option.isNone(before)) {
    return { fields: { before: 'unanswered' }, verdict: 'BLOCKED' };
  }
  const found = before.value.productIds.length + before.value.categoryIds.length + before.value.contentIds.length;
  const { target } = probe;
  if (found === 0 || (target !== undefined && !holds(before.value, target))) {
    return { fields: { before: 'nothing found' }, verdict: 'BLOCKED' };
  }
  if (Option.isNone(after)) {
    return { fields: { after: 'unanswered', found }, verdict: 'FAIL' };
  }
  const was = before.value;
  const is = after.value;
  const lost =
    missingFrom(was.productIds, is.productIds).length +
    missingFrom(was.categoryIds, is.categoryIds).length +
    missingFrom(was.contentIds, is.contentIds).length;
  const revived = was.complete && is.complete ? addedTo(was.productIds, is.productIds).length : 0;
  const targetFound = target === undefined || holds(is, target);
  const fields = {
    categories: `${String(was.categoryIds.length)}→${String(is.categoryIds.length)}`,
    complete: is.complete,
    content: `${String(was.contentIds.length)}→${String(is.contentIds.length)}`,
    lost,
    products: `${String(was.productIds.length)}→${String(is.productIds.length)}`,
    revived,
    targetFound,
  };
  return { fields, verdict: lost === 0 && revived === 0 && targetFound ? 'PASS' : 'FAIL' };
};

/** Records one check per probe: it answers after the drill as it did before. */
export const recordProbes = (label: string, probes: readonly DrillProbe[], before: Snapshot, after: Snapshot) =>
  Effect.forEach(
    probes,
    (probe) => {
      const compared = compareProbe(
        probe,
        before.get(probe.label) ?? Option.none(),
        after.get(probe.label) ?? Option.none(),
      );
      return record(
        check(PHASE, `${label}: "${probe.label}" answers as before`, compared.verdict, {
          expected:
            compared.verdict === 'BLOCKED'
              ? 'a probe that found its record before the drill'
              : 'every Product, Category and Content found before, and no Product a complete answer did not have',
          fields: compared.fields,
        }),
      );
    },
    { discard: true },
  );

/** What one answer during a drill means for the published Product. */
const CATCHING_UP = 'catching-up';
const DECLARED_UNAVAILABLE = 'declared-unavailable';
export const WindowReadingSchema = Schema.Literals([
  'answered',
  CATCHING_UP,
  DECLARED_UNAVAILABLE,
  'disclosed',
  'dropped',
  'lost',
  'malformed',
  'refused',
  'served',
  'undeclared',
]);
export type WindowReading = typeof WindowReadingSchema.Type;

const disclosesResults = (answer: Exchange) =>
  answer.status !== 200 &&
  Option.exists(anyObject(answer.body), (body) => RESULT_MEMBERS.some((member) => member in body));

interface Named {
  readonly complete: boolean;
  readonly named: boolean;
}

const namedIn = (route: GuestRoute, body: string, productId: string): Option.Option<Named> => {
  const names = (items: readonly { readonly productId: string }[]) =>
    items.some((item) => item.productId === productId);
  if (route === 'listing') {
    return listingAnswer(body).pipe(
      Option.flatMap((page) =>
        page.state === 'results'
          ? Option.some({
              complete: page.nextCursor === undefined && page.total !== undefined,
              named: names(page.items),
            })
          : Option.none(),
      ),
    );
  }
  if (route === 'full') {
    return fullAnswer(body).pipe(
      Option.flatMap((page) =>
        page.state === 'results'
          ? Option.some({
              complete: page.products.nextCursor === undefined && page.products.total !== undefined,
              named: names(page.products.items),
            })
          : Option.none(),
      ),
    );
  }
  // Suggestions claim no completeness: any strict answer to a question is an answer.
  return suggestionsAnswer(body).pipe(
    Option.flatMap((answer) =>
      answer.state === 'empty_query' ? Option.none() : Option.some({ complete: false, named: true }),
    ),
  );
};

export const judgeWindowAnswer = (route: GuestRoute, answer: Exchange, productId: string): WindowReading => {
  if (disclosesResults(answer)) {
    return 'disclosed';
  }
  const { outcome } = classifyAnswer(route, answer);
  if (outcome === Outcome.NoAnswer) {
    return 'lost';
  }
  if (outcome === Outcome.Unavailable) {
    return DECLARED_UNAVAILABLE;
  }
  if (outcome === Outcome.Undeclared) {
    return 'undeclared';
  }
  if (answer.status !== 200) {
    return 'refused';
  }
  if (isCatchingUp(route, answer)) {
    return CATCHING_UP;
  }
  return Option.match(namedIn(route, answer.body, productId), {
    onNone: (): WindowReading => 'malformed',
    onSome: ({ complete, named }): WindowReading => {
      if (route === 'suggestions') {
        return 'answered';
      }
      if (named) {
        return 'served';
      }
      return complete ? 'dropped' : CATCHING_UP;
    },
  });
};

export interface WindowTally {
  readonly counts: Record<WindowReading, number>;
  elapsedMs: number;
  rounds: number;
  readonly statuses: Set<string>;
}

export const newWindowTally = (): WindowTally => ({
  counts: {
    answered: 0,
    [CATCHING_UP]: 0,
    [DECLARED_UNAVAILABLE]: 0,
    disclosed: 0,
    dropped: 0,
    lost: 0,
    malformed: 0,
    refused: 0,
    served: 0,
    undeclared: 0,
  },
  elapsedMs: 0,
  rounds: 0,
  statuses: new Set(),
});

const routeQuestion = (route: GuestRoute, query: string): JsonBody =>
  route === 'suggestions' ? { locale: STOREFRONT_LOCALE, query: typedPrefix(query) } : fullQuestion(query);

/**
 * Asks the three routes for the Product once a second until `done` is set or the bound passes; `onAnswer` sees every
 * full search answer (the configuration drill judges its groups). Every answer is tallied.
 */
export const observeWindow = (
  read: GuestRead,
  product: DrillProduct,
  done: Ref.Ref<boolean>,
  timeout: Duration.Duration,
  onFullAnswer?: (answer: Exchange) => void,
) =>
  Effect.gen(function* observe() {
    const tally = newWindowTally();
    const started = yield* Clock.currentTimeMillis;
    for (;;) {
      tally.rounds += 1;
      for (const route of GUEST_ROUTES) {
        const answer = yield* read(route, routeQuestion(route, product.query));
        tally.counts[judgeWindowAnswer(route, answer, product.productId)] += 1;
        tally.statuses.add(answer.status === null ? 'none' : String(answer.status));
        if (route === 'full') {
          onFullAnswer?.(answer);
        }
      }
      tally.elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if ((yield* Ref.get(done)) || tally.elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout)) {
        return tally;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

export const windowFields = (tally: WindowTally): ProofFields => ({
  answered: tally.counts.answered,
  catchingUp: tally.counts[CATCHING_UP],
  declaredUnavailable: tally.counts[DECLARED_UNAVAILABLE],
  disclosed: tally.counts.disclosed,
  dropped: tally.counts.dropped,
  elapsedMs: Math.round(tally.elapsedMs),
  lost: tally.counts.lost,
  malformed: tally.counts.malformed,
  refused: tally.counts.refused,
  rounds: tally.rounds,
  served: tally.counts.served,
  statuses: [...tally.statuses].toSorted().join(','),
  undeclared: tally.counts.undeclared,
});

/** The three verdicts of one observed window: honest unavailability, honest absence and no disclosure. */
export const recordWindow = (label: string, tally: WindowTally) =>
  Effect.gen(function* windowChecks() {
    const fields = windowFields(tally);
    const { counts } = tally;
    const faulty = counts.undeclared + counts.lost;
    yield* record(
      check(
        PHASE,
        `${label}: every 5xx is a declared retryable 503/504 problem and every question is answered`,
        faulty > 0 ? 'FAIL' : 'PASS',
        { expected: 'no undeclared 5xx and no question without an answer', fields },
      ),
    );
    const wrong = counts.dropped + counts.malformed + counts.refused;
    let verdict: ProofVerdict = 'BLOCKED';
    if (wrong > 0) {
      verdict = 'FAIL';
    } else if (counts.served + counts.dropped > 0) {
      verdict = 'PASS';
    }
    yield* record(
      check(PHASE, `${label}: no complete answer leaves out the published Product`, verdict, {
        expected:
          wrong > 0
            ? 'the Product, a lane catching up (no total) or a declared 503; never a complete answer without it'
            : 'a complete listing or full search answer during the window',
        fields,
      }),
    );
    yield* record(
      check(PHASE, `${label}: no problem carries results`, counts.disclosed > 0 ? 'FAIL' : 'PASS', {
        expected: 'a problem body without items, totals or groups',
        fields,
      }),
    );
  });

/** One piece of projection work driven to its end while a Guest keeps asking. */
export interface WorkDrill {
  readonly kind: ProjectionWorkKind;
  /** The drill's name in the report, e.g. `G1 fill from empty`. */
  readonly label: string;
  readonly operator: ProjectionOperator;
  readonly product: DrillProduct;
  readonly read: GuestRead;
  readonly scope: SettleScope;
  /** What the settle check states, e.g. `every slice of the storefront is built again and serves`. */
  readonly settles: string;
  readonly timeout: Duration.Duration;
}

export interface WorkDriven {
  readonly settled: SettleOutcome;
  readonly tally: WindowTally;
}

/**
 * Reads the status (the runs that exist before), queues the work, then observes the Guest routes until every slice of
 * the scope serves again from a run begun after the request, or the bound passes. Records the request, the settle and
 * the window; none when the status or the request was refused, after recording why.
 */
export const driveWork = (drill: WorkDrill) =>
  Effect.gen(function* drive() {
    const baseline = yield* Effect.result(drill.operator.status);
    if (Result.isFailure(baseline)) {
      yield* record(
        check(PHASE, `${drill.label}: projection status before the drill`, 'BLOCKED', {
          expected: 'demo-owner reads search-projection-status in the selling company',
          fields: refusalFields(baseline.failure),
        }),
      );
      return Option.none<WorkDriven>();
    }
    const before = knownRuns(baseline.success);
    const step = `${drill.label}: Search queues ${drill.kind}`;
    const queued = yield* Effect.result(drill.operator.request(drill.kind, step));
    if (Result.isFailure(queued)) {
      yield* record(
        check(PHASE, step, 'FAIL', {
          expected: 'the projection integration key admitted and the request queued',
          fields: refusalFields(queued.failure),
        }),
      );
      return Option.none<WorkDriven>();
    }
    yield* record(check(PHASE, step, 'PASS', { fields: { requestId: queued.success, runsBefore: before.size } }));
    const done = yield* Ref.make(false);
    const [tally, settled] = yield* Effect.all(
      [
        observeWindow(drill.read, drill.product, done, drill.timeout),
        awaitSettled(drill.operator, drill.scope, before, drill.timeout).pipe(Effect.ensuring(Ref.set(done, true))),
      ],
      { concurrency: 'unbounded' },
    );
    yield* record(
      check(PHASE, `${drill.label}: ${drill.settles}`, settled.settled ? 'PASS' : 'FAIL', {
        expected: 'every slice ACTIVE and READY, serving the lane a run begun after the request ACTIVATED',
        fields: settleFields(settled),
      }),
    );
    yield* recordWindow(drill.label, tally);
    return Option.some<WorkDriven>({ settled, tally });
  });

/**
 * Asks each targeted probe until its answer holds its record, a second apart, or the bound passes: a shared change
 * before a drill must have reached the serving lane, or the drill would start from a moving state.
 */
export const awaitTargets = (read: GuestRead, probes: readonly DrillProbe[], timeout: Duration.Duration) =>
  Effect.gen(function* awaitHeld() {
    const started = yield* Clock.currentTimeMillis;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const missing: string[] = [];
      for (const probe of probes) {
        const { target } = probe;
        const answer = yield* askProbe(read, probe.query, timeout);
        if (target !== undefined && !Option.exists(answer, (found) => holds(found, target))) {
          missing.push(probe.label);
        }
      }
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (missing.length === 0 || elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout)) {
        return { attempts, elapsedMs, missing };
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });
