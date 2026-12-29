import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { ownerRefused } from '../search-local/outcomes.mts';
import { failed, refuse } from './guest-proof.mts';
import { recordProof } from './guest-records.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

const step = 'Category results';
const expected = 'the new Category found while granted';
const checks = Effect.gen(function* recordedChecks() {
  return yield* (yield* ProofRecorder).checks;
});

it.effect('records a finished proof as PASS with its result fields', () =>
  Effect.gen(function* passes() {
    yield* recordProof(step, expected, Effect.succeed({ publicationAttempts: 2 }));
    expect(yield* checks).toEqual([{ fields: { publicationAttempts: 2 }, phase: 'storefront', step, verdict: 'PASS' }]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('records a refusal, a failed step and an owner refusal as one FAIL each, never an exit', () =>
  Effect.gen(function* fails() {
    yield* recordProof(step, expected, Effect.fail(refuse('The new article marker already has a guest hit.')));
    yield* recordProof(step, expected, Effect.fail(failed('approved', 'publication on both routes')));
    yield* recordProof(step, expected, Effect.fail(ownerRefused('storefront', 'create', 'catalog', 'unavailable')));
    expect(yield* checks).toEqual([
      {
        expected,
        fields: { problem: 'The new article marker already has a guest hit.' },
        phase: 'storefront',
        step,
        verdict: 'FAIL',
      },
      {
        expected: 'publication on both routes',
        fields: { observed: 'not confirmed', outcome: 'Failed', step: 'approved' },
        phase: 'storefront',
        step,
        verdict: 'FAIL',
      },
      {
        expected,
        fields: { outcome: 'OwnerRefused', owner: 'catalog', reason: 'unavailable', step: 'create' },
        phase: 'storefront',
        step,
        verdict: 'FAIL',
      },
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a proof that does not finish within its bound', () =>
  Effect.gen(function* bounded() {
    const fiber = yield* recordProof(step, expected, Effect.never).pipe(Effect.forkChild);
    yield* TestClock.adjust('4 minutes');
    yield* Fiber.join(fiber);
    expect(yield* checks).toMatchObject([
      { expected: 'completion within 4m', fields: { outcome: 'Failed', step }, verdict: 'FAIL' },
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
