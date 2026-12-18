import { randomUUID } from 'node:crypto';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { isDiscoveryDiagnosticsProof } from '../integration/support/commerce-search-discovery-diagnostics.mts';
import {
  diagnosticsInput as input,
  exerciseDiagnostics,
} from './support/commerce-search-discovery-diagnostics.spec.mts';

const { tenants } = input;
const [foreign] = tenants.second.englishProjectionRevision.split(':');
const secret = 'private-diagnostics-canary';
describe('D26 governed projection diagnostics', () => {
  it.effect('reads A, refuses B and reads A again with independently signed and correlated requests', () =>
    Effect.gen(function* sequence() {
      const { calls, signed, start } = exerciseDiagnostics();
      const proof = yield* start;
      expect(signed).toEqual(['Bearer operator-0', 'Bearer denied-1', 'Bearer operator-2']);
      expect(calls.map((call) => call.authorization)).toEqual(signed);
      expect(new Set(calls.map((call) => call.correlation)).size).toBe(3);
      for (const call of calls) {
        expect(call.method).toBe('POST');
        expect(call.url).toBe('https://fixture.invalid/commerce-search-api/reads/search-projection-status');
        expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(call.body)).toStrictEqual({});
        expect(call.composition).toBe(input.composition.revision);
        expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(call.correlation)).toBe(true);
      }
      expect(isDiscoveryDiagnosticsProof(proof, input)).toBe(true);
      expect(isDiscoveryDiagnosticsProof({ ...proof }, input)).toBe(false);
      for (const change of [
        { composition: { revision: 'c'.repeat(64) } },
        { projectionRevision: input.projectionRevision.replace(':2:', ':3:') },
        { englishProjectionRevision: input.englishProjectionRevision.replace(':2:', ':3:') },
        { englishProjectionRevision: input.projectionRevision, projectionRevision: input.englishProjectionRevision },
        ...(['first', 'second'] as const).flatMap((side) =>
          ['tenantId', 'legalEntityId', 'marketId'].map((key) => ({
            tenants: { ...tenants, [side]: { ...tenants[side], [key]: randomUUID() } },
          })),
        ),
      ]) {
        expect(isDiscoveryDiagnosticsProof(proof, { ...input, ...change })).toBe(false);
      }
    }),
  );
  it.effect('requires the exact Core refusal without extra data, not merely a failed request', () =>
    Effect.gen(function* denial() {
      for (const fault of ['allowed', 'authentication', 'tag', 'detail', 'leak', 'untyped'] as const) {
        const { calls, start } = exerciseDiagnostics((index, status, problem) => {
          if (index !== 1) {
            return null;
          }
          if (fault === 'allowed') {
            return Response.json(status);
          }
          const bodies = {
            authentication: problem,
            detail: { ...problem, detail: secret },
            leak: { ...problem, private: secret, slices: status.slices },
            tag: { ...problem, _tag: 'OtherForbiddenProblem' },
            untyped: {},
          };
          return Response.json(bodies[fault], {
            headers: { 'content-type': 'application/problem+json' },
            status: fault === 'authentication' ? 401 : 403,
          });
        });
        const error = yield* Effect.flip(start);
        expect(String(error)).not.toContain(secret);
        expect(calls).toHaveLength(2);
      }
    }),
  );
  it.effect('validates both operator observations down to the serving lanes and activated runs', () =>
    Effect.gen(function* observations() {
      for (const position of [0, 2]) {
        for (const fault of [
          'missing',
          'duplicate',
          'extra',
          'market',
          'lane',
          'mixed',
          'stale',
          'inactive',
          'digest',
          'runs',
          'runLane',
          'unfinished',
          'backwards',
          'unknown',
          'nested',
          'status',
        ] as const) {
          const { calls, start } = exerciseDiagnostics((index, status) => {
            if (index !== position) {
              return null;
            }
            const [cs, en] = status.slices;
            const [lane] = en.lanes;
            const [run] = en.runs;
            const changes = {
              backwards: [cs, { ...en, runs: [{ ...run, finishedAt: run.startedAt, startedAt: run.finishedAt }] }],
              digest: [cs, { ...en, lanes: [{ ...lane, profileFingerprint: secret }] }],
              duplicate: [cs, cs],
              extra: [cs, en, en],
              inactive: [cs, { ...en, state: 'BUILDING' }],
              lane: [
                cs,
                {
                  ...en,
                  lanes: [{ ...lane, laneId: foreign }],
                  runs: [{ ...run, laneId: foreign }],
                  servingLaneId: foreign,
                },
              ],
              market: [cs, { ...en, marketId: tenants.second.marketId }],
              missing: [cs],
              mixed: [cs, { ...en, lanes: [lane, { ...lane, laneId: foreign, state: 'RETIRED' }] }],
              nested: [cs, { ...en, runs: [{ ...run, private: secret }] }],
              runLane: [cs, { ...en, runs: [{ ...run, laneId: foreign }] }],
              runs: [cs, { ...en, runs: [] }],
              stale: [cs, { ...en, freshness: 'STALE' }],
              status: status.slices,
              unfinished: [
                cs,
                {
                  ...en,
                  runs: [{ laneId: run.laneId, runId: run.runId, startedAt: run.startedAt, status: run.status }],
                },
              ],
              unknown: status.slices,
            };
            return Response.json(
              fault === 'unknown' ? { ...status, private: secret } : { ...status, slices: changes[fault] },
              { status: fault === 'status' ? 503 : 200 },
            );
          });
          const error = yield* Effect.flip(start);
          expect(String(error)).not.toContain(secret);
          expect(calls).toHaveLength(position + 1);
        }
      }
    }),
  );
});
