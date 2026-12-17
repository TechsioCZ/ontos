import { createHash } from 'node:crypto';

import { capacityClasses, capacityCohorts } from './manifest.mts';
import type { CapacityClass, CapacityCohort, CapacityQuestion } from './manifest.mts';

/*
 * The fixed schedule of the capacity job. Every attempt is decided before the first request leaves: how many per class,
 * which cohort and question each one asks, and in which order the 50 workers take them. A safety stop leaves the
 * remaining schedule explicitly unmeasured and cannot pass. No attempt is retried or replaced.
 *
 * Each window runs two phases, one after the other:
 * - `mixed`: every class interleaved over the 50 workers, as the deployment meets them together;
 * - `sustained`: each class alone for a while, its own attempts holding all 50 workers, so a class is also measured
 *   at 50 in flight of its own kind instead of only a sixth of them.
 */

/** The owner's three measurement windows; every window runs the whole schedule. */
export const CAPACITY_WINDOWS = 3;
/** Each timed request must overlap this many simultaneous sends, including itself (P-8). */
export const CAPACITY_IN_FLIGHT = 50;
/** Per window. Smaller diagnostic runs cannot establish the full capacity profile. */
export const CAPACITY_MINIMUM = { operator: 300, search: 1000, sustained: 500 } as const;
/** One bad answer already fails the run. Stop dispatch on the third to avoid driving a failing deployment. */
export const CAPACITY_FAILURE_STOP = 3;

export const capacityPhases = ['mixed', 'sustained'] as const;
export type CapacityPhase = (typeof capacityPhases)[number];

export interface ScheduledAttempt {
  readonly cohort: CapacityCohort;
  readonly phase: CapacityPhase;
  readonly question: CapacityQuestion;
  /** Position in the segment's order: worker pulls follow it exactly. */
  readonly sequence: number;
  readonly window: number;
}

/** A run of attempts with 50 in flight that starts when the previous segment has drained. */
export interface ScheduleSegment {
  readonly attempts: readonly ScheduledAttempt[];
  /** `mixed`, or the one class a sustained segment asks. */
  readonly label: 'mixed' | CapacityClass;
  readonly phase: CapacityPhase;
  readonly window: number;
}

export interface CapacitySchedule {
  readonly attemptsPerClass: Readonly<Record<CapacityClass, number>>;
  /** SHA-256 over the plan, including any attempts omitted after a safety stop. */
  readonly digest: string;
  readonly interleaveSeed: number;
  readonly sustainedAttemptsPerClass: number;
  /** Per window, its segments in the order they run. */
  readonly windows: readonly (readonly ScheduleSegment[])[];
}

/**
 * A segment's order: every attempt ranked by SHA-256 of the seed, the window, the segment and its position, so the
 * order is reproducible from the seed alone and differs between windows and segments.
 */
const ordered = <Item,>(items: readonly Item[], seed: number, window: number, label: string): readonly Item[] =>
  items
    .map((item, position) => ({
      item,
      rank: createHash('sha256')
        .update(`${String(seed)}:${String(window)}:${label}:${String(position)}`)
        .digest('hex'),
    }))
    .toSorted((left, right) => left.rank.localeCompare(right.rank))
    .map(({ item }) => item);

/**
 * The attempts of one class, spread evenly over the cohorts the manifest asks it in and then over each cohort's
 * questions, so every worst case is asked as often as the ordinary population.
 */
const classAttempts = (
  questions: readonly CapacityQuestion[],
  capacityClass: CapacityClass,
  attempts: number,
): readonly CapacityQuestion[] => {
  const byCohort = capacityCohorts.flatMap((cohort) => {
    const cohortQuestions = questions.filter(
      (question) => question.class === capacityClass && question.cohort === cohort,
    );
    return cohortQuestions.length === 0 ? [] : [cohortQuestions];
  });
  return Array.from({ length: attempts }, (_, attempt) => {
    const cohortQuestions = byCohort[attempt % byCohort.length] ?? [];
    return cohortQuestions[Math.floor(attempt / byCohort.length) % cohortQuestions.length];
  }).filter((question) => question !== undefined);
};

const hasIds = (ids: readonly string[] | undefined) => (ids?.length ?? 0) > 0;

const namedGroup = (expected: {
  readonly requiredCategoryIds?: readonly string[];
  readonly requiredContentIds?: readonly string[];
}) => hasIds(expected.requiredCategoryIds) || hasIds(expected.requiredContentIds);

type ListingFilters = Extract<CapacityQuestion, { readonly class: 'storefront.listing' }>['request']['filters'];
/** Only a named Category, Brand or attribute filter browses; a price range alone names nothing. */
const namesFilter = (filters: ListingFilters) =>
  (filters?.attributes?.length ?? 0) + (filters?.brandIds?.length ?? 0) + (filters?.categoryIds?.length ?? 0) > 0;

// Diagnostic probes stay in the mixed run. A sustained sample must require an independently named hit:
// an empty page or a ready facet container alone does not establish that the operation was performed.
const sustainedQuestion = (question: CapacityQuestion) => {
  if (question.class === 'storefront.suggestions') {
    const { expect } = question;
    return expect.state === 'suggestions' && (namedGroup(expect) || hasIds(expect.requiredProductIds));
  }
  if (question.class === 'storefront.full') {
    const { expect } = question;
    return (
      expect.state === 'results' &&
      (namedGroup(expect) || expect.products.firstProductId !== undefined || hasIds(expect.products.requiredProductIds))
    );
  }
  if (question.class !== 'storefront.listing') {
    return true;
  }
  const { facets, filters } = question.request;
  const { expect } = question;
  return (
    facets === true &&
    namesFilter(filters) &&
    expect.state === 'results' &&
    hasIds(expect.requiredProductIds) &&
    expect.total !== undefined &&
    'exact' in expect.total &&
    expect.total.exact > 0
  );
};

const segment = (
  questions: readonly CapacityQuestion[],
  seed: number,
  window: number,
  phase: CapacityPhase,
  label: ScheduleSegment['label'],
): ScheduleSegment => ({
  attempts: ordered(questions, seed, window, label).map((question, sequence) => ({
    cohort: question.cohort,
    phase,
    question,
    sequence,
    window,
  })),
  label,
  phase,
  window,
});

export const buildCapacitySchedule = (input: {
  readonly attemptsPerClass: Readonly<Record<CapacityClass, number>>;
  readonly interleaveSeed: number;
  readonly questions: readonly CapacityQuestion[];
  /** Attempts of each class's sustained segment in each window; 0 runs the mixed phase only. */
  readonly sustainedAttemptsPerClass: number;
}): CapacitySchedule => {
  const mixed = capacityClasses.flatMap((capacityClass) =>
    classAttempts(input.questions, capacityClass, input.attemptsPerClass[capacityClass]),
  );
  const sustainedQuestions = input.questions.filter(sustainedQuestion);
  const sustained = capacityClasses.flatMap((capacityClass) => {
    const asked = classAttempts(sustainedQuestions, capacityClass, input.sustainedAttemptsPerClass);
    return asked.length === 0 ? [] : [{ asked, capacityClass }];
  });
  const windows = Array.from({ length: CAPACITY_WINDOWS }, (_, window) => [
    segment(mixed, input.interleaveSeed, window, 'mixed', 'mixed'),
    ...sustained.map(({ asked, capacityClass }) =>
      segment(asked, input.interleaveSeed, window, 'sustained', capacityClass),
    ),
  ]);
  const digest = createHash('sha256');
  for (const attempt of windows.flat().flatMap(({ attempts }) => attempts)) {
    digest.update(
      `${String(attempt.window)}\u0000${attempt.phase}\u0000${attempt.question.class}\u0000${attempt.question.id}\n`,
    );
  }
  return {
    attemptsPerClass: input.attemptsPerClass,
    digest: digest.digest('hex'),
    interleaveSeed: input.interleaveSeed,
    sustainedAttemptsPerClass: input.sustainedAttemptsPerClass,
    windows,
  };
};
