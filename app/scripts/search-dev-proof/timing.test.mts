import { Effect, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { timeKind } from './timing.mts';

it.effect('counts each sample once, retaining transport times and rejecting schema-valid non-200s', () =>
  Effect.gen(function* samples() {
    const statuses = [200, null, 201, 200];
    let calls = 0;
    yield* timeKind(
      'storefront.full',
      statuses.length,
      Effect.sync(() => {
        const status = statuses[calls] ?? null;
        calls += 1;
        return { answer: { body: '', elapsedMs: status === null ? 50 : calls, status }, ok: status !== null };
      }),
    );
    expect(calls).toBe(4);
    expect(yield* (yield* ProofRecorder).timings).toMatchObject([
      {
        errors: 2,
        maxMs: 50,
        p50Ms: 3,
        p95Ms: 50,
        samples: 4,
        statuses: { '200': 2, '201': 1, transport: 1 },
        verdict: 'FAIL',
      },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);

it.effect('retains actual timings without inventing search samples when credential renewal fails', () =>
  Effect.gen(function* partialTiming() {
    const attempts = yield* Ref.make(0);
    yield* timeKind(
      'storefront.full',
      5,
      Ref.updateAndGet(attempts, (n) => n + 1).pipe(
        Effect.flatMap((attempt) =>
          attempt === 2
            ? Effect.fail({ body: '', elapsedMs: 99, status: 503 })
            : Effect.succeed({ answer: { body: '', elapsedMs: 7, status: 200 }, ok: true }),
        ),
      ),
    );
    const recorder = yield* ProofRecorder;
    expect(yield* Ref.get(attempts)).toBe(2);
    expect(yield* recorder.timings).toMatchObject([
      { maxMs: 7, samples: 1, statuses: { '200': 1 }, verdict: 'BLOCKED' },
    ]);
    expect(yield* recorder.checks).toMatchObject([{ httpStatus: 503, verdict: 'FAIL' }]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);
