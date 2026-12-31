import { summarizeSymmyItemOutcome, SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  SymmyExecutionJobSchema,
  SymmyOwnerCallSchema,
  SymmyFixtureExecutionPlanSchema,
  symmyPlanDependenciesValid,
} from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobIdSchema } from '../../shared/domain/symmy-job-identities.ts';
import {
  projectSymmyExecutionJob,
  symmyRequestItemKey,
  symmyJobExecutionStore,
} from '../../src/persistence/symmy-job-execution-store.ts';

const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const pinnedEffect = (suffix: string) => ({
  effectKey: `effect-${suffix}`,
  itemId: id('2'),
  ref: {
    effectId: id(suffix),
    mappingVersion: 'mapping-original',
    occurrence: {
      occurrenceId: id('3'),
      record: {
        entityKind: 'product',
        issuerId: 'internal',
        route: { integrationRouteId: id('4'), tenantId: id('5') },
        sourceNamespace: 'fixtures',
        sourceRecordId: 'original-source',
      },
    },
    operation: { entrypointKey: 'integration.symmy.fixture-effect', moduleId: 'integration.symmy', schemaVersion: '1' },
    originalTarget: {
      moduleId: 'integration.symmy',
      resourceId: 'original-target',
      resourceType: 'integration.symmy.fixture-target',
      tenantId: id('5'),
    },
    routeRevision: 'route-original',
  },
});
const first = pinnedEffect('6');
const second = pinnedEffect('7');
const outcome = { effectId: first.ref.effectId, owner: 'integration.symmy', status: 'accepted_change' };
const execution = (secondState: 'planned' | 'attempting' | 'indeterminate' | 'blocked' | 'settled') =>
  Schema.decodeUnknownSync(SymmyExecutionJobSchema)({
    effects: [
      { effect: first, outcome, state: 'settled', version: 2 },
      {
        effect: second,
        outcome:
          secondState === 'settled' || secondState === 'blocked'
            ? { owner: 'integration.symmy', status: 'denied' }
            : null,
        state: secondState,
        version: 2,
      },
    ],
    jobId: id('1'),
    legalEntityId: null,
    mappingVersion: 'mapping-original',
    originalPrincipalId: id('8'),
    plan: { items: [{ effects: [first, second], itemId: id('2'), itemKey: 'source-one' }] },
    routeId: id('4'),
    routeRevision: 'route-original',
  });

/** A store whose every routine answers these rows. */
const storeOf = (rows: readonly object[]) =>
  symmyJobExecutionStore({
    invoke: (routine) => Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rows).pipe(Effect.orDie),
  });

describe('durable job execution projection', () => {
  it.effect('persists exhausted unavailability but never settles a pending or uncertain step', () =>
    Effect.gen(function* settleExhausted() {
      const calls: string[] = [];
      const store = symmyJobExecutionStore({
        invoke: (routine) => {
          calls.push(routine.routineKey);
          return Schema.decodeUnknownEffect(routine.resultSchema)({ applied: true }).pipe(
            Effect.map((row) => [row]),
            Effect.orDie,
          );
        },
      });
      const settle = (status: string) =>
        store.settle(
          id('1'),
          first.ref.effectId,
          id('9'),
          2,
          Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({ ...outcome, status }),
        );
      for (const pending of ['waiting', 'executing', 'indeterminate']) {
        expect((yield* settle(pending).pipe(Effect.flip)).code).toBe('invalid_outcome');
      }
      expect(yield* settle('unavailable')).toBe(true);
      expect(calls).toEqual(['symmy-job.settle-effect']);
    }),
  );

  it.effect('claims, pins and answers a full call in three routine trips regardless of row order', () =>
    Effect.gen(function* bulkTrips() {
      const calls: string[] = [];
      const ids = Array.from({ length: 16 }, (_, index) => id(String(index + 10))).toReversed();
      const ownerCall = yield* Schema.decodeUnknownEffect(SymmyOwnerCallSchema)({
        effectIds: ids,
        idempotencyKey: id('9'),
      });
      const rows = ids.map((effectId, index) => ({
        active: true,
        effect_id: effectId,
        mode: 'execute',
        saved: { effect: pinnedEffect(String(25 - index)), outcome: null, state: 'attempting', version: index + 1 },
      }));
      const store = symmyJobExecutionStore({
        invoke: (routine, values) => {
          calls.push(routine.routineKey);
          if (routine.routineKey === 'symmy-job.pin-owner-call') {
            expect(values.at(-1)).toEqual(
              ids.map((effectId, index) => ({ effectId, resolved: null, version: index + 1 })),
            );
          }
          const response =
            routine.routineKey === 'symmy-job.claim-owner-call' ? rows.toReversed() : [{ applied: true }];
          return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(response).pipe(Effect.orDie);
        },
      });
      const claims = yield* store.claimCall(id('1'), ids, id('2'));
      const pins = ids.map((effectId) => ({
        effectId,
        resolved: Option.none(),
        version: Option.getOrThrow(claims.get(effectId)?.saved ?? Option.none()).version,
      }));
      const identity = { authContextRef: 'job:run', requestHash: 'a'.repeat(64) };
      yield* store.pinCall(id('1'), id('2'), { ...identity, executorPrincipalId: id('3'), ownerCall }, pins);
      yield* store.answerCall(
        id('1'),
        id('2'),
        { ...identity, idempotencyKey: id('9'), originalPrincipalId: id('3') },
        pins.map(({ effectId, version }) => ({ effectId, release: true as const, version })),
      );
      expect(calls).toEqual(['symmy-job.claim-owner-call', 'symmy-job.pin-owner-call', 'symmy-job.answer-owner-call']);
      for (const invalid of [rows.slice(1), [...rows.slice(1), ...rows.slice(1, 2)]]) {
        expect(yield* storeOf(invalid).claimCall(id('1'), ids, id('2')).pipe(Effect.flip)).toMatchObject({
          code: 'unavailable',
        });
      }
    }),
  );

  it.effect('pins an owner request with two statements and refreshes a wave with one', () =>
    Effect.gen(function* statementsPerCall() {
      const calls: { readonly routine: string; readonly values: readonly unknown[] }[] = [];
      const parent = { effect: first, outcome, ownerReceipt: null, state: 'settled', version: 2 };
      const rows = {
        applied: true,
        effects: [
          { effectId: first.ref.effectId, full: parent, outcome, state: 'settled', version: 2 },
          { effectId: second.ref.effectId, outcome: null, state: 'planned', version: 0 },
        ],
        state: 'FOUND',
      };
      const store = symmyJobExecutionStore({
        invoke: (routine, values) => {
          calls.push({ routine: routine.routineKey, values });
          return Schema.decodeUnknownEffect(routine.resultSchema)(rows).pipe(
            Effect.map((row) => [row]),
            Effect.orDie,
          );
        },
      });
      yield* store.recordOwnerRequest(id('1'), first.ref.effectId, id('9'), 1, {
        authContextRef: 'fixture-authorization',
        executorPrincipalId: id('8'),
        requestHash: 'a'.repeat(64),
      });
      expect(calls.map(({ routine }) => routine)).toEqual([
        'symmy-job.record-owner-executor',
        'symmy-job.record-owner-request',
      ]);
      calls.length = 0;
      const known = new Map([
        [first.ref.effectId, 0],
        [second.ref.effectId, 0],
      ]);
      const updates = Option.getOrThrow(yield* store.readEffectStates(id('1'), known));
      expect(calls).toEqual([
        { routine: 'symmy-job.read-effect-states', values: [id('1'), Object.fromEntries(known)] },
      ]);
      // Only the effect that moved past the version the worker knew comes back in full.
      expect(updates.map(({ full }) => full?.effect.ref.effectId)).toEqual([first.ref.effectId, undefined]);
      expect(updates[0]?.full?.state).toBe('settled');
    }),
  );

  it.effect('reads a refused part as its rows not accepted, and fails on a part that is not there', () =>
    Effect.gen(function* refusedPart() {
      const refused = { job: null, refusal: { reason: 'route_not_enrolled', status: 'denied' }, refused_items: 2 };
      const part = SymmyJobIdSchema.make(id('1'));
      const projection = yield* storeOf([refused]).readOutcomes(part);
      expect(projection).toMatchObject({ jobId: id('1'), phase: 'completed_none' });
      expect(projection.items.map(({ effects }) => effects)).toEqual(
        [0, 1].map(() => [{ owner: 'integration.symmy', reason: 'route_not_enrolled', status: 'denied' }]),
      );
      // Neither a refusal nor a plan: such a job is blocked and never part of a settled request.
      const planless = { job: null, refusal: null, refused_items: null };
      for (const rows of [[], [planless]]) {
        expect((yield* storeOf(rows).readOutcomes(part).pipe(Effect.flip)).code).toBe('unavailable');
      }
      expect((yield* storeOf([]).readRequest(id('1')).pipe(Effect.flip)).code).toBe('unavailable');
    }),
  );

  it.effect('retains a settled sibling while reporting original uncertain work without private references', () =>
    Effect.gen(function* verifyUncertainty() {
      const result = yield* projectSymmyExecutionJob(execution('indeterminate'));
      expect(result).toEqual({
        items: [
          {
            effects: [outcome, { effectId: second.ref.effectId, owner: 'integration.symmy', status: 'indeterminate' }],
            itemId: id('2'),
          },
        ],
        jobId: id('1'),
        phase: 'indeterminate',
      });
      expect(JSON.stringify(result)).not.toContain('original-source');
      expect(JSON.stringify(result)).not.toContain('original-target');
    }),
  );

  it.effect('reports a completed partial job only after every effect is settled', () =>
    Effect.gen(function* verifyCompletion() {
      const waiting = yield* projectSymmyExecutionJob(execution('planned'));
      const executing = yield* projectSymmyExecutionJob(execution('attempting'));
      expect(waiting.phase).toBe('running');
      expect(waiting.items[0]?.effects[1]?.status).toBe('waiting');
      expect(executing.items[0]?.effects[1]?.status).toBe('executing');
      expect((yield* projectSymmyExecutionJob(execution('blocked'))).phase).toBe('blocked');
      expect((yield* projectSymmyExecutionJob(execution('settled'))).phase).toBe('completed_partial');
    }),
  );

  it.effect('refuses to project success when a durable effect row is missing', () =>
    Effect.gen(function* verifyMissingEffect() {
      const job = execution('settled');
      const failure = yield* projectSymmyExecutionJob({ ...job, effects: job.effects.slice(0, 1) }).pipe(Effect.flip);
      expect(failure.code).toBe('unavailable');
    }),
  );

  it('rejects caller payloads and duplicate fixture item keys from operator plans', () => {
    const parse = Schema.decodeUnknownResult(SymmyFixtureExecutionPlanSchema, { onExcessProperty: 'error' });
    const item = {
      effects: [{ effectKey: 'one', operation: first.ref.operation, originalTarget: first.ref.originalTarget }],
      itemKey: 'one',
      source: { entityKind: 'product', issuerId: 'internal', sourceNamespace: 'fixtures', sourceRecordId: 'record' },
    };
    expect(Result.isSuccess(parse({ items: [item] }))).toBe(true);
    expect(Result.isFailure(parse({ items: [item, item] }))).toBe(true);
    expect(Result.isFailure(parse({ items: [{ ...item, payload: { secret: 'not permitted' } }] }))).toBe(true);
  });
});

const Verdict = Schema.Literals(['accepted', 'conflict', 'denied']);
/** One plan item per key, each with one effect that settled with its verdict, as the plan builders emit them. */
const settledPlan = (entries: readonly (readonly [itemKey: string, verdict: typeof Verdict.Type])[]) => {
  const planned = entries.map(([itemKey, verdict], position) => {
    const itemId = id(String(100 + position));
    return { effect: { ...pinnedEffect(String(200 + position)), itemId }, itemId, itemKey, verdict };
  });
  const job = Schema.decodeUnknownSync(SymmyExecutionJobSchema)({
    effects: planned.map(({ effect, verdict }) => ({
      effect,
      outcome:
        verdict === 'accepted'
          ? { effectId: effect.ref.effectId, owner: 'integration.symmy', status: 'accepted_change' }
          : { owner: 'integration.symmy', status: verdict },
      state: 'settled',
      version: 2,
    })),
    jobId: id('1'),
    legalEntityId: null,
    mappingVersion: 'mapping-original',
    originalPrincipalId: id('8'),
    plan: { items: planned.map(({ effect, itemId, itemKey }) => ({ effects: [effect], itemId, itemKey })) },
    routeId: id('4'),
    routeRevision: 'route-original',
  });
  return { ids: planned.map(({ itemId }) => itemId), job };
};
const statusesOf = (projection: { readonly items: readonly { readonly effects: readonly { status: string }[] }[] }) =>
  projection.items.map(({ effects }) => effects.map(({ status }) => status));

describe('request item order of the job projection', () => {
  it('names the request item of every plan item the builders emit', () => {
    expect(
      [
        'customer-3',
        'contact-3-0',
        'address-3-12',
        'price-list-4',
        'price-list-4-price-7',
        'product-5',
        'product-5-variant-1',
        'product-5-variant-0-price-2',
        'price-6',
        'stock-8',
        'price-enrollment',
      ].map(symmyRequestItemKey),
    ).toEqual([
      'customer-3',
      'customer-3',
      'customer-3',
      'price-list-4',
      'price-list-4',
      'product-5',
      'product-5',
      'product-5',
      'price-6',
      'stock-8',
      'price-enrollment',
    ]);
  });

  it.effect('folds the contacts and addresses of a customer into it, so customers[1] is items[1]', () =>
    Effect.gen(function* verifyCustomers() {
      const { ids, job } = settledPlan([
        ['customer-0', 'accepted'],
        ['contact-0-0', 'accepted'],
        ['address-0-0', 'denied'],
        ['customer-1', 'accepted'],
        ['customer-2', 'denied'],
        ['contact-2-0', 'denied'],
      ]);
      const result = yield* projectSymmyExecutionJob(job);
      expect(result.items.map(({ itemId }) => itemId)).toEqual([ids[0], ids[3], ids[4]]);
      expect(statusesOf(result)).toEqual([
        ['accepted_change', 'accepted_change', 'denied'],
        ['accepted_change'],
        ['denied', 'denied'],
      ]);
      expect(result.items.map(summarizeSymmyItemOutcome)).toEqual(['partial', 'accepted', 'not_accepted']);
      expect(result.phase).toBe('completed_partial');
    }),
  );

  it.effect('folds the prices of a list into it, including the list that conflicts', () =>
    Effect.gen(function* verifyPriceLists() {
      const { ids, job } = settledPlan([
        ['price-list-0', 'accepted'],
        ['price-list-0-price-0', 'accepted'],
        ['price-list-0-price-1', 'accepted'],
        ['price-list-1', 'conflict'],
        ['price-list-1-price-0', 'denied'],
        ['price-list-2', 'accepted'],
      ]);
      const result = yield* projectSymmyExecutionJob(job);
      expect(result.items.map(({ itemId }) => itemId)).toEqual([ids[0], ids[3], ids[5]]);
      expect(statusesOf(result)).toEqual([
        ['accepted_change', 'accepted_change', 'accepted_change'],
        ['conflict', 'denied'],
        ['accepted_change'],
      ]);
      expect(result.items.map(summarizeSymmyItemOutcome)).toEqual(['accepted', 'not_accepted', 'accepted']);
    }),
  );

  it.effect('folds variants and prices into their product and leaves one to one routes untouched', () =>
    Effect.gen(function* verifyProducts() {
      const { ids, job } = settledPlan([
        ['product-0', 'accepted'],
        ['product-0-variant-1', 'accepted'],
        ['product-0-variant-0-price-0', 'denied'],
        ['product-0-variant-1-price-0', 'accepted'],
        ['product-1', 'accepted'],
        ['price-0', 'accepted'],
        ['price-1', 'denied'],
      ]);
      const result = yield* projectSymmyExecutionJob(job);
      expect(result.items.map(({ itemId }) => itemId)).toEqual([ids[0], ids[4], ids[5], ids[6]]);
      expect(statusesOf(result)).toEqual([
        ['accepted_change', 'accepted_change', 'denied', 'accepted_change'],
        ['accepted_change'],
        ['accepted_change'],
        ['denied'],
      ]);
      expect(result.items.map(summarizeSymmyItemOutcome)).toEqual(['partial', 'accepted', 'accepted', 'not_accepted']);
    }),
  );
});

describe('bounded source effect dependency graph', () => {
  it('accepts named cross-item dependencies independently of array order', () => {
    expect(
      symmyPlanDependenciesValid([
        {
          effects: [{ dependsOn: [{ effectKey: 'create', itemKey: 'parent' }], effectKey: 'create' }],
          itemKey: 'child',
        },
        { effects: [{ effectKey: 'create' }], itemKey: 'parent' },
      ]),
    ).toBe(true);
  });
  it('walks the dependencies of every effect once, even when each effect precedes its parent', () => {
    let walks = 0;
    const effects = Array.from({ length: 512 }, (_, index) => ({
      dependsOn: Array.from({ length: index === 511 ? 0 : 1 }, () => ({
        get effectKey() {
          walks += 1;
          return `step-${index + 1}`;
        },
        itemKey: 'item',
      })),
      effectKey: `step-${index}`,
    }));
    expect(symmyPlanDependenciesValid([{ effects, itemKey: 'item' }])).toBe(true);
    // Before, repeated passes over the effects still waiting walked 131,327 edges.
    expect(walks).toBe(511);
  });
  it('rejects cross-item cycles, missing parents and duplicate edges', () => {
    expect(
      symmyPlanDependenciesValid([
        { effects: [{ dependsOn: [{ effectKey: 'write', itemKey: 'b' }], effectKey: 'write' }], itemKey: 'a' },
        { effects: [{ dependsOn: [{ effectKey: 'write', itemKey: 'a' }], effectKey: 'write' }], itemKey: 'b' },
      ]),
    ).toBe(false);
    expect(
      symmyPlanDependenciesValid([
        { effects: [{ dependsOn: [{ effectKey: 'write', itemKey: 'missing' }], effectKey: 'write' }], itemKey: 'a' },
      ]),
    ).toBe(false);
    expect(
      symmyPlanDependenciesValid([
        {
          effects: [
            { effectKey: 'parent' },
            { dependsOn: ['parent', { effectKey: 'parent', itemKey: 'a' }], effectKey: 'child' },
          ],
          itemKey: 'a',
        },
      ]),
    ).toBe(false);
  });
});
