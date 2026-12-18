import { Array as Arr, Effect, Option, Result, Stream } from 'effect';
import { HttpClient } from 'effect/http';

import { SEARCH_LOCAL_BUDGETS_MS } from '../search-local/timing.mts';
import type { DevProofConfig } from './config.mts';
import { exchange, statusField } from './http.mts';
import type { Exchange } from './http.mts';
import { check, record, recordTiming } from './report.mts';
import type { ProofTiming, TimingKind } from './report.mts';
import { judgeStaffAnswer, staffSearchRequest, typedPrefix } from './staff.mts';
import type { StaffBrowser, StaffProofResult, StaffSearchMode } from './staff.mts';
import {
  edgeRequest,
  filteredQuestionOf,
  issueToken,
  judgeFilteredAnswer,
  matchesProduct,
  productsOf,
  questionOf,
  scopedBearer,
  timedBearer,
} from './storefront.mts';
import type { StorefrontProofResult, StorefrontRoute } from './storefront.mts';

/*
 * Sequential timings on DEV (rulings-perf.md budgets, the same the local harness uses): N requests per kind, each sent
 * after the previous answer arrived, no retries. The clock covers sending to the last byte of the answer as this
 * machine sees it, network included; a request that did not answer 200 with a body of the owner's schema counts as an
 * error and its time is kept. Every answer must contain the known run record. A kind passes when it had no error and
 * even its slowest request met the budget.
 */

const BUDGETS = {
  'staff.full': SEARCH_LOCAL_BUDGETS_MS.fullSearch,
  'staff.suggestions': SEARCH_LOCAL_BUDGETS_MS.suggestions,
  'storefront.filter': SEARCH_LOCAL_BUDGETS_MS.listing,
  'storefront.full': SEARCH_LOCAL_BUDGETS_MS.fullSearch,
  'storefront.listing': SEARCH_LOCAL_BUDGETS_MS.listing,
  'storefront.suggestions': SEARCH_LOCAL_BUDGETS_MS.suggestions,
} as const satisfies Record<TimingKind, number>;

/** Nearest-rank percentile of sorted samples. */
export const percentile = (sorted: Arr.NonEmptyReadonlyArray<number>, fraction: number): number => {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return Arr.getUnsafe(sorted, index);
};

type TimingSample = Pick<Exchange, 'correlationId' | 'elapsedMs' | 'headerWaitMs' | 'status'> & {
  readonly ok: boolean;
};

export const summarizeTiming = (kind: TimingKind, samples: readonly TimingSample[]): ProofTiming => {
  const sorted = samples.map(({ elapsedMs }) => elapsedMs).toSorted((left, right) => left - right);
  const statusKeys = samples.map(({ status }) => (status === null ? 'transport' : String(status)));
  const statuses = Object.fromEntries(
    [...new Set(statusKeys)].map((key) => [key, statusKeys.filter((each) => each === key).length]),
  );
  const errors = samples.filter(({ ok, status }) => status !== 200 || !ok).length;
  const budgetMs = BUDGETS[kind];
  const counts = {
    budgetMs,
    errors,
    kind,
    overBudget: samples.filter(({ elapsedMs }) => elapsedMs > budgetMs).length,
    samples: samples.length,
    statuses,
  };
  const [first] = samples;
  if (!first || !Arr.isArrayNonEmpty(sorted)) {
    return { ...counts, verdict: 'FAIL' };
  }
  const maxMs = Arr.lastNonEmpty(sorted);
  let subsequentMaxMs: number | undefined;
  for (const { elapsedMs } of samples.slice(1)) {
    if (subsequentMaxMs === undefined || elapsedMs > subsequentMaxMs) {
      subsequentMaxMs = elapsedMs;
    }
  }
  const slowestIndex = samples.findIndex(({ elapsedMs }) => elapsedMs === maxMs);
  const { correlationId, headerWaitMs = null } = Arr.getUnsafe(samples, slowestIndex);
  const result: ProofTiming = {
    ...counts,
    firstMs: first.elapsedMs,
    maxMs,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    slowestIndex,
    verdict: errors === 0 && maxMs <= budgetMs ? 'PASS' : 'FAIL',
  };
  const measured =
    headerWaitMs === null ? result : { ...result, slowestPhases: { bodyReadMs: maxMs - headerWaitMs, headerWaitMs } };
  const summary = subsequentMaxMs === undefined ? measured : { ...measured, subsequentMaxMs };
  return kind.startsWith('storefront.') && correlationId !== undefined
    ? { ...summary, slowestCorrelationId: correlationId }
    : summary;
};

export const timeKind = Effect.fn('DevProof.timeKind')(function* timeKind<R>(
  kind: TimingKind,
  samples: number,
  send: Effect.Effect<{ readonly answer: Exchange; readonly ok: boolean }, Exchange, R>,
) {
  const attempts = yield* Stream.fromEffectRepeat(
    send.pipe(
      Effect.map(({ answer: { correlationId, elapsedMs, headerWaitMs = null, status }, ok }) => {
        const sample = { elapsedMs, headerWaitMs, ok, status };
        return correlationId === undefined ? sample : { ...sample, correlationId };
      }),
      Effect.result,
    ),
  ).pipe(Stream.take(samples), Stream.takeUntil(Result.isFailure), Stream.runCollect);
  const summary = summarizeTiming(kind, Arr.getSuccesses(attempts));
  const [refusal] = Arr.getFailures(attempts);
  if (refusal !== undefined) {
    yield* record(
      check('timing', `${kind} timing credential`, 'FAIL', {
        ...statusField(refusal),
        expected: 'a current storefront token',
        fields: { measured: summary.samples, requested: samples },
      }),
    );
  }
  yield* recordTiming(refusal === undefined ? summary : { ...summary, verdict: 'BLOCKED' });
});

type StaffTarget = Option.Option.Value<StaffProofResult['timedRecord']>;

export const staffSample = (mode: StaffSearchMode, target: StaffTarget, tenantId: string) => (answer: Exchange) => ({
  answer,
  ok: judgeStaffAnswer(mode, answer, target, 'visible', false, tenantId).passes,
});
export const storefrontSample =
  (route: StorefrontRoute, target: Pick<StorefrontProofResult, 'productId' | 'productName'>) => (answer: Exchange) => ({
    answer,
    ok: Option.exists(productsOf(route, answer), (page) => matchesProduct(page, target)),
  });

export interface TimingInput {
  readonly config: DevProofConfig;
  readonly owner: Option.Option<{
    readonly browser: StaffBrowser;
    readonly revision: string;
    readonly target: StaffTarget;
  }>;
  readonly pin: { readonly buildMarker: string; readonly compositionRevision: string };
  readonly samples: number;
  readonly storefront: Option.Option<StorefrontProofResult>;
}

export const runTimings = (input: TimingInput) =>
  Effect.gen(function* timings() {
    if (Option.isSome(input.owner)) {
      const { browser, revision, target } = input.owner.value;
      const staff = (mode: StaffSearchMode, text: string) =>
        staffSearchRequest(browser, revision, text, mode).pipe(
          Effect.map(staffSample(mode, target, browser.account.tenantId)),
        );
      yield* timeKind('staff.full', input.samples, staff('full', target.marker));
      yield* timeKind('staff.suggestions', input.samples, staff('suggestions', typedPrefix(target.marker)));
    }
    if (Option.isNone(input.storefront)) {
      return;
    }
    const storefront = input.storefront.value;
    const { client, query } = storefront;
    const http = yield* HttpClient.HttpClient;
    const routes: readonly (readonly [TimingKind, StorefrontRoute, string])[] = [
      ['storefront.listing', 'listing', query],
      ['storefront.full', 'full', query],
      ['storefront.suggestions', 'suggestions', typedPrefix(query)],
    ];
    const next = yield* scopedBearer(
      timedBearer(issueToken(input.config, client), client, input.config.demoTenant, input.pin),
    );
    const measure = Effect.fnUntraced(function* measureRoute([kind, route, text]: (typeof routes)[number]) {
      yield* timeKind(
        kind,
        input.samples,
        next.pipe(
          Effect.flatMap((bearer) => exchange(http, edgeRequest(input.config, route, bearer, questionOf(route, text)))),
          Effect.map(storefrontSample(route, storefront)),
        ),
      );
    });
    yield* Effect.forEach(routes, measure, { concurrency: 1, discard: true });
    const { assignedCategoryId } = storefront;
    if (assignedCategoryId === undefined) {
      yield* record(
        check('timing', 'storefront.filter', 'BLOCKED', {
          expected:
            'The run Category needs a confirmed Product assignment, a guest FACET grant and a ready filtered listing.',
        }),
      );
      return;
    }
    const body = filteredQuestionOf(query, assignedCategoryId);
    yield* timeKind(
      'storefront.filter',
      input.samples,
      next.pipe(
        Effect.flatMap((bearer) => exchange(http, edgeRequest(input.config, 'listing', bearer, body))),
        Effect.map((answer) => ({ answer, ok: judgeFilteredAnswer(answer, storefront, assignedCategoryId) })),
      ),
    );
  }).pipe(Effect.scoped);
