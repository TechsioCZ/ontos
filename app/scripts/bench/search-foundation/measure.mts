import { capacityClasses, capacityCohorts } from './manifest.mts';
import type { CapacityClass, CapacityCohort } from './manifest.mts';
import { CAPACITY_WINDOWS, capacityPhases } from './schedule.mts';
import type { CapacityPhase, ScheduleSegment } from './schedule.mts';

/*
 * What one attempt ended as and how the job judges a class. Only a correct answer is a success. A class passes only
 * when it has no failed attempt at all and its p99 is inside the owner's bound: a wrong, refused, cached, timed-out,
 * reset or otherwise failed answer fails the class on its own, because p99 ignores the worst 1% and a rare wrong answer
 * would otherwise pass unseen. Latency percentiles are over the answered attempts; failures are counted beside them by
 * kind, so a report says both how fast the correct answers were and how many answers were not correct.
 */

export type AttemptOutcome =
  | { readonly kind: 'answered' }
  | { readonly header: string; readonly kind: 'cached' }
  | { readonly code?: string; readonly kind: 'refused'; readonly status: number }
  | { readonly kind: 'reset'; readonly reason: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'transport'; readonly reason: string }
  | { readonly kind: 'wrong-answer'; readonly reason: string };

export interface AttemptRecord {
  readonly capacityClass: CapacityClass;
  readonly cohort: CapacityCohort;
  /** Client-observed elapsed time from sending the request to the decoded last byte of the answer. */
  readonly elapsedMs: number;
  readonly outcome: AttemptOutcome;
  /** `mixed`: every class interleaved over the 50 workers; `sustained`: this class alone holds all 50. */
  readonly phase: CapacityPhase;
  readonly questionId: string;
  /** The public route the attempt asked (the last one, for an operator read behind a gateway mint). */
  readonly route: string;
  readonly sequence: number;
  readonly window: number;
}

/** Only full-load attempts carry a sample. Diagnostics and setup are never concurrency evidence. */
export interface MeasuredAttempt extends AttemptRecord {
  readonly inFlightAtStart: number;
  /** Zero-based timed send order within this segment, or -1 if the send never started. */
  readonly startOrdinal: number;
  /** Exclusive end of this request's interval in timed send order, sampled before leaving HTTP. */
  readonly startsAtFinish: number;
}

export type CapacityStop =
  | {
      readonly failureCount: number;
      readonly label: ScheduleSegment['label'];
      readonly outcome: Exclude<AttemptOutcome['kind'], 'answered'>;
      readonly sequence: number;
      readonly window: number;
    }
  | {
      readonly boundary: 'before' | 'after';
      readonly outcome: 'edge-unverified';
      readonly window: number;
    };

/** Uncached p99 bounds from docs/architecture/search/OVERVIEW.md. */
export const capacityBudgets = {
  operator: { boundMs: 1000, comparison: 'below' },
  'staff.full': { boundMs: 800, comparison: 'at-most' },
  'staff.suggestions': { boundMs: 300, comparison: 'at-most' },
  'storefront.full': { boundMs: 800, comparison: 'at-most' },
  'storefront.listing': { boundMs: 800, comparison: 'at-most' },
  'storefront.suggestions': { boundMs: 300, comparison: 'at-most' },
} as const satisfies Record<CapacityClass, { readonly boundMs: number; readonly comparison: 'at-most' | 'below' }>;

/** Failure counts, each kind apart: correctness (wrong or cache-served), non-2xx, timeouts, resets, other transport. */
export interface FailureCounts {
  readonly correctness: number;
  readonly non2xx: number;
  readonly otherTransport: number;
  readonly resets: number;
  readonly timeouts: number;
}

export interface LatencySummary {
  readonly answered: number;
  readonly attempts: number;
  readonly failures: FailureCounts;
  readonly max: number | null;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
}

/** Keep the nearest-rank sample exact for budget comparisons; `null` when nothing was answered. */
const percentile = (sorted: readonly number[], rank: number): number | null =>
  sorted[Math.ceil((rank * sorted.length) / 100) - 1] ?? null;

const countOf = (records: readonly AttemptRecord[], kinds: readonly AttemptOutcome['kind'][]) => {
  const counted = new Set(kinds);
  return records.filter(({ outcome }) => counted.has(outcome.kind)).length;
};

export const summarize = (records: readonly AttemptRecord[]): LatencySummary => {
  const sorted = records
    .flatMap(({ elapsedMs, outcome }) => (outcome.kind === 'answered' ? [elapsedMs] : []))
    .toSorted((left, right) => left - right);
  return {
    answered: sorted.length,
    attempts: records.length,
    failures: {
      correctness: countOf(records, ['wrong-answer', 'cached']),
      non2xx: countOf(records, ['refused']),
      otherTransport: countOf(records, ['transport']),
      resets: countOf(records, ['reset']),
      timeouts: countOf(records, ['timeout']),
    },
    max: percentile(sorted, 100),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
  };
};

/** Every failed attempt of a summary, whatever its kind. */
export const failuresOf = ({ failures }: LatencySummary) =>
  failures.correctness + failures.non2xx + failures.otherTransport + failures.resets + failures.timeouts;

export const withinBudget = (capacityClass: CapacityClass, summary: LatencySummary) => {
  const { boundMs, comparison } = capacityBudgets[capacityClass];
  if (summary.attempts === 0 || summary.p99 === null || failuresOf(summary) > 0) {
    return false;
  }
  return comparison === 'below' ? summary.p99 < boundMs : summary.p99 <= boundMs;
};

interface Judged {
  readonly pass: boolean;
  readonly summary: LatencySummary;
}

const judged = (capacityClass: CapacityClass, records: readonly AttemptRecord[]): Judged => {
  const summary = summarize(records);
  return { pass: withinBudget(capacityClass, summary), summary };
};

export interface ClassVerdict {
  readonly boundMs: number;
  readonly capacityClass: CapacityClass;
  readonly cohorts: readonly (Judged & { readonly cohort: CapacityCohort })[];
  readonly comparison: 'at-most' | 'below';
  /** At most 50 failed attempts of the class, by question identifier only: no question text enters the report. */
  readonly failureSamples: readonly Pick<AttemptRecord, 'cohort' | 'outcome' | 'questionId' | 'window'>[];
  readonly overall: LatencySummary;
  readonly pass: boolean;
  readonly phase: CapacityPhase;
  readonly routes: readonly (Judged & { readonly route: string })[];
  readonly windows: readonly (Judged & { readonly window: number })[];
}

/**
 * A class passes a phase only when it failed no attempt and its p99 is inside the bound overall, in each of the three
 * windows, in each cohort and on each route. A rare slow route can disappear from the pooled p99.
 */
const judgeClass = (phase: CapacityPhase, capacityClass: CapacityClass, records: readonly AttemptRecord[]) => {
  const own = records.filter((record) => record.capacityClass === capacityClass && record.phase === phase);
  const overall = judged(capacityClass, own);
  const windows = Array.from({ length: CAPACITY_WINDOWS }, (_, window) => ({
    ...judged(
      capacityClass,
      own.filter((record) => record.window === window),
    ),
    window,
  }));
  const cohorts = capacityCohorts.flatMap((cohort) => {
    const cohortRecords = own.filter((record) => record.cohort === cohort);
    return cohortRecords.length === 0 ? [] : [{ ...judged(capacityClass, cohortRecords), cohort }];
  });
  const routes = [...new Set(own.map(({ route }) => route))].toSorted().map((route) => ({
    ...judged(
      capacityClass,
      own.filter((record) => record.route === route),
    ),
    route,
  }));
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
    overall: overall.summary,
    pass:
      overall.pass &&
      windows.every(({ pass }) => pass) &&
      cohorts.every(({ pass }) => pass) &&
      routes.every(({ pass }) => pass),
    phase,
    routes,
    windows,
  } satisfies ClassVerdict;
};

/**
 * Every class in every phase that asked it, and every class in the mixed phase even when nothing asked it: a class the
 * manifest could not ask (no question survived at rest) is reported as measured by nothing, and fails.
 */
export const judgeAll = (records: readonly AttemptRecord[]): readonly ClassVerdict[] =>
  capacityPhases.flatMap((phase) =>
    capacityClasses.flatMap((capacityClass) =>
      phase === 'mixed' || records.some((record) => record.phase === phase && record.capacityClass === capacityClass)
        ? [judgeClass(phase, capacityClass, records)]
        : [],
    ),
  );

const ms = (value: number | null) => (value === null ? '–' : String(Math.round(value)));

const bound = ({ boundMs, comparison }: Pick<ClassVerdict, 'boundMs' | 'comparison'>) =>
  `${comparison === 'below' ? '<' : '≤'}${String(boundMs)}`;

const summaryCells = (summary: LatencySummary) => [
  String(summary.attempts),
  ms(summary.p50),
  String(summary.p95 ?? '–'),
  String(summary.p99 ?? '–'),
  ms(summary.max),
  String(summary.failures.correctness),
  String(summary.failures.non2xx),
  String(summary.failures.timeouts),
  String(summary.failures.resets),
  String(summary.failures.otherTransport),
];

const SUMMARY_HEADER = 'n | p50 | p95 | p99 | max | wrong | non-2xx | timeouts | resets | transport';

/** One row per phase, class and route; then each window and cohort of every class that failed. Times in ms. */
export const verdictMarkdown = (verdicts: readonly ClassVerdict[]) => {
  const routeRows = verdicts.flatMap((verdict) =>
    verdict.routes.map(({ route, summary }) =>
      [verdict.phase, verdict.capacityClass, `\`${route}\``, ...summaryCells(summary), bound(verdict)].join(' | '),
    ),
  );
  const classRows = verdicts.map((verdict) =>
    [
      verdict.phase,
      verdict.capacityClass,
      ...summaryCells(verdict.overall),
      bound(verdict),
      verdict.pass ? 'PASS' : 'FAIL',
    ].join(' | '),
  );
  const detailRows = verdicts.flatMap((verdict) =>
    verdict.pass
      ? []
      : [
          ...verdict.windows.map(({ pass, summary, window }) =>
            [
              verdict.phase,
              verdict.capacityClass,
              `window ${String(window + 1)}`,
              ...summaryCells(summary),
              pass ? 'PASS' : 'FAIL',
            ].join(' | '),
          ),
          ...verdict.cohorts.map(({ cohort, pass, summary }) =>
            [verdict.phase, verdict.capacityClass, cohort, ...summaryCells(summary), pass ? 'PASS' : 'FAIL'].join(
              ' | ',
            ),
          ),
        ],
  );
  return [
    '### Per class',
    '',
    `| phase | class | ${SUMMARY_HEADER} | p99 bound | verdict |`,
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |',
    ...classRows.map((cells) => `| ${cells} |`),
    '',
    '### Per route',
    '',
    `| phase | class | route | ${SUMMARY_HEADER} | p99 bound |`,
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...routeRows.map((cells) => `| ${cells} |`),
    ...(detailRows.length === 0
      ? []
      : [
          '',
          '### Windows and cohorts of the failing classes',
          '',
          `| phase | class | slice | ${SUMMARY_HEADER} | verdict |`,
          '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
          ...detailRows.map((cells) => `| ${cells} |`),
        ]),
  ].join('\n');
};
