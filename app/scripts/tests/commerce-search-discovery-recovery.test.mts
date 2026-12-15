import { randomUUID } from 'node:crypto';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { isDiscoveryRecoveryProof } from '../integration/support/commerce-search-discovery-recovery.mts';
import { diagnosticsInput as input } from './support/commerce-search-discovery-diagnostics.spec.mts';
import { exerciseRecovery } from './support/commerce-search-discovery-recovery.spec.mts';

const { tenants } = input;
const secret = 'private-recovery-canary';
describe('D26 seller-scoped discovery recovery', () => {
  it.effect('checks B before and after recovering only A and binds the receipt to both histories', () =>
    Effect.gen(function* sequence() {
      const { calls, events, revisions, start } = exerciseRecovery();
      const { recoveryProof, ...actual } = yield* start;
      expect(actual).toStrictEqual(revisions);
      expect(events).toEqual(['start', 'sign B', 'read', 'recover', 'check', 'sign A', 'read', 'sign B', 'read']);
      expect(calls.map((call) => call.authorization)).toEqual(['Bearer B-0', 'Bearer A-1', 'Bearer B-2']);
      expect(new Set(calls.map((call) => call.correlation)).size).toBe(3);
      for (const call of calls) {
        expect(call.method).toBe('POST');
        expect(call.url).toBe('https://fixture.invalid/commerce-search-api/reads/search-projection-status');
        expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(call.body)).toStrictEqual({});
        expect(call.composition).toBe(input.composition.revision);
        expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(call.correlation)).toBe(true);
      }
      const binding = { ...input, ...revisions };
      expect(isDiscoveryRecoveryProof(recoveryProof, binding)).toBe(true);
      expect(isDiscoveryRecoveryProof({ ...recoveryProof }, binding)).toBe(false);
      for (const change of [
        { composition: { revision: 'c'.repeat(64) } },
        { englishProjectionRevision: input.projectionRevision, projectionRevision: input.englishProjectionRevision },
        { recoveredEnglishRevision: actual.recoveredRevision, recoveredRevision: actual.recoveredEnglishRevision },
        { recoveredRevision: actual.recoveredRevision.replace(':2:', ':3:') },
        { recoveredEnglishRevision: actual.recoveredEnglishRevision.replace(':2:', ':3:') },
        {
          tenants: {
            ...tenants,
            second: {
              ...tenants.second,
              englishProjectionRevision: tenants.second.projectionRevision,
              projectionRevision: tenants.second.englishProjectionRevision,
            },
          },
        },
        ...(['first', 'second'] as const).flatMap((side) =>
          ['tenantId', 'legalEntityId', 'marketId'].map((key) => ({
            tenants: { ...tenants, [side]: { ...tenants[side], [key]: randomUUID() } },
          })),
        ),
      ]) {
        expect(isDiscoveryRecoveryProof(recoveryProof, { ...binding, ...change })).toBe(false);
      }
    }),
  );
  it.effect('rejects incomplete, cross-seller or contradictory histories at each read', () =>
    Effect.gen(function* faults() {
      for (const position of [0, 1, 2]) {
        for (const fault of [
          'missing',
          'duplicate',
          'market',
          'state',
          'freshness',
          'serving',
          'verified',
          'retired',
          'replacement',
          'latest',
          'previous',
          'order',
          'lane',
          'original',
          'reuse',
          'leak',
          'global',
          'http',
        ] as const) {
          const { calls, start } = exerciseRecovery((index, status) => {
            if (index !== position) {
              return null;
            }
            const [cs, en] = status.slices;
            const [next, old] = en.lanes;
            const [latest, previous] = en.runs;
            const [foreign] = (index === 1 ? tenants.second : input).englishProjectionRevision.split(':');
            const changes = {
              duplicate: [cs, cs],
              freshness: [cs, { ...en, freshness: 'STALE' }],
              global: status.slices,
              http: status.slices,
              lane: [cs, { ...en, runs: [{ ...latest, laneId: old.laneId }, previous] }],
              latest: [cs, { ...en, runs: [{ ...latest, status: index === 1 ? 'ABANDONED' : 'ACTIVATED' }, previous] }],
              leak: [cs, { ...en, runs: [{ ...latest, private: secret }, previous] }],
              market: [cs, { ...en, marketId: index === 1 ? tenants.second.marketId : tenants.first.marketId }],
              missing: [cs],
              order: [cs, { ...en, runs: [previous, latest] }],
              original: [
                cs,
                { ...en, lanes: [next, { ...old, laneId: foreign }], runs: [latest, { ...previous, laneId: foreign }] },
              ],
              previous: [cs, { ...en, runs: [latest] }],
              replacement: [cs, { ...en, lanes: [{ ...next, state: 'VERIFIED' }, old] }],
              retired: [cs, { ...en, lanes: [next, { ...old, state: 'VERIFIED' }] }],
              reuse: [cs, { ...en, runs: [{ ...latest, runId: cs.runs[0].runId }, previous] }],
              serving: [cs, { ...en, servingLaneId: old.laneId }],
              state: [cs, { ...en, state: 'BUILDING' }],
              verified: [cs, { ...en, lastVerifiedAt: index === 1 ? undefined : latest.finishedAt }],
            };
            return Response.json(
              fault === 'global' ? { ...status, recovered: true } : { ...status, slices: changes[fault] },
              { status: fault === 'http' ? 503 : 200 },
            );
          });
          const error = yield* Effect.flip(start);
          expect(String(error)).not.toContain(secret);
          expect(calls).toHaveLength(position + 1);
        }
      }
    }),
  );
  it.effect('rejects a valid but different abandoned run for B after A recovers', () =>
    Effect.gen(function* drift() {
      const { start } = exerciseRecovery((index, status) => {
        if (index !== 2) {
          return null;
        }
        const [cs, en] = status.slices;
        const [latest, previous] = cs.runs;
        return Response.json({
          ...status,
          slices: [{ ...cs, runs: [{ ...latest, runId: randomUUID() }, previous] }, en],
        });
      });
      yield* Effect.flip(start);
    }),
  );
});
