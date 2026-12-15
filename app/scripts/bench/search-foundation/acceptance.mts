import { capacityClasses, capacityCohorts } from './manifest.mts';
import type { CapacityFixtureManifest } from './manifest.mts';
import { judgeAll, withinBudget } from './measure.mts';
import type { AttemptRecord } from './measure.mts';
import { CAPACITY_IN_FLIGHT, CAPACITY_WINDOWS, capacityPhases } from './schedule.mts';

/** A small live fixture can diagnose a route, but it cannot prove the D26 capacity profile. */
export const judgeCapacity = (
  { population, questions, unmeasured }: Pick<CapacityFixtureManifest, 'population' | 'questions' | 'unmeasured'>,
  records: readonly AttemptRecord[],
) => {
  const verdicts = judgeAll(records);
  const missing = unmeasured.map(({ gate, reason }) => `${gate}: ${reason}`);
  if (population.products < 100_000 || population.variants < 500_000) {
    missing.push('100,000 Products and 500,000 Variants');
  }
  if (population.maxVariantsPerProduct < 1000 || population.maxCodesPerProduct < 4000) {
    missing.push('1,000 Variants and 4,000 codes per Product');
  }
  const operations = new Map(
    questions.flatMap((question) =>
      question.class === 'operator' ? [[question.id, question.operation.kind] as const] : [],
    ),
  );
  for (const phase of capacityPhases) {
    const phaseRecords = records.filter((record) => record.phase === phase);
    const cohorts = new Set(phaseRecords.map(({ cohort }) => cohort));
    for (const cohort of capacityCohorts) {
      if (!cohorts.has(cohort)) {
        missing.push(`${phase}: ${cohort}`);
      }
    }
    const asked = new Set(
      phaseRecords.flatMap(({ capacityClass, questionId }) =>
        capacityClass === 'operator' ? [operations.get(questionId)] : [],
      ),
    );
    for (const operation of [
      'open-hit',
      'projection-status',
      'configuration-current',
      'configuration-revisions',
    ] as const) {
      if (!asked.has(operation)) {
        missing.push(`${phase}: operator.${operation}`);
      }
    }
    const classes = verdicts.filter((verdict) => verdict.phase === phase);
    for (const capacityClass of capacityClasses) {
      const measured = classes.find((verdict) => verdict.capacityClass === capacityClass);
      const minimum = phase === 'sustained' ? CAPACITY_IN_FLIGHT : 1;
      if (!measured || measured.windows.some(({ summary }) => summary.attempts < minimum)) {
        missing.push(`${phase}: insufficient ${capacityClass} attempts in at least one window`);
      }
    }
    if (phase === 'mixed') {
      for (let window = 0; window < CAPACITY_WINDOWS; window += 1) {
        if (phaseRecords.filter((record) => record.window === window).length < CAPACITY_IN_FLIGHT) {
          missing.push(`Mixed window ${String(window + 1)} too small for 50 in flight`);
        }
      }
    }
  }
  // Empty samples are a coverage gap, not evidence that a measured request failed.
  const failed = verdicts.some(({ capacityClass, cohorts, overall, routes, windows }) =>
    [
      overall,
      ...windows.map(({ summary }) => summary),
      ...cohorts.map(({ summary }) => summary),
      ...routes.map(({ summary }) => summary),
    ].some((summary) => summary.attempts > 0 && !withinBudget(capacityClass, summary)),
  );
  if (failed) {
    return { missing, outcome: 'FAIL', verdicts } as const;
  }
  const outcome = missing.length > 0 ? 'BLOCKED' : 'PASS';
  return { missing, outcome, verdicts } as const;
};
