import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { shellPin, withPinnedRelease } from './readiness.mts';
import { exitCodeOf, ProofRecorder, proofRecorder } from './report.mts';

const pin = { buildMarker: 'first', edgeSha: 'a'.repeat(40) };
const revision = 'c'.repeat(64);
const other = 'd'.repeat(64);
for (const [name, before, after, observed, status] of [
  ['unavailable before', null, pin, revision, 'refused'],
  ['unavailable after', pin, null, revision, 'inconclusive'],
  ['different edge unit', pin, { ...pin, edgeSha: 'b'.repeat(40) }, revision, 'changed'],
  ['rebuild of same unit', pin, { ...pin, buildMarker: 'second' }, revision, 'changed'],
  ['reused edge with different Shell', pin, pin, other, 'changed'],
  ['unavailable final composition', pin, pin, undefined, 'inconclusive'],
  ['unchanged edge and Shell', pin, pin, revision, 'stable'],
] as const) {
  it.effect(name, () =>
    Effect.gen(function* scenario() {
      let reads = 0;
      let writes = 0;
      const result = yield* withPinnedRelease(
        Effect.sync(() => {
          reads += 1;
          const release = reads === 1 ? before : after;
          return { release, status: release === null ? 503 : 200 };
        }),
        (build) =>
          Effect.sync(() => {
            expect(build).toBe(pin.buildMarker);
            writes += 1;
            return shellPin(revision, [observed]);
          }),
      );
      expect(reads).toBe(status === 'refused' ? 1 : 2);
      expect(writes).toBe(status === 'refused' ? 0 : 1);
      expect(result.releaseStatus).toBe(status);
      if (before) {
        expect(result).toMatchObject({ edgeBuildMarker: pin.buildMarker, edgeSha: pin.edgeSha });
      } else {
        expect(result).toEqual({ releaseStatus: 'refused' });
      }
      const checks = yield* (yield* ProofRecorder).checks;
      if (status === 'stable') {
        expect(result).toMatchObject({ compositionRevision: revision });
      }
      if (observed === revision) {
        expect(
          exitCodeOf(
            'run',
            checks.map((item) => item.verdict),
          ),
        ).toBe(status === 'stable' ? 0 : 1);
      }
    }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
  );
}

it.effect('requires a canonical owner and agreeing available sessions', () =>
  Effect.sync(() => {
    expect(shellPin(undefined, [revision]).releaseStatus).toBe('refused');
    expect(shellPin(revision.toUpperCase(), [revision]).releaseStatus).toBe('refused');
    expect(shellPin(revision, [revision, other]).releaseStatus).toBe('changed');
    expect(shellPin(revision, [revision, pin.edgeSha]).releaseStatus).toBe('inconclusive');
    expect(shellPin(revision, []).releaseStatus).toBe('inconclusive');
    expect(exitCodeOf('run', [])).toBe(1);
    expect(exitCodeOf('dry-run', [])).toBe(1);
  }),
);
