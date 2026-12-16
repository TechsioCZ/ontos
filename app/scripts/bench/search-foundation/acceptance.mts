import { capacityClasses, capacityCohorts, variantCodeProbes } from './manifest.mts';
import type { CapacityFixtureManifest, CatalogEvidence } from './manifest.mts';
import { judgeAll, withinBudget } from './measure.mts';
import type { CapacityStop, MeasuredAttempt } from './measure.mts';
import { CAPACITY_IN_FLIGHT, CAPACITY_WINDOWS, capacityPhases } from './schedule.mts';
import type { CapacitySchedule, ScheduleSegment } from './schedule.mts';

const segmentEvidence = (segment: ScheduleSegment, records: readonly MeasuredAttempt[]) => {
  const own = records.filter(
    (record) =>
      record.window === segment.window &&
      record.phase === segment.phase &&
      (segment.label === 'mixed' || record.capacityClass === segment.label),
  );
  const planned = segment.attempts.length;
  const completed = new Set<number>();
  let peakInFlight = 0;
  for (const { capacityClass, cohort, inFlightAtStart, questionId, sequence } of own) {
    const attempt = segment.attempts[sequence];
    if (attempt?.question.id !== questionId || attempt.question.class !== capacityClass || attempt.cohort !== cohort) {
      continue;
    }
    completed.add(sequence);
    peakInFlight = Math.max(peakInFlight, inFlightAtStart);
  }
  const observed = own.every(({ inFlightAtStart }) => Number.isSafeInteger(inFlightAtStart) && inFlightAtStart > 0);
  return {
    completed: completed.size,
    label: segment.label,
    omitted: planned - completed.size,
    peakInFlight: observed ? peakInFlight : null,
    planned,
    unexpected: own.length - completed.size,
  };
};

/** Reconcile against the original plan, including segments and windows never started after a safety stop. */
const windowEvidence = (schedule: CapacitySchedule, records: readonly MeasuredAttempt[], stop: CapacityStop | null) =>
  schedule.windows.map((segments, window) => {
    const measured = segments.map((segment) => segmentEvidence(segment, records));
    const planned = measured.reduce((total, segment) => total + segment.planned, 0);
    const completed = measured.reduce((total, segment) => total + segment.completed, 0);
    const complete =
      (stop === null || window < stop.window) &&
      measured.length === capacityClasses.length + 1 &&
      measured.every(
        ({ omitted, peakInFlight, unexpected }) =>
          omitted === 0 && unexpected === 0 && peakInFlight === CAPACITY_IN_FLIGHT,
      );
    return { complete, completed, omitted: planned - completed, planned, segments: measured, window };
  });

const missingWindowEvidence = (windows: ReturnType<typeof windowEvidence>, stop: CapacityStop | null) => {
  const missing: string[] = [];
  if (windows.length !== CAPACITY_WINDOWS) {
    missing.push(`Expected ${String(CAPACITY_WINDOWS)} measurement windows`);
  }
  if (stop?.outcome === 'edge-unverified') {
    missing.push(`Storefront edge pin not confirmed ${stop.boundary} window ${String(stop.window + 1)}`);
  } else if (stop !== null) {
    missing.push(
      `Safety stop after ${String(stop.failureCount)} failures in window ${String(stop.window + 1)} ${stop.label} (${stop.outcome}); no post-window SHA check`,
    );
  }
  for (const window of windows) {
    if (!window.complete) {
      missing.push(
        `Window ${String(window.window + 1)} incomplete: ${String(window.omitted)} of ${String(window.planned)} attempts omitted`,
      );
    }
    for (const segment of window.segments) {
      if (segment.unexpected > 0) {
        missing.push(`Window ${String(window.window + 1)} ${segment.label}: duplicate or off-schedule attempts`);
      }
      if (segment.peakInFlight !== CAPACITY_IN_FLIGHT) {
        missing.push(
          `Window ${String(window.window + 1)} ${segment.label}: observed peak ${String(segment.peakInFlight ?? 'unknown')}, required ${String(CAPACITY_IN_FLIGHT)}`,
        );
      }
    }
  }
  return missing;
};

const missingPopulationEvidence = (
  population: CapacityFixtureManifest['population'],
  catalog: CatalogEvidence | null,
  endedAtEpochMs: number,
) => {
  const missing: string[] = [];
  if (
    catalog !== null &&
    catalog.validUntilEpochMs !== null &&
    (!Number.isSafeInteger(endedAtEpochMs) || endedAtEpochMs >= catalog.validUntilEpochMs)
  ) {
    missing.push('Catalog Search Source evidence valid through the final measurement and release check');
  }
  if (population.products < 100_000 || population.variants < 500_000) {
    missing.push('100,000 Products and 500,000 Variants');
  }
  if (
    catalog === null ||
    catalog.products !== population.products ||
    catalog.variants !== population.variants ||
    catalog.maxVariantsPerProduct !== population.maxVariantsPerProduct
  ) {
    missing.push('Matching Catalog owner readback for the measured tenant (--catalog-proof)');
  }
  if (
    population.maxVariantsPerProduct !== 1000 ||
    population.maxCodesPerProduct !== 4000 ||
    catalog?.searchableVariants !== 1000 ||
    catalog.searchableCodes !== 4000
  ) {
    missing.push(
      'Catalog Search Source evidence of 1,000 active Variants and 4,000 searchable codes on the same Product',
    );
  }
  return missing;
};

/** A small live fixture can diagnose a route, but it cannot prove the D26 capacity profile. */
export const judgeCapacity = (
  { population, questions, unmeasured }: Pick<CapacityFixtureManifest, 'population' | 'questions' | 'unmeasured'>,
  schedule: CapacitySchedule,
  records: readonly MeasuredAttempt[],
  stop: CapacityStop | null,
  {
    catalog,
    endedAtEpochMs,
    failedSignOuts,
    failedTokenRenewals,
  }: {
    readonly catalog: CatalogEvidence | null;
    readonly endedAtEpochMs: number;
    readonly failedSignOuts: number;
    readonly failedTokenRenewals: number;
  },
) => {
  const windows = windowEvidence(schedule, records, stop);
  const verdicts = judgeAll(records).map((verdict) => {
    const samples = verdict.windows.map((sample) => ({
      ...sample,
      pass: sample.pass && windows[sample.window]?.complete === true,
    }));
    return { ...verdict, pass: verdict.pass && samples.every(({ pass }) => pass), windows: samples };
  });
  const missing = [
    ...unmeasured.map((_, index) => `Unmeasured gate ${String(index + 1)} in the private fixture`),
    ...missingWindowEvidence(windows, stop),
    ...missingPopulationEvidence(population, catalog, endedAtEpochMs),
  ];
  const operations = new Map(
    questions.flatMap((question) =>
      question.class === 'operator' ? [[question.id, question.operation.kind] as const] : [],
    ),
  );
  const codeProbes = new Set(variantCodeProbes(questions).map(({ id }) => id));
  for (const phase of capacityPhases) {
    const phaseRecords = records.filter((record) => record.phase === phase);
    const probedWindows = new Set(
      phaseRecords.flatMap(({ questionId, window }) => (codeProbes.has(questionId) ? [window] : [])),
    );
    if (probedWindows.size !== CAPACITY_WINDOWS) {
      missing.push(`${phase}: exact-code lookup of the worst-case Product in every window`);
    }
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
  const failed = verdicts.some(({ capacityClass, cohorts, overall, routes, windows: samples }) =>
    [
      overall,
      ...samples.map(({ summary }) => summary),
      ...cohorts.map(({ summary }) => summary),
      ...routes.map(({ summary }) => summary),
    ].some((summary) => summary.attempts > 0 && !withinBudget(capacityClass, summary)),
  );
  if (failed || stop !== null || failedTokenRenewals > 0 || failedSignOuts > 0) {
    return { missing, outcome: 'FAIL', stop, verdicts, windows } as const;
  }
  const outcome = missing.length > 0 ? 'BLOCKED' : 'PASS';
  return { missing, outcome, stop, verdicts, windows } as const;
};
