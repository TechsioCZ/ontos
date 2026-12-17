import type { LaunchOperation } from './launch-corpus.mts';
import { launchOperations } from './launch-corpus.mts';
import type { CapacityClass } from './manifest.mts';
import { failuresOf, summarize } from './measure.mts';
import type { AttemptOutcome, LatencySummary } from './measure.mts';

/*
 * The verdict and job summary of the CI launch benchmark (`launch.mts`). Pure, so the test checks the figures and the
 * wording without a database. Latency is summarised exactly as the DEV capacity job summarises it (`measure.mts`:
 * nearest-rank percentiles over correct answers, every failed attempt counted beside them by kind).
 *
 * The verdict fails only on what a runner proves wrong whatever its speed: a rebuild whose counts differ from the
 * corpus, or any failed attempt (wrong total, timeout, refusal). Latency is reported against the owner's p95 budgets
 * for reference only: a shared CI runner is not the production environment and Core alone is not the D24 boundary.
 */

export interface LaunchAttempt {
  readonly elapsedMs: number;
  readonly operation: LaunchOperation;
  readonly outcome: AttemptOutcome;
  readonly questionId: string;
  /** Zero-based; window 0 is the cold window. */
  readonly window: number;
}

export interface LaunchWindow {
  readonly elapsedMs: number;
  readonly window: number;
}

export interface LaunchGenerationCheck {
  readonly codes: number;
  readonly durationMs: number;
  /** The active total Core answers for a browse of the whole unit. */
  readonly engineTotal: number;
  readonly label: string;
  readonly pages: number;
  readonly products: number;
  readonly variants: number;
}

export interface LaunchEnvironment {
  readonly cpuModel: string;
  readonly cpus: number;
  readonly inFlight: number;
  readonly memoryGiB: number;
  readonly pool: { readonly maxConnections: number; readonly name: string };
  readonly postgres: string;
  readonly sha: string;
}

/** The owner's p95 budgets of #1708 (H-PERFORMANCE B), shown beside the figures; never part of the verdict here. */
export const LAUNCH_REFERENCE_P95_MS = {
  full: 800,
  listing: 800,
  suggestions: 300,
} as const satisfies Record<LaunchOperation, number>;

const classOf = {
  full: 'storefront.full',
  listing: 'storefront.listing',
  suggestions: 'storefront.suggestions',
} as const satisfies Record<LaunchOperation, CapacityClass>;

const summaryOf = (attempts: readonly LaunchAttempt[]) =>
  summarize(
    attempts.map((attempt, sequence) => ({
      capacityClass: classOf[attempt.operation],
      cohort: 'ordinary',
      elapsedMs: attempt.elapsedMs,
      outcome: attempt.outcome,
      phase: 'mixed',
      questionId: attempt.questionId,
      route: 'core.search.structured.queryPage',
      sequence,
      window: attempt.window,
    })),
  );

export const countCheckPasses = (
  expected: { readonly codes: number; readonly products: number; readonly variants: number },
  check: LaunchGenerationCheck,
) =>
  check.products === expected.products &&
  check.variants === expected.variants &&
  check.codes === expected.codes &&
  check.engineTotal === expected.products;

const reasonOf = (outcome: AttemptOutcome) => ('reason' in outcome ? ` (${outcome.reason})` : '');
const milliseconds = (value: number | null) => (value === null ? '–' : String(Math.round(value)));
const rate = (summary: LatencySummary) =>
  summary.attempts === 0 ? '–' : `${((100 * failuresOf(summary)) / summary.attempts).toFixed(2)} %`;
const perSecond = (count: number, elapsedMs: number) => (elapsedMs > 0 ? ((count * 1000) / elapsedMs).toFixed(1) : '–');
const integer = (value: number) => value.toLocaleString('en-US');
const duration = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;

export interface LaunchFigures {
  readonly operation: LaunchOperation;
  readonly phase: 'cold' | 'warm';
  readonly summary: LatencySummary;
  readonly throughput: number | null;
}

/** Cold is window 0; warm is every later window together. Throughput: correct answers per second of window time. */
export const launchFigures = (
  attempts: readonly LaunchAttempt[],
  windows: readonly LaunchWindow[],
): readonly LaunchFigures[] =>
  (['cold', 'warm'] as const).flatMap((phase) => {
    const inPhase = (window: number) => (phase === 'cold' ? window === 0 : window > 0);
    const elapsedMs = windows
      .filter(({ window }) => inPhase(window))
      .reduce((total, { elapsedMs: ms }) => total + ms, 0);
    return launchOperations.flatMap((operation) => {
      const asked = attempts.filter((attempt) => attempt.operation === operation && inPhase(attempt.window));
      if (asked.length === 0) {
        return [];
      }
      const summary = summaryOf(asked);
      return [{ operation, phase, summary, throughput: elapsedMs > 0 ? (summary.answered * 1000) / elapsedMs : null }];
    });
  });

export const launchVerdict = (
  expected: { readonly codes: number; readonly products: number; readonly variants: number },
  checks: readonly LaunchGenerationCheck[],
  attempts: readonly LaunchAttempt[],
) =>
  checks.length > 0 &&
  checks.every((check) => countCheckPasses(expected, check)) &&
  attempts.length > 0 &&
  failuresOf(summaryOf(attempts)) === 0
    ? 'PASS'
    : 'FAIL';

export const launchMarkdown = (input: {
  readonly attempts: readonly LaunchAttempt[];
  readonly checks: readonly LaunchGenerationCheck[];
  readonly environment: LaunchEnvironment;
  readonly expected: { readonly codes: number; readonly products: number; readonly variants: number };
  readonly windows: readonly LaunchWindow[];
}) => {
  const { attempts, checks, environment, expected, windows } = input;
  const verdict = launchVerdict(expected, checks, attempts);
  const figures = launchFigures(attempts, windows);
  const reasons = [
    ...new Set(
      attempts.flatMap(({ outcome, questionId }) =>
        outcome.kind === 'answered' ? [] : [`${questionId}: ${outcome.kind}${reasonOf(outcome)}`],
      ),
    ),
  ].slice(0, 10);
  return [
    `## Launch-size search benchmark on a CI runner: ${verdict}`,
    '',
    '> **This is not the production environment and not H5 acceptance.** It ran on one shared GitHub-hosted runner',
    '> with PostgreSQL in Docker on the same machine, so the load generator and the database compete for its CPUs.',
    '> It measures only Core Search’s structured query over PostgreSQL: no Storefront API edge, no owner reads,',
    '> no authorization, no network. The p95 budgets below are shown for reference; #1708 H5 stays NOT RUN until',
    '> the DEV capacity job (`search-capacity.yml`) measures the D24 boundary at the same size.',
    '',
    `Commit ${environment.sha}. Runner: ${String(environment.cpus)} × ${environment.cpuModel}, ${environment.memoryGiB.toFixed(1)} GiB. ${environment.postgres}. Read pool \`${environment.pool.name}\` of ${String(environment.pool.maxConnections)} connections, as production sizes it; ${String(environment.inFlight)} requests in flight, no retries, no answer caching.`,
    '',
    `Population: ${integer(expected.products)} Products, ${integer(expected.variants)} Variants, ${integer(expected.codes)} codes (SKU and GTIN per Variant).`,
    '',
    '### Rebuild count check',
    '',
    '| Generation | Pages | Duration | Products | Variants | Codes | Engine total | Counts |',
    '|---|--:|--:|--:|--:|--:|--:|---|',
    ...checks.map(
      (check) =>
        `| ${check.label} | ${String(check.pages)} | ${duration(check.durationMs)} | ${integer(check.products)} | ${integer(check.variants)} | ${integer(check.codes)} | ${integer(check.engineTotal)} | ${countCheckPasses(expected, check) ? 'match' : '**MISMATCH**'} |`,
    ),
    '',
    `### Latency at ${String(environment.inFlight)} in flight`,
    '',
    'Cold: the first window, on a restarted PostgreSQL with the runner’s page cache dropped and a new connection pool, without warm-up. Warm: every later window. Milliseconds from sending the read to its decoded answer.',
    '',
    '| Operation | Phase | Attempts | Failed | Error rate | p50 | p95 | p99 | max | Answers/s | Reference p95 |',
    '|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|',
    ...figures.map(
      ({ operation, phase, summary, throughput }) =>
        `| ${operation} | ${phase} | ${String(summary.attempts)} | ${String(failuresOf(summary))} | ${rate(summary)} | ${milliseconds(summary.p50)} | ${milliseconds(summary.p95)} | ${milliseconds(summary.p99)} | ${milliseconds(summary.max)} | ${throughput === null ? '–' : throughput.toFixed(1)} | ${String(LAUNCH_REFERENCE_P95_MS[operation])} (${summary.p95 !== null && summary.p95 <= LAUNCH_REFERENCE_P95_MS[operation] ? 'within' : 'over'}) |`,
    ),
    '',
    '| Window | Phase | Attempts | Failed | Duration | Attempts/s | Answers/s |',
    '|--:|---|--:|--:|--:|--:|--:|',
    ...windows.map(({ elapsedMs, window }) => {
      const summary = summaryOf(attempts.filter((attempt) => attempt.window === window));
      return `| ${String(window + 1)} | ${window === 0 ? 'cold' : 'warm'} | ${String(summary.attempts)} | ${String(failuresOf(summary))} | ${(elapsedMs / 1000).toFixed(1)} s | ${perSecond(summary.attempts, elapsedMs)} | ${perSecond(summary.answered, elapsedMs)} |`;
    }),
    ...(reasons.length === 0 ? [] : ['', '### First failures', '', ...reasons.map((reason) => `- ${reason}`)]),
  ].join('\n');
};
