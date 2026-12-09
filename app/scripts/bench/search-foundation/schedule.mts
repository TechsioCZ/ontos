import { createHash } from 'node:crypto';

import { capacityClasses, capacityCohorts } from './manifest.mts';
import type { CapacityClass, CapacityCohort, CapacityQuestion } from './manifest.mts';

/*
 * The fixed schedule of the capacity job. Every attempt is decided before the first request leaves: how many per class,
 * which cohort and question each one asks, and in which order the 50 workers take them. Nothing a response says
 * changes the schedule, so a slow or refused answer cannot make the job ask fewer or easier questions, and nothing is
 * retried: an attempt is asked exactly once.
 */

/** The owner's three measurement windows; every window runs the whole schedule. */
export const CAPACITY_WINDOWS = 3;
/** Requests in flight at every moment of a window (P-8: 50 in flight). */
export const CAPACITY_IN_FLIGHT = 50;

export interface ScheduledAttempt {
  readonly cohort: CapacityCohort;
  readonly question: CapacityQuestion;
  /** Position in the window's order: worker pulls follow it exactly. */
  readonly sequence: number;
  readonly window: number;
}

export interface CapacitySchedule {
  readonly attemptsPerClass: Readonly<Record<CapacityClass, number>>;
  /** SHA-256 over every attempt of every window in order: two runs with equal digests asked the same questions. */
  readonly digest: string;
  readonly interleaveSeed: number;
  readonly windows: readonly (readonly ScheduledAttempt[])[];
}

/**
 * The window's order: every attempt ranked by SHA-256 of the seed, the window and its position, so the order is
 * reproducible from the seed alone and differs between windows.
 */
const ordered = <Item,>(items: readonly Item[], seed: number, window: number): readonly Item[] =>
  items
    .map((item, position) => ({
      item,
      rank: createHash('sha256')
        .update(`${String(seed)}:${String(window)}:${String(position)}`)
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

export const buildCapacitySchedule = (input: {
  readonly attemptsPerClass: Readonly<Record<CapacityClass, number>>;
  readonly interleaveSeed: number;
  readonly questions: readonly CapacityQuestion[];
}): CapacitySchedule => {
  const asked = capacityClasses.flatMap((capacityClass) =>
    classAttempts(input.questions, capacityClass, input.attemptsPerClass[capacityClass]),
  );
  const windows = Array.from({ length: CAPACITY_WINDOWS }, (_, window) =>
    ordered(asked, input.interleaveSeed, window).map((question, sequence): ScheduledAttempt => ({
      cohort: question.cohort,
      question,
      sequence,
      window,
    })),
  );
  const digest = createHash('sha256');
  for (const attempt of windows.flat()) {
    digest.update(`${String(attempt.window)}\u0000${attempt.question.class}\u0000${attempt.question.id}\n`);
  }
  return {
    attemptsPerClass: input.attemptsPerClass,
    digest: digest.digest('hex'),
    interleaveSeed: input.interleaveSeed,
    windows,
  };
};
