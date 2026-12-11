import { capacityClasses, capacityCohorts } from './manifest.mts';
import type { CapacityClass, CapacityCohort } from './manifest.mts';
import { CAPACITY_WINDOWS } from './schedule.mts';

/*
 * What one attempt ended as and how the job judges a class. Only a correct answer is a success. A refusal of any kind,
 * an answer outside its schema, an answer that differs from the seeded oracle, a transport failure, a timeout and an
 * answer a cache served are failures of the class. A failure ranks above every latency, so it counts against p99
 * instead of disappearing from it: a class whose failures exceed 1% of its attempts cannot pass.
 */

export type AttemptOutcome =
  | { readonly kind: 'answered' }
  | { readonly header: string; readonly kind: 'cached' }
  | { readonly code?: string; readonly kind: 'refused'; readonly status: number }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'transport'; readonly reason: string }
  | { readonly kind: 'wrong-answer'; readonly reason: string };

export interface AttemptRecord {
  readonly capacityClass: CapacityClass;
  readonly cohort: CapacityCohort;
  /** Client-observed elapsed time from sending the request to the decoded last byte of the answer. */
  readonly elapsedMs: number;
  readonly outcome: AttemptOutcome;
  readonly questionId: string;
  readonly sequence: number;
  readonly window: number;
}

/** The owner's uncached p99 bounds: 800 ms full search and listing, 300 ms suggestions, under 1 s every operator op. */
const capacityBudgets = {
  operator: { boundMs: 1000, comparison: 'below' },
  'staff.full': { boundMs: 800, comparison: 'at-most' },
  'staff.suggestions': { boundMs: 300, comparison: 'at-most' },
  'storefront.full': { boundMs: 800, comparison: 'at-most' },
  'storefront.listing': { boundMs: 800, comparison: 'at-most' },
  'storefront.suggestions': { boundMs: 300, comparison: 'at-most' },
} as const satisfies Record<CapacityClass, { readonly boundMs: number; readonly comparison: 'at-most' | 'below' }>;

/** A percentile is a latency, or `failure` when the rank falls on a failed attempt. */
type Percentile = number | 'failure';

interface LatencySummary {
  readonly attempts: number;
  readonly failures: Readonly<Record<FailureKind, number>>;
  readonly max: Percentile;
  readonly p50: Percentile;
  readonly p95: Percentile;
  readonly p99: Percentile;
}

const failureKinds = ['cached', 'refused', 'timeout', 'transport', 'wrong-answer'] as const;
type FailureKind = (typeof failureKinds)[number];

/** Nearest-rank percentile over latencies where a failure is +Infinity. */
const percentile = (sorted: readonly number[], rank: number): Percentile => {
  const value = sorted[Math.max(0, Math.ceil((rank / 100) * sorted.length) - 1)];
  return value === undefined || value === Number.POSITIVE_INFINITY ? 'failure' : Math.round(value * 10) / 10;
};

const summarize = (records: readonly AttemptRecord[]): LatencySummary => {
  const sorted = records
    .map(({ elapsedMs, outcome }) => (outcome.kind === 'answered' ? elapsedMs : Number.POSITIVE_INFINITY))
    .toSorted((left, right) => left - right);
  const failed = (kind: FailureKind) => records.filter(({ outcome }) => outcome.kind === kind).length;
  return {
    attempts: records.length,
    failures: {
      cached: failed('cached'),
      refused: failed('refused'),
      timeout: failed('timeout'),
      transport: failed('transport'),
      'wrong-answer': failed('wrong-answer'),
    },
    max: percentile(sorted, 100),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
  };
};

/** Every failed attempt of a summary, whatever its kind. */
const failuresOf = (summary: LatencySummary) => failureKinds.reduce((total, kind) => total + summary.failures[kind], 0);

const withinBudget = (capacityClass: CapacityClass, summary: LatencySummary) => {
  const { boundMs, comparison } = capacityBudgets[capacityClass];
  if (summary.attempts === 0 || summary.p99 === 'failure') {
    return false;
  }
  return comparison === 'below' ? summary.p99 < boundMs : summary.p99 <= boundMs;
};

interface ClassVerdict {
  readonly boundMs: number;
  readonly capacityClass: CapacityClass;
  readonly cohorts: readonly {
    readonly cohort: CapacityCohort;
    readonly pass: boolean;
    readonly summary: LatencySummary;
  }[];
  readonly comparison: 'at-most' | 'below';
  /** At most 50 failed attempts of the class, by question identifier only: no question text enters the report. */
  readonly failureSamples: readonly Pick<AttemptRecord, 'cohort' | 'outcome' | 'questionId' | 'window'>[];
  readonly overall: LatencySummary;
  readonly pass: boolean;
  readonly windows: readonly { readonly pass: boolean; readonly summary: LatencySummary; readonly window: number }[];
}

/**
 * A class passes only when its p99 is inside the bound overall, in each of the three windows and in each cohort: a
 * good window or a mild cohort never averages out a bad one.
 */
const judgeClass = (capacityClass: CapacityClass, records: readonly AttemptRecord[]): ClassVerdict => {
  const own = records.filter((record) => record.capacityClass === capacityClass);
  const overall = summarize(own);
  const windows = Array.from({ length: CAPACITY_WINDOWS }, (_, window) => {
    const summary = summarize(own.filter((record) => record.window === window));
    return { pass: withinBudget(capacityClass, summary), summary, window };
  });
  const cohorts = capacityCohorts.flatMap((cohort) => {
    const cohortRecords = own.filter((record) => record.cohort === cohort);
    if (cohortRecords.length === 0) {
      return [];
    }
    const summary = summarize(cohortRecords);
    return [{ cohort, pass: withinBudget(capacityClass, summary), summary }];
  });
  const { boundMs, comparison } = capacityBudgets[capacityClass];
  return {
    boundMs,
    capacityClass,
    cohorts,
    comparison,
    failureSamples: own
      .filter(({ outcome }) => outcome.kind !== 'answered')
      .slice(0, 50)
      .map(({ cohort, outcome, questionId, window }) => ({ cohort, outcome, questionId, window })),
    overall,
    pass:
      withinBudget(capacityClass, overall) && windows.every(({ pass }) => pass) && cohorts.every(({ pass }) => pass),
    windows,
  };
};

export const judgeAll = (records: readonly AttemptRecord[]) =>
  capacityClasses.map((capacityClass) => judgeClass(capacityClass, records));

const cell = (value: Percentile) => (value === 'failure' ? 'FAILED' : `${String(value)} ms`);

/** The GitHub step summary: one row per class and cohort, PASS or FAIL against the owner's bound. */
export const verdictMarkdown = (verdicts: readonly ClassVerdict[]) =>
  [
    '| Class | Cohort | Attempts | Failures | p50 | p95 | p99 | max | Bound | Verdict |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |',
    ...verdicts.flatMap((verdict) => {
      const bound = `${verdict.comparison === 'below' ? '<' : '<='} ${String(verdict.boundMs)} ms`;
      const row = (cohort: string, summary: LatencySummary, pass: boolean) =>
        [
          verdict.capacityClass,
          cohort,
          String(summary.attempts),
          String(failuresOf(summary)),
          cell(summary.p50),
          cell(summary.p95),
          cell(summary.p99),
          cell(summary.max),
          bound,
          pass ? 'PASS' : 'FAIL',
        ].join(' | ');
      return [
        row('all', verdict.overall, verdict.pass),
        ...verdict.windows.map(({ pass, summary, window }) => row(`window ${String(window + 1)}`, summary, pass)),
        ...verdict.cohorts.map(({ cohort, pass, summary }) => row(cohort, summary, pass)),
      ].map((cells) => `| ${cells} |`);
    }),
  ].join('\n');
