import { Layer, Duration, Effect, Fiber, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import {
  ConfigurationViewSchema,
  ProjectionStatusSchema,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  discoveryDefaultsV1,
} from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import { ownerRefused } from '../search-local/outcomes.mts';
import { prepareBusinessProjection } from './business-projection.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

const id = (n: number) => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const tuple = { languageTag: 'cs', marketId: id(2), storefrontAppId: 'ontos-demo-search' };
const status = (n: number, mode: string) =>
  Schema.decodeUnknownSync(ProjectionStatusSchema)({
    groupUnits: [],
    reconciliationIntervalMs: 300_000,
    slices: [
      {
        ...tuple,
        freshness: mode === 'stale' ? 'STALE' : 'READY',
        lanes: [{ laneId: id(5), profileFingerprint: 'profile', state: mode === 'retired' ? 'RETIRED' : 'SERVING' }],
        marketId: mode === 'foreign' ? id(3) : tuple.marketId,
        runs: [
          {
            laneId: id(mode === 'wrongLane' ? 7 : 5),
            runId: id(n),
            startedAt: '2026-12-18T10:00:00.000Z',
            status: 'ACTIVATED',
          },
          ...(mode === 'running'
            ? [{ laneId: id(5), runId: id(20), startedAt: '2026-12-18T10:00:00.000Z', status: 'RUNNING' }]
            : []),
        ],
        servingLaneId: id(5),
        sliceId: id(mode === 'replacement' ? 8 : 4),
        state: mode === 'planned' ? 'PLANNED' : 'ACTIVE',
      },
    ],
  });
const exercise = (mode: string) =>
  Effect.gen(function* scenario() {
    const calls: string[] = [];
    let reads = 0;
    let active = !['initial', 'inactive', 'blocked', 'refused', 'moved', 'unconfirmed'].includes(mode);
    let draftVersion = active || mode === 'inactive' ? 1 : 0;
    const target = { kind: 'STOREFRONT', storefrontAppId: tuple.storefrontAppId };
    const outcome = yield* prepareBusinessProjection({
      operator: {
        request: (kind, step) =>
          Effect.suspend(() => {
            calls.push(kind);
            return mode === kind
              ? Effect.fail(ownerRefused('storefront', step, 'commerce-search', 'refused'))
              : Effect.succeed(id(kind === 'ENROLL' ? 12 : 13));
          }),
        status: Effect.sync(() => {
          calls.push('status');
          reads += 1;
          if (reads === 1) {
            return status(14, mode === 'planned' ? mode : 'ready');
          }
          if (reads === 2 || mode === 'old' || (mode === 'retry' && reads === 3)) {
            return status(15, 'ready');
          }
          return status(16, mode);
        }),
      },
      owner: {
        activate: (candidate, step) =>
          Effect.suspend(() => {
            calls.push('activate');
            expect(candidate).toEqual({
              expectedGeneration: 0,
              operation: { kind: 'ACTIVATE', revisionId: id(11), validationId: id(17) },
              storefrontAppId: tuple.storefrontAppId,
            });
            active = mode !== 'unconfirmed';
            return mode === 'refused'
              ? Effect.fail(ownerRefused('storefront', step, 'commerce-search', 'refused'))
              : Effect.succeed({ activationId: id(10), generation: 1, revisionId: id(11) });
          }),
        current: Effect.gen(function* currentConfiguration() {
          calls.push('current');
          return yield* Schema.decodeUnknownEffect(ConfigurationViewSchema)({
            businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
            draftVersion,
            options: discoveryDefaultsV1.options,
            provenance: {},
            scope: {
              languageTag: 'cs',
              storefrontAppId: tuple.storefrontAppId,
              tenantId: mode === 'wrongTenant' ? id(2) : tenantId,
            },
            ...(active ? { activationId: id(10), generation: 1, revisionId: id(11) } : { generation: 0 }),
          }).pipe(Effect.orDie);
        }),
        save: (candidate) =>
          Effect.sync(() => {
            calls.push('save');
            expect(candidate).toEqual({ expectedDraftVersion: 0, options: [], target });
            draftVersion = 1;
            return { draftVersion, revisionId: id(11) };
          }),
        validate: (candidate) =>
          Effect.sync(() => {
            calls.push('validate');
            expect(candidate).toEqual({ expectedGeneration: 0, revisionId: id(11), target });
            if (mode === 'moved') {
              draftVersion += 1;
            }
            return {
              observedGeneration: 0,
              outcome: mode === 'blocked' ? ('BLOCKED' as const) : ('READY' as const),
              problems: mode === 'blocked' ? ['INVALID'] : [],
              revisionId: id(11),
              validationId: id(17),
            };
          }),
      },
      tenantId,
      timeout: Duration.seconds(mode === 'retry' ? 5 : 1),
      tuple,
    }).pipe(
      Effect.provideServiceEffect(ProofRecorder, proofRecorder),
      Effect.provideContext(yield* Layer.build(Layer.merge(SecureRandom.layerWebCrypto, FetchHttpClient.layer))),
    );
    return { calls, outcome };
  });
it.effect(
  'requires ACTIVE before configuration, samples again before REBUILD, and polls without reissuing either request',
  () =>
    Effect.gen(function* ordering() {
      const fiber = yield* exercise('retry').pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(3));
      expect(yield* Fiber.join(fiber)).toEqual({
        calls: ['ENROLL', 'status', 'current', 'status', 'REBUILD', 'status', 'status'],
        outcome: true,
      });
    }),
);
it.effect('stops at refused authority, missing ACTIVE or an inactive or foreign configuration', () =>
  Effect.gen(function* prerequisites() {
    expect((yield* exercise('ENROLL')).calls).toEqual(['ENROLL']);
    expect((yield* exercise('planned')).calls).toEqual(['ENROLL', 'status']);
    for (const mode of ['inactive', 'wrongTenant']) {
      expect(yield* exercise(mode)).toEqual({ calls: ['ENROLL', 'status', 'current'], outcome: false });
    }
    expect(yield* exercise('REBUILD')).toEqual({
      calls: ['ENROLL', 'status', 'current', 'status', 'REBUILD'],
      outcome: false,
    });
  }),
);
it.effect('rejects old, unrelated, stale, open and non-serving runs despite both request receipts', () =>
  Effect.gen(function* refusals() {
    for (const mode of ['old', 'foreign', 'replacement', 'stale', 'running', 'retired', 'wrongLane']) {
      expect((yield* exercise(mode)).outcome).toBe(false);
    }
  }),
);

it.effect('activates only a pristine head after enrollment and verifies it before rebuild; replay only reads', () =>
  Effect.gen(function* provision() {
    const start = ['ENROLL', 'status', 'current'];
    const finish = ['status', 'REBUILD', 'status'];
    expect(yield* exercise('initial')).toEqual({
      calls: [...start, 'save', 'validate', 'current', 'activate', 'current', ...finish],
      outcome: true,
    });
    expect(yield* exercise('replay')).toEqual({ calls: [...start, ...finish], outcome: true });
    expect(yield* exercise('inactive')).toEqual({ calls: start, outcome: false });
    for (const mode of ['blocked', 'moved', 'refused', 'unconfirmed']) {
      const result = yield* exercise(mode);
      expect(result.outcome).toBe(false);
      expect(result.calls).not.toContain('REBUILD');
      expect(result.calls.includes('activate')).toBe(['refused', 'unconfirmed'].includes(mode));
    }
  }),
);
