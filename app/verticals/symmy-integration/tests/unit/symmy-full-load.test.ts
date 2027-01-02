import { OutboxWake, OutboxWorkerTenantScope } from '@app/core-runtime/outbox/worker';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { NodeCrypto } from '@effect/platform-node';
import { Cause, Effect, Exit, Layer, Option, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobNotificationStore } from '../../src/services/symmy-job-notification-store.ts';
import { SymmyJobNotification } from '../../src/services/symmy-job-notification.service.ts';
import {
  makeSymmyJobWorker,
  SymmyEffectAdapters,
  SymmyJobExecutionPersistence,
  SymmyWorkerIdentity,
} from '../../src/services/symmy-job-worker.service.ts';
import {
  changeEffect,
  countScopeChecks,
  effectPlaces as places,
  effectsIn,
  fullLoadJobs,
  loadingStore,
  markPlaces,
} from '../support/symmy-full-load.fixture.ts';
import type { EffectPlace, EncodedEffect, EncodedJob } from '../support/symmy-full-load.fixture.ts';

const foreignTenant = '70000000-0000-4000-8000-000000000099';
const decodeOperation = Schema.decodeSync(SymmyPinnedEffectSchema.fields.ref.fields.operation);
const sameEffect = Schema.toEquivalence(SymmyPinnedEffectSchema);
const load = (job: EncodedJob) => loadingStore(job).load('job');
const unused = () => Effect.die('Not reached by a load');

const targetOf = ({ ref }: EncodedEffect, tenantId: string, moduleId = ref.operation.moduleId) => ({
  moduleId,
  resourceId: 'another-record',
  resourceType: `${moduleId}.record`,
  tenantId,
});
const withRef = (effect: EncodedEffect, ref: Partial<EncodedEffect['ref']>): EncodedEffect => ({
  ...effect,
  ref: { ...effect.ref, ...ref },
});
const ownTenant = ({ ref }: EncodedEffect) => ref.occurrence.record.route.tenantId;
const ofTenant = (effect: EncodedEffect, tenantId: string) => {
  const { occurrence, originalTarget } = effect.ref;
  const route = { ...occurrence.record.route, tenantId };
  return withRef(effect, {
    occurrence: { ...occurrence, record: { ...occurrence.record, route } },
    ...(originalTarget !== undefined && { originalTarget: { ...originalTarget, tenantId } }),
  });
};
const elsewhere = (effect: EncodedEffect) => withRef(effect, { originalTarget: targetOf(effect, ownTenant(effect)) });
/** Faults one effect shows by itself, so that reading it is enough to refuse it. */
const faults = [
  ['a target of another tenant', (effect) => withRef(effect, { originalTarget: targetOf(effect, foreignTenant) })],
  [
    'a target of another owner',
    (effect) => withRef(effect, { originalTarget: targetOf(effect, ownTenant(effect), 'integration.symmy') }),
  ],
  ['no mapping version', (effect) => withRef(effect, { mappingVersion: '' })],
  ['a malformed id', (effect) => withRef(effect, { effectId: 'no-id' })],
] as const satisfies readonly (readonly [string, (effect: EncodedEffect) => EncodedEffect])[];

/** Runs the real worker on a loaded job up to the first thing it does beyond checking it: asking for its identity. */
const deliver = Effect.fnUntraced(function* deliver(job: EncodedJob) {
  let asked = 0;
  const adapters = [
    ...new Map(job.effects.map(({ effect: { ref } }) => [ref.operation.entrypointKey, ref.operation])).values(),
  ].map((operation) => ({ execute: unused, operation: decodeOperation(operation), recover: unused }));
  const store = loadingStore(job);
  const worker = yield* makeSymmyJobWorker;
  const platform = yield* Layer.build(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer));
  const exit = yield* worker
    .execute(
      { jobId: '10000000-0000-4000-8000-000000000004' },
      attestOutboxWorkerHandlerContext({
        actorPrincipalId: '10000000-0000-4000-8000-000000000002',
        attemptNumber: 1,
        claimId: '10000000-0000-4000-8000-000000000014',
        compositionRevision: 'a'.repeat(64),
        consumerModuleKey: 'integration.symmy',
        deliveryId: '10000000-0000-4000-8000-000000000010',
        domainEventId: '10000000-0000-4000-8000-000000000011',
        legalEntityScope: 'forbidden',
        messageId: '10000000-0000-4000-8000-000000000012',
        originatorInvocationId: '10000000-0000-4000-8000-000000000013',
        producerModuleKey: 'integration.symmy',
        tenantId: '10000000-0000-4000-8000-000000000001',
        tenantSequenceNo: 1n,
        topic: 'integration.symmy.job-admitted.v1',
        workerKey: 'integration.symmy.execute-symmy-job',
      }),
    )
    .pipe(
      Effect.provideService(SymmyEffectAdapters, { adapters }),
      Effect.provideService(SymmyWorkerIdentity, {
        resolve: () =>
          Effect.suspend(() => {
            asked += 1;
            return unused();
          }),
      }),
      Effect.provideService(SymmyJobExecutionPersistence, {
        refreshStaffFor: () => Effect.void,
        storeFor: () => store,
      }),
      Effect.provideService(OutboxWorkerTenantScope, {
        run: (_context, observe) =>
          observe({
            completionPublisher: { publish: unused },
            readOriginalActionInvocation: unused,
            readWorkloadPrincipalEligibility: unused,
            routineInvoker: { invoke: unused },
            tenantId: '10000000-0000-4000-8000-000000000001',
          }),
      }),
      Effect.provideService(OutboxWake, { advance: unused }),
      Effect.provideService(SymmyJobNotification, { deliver: unused }),
      Effect.provideService(SymmyJobNotificationStore, { claim: unused, settle: unused }),
      Effect.provideContext(platform),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
      Effect.exit,
    );
  const failure = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
  return { asked, failure };
});

describe('the full load of a job, first and resumed', () => {
  it.effect('checks the scope of every admitted, stored and resolved effect', () =>
    Effect.gen(function* checksEvery() {
      const jobs = yield* fullLoadJobs(2);
      expect(effectsIn(jobs.first)).toMatchObject({ resolved: 0 });
      expect(effectsIn(jobs.resumed).resolved).toBeGreaterThan(0);
      for (const job of [jobs.first, jobs.resumed]) {
        const marked = markPlaces(job);
        const checks = yield* countScopeChecks(() => load(marked));
        const effects = effectsIn(job);
        for (const place of places) {
          // Never fewer than one check an effect; what is more repeats it on the value that was just decoded.
          expect(checks[place]).toBeGreaterThanOrEqual(effects[place]);
          expect(checks[place]).toBeLessThanOrEqual(effects[place] * (place === 'resolved' ? 3 : 2));
        }
      }
    }),
  );

  it.effect('refuses an effect at fault by itself, wherever the job names it', () =>
    Effect.gen(function* refusesFaults() {
      const { resumed } = yield* fullLoadJobs(1);
      expect(Option.isSome(yield* load(resumed))).toBe(true);
      const everywhere: readonly (readonly EffectPlace[])[] = [...places.map((place) => [place]), places];
      for (const [fault, change] of faults) {
        for (const at of everywhere) {
          const exit = yield* load(changeEffect(resumed, at, change)).pipe(Effect.exit);
          expect({ at, fault, refused: Exit.isFailure(exit) }).toEqual({ at, fault, refused: true });
        }
      }
    }),
  );

  it.effect('keeps what was admitted apart from what is stored, and refuses a job where they differ', () =>
    Effect.gen(function* refusesDivergence() {
      const { first, resumed } = yield* fullLoadJobs(1);
      for (const job of [first, resumed]) {
        for (const at of ['plan', 'stored'] as const) {
          const divergent = changeEffect(job, [at], elsewhere);
          const { effects, plan } = Option.getOrThrow(yield* load(divergent));
          const stored = new Map(effects.map(({ effect }) => [effect.ref.effectId, effect]));
          const differing = plan.items
            .flatMap((item) => item.effects)
            .filter((effect) => {
              const own = stored.get(effect.ref.effectId);
              assert.isDefined(own);
              return !sameEffect(own, effect);
            });
          expect(differing).toHaveLength(1);
          expect(yield* deliver(divergent)).toMatchObject({ asked: 0, failure: { code: 'symmy_job_worker_invalid' } });
        }
        expect((yield* deliver(job)).asked).toBeGreaterThan(0);
      }
    }),
  );

  it.effect('refuses a job that agrees with itself and belongs to another tenant, route or mapping', () =>
    Effect.gen(function* refusesForeignJob() {
      const { first } = yield* fullLoadJobs(1);
      const both: readonly EffectPlace[] = ['plan', 'stored'];
      const changes: readonly ((effect: EncodedEffect) => EncodedEffect)[] = [
        (effect) => ofTenant(effect, foreignTenant),
        (effect) => withRef(effect, { mappingVersion: 'another-mapping' }),
        (effect) => withRef(effect, { routeRevision: 'another-revision' }),
      ];
      for (const change of changes) {
        const foreign = changeEffect(first, both, change);
        expect(Option.isSome(yield* load(foreign))).toBe(true);
        expect(yield* deliver(foreign)).toMatchObject({ asked: 0, failure: { code: 'symmy_job_worker_invalid' } });
      }
      const ofAnother: EncodedJob = { ...first, originalPrincipalId: foreignTenant };
      expect(yield* deliver(ofAnother)).toMatchObject({ asked: 0, failure: { code: 'symmy_job_worker_invalid' } });
    }),
  );
});
