import { expect, it } from 'effect-rstest';
import { Predicate } from 'effect';

import { SWITCH_REFUSAL_REASONS } from '../../../shared/lifecycle-errors.ts';
import { withdraw } from '../../../src/domain/intent.ts';
import { decideServing, decideSwitch } from '../../../src/domain/revisions.ts';
import { TRANSITION_MATRIX, refusalRows } from '../../../src/lifecycle/transition-matrix.ts';
import { answerFor } from '../../../src/serving/answer.ts';
import {
  epoch,
  earlier,
  invalidations,
  later,
  now,
  revisionA,
  sequence,
  switchable,
  version,
} from '../domain/fixtures.ts';

const STATUS_OF = { DOCUMENT_200: 200, NOT_FOUND_404: 404, NOT_ISSUED_503: 503 } as const;
const WITHDRAWAL_REFUSALS = ['EPOCH_NOT_REACHED', 'NOTHING_TO_WITHDRAW', 'STALE_EPOCH'];

/** What `decideSwitch` refuses with, changing exactly one thing of a switchable candidate. */
const switchReasons = (change: (input: ReturnType<typeof switchable>) => ReturnType<typeof switchable>) => {
  const decision = decideSwitch(change(switchable()));
  return Predicate.isTagged(decision, 'Refused') ? decision.reasons : [];
};

it('numbers every row once and in order, so a row without a test is visible', () => {
  expect(TRANSITION_MATRIX.map(({ id }) => id)).toEqual(
    TRANSITION_MATRIX.map((_, index) => `T${String(index + 1).padStart(2, '0')}`),
  );
});

it('names only refusal reasons the database or the withdrawal rule states', () => {
  const known: readonly string[] = [...SWITCH_REFUSAL_REASONS, ...WITHDRAWAL_REFUSALS];
  for (const row of refusalRows) {
    expect(known, row.id).toContain(row.refusal);
  }
});

it('lets each switch refusal row be produced by the one domain rule that mirrors the database', () => {
  const produced = {
    ACTIVATION_EPOCH_CHANGED: switchReasons((input) => ({
      ...input,
      candidate: { ...input.candidate, activationEpoch: epoch(2) },
    })),
    ARTIFACTS_INCOMPLETE: switchReasons((input) => ({
      ...input,
      candidate: { ...input.candidate, artifactsComplete: false },
    })),
    CONFIGURATION_SUPERSEDED: switchReasons((input) => ({
      ...input,
      target: { ...input.target, currentConfigurationVersion: version(3) },
    })),
    EVIDENCE_EXPIRED: switchReasons((input) => ({
      ...input,
      candidate: { ...input.candidate, validUntil: earlier },
    })),
    INVALIDATED_AFTER_EVIDENCE: switchReasons((input) => ({
      ...input,
      target: { ...input.target, invalidationSequence: invalidations(1) },
    })),
    OLDER_THAN_PUBLISHED: switchReasons((input) => ({
      ...input,
      candidate: { ...input.candidate, generationSequence: sequence(1) },
    })),
    PUBLISHED_REVISION_CHANGED: switchReasons((input) => {
      const { expectedPrevious: _previous, ...rest } = input;
      return rest;
    }),
    REGISTRATION_NOT_HELD: switchReasons((input) => ({
      ...input,
      target: { ...input.target, registration: 'NOT_HELD' },
    })),
    TARGET_NOT_ACTIVE: switchReasons((input) => ({
      ...input,
      target: { ...input.target, intent: { _tag: 'Withdrawn', epoch: epoch(1) } },
    })),
  } as const;
  for (const [reason, reasons] of Object.entries(produced)) {
    expect(
      refusalRows.some((row) => row.refusal === reason),
      `a matrix row states ${reason}`,
    ).toBe(true);
    expect(reasons, reason).toContain(reason);
  }
  // The valid candidate meets no row's refusal.
  expect(switchReasons((input) => input)).toEqual([]);
});

const served = (input: Parameters<typeof decideServing>[0]) => {
  const decision = decideServing(input);
  return Predicate.isTagged(decision, 'Serve') ? 'DOCUMENT_200' : decision.reason;
};

const answerOf = (id: string) => {
  const row = TRANSITION_MATRIX.find((candidate) => candidate.id === id);
  return row === undefined || row.answers === 'UNCHANGED' ? undefined : STATUS_OF[row.answers];
};

it('states what an anonymous request answers after a withdrawal, an invalidation, an expiry and a restore hold', () => {
  const published = {
    activationEpoch: epoch(1),
    invalidationSequenceSeen: invalidations(0),
    revisionId: revisionA,
    validUntil: later,
  };
  const base = {
    intent: { _tag: 'Active', epoch: epoch(1) } as const,
    invalidationSequence: invalidations(0),
    now,
    published,
  };
  expect(served(base)).toBe('DOCUMENT_200');
  expect([answerOf('T11'), answerOf('T15'), answerOf('T16'), answerOf('T17'), answerOf('T18')]).toEqual([
    404, 503, 503, 503, 200,
  ]);
  expect(served({ ...base, intent: { _tag: 'Withdrawn', epoch: epoch(1) } })).toBe('WITHDRAWN');
  expect(served({ ...base, invalidationSequence: invalidations(1) })).toBe('INVALIDATED');
  expect(served({ ...base, published: { ...published, validUntil: earlier } })).toBe('EVIDENCE_EXPIRED');
});

it('agrees with the withdrawal rule on repeats, stale epochs and epochs not reached', () => {
  const active = { _tag: 'Active', epoch: epoch(2) } as const;
  const withdrawn = { _tag: 'Withdrawn', epoch: epoch(2) } as const;
  expect(withdraw(active, epoch(2)).outcome).toBe('WITHDRAWN');
  expect(withdraw(withdrawn, epoch(2)).outcome).toBe('ALREADY_WITHDRAWN');
  expect(withdraw(active, epoch(1)).outcome).toBe('STALE_EPOCH');
  expect(withdraw(active, epoch(3)).outcome).toBe('EPOCH_NOT_REACHED');
  expect(TRANSITION_MATRIX.find(({ id }) => id === 'T13')?.refusal).toBe('STALE_EPOCH');
});

it('answers each matrix status with the status the HTTP matrix gives it', () => {
  expect(answerFor({ _tag: 'NotFound' })).toMatchObject({ status: 404 });
  expect(answerFor({ _tag: 'NotIssued', reason: 'INVALIDATED' })).toMatchObject({ status: 503 });
  expect(answerFor({ _tag: 'Unavailable' })).toMatchObject({ status: 503 });
});
