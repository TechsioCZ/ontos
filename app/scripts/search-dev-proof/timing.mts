import { Effect, Option, Redacted } from 'effect';
import { HttpClient } from 'effect/http';

import { SEARCH_LOCAL_BUDGETS_MS } from '../search-local/timing.mts';
import type { DevProofConfig } from './config.mts';
import { exchange, statusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { check, record, recordTiming } from './report.mts';
import type { ProofTiming, TimingKind } from './report.mts';
import type { ProofRecord } from './seed.mts';
import { judgeStaffAnswer, staffSearchRequest, typedPrefix } from './staff.mts';
import type { StaffBrowser, StaffSearchMode } from './staff.mts';
import {
  edgeRequest,
  filteredQuestionOf,
  issueToken,
  judgeFilteredAnswer,
  judgeStorefrontAnswer,
  questionOf,
} from './storefront.mts';
import type { StorefrontProofResult, StorefrontRoute } from './storefront.mts';

/*
 * Sequential timings on DEV (rulings-perf.md budgets, the same the local harness uses): N requests per kind, each sent
 * after the previous answer arrived, no retries. The clock covers sending to the last byte of the answer as this
 * machine sees it, network included; a request that did not answer 200 with a body of the owner's schema counts as an
 * error and its time is kept. Every answer must contain the known run record. A kind passes when it had no
 * error and even its slowest request met the budget.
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
export const percentile = (sorted: readonly number[], fraction: number): number => {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? 0;
};

export const summarizeTiming = (
  kind: TimingKind,
  samples: readonly { readonly elapsedMs: number; readonly ok: boolean; readonly status: number | null }[],
): ProofTiming => {
  const sorted = samples.map(({ elapsedMs }) => elapsedMs).toSorted((left, right) => left - right);
  const statusKeys = samples.map(({ status }) => (status === null ? 'transport' : String(status)));
  const statuses = Object.fromEntries(
    [...new Set(statusKeys)].map((key) => [key, statusKeys.filter((each) => each === key).length]),
  );
  const errors = samples.filter(({ ok }) => !ok).length;
  const maxMs = sorted.at(-1) ?? 0;
  const budgetMs = BUDGETS[kind];
  return {
    budgetMs,
    errors,
    kind,
    maxMs,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    samples: samples.length,
    statuses,
    verdict: errors === 0 && samples.length > 0 && maxMs <= budgetMs ? 'PASS' : 'FAIL',
  };
};

const timeKind = (
  kind: TimingKind,
  samples: number,
  send: Effect.Effect<{ readonly answer: Exchange; readonly ok: boolean }>,
) =>
  Effect.gen(function* timeSequential() {
    const measured: { elapsedMs: number; ok: boolean; status: number | null }[] = [];
    for (let sample = 0; sample < samples; sample += 1) {
      const { answer, ok } = yield* send;
      measured.push({ elapsedMs: answer.elapsedMs, ok, status: answer.status });
    }
    yield* recordTiming(summarizeTiming(kind, measured));
  });

export interface TimingInput {
  readonly config: DevProofConfig;
  readonly owner: Option.Option<{
    readonly browser: StaffBrowser;
    readonly revision: string;
    readonly target: ProofRecord;
  }>;
  readonly samples: number;
  readonly storefront: Option.Option<StorefrontProofResult>;
}

const measureStorefront =
  ({ config, samples }: TimingInput, { client }: StorefrontProofResult) =>
  (kind: TimingKind, route: StorefrontRoute, body: JsonBody, passes: (answer: Exchange) => boolean) =>
    Effect.gen(function* measure() {
      // A token request is setup, never a Search sample. One refused exchange blocks only this kind.
      const issued = yield* issueToken(config, client);
      if (Option.isNone(issued.token)) {
        yield* record(
          check('timing', kind, 'BLOCKED', {
            ...statusField(issued.answer),
            expected: 'A Storefront Client token before timing the route.',
          }),
        );
        return;
      }
      const http = yield* HttpClient.HttpClient;
      const bearer = Redacted.make(issued.token.value.access_token);
      const send = exchange(http, edgeRequest(config, route, bearer, body)).pipe(
        Effect.map((answer) => ({ answer, ok: passes(answer) })),
      );
      yield* timeKind(kind, samples, send);
    });

export const runTimings = (input: TimingInput) =>
  Effect.gen(function* timings() {
    if (Option.isSome(input.owner)) {
      const { browser, revision, target } = input.owner.value;
      const staff = (mode: StaffSearchMode) => {
        const query = mode === 'full' ? target.marker : typedPrefix(target.marker);
        return staffSearchRequest(browser, revision, query, mode).pipe(
          Effect.map((answer) => ({
            answer,
            ok: judgeStaffAnswer(mode, answer, target, 'visible', false, browser.account.tenantId).passes,
          })),
        );
      };
      yield* timeKind('staff.full', input.samples, staff('full'));
      yield* timeKind('staff.suggestions', input.samples, staff('suggestions'));
    }
    if (Option.isNone(input.storefront)) {
      return;
    }
    const target = input.storefront.value;
    const { query } = target;
    const timeStorefront = measureStorefront(input, target);
    const routes: readonly (readonly [TimingKind, StorefrontRoute, string])[] = [
      ['storefront.listing', 'listing', query],
      ['storefront.full', 'full', query],
      ['storefront.suggestions', 'suggestions', typedPrefix(query)],
    ];
    for (const [kind, route, text] of routes) {
      yield* timeStorefront(kind, route, questionOf(route, text), (answer) => {
        const judgement = judgeStorefrontAnswer(route, answer, target, 'present');
        return Option.isSome(judgement) && judgement.value.passes;
      });
    }
    const { assignedCategoryId } = target;
    if (assignedCategoryId === undefined) {
      yield* record(
        check('timing', 'storefront.filter', 'BLOCKED', {
          expected:
            'The run Category needs a confirmed Product assignment, a guest FACET grant and a ready filtered listing.',
        }),
      );
      return;
    }
    yield* timeStorefront('storefront.filter', 'listing', filteredQuestionOf(query, assignedCategoryId), (answer) =>
      judgeFilteredAnswer(answer, target, assignedCategoryId),
    );
  });
