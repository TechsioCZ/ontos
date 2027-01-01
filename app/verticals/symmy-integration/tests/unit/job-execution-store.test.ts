import { ScopedRoutineInvocationError } from '@app/core-runtime';
import {
  summarizeSymmyItemOutcome,
  SymmyEffectOutcomeSchema,
  SymmyOwnerEffectRefSchema,
  SymmyPartRefusalSchema,
} from '@app/shared-contracts/symmy';
import { Effect, Option, Result, Schema } from 'effect';
import { assert, describe, expect, it, rs } from 'effect-rstest';

import {
  SymmyExecutionJobSchema,
  SymmyJobStatusFactsSchema,
  SymmyOwnerCallSchema,
  SymmyFixtureExecutionPlanSchema,
  symmyPlanDependenciesValid,
} from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobIdSchema } from '../../shared/domain/symmy-job-identities.ts';
import {
  SymmyJobExecutionStoreError,
  projectSymmyExecutionJob,
  projectSymmyJobStatus,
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

/** A store over an invoker that refuses a row its routine does not declare, as the Core invoker does. */
const answering = (row: Readonly<Record<string, Schema.Json>>) =>
  symmyJobExecutionStore({
    invoke: (routine) =>
      Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([row]).pipe(
        Effect.mapError(
          () =>
            new ScopedRoutineInvocationError({
              code: 'scoped_routine_result_invalid',
              constraint: Option.none(),
              ownerModuleKey: routine.ownerModuleKey,
              postgresCode: Option.none(),
              reason: 'fixture',
              routineKey: routine.routineKey,
            }),
        ),
      ),
  });

const readingJob = (job: Schema.Json) => answering({ job, refusal: null, refused_items: null, state: 'FOUND' });
type PinnedFixture = ReturnType<typeof pinnedEffect>;
/** The effect naming where it stands, so that a check of it can be told from a check of its copy. */
const inPlace = (effect: PinnedFixture, place: 'plan' | 'stored') => ({
  ...effect,
  ref: { ...effect.ref, mappingVersion: `${place} ${effect.effectKey}` },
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

  it.effect('answers the very values its routine decoded, without decoding them again', () =>
    Effect.gen(function* decodesOnce() {
      const { effectId } = first.ref;
      const saved = { effect: first, outcome: null, state: 'attempting', version: 1 };
      const row = {
        effect: first,
        effect_state: saved,
        effects: [{ effectId, full: saved, outcome: null, state: 'attempting', version: 1 }],
        mode: 'execute',
        state: 'FOUND',
        version: 1,
      };
      let decoded: readonly unknown[] = [];
      const store = symmyJobExecutionStore({
        invoke: (routine) =>
          Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([row]).pipe(
            Effect.tap(([answer]) =>
              Effect.sync(() => {
                decoded = [answer, ...Object.values(answer ?? {})];
              }),
            ),
            Effect.orDie,
          ),
      });
      // Identity, not equality: a second decoding of the same row builds other objects.
      const effect = yield* store.readEffect(id('1'), effectId);
      expect(decoded.some((each) => each === Option.getOrThrow(effect))).toBe(true);
      const states = yield* store.readEffectStates(id('1'), new Map());
      expect(decoded.some((each) => each === Option.getOrThrow(states))).toBe(true);
      const claimed = yield* store.claim(id('1'), effectId, id('9'));
      expect(decoded.some((each) => each === claimed)).toBe(true);
    }),
  );

  it.effect('reads nothing for a missing job or effect and refuses an unavailable or malformed one', () =>
    Effect.gen(function* missingAndMalformed() {
      const empty = { effect_state: null, effects: null, facts: null, job: null };
      const missing = answering({ ...empty, state: 'MISSING' });
      expect(yield* missing.load(id('1'))).toEqual(Option.none());
      expect(yield* missing.readEffect(id('1'), id('6'))).toEqual(Option.none());
      expect(yield* missing.readEffectStates(id('1'), new Map())).toEqual(Option.none());
      expect(yield* missing.readStaffFacts(id('1'))).toEqual(Option.none());
      const effect = { ...first, ref: { ...first.ref, effectId: 'not-an-id' } };
      const malformed = { effect, outcome: null, state: 'planned', version: 0 };
      const update = { effectId: id('6'), full: malformed, outcome: null, state: 'planned', version: 0 };
      for (const row of [
        { ...empty, state: 'UNAVAILABLE' },
        { effect_state: malformed, effects: [update], facts: {}, job: { effects: [malformed] }, state: 'FOUND' },
      ]) {
        const store = answering(row);
        expect((yield* store.load(id('1')).pipe(Effect.flip)).code).toBe('unavailable');
        expect((yield* store.readEffect(id('1'), id('6')).pipe(Effect.flip)).code).toBe('unavailable');
        expect((yield* store.readEffectStates(id('1'), new Map()).pipe(Effect.flip)).code).toBe('unavailable');
        expect((yield* store.readStaffFacts(id('1')).pipe(Effect.flip)).code).toBe('unavailable');
      }
      const claim = answering({ effect, mode: 'execute', version: 1 }).claim(id('1'), id('6'), id('9'));
      expect((yield* claim.pipe(Effect.flip)).code).toBe('unavailable');
    }),
  );

  it.effect('refuses an accepted effect of another tenant, owner or unnamed mapping on every read of the store', () =>
    Effect.gen(function* foreignEffects() {
      const { originalTarget } = first.ref;
      const plan = (effect: PinnedFixture) => ({
        items: [{ effects: [effect], itemId: id('2'), itemKey: 'product-0' }],
      });
      const jobOf = (planned: PinnedFixture, stored: PinnedFixture) => ({
        effects: [{ effect: stored, outcome, state: 'settled', version: 2 }],
        jobId: id('1'),
        legalEntityId: null,
        mappingVersion: 'mapping-original',
        originalPrincipalId: id('8'),
        plan: plan(planned),
        routeId: id('4'),
        routeRevision: 'route-original',
      });
      const part = SymmyJobIdSchema.make(id('1'));
      expect((yield* readingJob(jobOf(first, first)).readOutcomes(part)).phase).toBe('completed_all');
      for (const fault of [
        { originalTarget: { ...originalTarget, tenantId: id('99') } },
        { originalTarget: { ...originalTarget, moduleId: 'commerce.catalog' } },
        { mappingVersion: '' },
      ]) {
        const faulty = { ...first, ref: { ...first.ref, ...fault } };
        for (const job of [jobOf(faulty, first), jobOf(first, faulty)]) {
          expect((yield* readingJob(job).load(id('1')).pipe(Effect.flip)).code).toBe('unavailable');
          expect((yield* readingJob(job).readOutcomes(part).pipe(Effect.flip)).code).toBe('unavailable');
        }
        const saved = { effect: faulty, outcome, state: 'settled', version: 2 };
        const update = { effectId: first.ref.effectId, full: saved, outcome, state: 'settled', version: 2 };
        const store = answering({
          effect: faulty,
          effect_state: saved,
          effects: [update],
          mode: 'recover',
          state: 'FOUND',
          version: 2,
        });
        expect((yield* store.readEffect(id('1'), id('6')).pipe(Effect.flip)).code).toBe('unavailable');
        expect((yield* store.readEffectStates(id('1'), new Map()).pipe(Effect.flip)).code).toBe('unavailable');
        expect((yield* store.claim(id('1'), id('6'), id('9')).pipe(Effect.flip)).code).toBe('unavailable');
      }
    }),
  );

  it.effect('checks the scope of every admitted and stored effect of a part once when its outcomes are read', () =>
    Effect.gen(function* checksOnce() {
      const job = {
        effects: [first, second].map((effect) => ({
          effect: inPlace(effect, 'stored'),
          outcome: { ...outcome, effectId: effect.ref.effectId },
          state: 'settled',
          version: 2,
        })),
        jobId: id('1'),
        legalEntityId: null,
        mappingVersion: 'mapping-original',
        originalPrincipalId: id('8'),
        plan: {
          items: [
            { effects: [first, second].map((effect) => inPlace(effect, 'plan')), itemId: id('2'), itemKey: 'p-0' },
          ],
        },
        routeId: id('4'),
        routeRevision: 'route-original',
      };
      const [filter] = SymmyOwnerEffectRefSchema.ast.checks ?? [];
      assert(filter !== undefined && 'run' in filter);
      const check = filter.run;
      const checked: string[] = [];
      const isRef = Schema.is(Schema.Struct({ mappingVersion: Schema.String }));
      const spy = rs.spyOn(filter, 'run').mockImplementation((ref: Schema.Json, ast, options) => {
        if (isRef(ref)) {
          checked.push(ref.mappingVersion);
        }
        return check(ref, ast, options);
      });
      const read = yield* Effect.suspend(() => readingJob(job).readOutcomes(SymmyJobIdSchema.make(id('1')))).pipe(
        Effect.ensuring(Effect.sync(() => spy.mockRestore())),
      );
      expect(checked.toSorted()).toEqual(
        ['plan', 'stored'].flatMap((place) => [first, second].map(({ effectKey }) => `${place} ${effectKey}`)),
      );
      expect(read.phase).toBe('completed_all');
      expect(Option.getOrThrow(read.origin)).toMatchObject({ originalPrincipalId: id('8'), routeId: id('4') });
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

  it.effect('checks the refusal of a part once when its outcomes are read', () =>
    Effect.gen(function* checksRefusalOnce() {
      const [filter] = SymmyPartRefusalSchema.ast.checks ?? [];
      assert(filter !== undefined && 'run' in filter);
      const spy = rs.spyOn(filter, 'run');
      const refused = { job: null, refusal: { reason: 'route_not_enrolled', status: 'denied' }, refused_items: 2 };
      const part = SymmyJobIdSchema.make(id('1'));
      const read = yield* Effect.suspend(() => storeOf([refused]).readOutcomes(part)).pipe(
        // Counted before the spy is restored, which forgets its calls.
        Effect.map(({ items }) => ({ checks: spy.mock.calls.length, items: items.length })),
        Effect.ensuring(Effect.sync(() => spy.mockRestore())),
      );
      expect(read).toEqual({ checks: 1, items: 2 });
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

const owner = 'commerce.catalog';
const accept = (effect: string) => ({ effectId: id(effect), owner, status: 'accepted_change' });
const replay = (effect: string) => ({ ...accept(effect), originalStatus: 'accepted_change', status: 'duplicate' });
const stored = (effect: string, state: string, result: ReturnType<typeof accept> | null = null) => ({
  effectId: id(effect),
  outcome: result,
  state,
  version: 1,
});
const settled = (effect: string) => stored(effect, 'settled', accept(effect));

const product = (index: number, effects: readonly string[], unsupportedBranches: readonly object[] = []) => {
  const itemId = id(String(100 + index));
  return {
    effects: effects.map((effect) => {
      const { ref } = pinnedEffect(effect);
      const operation = { ...ref.operation, moduleId: owner };
      const originalTarget = { ...ref.originalTarget, moduleId: owner };
      return { effectKey: `effect-${effect}`, itemId, ref: { ...ref, operation, originalTarget } };
    }),
    itemId,
    itemKey: `product-${index}`,
    unsupportedBranches,
  };
};
const factsOf = (effects: readonly object[], items: readonly object[]) => ({
  effects,
  jobId: id('1'),
  legalEntityId: null,
  mappingVersion: 'mapping-original',
  originalPrincipalId: id('8'),
  plan: { items },
  routeId: id('4'),
  routeRevision: 'route-original',
});

describe('the status of a job from its facts alone', () => {
  const decodeFacts = Schema.decodeUnknownResult(SymmyJobStatusFactsSchema);
  const items = [product(0, ['20', '21']), product(1, ['22', '23']), product(2, ['24', '25'])];
  const statusOf = (effects: readonly object[], planned: readonly object[] = items) =>
    Effect.fromResult(decodeFacts(factsOf(effects, planned))).pipe(Effect.flatMap(projectSymmyJobStatus));

  it.effect(
    'never counts a queued or half finished product as finished, in whatever order its effects are stored',
    () =>
      Effect.gen(function* partialProgress() {
        const open = yield* statusOf([
          stored('25', 'planned'),
          stored('23', 'attempting'),
          stored('21', 'settled', replay('21')),
          stored('24', 'planned'),
          stored('22', 'settled', accept('22')),
          stored('20', 'settled', accept('20')),
        ]);
        expect(open.phase).toBe('running');
        expect(statusesOf(open)).toEqual([
          ['accepted_change', 'duplicate'],
          ['accepted_change', 'executing'],
          ['waiting', 'waiting'],
        ]);
        expect(open.items.map(summarizeSymmyItemOutcome)).toEqual(['accepted', 'partial', 'not_accepted']);
        const queued = yield* statusOf(['20', '21', '22', '23', '24', '25'].map((effect) => stored(effect, 'planned')));
        expect(queued.phase).toBe('admitted');
        expect(queued.items.map(summarizeSymmyItemOutcome)).toEqual(['not_accepted', 'not_accepted', 'not_accepted']);
      }),
  );

  it.effect('answers a replayed job as complete, and one with an unsupported branch as partial', () =>
    Effect.gen(function* replayed() {
      const replays = ['20', '21'].map((effect) => stored(effect, 'settled', replay(effect)));
      expect((yield* statusOf(replays, items.slice(0, 1))).phase).toBe('completed_all');
      const branch = { branchId: id('90'), branchKey: 'media', kind: 'MediaHint' };
      const partial = yield* statusOf(replays, [product(0, ['20', '21'], [branch])]);
      expect(partial.phase).toBe('completed_partial');
      expect(statusesOf(partial)).toEqual([['duplicate', 'duplicate', 'unsupported']]);
    }),
  );

  it.effect('refuses facts whose stored effects are not exactly the admitted ones', () =>
    Effect.gen(function* mismatched() {
      const planned = items.slice(0, 1);
      for (const effects of [
        [settled('20')],
        [settled('20'), settled('20')],
        [settled('20'), settled('29')],
        [settled('20'), settled('21'), settled('29')],
        [settled('20'), stored('21', 'settled')],
        [settled('20'), stored('21', 'planned', accept('21'))],
      ]) {
        expect(yield* statusOf(effects, planned).pipe(Effect.flip)).toBeInstanceOf(SymmyJobExecutionStoreError);
      }
      for (const invalid of [
        [product(0, ['20', '20'])],
        [product(0, ['20']), product(0, ['21'])],
        [product(0, [])],
        [],
      ]) {
        expect(Result.isFailure(decodeFacts(factsOf([], invalid)))).toBe(true);
      }
    }),
  );
});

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
