import { OutboxWorkerDeferred, OutboxWorkerTenantScope } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerTenantScopeView } from '@app/core-runtime/outbox/worker';
import { NodeCrypto } from '@effect/platform-node';
import type { OutboxWorkerHandlerContext, ScopedRoutineInvoker } from '@app/core-runtime';
import { trustResolvedSystemPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { DateTime, Deferred, Duration, Effect, Fiber, Layer, Option, Ref, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { FetchHttpClient } from 'effect/http';
import { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { SymmyJobNotification, SymmyJobNotificationError } from '../../src/services/symmy-job-notification.service.ts';
import { SymmyJobNotificationStore } from '../../src/services/symmy-job-notification-store.ts';
import { assert, describe, expect, it } from 'effect-rstest';

import { SymmyExecutionEffectStateSchema, SymmyExecutionJobSchema } from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyEffectClaim,
  SymmyExecutionOutcome,
  SymmyPinnedEffect,
  SymmyExecutionJob,
  SymmyJobStaffFacts,
  SymmyOwnerReceipt,
} from '../../shared/domain/symmy-job-execution.ts';
import type { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import {
  SymmyJobExecutionStoreError,
  projectSymmyExecutionJob,
} from '../../src/persistence/symmy-job-execution-store.ts';
import { symmyJobStaffIndexEntry } from '../../src/services/symmy-staff-index.service.ts';
import { symmyJobRetryPolicy } from '../../src/services/symmy-worker-identity.service.ts';
import {
  collectSymmyWorkerDefectFrames,
  makeSymmyJobWorker,
  SymmyJobWorkerError,
  SymmyEffectAdapters,
  SymmyWorkerIdentity,
  SymmyJobExecutionPersistence,
} from '../../src/services/symmy-job-worker.service.ts';
import type {
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
  SymmyOriginalEffectRecovery,
} from '../../src/services/symmy-job-worker.service.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const principalId = '10000000-0000-4000-8000-000000000002';
const systemId = '10000000-0000-4000-8000-000000000003';
const jobId = '10000000-0000-4000-8000-000000000004';
const routeId = '10000000-0000-4000-8000-000000000005';
const itemId = '10000000-0000-4000-8000-000000000006';
const effectId = '10000000-0000-4000-8000-000000000007';
const siblingId = '10000000-0000-4000-8000-000000000008';
const operation = {
  entrypointKey: 'integration.symmy.fixture-effect',
  moduleId: 'integration.symmy',
  schemaVersion: '1',
};
const pinned = (id: string, effectKey: string) => ({
  effectKey,
  itemId,
  ref: {
    effectId: id,
    mappingVersion: 'mapping-1',
    occurrence: {
      occurrenceId: 'fixture-occurrence',
      record: {
        entityKind: 'fixture',
        issuerId: 'internal',
        route: { integrationRouteId: routeId, tenantId },
        sourceNamespace: 'internal',
        sourceRecordId: 'fixture-record',
      },
    },
    operation,
    originalTarget: {
      moduleId: 'integration.symmy',
      resourceId: 'original-resource',
      resourceType: 'integration.symmy.fixture',
      tenantId,
    },
    routeRevision: 'route-1',
  },
});
const priceOperation = {
  entrypointKey: 'commerce.pricing.define-price',
  moduleId: 'commerce.pricing',
  schemaVersion: '2',
};
const futureAt = '2026-11-29T20:41:51.057Z';
const priceFixtureRef = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const priceEffect = (id = effectId, key = 'effect') => {
  const unitRef = priceFixtureRef(
    'commerce.catalog',
    'commerce.catalog.product-unit',
    '10000000-0000-4000-8000-000000000024',
  );
  const amount = { amount: '25', currencyCode: 'CZK' };
  const unitBasis = { quantity: '1', unitRef };
  return {
    ...pinned(id, key),
    intent: {
      _tag: 'PriceDefine',
      payload: {
        effectiveFrom: futureAt,
        identityKey: {
          catalogSelection: {
            productRef: priceFixtureRef(
              'commerce.catalog',
              'commerce.catalog.product',
              '10000000-0000-4000-8000-000000000021',
            ),
            variantRef: priceFixtureRef(
              'commerce.catalog',
              'commerce.catalog.variant',
              '10000000-0000-4000-8000-000000000022',
            ),
          },
          commercialScope: {
            channelId: 'B2C',
            marketId: 'internal-market',
            sellingLegalEntityId: '10000000-0000-4000-8000-000000000023',
          },
          currencyCode: 'CZK',
          priceGroupSelector: {
            kind: 'PRICE_GROUP',
            priceGroupRef: priceFixtureRef(
              'pricing.price-group-catalog',
              'pricing.price-group-catalog.price-group',
              '10000000-0000-4000-8000-000000000020',
            ),
          },
          unitBasis,
        },
        monetaryAmount: amount,
        priceRef: priceFixtureRef('commerce.pricing', 'commerce.pricing.price', '10000000-0000-4000-8000-000000000026'),
        reason: 'Internal selected Price Group proof',
        sourceAssertion: {
          lineage: { kind: 'INITIAL' },
          mapping: { mappingContractRef: 'internal-contract', mappingContractVersion: 'internal-1' },
          originalAssertion: { monetaryAmount: amount, monetaryBoundary: 'PRE_TAX', unitBasis },
          sourceAssertionId: '10000000-0000-4000-8000-000000000025',
          sourceAuthority: { sourceAuthorityRef: 'internal-owner-grant', sourceAuthorityVersion: '1' },
          sourceRecord: {
            sourceChangeCorrelation: 'internal-price-1',
            sourceRecordRef: 'price-1',
            sourceRecordVersion: '1',
            sourceSystem: { ownerModuleId: 'external.internal-fixture', sourceSystemRef: 'governed-price-source' },
          },
          timing: {
            importedAt: '2026-11-29T20:39:52.000Z',
            ownerBusinessEffectiveAt: futureAt,
            sourceEffectiveAt: futureAt,
          },
        },
      },
    },
    ref: {
      ...pinned(id, key).ref,
      operation: priceOperation,
      originalTarget: priceFixtureRef(
        'commerce.pricing',
        'commerce.pricing.price',
        '10000000-0000-4000-8000-000000000026',
      ),
    },
  };
};
const priceGroupAtHeadEffect = (id: string, effectKey: string, suffix: string) => ({
  ...pinned(id, effectKey),
  intent: {
    _tag: 'PriceGroupCreateAtCatalogHead' as const,
    payload: {
      businessCode: `INTERNAL_GROUP_${suffix}`,
      classificationPurpose: 'Internal price classification',
      compatibilityContracts: [{ contractId: 'internal-contract', version: 1 }],
      description: 'Internal fixture definition',
      displayName: `Internal Group ${suffix}`,
      effectiveFrom: '2026-11-07T10:00:00.000Z',
      effectiveTo: null,
      reason: 'Explicit internal source definition',
      sourceCorrelation: {
        issuer: 'internal-ebs',
        mappingVersion: 'internal-1',
        namespace: 'price-lists',
        recordKey: `list-${suffix}`,
        routeId: 'route-1',
        sourceOccurrenceId: `occurrence-${suffix}`,
      },
    },
  },
});
const parseJob = Schema.decodeUnknownSync(SymmyExecutionJobSchema, { onExcessProperty: 'error' });
const initialJob = parseJob({
  effects: [
    {
      effect: pinned(siblingId, 'sibling'),
      outcome: { effectId: siblingId, owner: 'integration.symmy', status: 'accepted_change' },
      state: 'settled',
      version: 2,
    },
    { effect: pinned(effectId, 'effect'), outcome: null, state: 'planned', version: 0 },
  ],
  jobId,
  legalEntityId: null,
  mappingVersion: 'mapping-1',
  originalPrincipalId: principalId,
  plan: { items: [{ effects: [pinned(siblingId, 'sibling'), pinned(effectId, 'effect')], itemId, itemKey: 'item' }] },
  routeId,
  routeRevision: 'route-1',
});
const rawContext: OutboxWorkerHandlerContext = {
  actorPrincipalId: principalId,
  attemptNumber: 1,
  claimId: 'owner:claim',
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: 'integration.symmy',
  deliveryId: '10000000-0000-4000-8000-000000000010',
  domainEventId: '10000000-0000-4000-8000-000000000011',
  legalEntityScope: 'forbidden',
  messageId: '10000000-0000-4000-8000-000000000012',
  originatorInvocationId: '10000000-0000-4000-8000-000000000013',
  producerModuleKey: 'integration.symmy',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'integration.symmy.job-admitted.v1',
  workerKey: 'integration.symmy.execute-symmy-job',
};
const context = attestOutboxWorkerHandlerContext(rawContext);
const unavailable = () =>
  new SymmyJobWorkerError({ code: 'symmy_job_worker_unavailable', reason: 'Fixture unavailable' });
const pinOriginalRequest = (pin: SymmyEffectAdapterInput['recordOwnerRequest']) =>
  pin({
    authContextRef: 'fixture-owner-authorization',
    executorPrincipalId: systemId,
    requestHash: 'a'.repeat(64),
  });
const loseAcknowledgement = (_effect: SymmyPinnedEffect, pin: SymmyEffectAdapterInput['recordOwnerRequest']) =>
  pinOriginalRequest(pin).pipe(Effect.andThen(Effect.fail(unavailable())));
const unusedInvoker: ScopedRoutineInvoker = { invoke: () => Effect.die('No direct test SQL') };

const defaultExecute = (effect: SymmyPinnedEffect): Effect.Effect<SymmyExecutionOutcome, SymmyJobWorkerError> =>
  Effect.succeed({
    effectId: effect.ref.effectId,
    owner: effect.ref.operation.moduleId,
    status: 'accepted_change',
  });
const defaultRecover = (effect: SymmyPinnedEffect): Effect.Effect<SymmyOriginalEffectRecovery, SymmyJobWorkerError> =>
  Effect.succeed({
    outcome: { effectId: effect.ref.effectId, owner: effect.ref.operation.moduleId, status: 'accepted_change' },
    status: 'settled',
  });
type OriginalActionInvocationRead = OutboxWorkerTenantScopeView['readOriginalActionInvocation'];
const noOriginalInvocation = (_query: Parameters<OriginalActionInvocationRead>[0]) => Effect.succeed(Option.none());

const claimMode = (state: string): SymmyEffectClaim['mode'] => {
  if (state === 'planned' || state === 'blocked') {
    return 'execute';
  }
  return state === 'settled' ? 'settled' : 'recover';
};

const harness = () => {
  let job = initialJob;
  let jobPresent = true;
  let outageAfterExecutions = Number.POSITIVE_INFINITY;
  let fullLoads = 0;
  let effectReads = 0;
  let systemEligibilityReads = 0;
  let originalEligibilityReads = 0;
  let authorityReads = 0;
  let transactions = 0;
  let originalEligible = true;
  let systemEligible = true;
  let routeEligible = true;
  let orderReady = true;
  /** What the claim makes of one effect of a lineage: kept waiting for an earlier order, or refused for good. */
  const lineage = new Map<string, 'waiting' | 'refused'>();
  let notified = 0;
  let notificationFails = false;
  const claimed: string[] = [];
  const executed: SymmyPinnedEffect[] = [];
  const recovered: SymmyPinnedEffect[] = [];
  const originalReads: Parameters<OutboxWorkerTenantScopeView['readOriginalActionInvocation']>[0][] = [];
  let readOriginal: OriginalActionInvocationRead = noOriginalInvocation;
  let execute: (
    effect: SymmyPinnedEffect,
    pin: SymmyEffectAdapterInput['recordOwnerRequest'],
    input: SymmyEffectAdapterInput,
  ) => ReturnType<typeof defaultExecute> = defaultExecute;
  let recover = defaultRecover;
  const adapter: SymmyEffectAdapter = {
    execute: (input) =>
      Effect.suspend(() => {
        executed.push(input.effect);
        return execute(input.effect, input.recordOwnerRequest, input);
      }),
    operation,
    recover: ({ effect }) =>
      Effect.suspend(() => {
        recovered.push(effect);
        return recover(effect);
      }),
  };
  const store = {
    canExecute: () =>
      Effect.sync(() => {
        authorityReads += 1;
        return routeEligible;
      }),
    claim: (_jobId: string, claimedId: string): Effect.Effect<SymmyEffectClaim> =>
      Effect.sync(() => {
        claimed.push(claimedId);
        const entry = job.effects.find(({ effect }) => effect.ref.effectId === claimedId);
        if (entry === undefined) {
          return { effect: Option.none(), mode: 'blocked', version: 0 };
        }
        if (!orderReady || lineage.get(claimedId) === 'waiting') {
          return { effect: Option.none(), mode: 'waiting', version: entry.version };
        }
        if (lineage.get(claimedId) === 'refused' && entry.state === 'planned') {
          // The claim settles a membership whose bounded wait ended, as the routine does, and hands out no work.
          const version = entry.version + 1;
          job = {
            ...job,
            effects: job.effects.map((saved) =>
              saved === entry
                ? {
                    ...saved,
                    outcome: Option.some({
                      effectId: entry.effect.ref.effectId,
                      owner: entry.effect.ref.operation.moduleId,
                      status: 'unresolved' as const,
                    }),
                    state: 'settled' as const,
                    version,
                  }
                : saved,
            ),
          };
          return { effect: Option.some(entry.effect), mode: 'settled', version };
        }
        const mode = claimMode(entry.state);
        const version = entry.version + 1;
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved === entry ? { ...saved, outcome: Option.none(), state: 'attempting', version } : saved,
          ),
        };
        return { effect: Option.some(entry.effect), mode, version };
      }),
    load: () =>
      Effect.suspend(() => {
        fullLoads += 1;
        return executed.length >= outageAfterExecutions
          ? Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }))
          : Effect.succeed(jobPresent ? Option.some(job) : Option.none());
      }),
    markBlocked: (_jobId: string, markedId: string) =>
      Effect.sync(() => {
        job = {
          ...job,
          effects: job.effects.map((entry) =>
            entry.effect.ref.effectId === markedId
              ? {
                  ...entry,
                  outcome: Option.some({
                    effectId: entry.effect.ref.effectId,
                    owner: 'integration.symmy',
                    status: 'denied' as const,
                  }),
                  state: 'blocked',
                }
              : entry,
          ),
        };
        return true;
      }),
    markIndeterminate: (
      _jobId: string,
      markedId: string,
      _token: string,
      _version: number,
      status?: 'unavailable' | 'indeterminate',
    ) =>
      Effect.sync(() => {
        job = {
          ...job,
          effects: job.effects.map((entry) =>
            entry.effect.ref.effectId === markedId
              ? {
                  ...entry,
                  outcome:
                    status === 'unavailable'
                      ? Option.some({
                          effectId: entry.effect.ref.effectId,
                          owner: entry.effect.ref.operation.moduleId,
                          status,
                        })
                      : Option.none(),
                  state: 'indeterminate',
                }
              : entry,
          ),
        };
        return true;
      }),
    readEffect: (_jobId: string, markedId: string) =>
      Effect.suspend(() => {
        effectReads += 1;
        if (executed.length >= outageAfterExecutions) {
          return Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }));
        }
        const entry = jobPresent
          ? job.effects.find((candidate) => candidate.effect.ref.effectId === markedId)
          : undefined;
        return Effect.succeed(entry === undefined ? Option.none() : Option.some(entry));
      }),
    readEffectStates: () =>
      Effect.suspend(() =>
        executed.length >= outageAfterExecutions
          ? Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }))
          : Effect.succeed(
              jobPresent
                ? Option.some(
                    job.effects.map(({ effect, outcome, state, version }) => ({
                      effectId: effect.ref.effectId,
                      outcome,
                      state,
                      version,
                    })),
                  )
                : Option.none(),
            ),
      ),
    readStaffFacts: () =>
      projectSymmyExecutionJob(job).pipe(
        Effect.map((projection) =>
          Option.some<SymmyJobStaffFacts>({
            jobId: job.jobId,
            legalEntityId: job.legalEntityId,
            partnerPrincipalId: job.originalPrincipalId,
            routeKey: job.routeKey === undefined ? Option.none() : Option.some(job.routeKey),
            status: projection.phase,
            version: job.effects.reduce((sum, effect) => sum + effect.version, 1),
          }),
        ),
      ),
    recordExecutor: (_jobId: string, markedId: string, _token: string, _version: number, executorId: string) =>
      Effect.sync(() => {
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved.effect.ref.effectId === markedId
              ? {
                  ...saved,
                  ownerExecutorPrincipalId: Schema.decodeUnknownSync(
                    SymmyExecutionEffectStateSchema.fields.ownerExecutorPrincipalId,
                  )(executorId),
                }
              : saved,
          ),
        };
        return true;
      }),
    recordInvocation: (_jobId: string, markedId: string, _token: string, _version: number, invocationId: string) =>
      Effect.sync(() => {
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved.effect.ref.effectId === markedId
              ? {
                  ...saved,
                  ownerInvocationId: Schema.decodeUnknownSync(SymmyExecutionEffectStateSchema.fields.ownerInvocationId)(
                    invocationId,
                  ),
                }
              : saved,
          ),
        };
        return true;
      }),
    recordOwnerReceipt: (
      _jobId: string,
      markedId: string,
      _token: string,
      _version: number,
      ownerReceipt: SymmyOwnerReceipt,
    ) =>
      Effect.sync(() => {
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved.effect.ref.effectId === markedId ? { ...saved, ownerReceipt: Option.some(ownerReceipt) } : saved,
          ),
        };
        return true;
      }),
    recordOwnerRequest: (
      _jobId: string,
      markedId: string,
      _token: string,
      _version: number,
      identity: Parameters<ReturnType<typeof symmyJobExecutionStore>['recordOwnerRequest']>[4],
    ) =>
      Effect.sync(() => {
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved.effect.ref.effectId === markedId
              ? {
                  ...saved,
                  ownerAuthContextRef: Option.some(identity.authContextRef),
                  ownerExecutorPrincipalId: Schema.decodeUnknownSync(
                    SymmyExecutionEffectStateSchema.fields.ownerExecutorPrincipalId,
                  )(identity.executorPrincipalId),
                  ownerRequestHash: Option.some(identity.requestHash),
                }
              : saved,
          ),
        };
      }),
    recordResolvedEffect: (
      _jobId: string,
      markedId: string,
      _token: string,
      _version: number,
      effect: SymmyPinnedEffect,
    ) =>
      Effect.sync(() => {
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved.effect.ref.effectId === markedId ? { ...saved, resolvedEffect: Option.some(effect) } : saved,
          ),
        };
        return true;
      }),
    settle: (_jobId: string, settledId: string, _token: string, _version: number, outcome: SymmyExecutionOutcome) =>
      Effect.sync(() => {
        job = {
          ...job,
          effects: job.effects.map((entry) =>
            entry.effect.ref.effectId === settledId
              ? { ...entry, outcome: Option.some(outcome), state: 'settled' }
              : entry,
          ),
        };
        return true;
      }),
  };
  /** The staff entry writer called once at delivery end; absent, delivery writes no staff entry. */
  let staffEntries: ((facts: SymmyJobStaffFacts) => Effect.Effect<void>) | undefined;
  const tenantScope = {
    run: <Failure, Requirements>(
      _context: OutboxWorkerHandlerContext,
      observe: (scope: OutboxWorkerTenantScopeView) => Effect.Effect<void, Failure, Requirements>,
    ) => {
      transactions += 1;
      return observe({
        completionPublisher: { publish: () => Effect.die('Completion belongs to Core delivery') },
        readOriginalActionInvocation: (query) =>
          Effect.suspend(() => {
            originalReads.push(query);
            return readOriginal(query);
          }),
        readWorkloadPrincipalEligibility: ({ kind }) =>
          Effect.sync(() => {
            if (kind === 'system') {
              systemEligibilityReads += 1;
            } else {
              originalEligibilityReads += 1;
            }
            return kind === 'system' ? systemEligible : originalEligible;
          }),
        routineInvoker: unusedInvoker,
        tenantId,
      });
    },
  };
  const identity = {
    resolve: () =>
      Effect.succeed(
        trustResolvedSystemPrincipalContext({
          authContextRef: 'job:fixture:run:1',
          authMethod: 'system',
          principalId: systemId,
          tenantId,
        }),
      ),
  };
  const deliverNotification = () =>
    Effect.suspend(() => {
      notified += 1;
      return notificationFails
        ? Effect.fail(new SymmyJobNotificationError({ code: 'notification_retry' }))
        : Effect.succeed('delivered' as const);
    });
  const refreshStaff = (refreshJobId: string) => {
    if (staffEntries === undefined || refreshJobId !== job.jobId) {
      return Effect.void;
    }
    const writer = staffEntries;
    const version = job.effects.reduce((sum, effect) => sum + effect.version, 1);
    return projectSymmyExecutionJob(job).pipe(
      Effect.flatMap((projection) =>
        writer({
          jobId: job.jobId,
          legalEntityId: job.legalEntityId,
          partnerPrincipalId: job.originalPrincipalId,
          routeKey: job.routeKey === undefined ? Option.none() : Option.some(job.routeKey),
          status: projection.phase,
          version,
        }),
      ),
    );
  };
  const makeWorker = (adapters: readonly SymmyEffectAdapter[] = [adapter, { ...adapter, operation: priceOperation }]) =>
    Effect.succeed({
      execute: (payload: { readonly jobId: string }, workerContext: OutboxWorkerHandlerContext) =>
        makeSymmyJobWorker.pipe(
          Effect.flatMap((worker) => worker.execute(payload, workerContext)),
          Effect.provideService(SymmyEffectAdapters, { adapters }),
          Effect.provideService(SymmyWorkerIdentity, identity),
          Effect.provideService(SymmyJobExecutionPersistence, {
            refreshStaffFor: (_transaction: ScopedRoutineInvoker, _tenantId: string, refreshJobId: string) =>
              refreshStaff(refreshJobId),
            storeFor: () => store,
          }),
          Effect.provideService(OutboxWorkerTenantScope, tenantScope),
          Effect.provideService(SymmyJobNotification, { deliver: deliverNotification }),
          Effect.provideService(SymmyJobNotificationStore, {
            claim: () => Effect.die('Unexpected native notification store'),
            settle: () => Effect.die('Unexpected native notification store'),
          }),
          Effect.provide(FetchHttpClient.layer),
          Effect.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
          Effect.provide(NodeCrypto.layer),
        ),
    });
  return {
    claimed,
    effectReads: () => effectReads,
    execute: (value: typeof execute) => {
      execute = value;
    },
    executed,
    fullLoads: () => fullLoads,
    job: () => job,
    jobPresent: (value: boolean) => {
      jobPresent = value;
    },
    lineage: (claimedId: string, state: 'waiting' | 'refused') => {
      lineage.set(claimedId, state);
    },
    makeWorker,
    notificationFails: (value: boolean) => {
      notificationFails = value;
    },
    notified: () => notified,
    orderReady: (value: boolean) => {
      orderReady = value;
    },
    originalReads,
    /** Every job load fails as unavailable once this many owner calls have run. */
    originalEligible: (value: boolean) => {
      originalEligible = value;
    },
    outageAfterExecutions: (value: number) => {
      outageAfterExecutions = value;
    },
    readOriginal: (value: OriginalActionInvocationRead) => {
      readOriginal = value;
    },
    recover: (value: typeof recover) => {
      recover = value;
    },
    recovered,
    replaceJob: (value: SymmyExecutionJob) => {
      job = value;
    },
    routeEligible: (value: boolean) => {
      routeEligible = value;
    },
    staffEntries: (value: (facts: SymmyJobStaffFacts) => Effect.Effect<void>) => {
      staffEntries = value;
    },
    systemEligibilityReads: () => systemEligibilityReads,
    systemEligible: (value: boolean) => {
      systemEligible = value;
    },
    /** Database work of every delivery so far: tenant transactions and the reads made inside them. */
    work: () => ({ authorityReads, effectReads, originalEligibilityReads, transactions }),
  };
};

describe('Symmy defect diagnostics', () => {
  it('retains only the first supported source frame per line without including the fault message', () => {
    expect(
      collectSymmyWorkerDefectFrames(
        [
          'Error: private message /not-a-frame.ts:1:2',
          '    at run (file:///srv/app/worker.mjs:12:34)',
          '    at /srv/app/worker.cjs:56:78',
          '    at embedded/path/source.ts:9:10 next /ignored/file.js:11:12',
          '    at file://a.js:1:2',
          '    at /.js:1:2',
          '    at /unsupported/file.jsx:1:2',
          '    at /missing/coordinates.ts',
        ].join('\n'),
      ),
    ).toEqual(['file:///srv/app/worker.mjs:12:34', '/srv/app/worker.cjs:56:78', '/path/source.ts:9:10', '//a.js:1:2']);
  });

  it('keeps the existing twelve-line diagnostic boundary and rejects path-only runs', () => {
    expect(
      collectSymmyWorkerDefectFrames(
        ['Error: private message', ...Array.from({ length: 13 }, (_, line) => `at /srv/worker.ts:${line}:1`)].join(
          '\n',
        ),
      ),
    ).toHaveLength(12);
    expect(collectSymmyWorkerDefectFrames(`Error\n${'/segment'.repeat(10_000)}`)).toEqual([]);
  });
});

describe('Symmy durable execution and original-effect recovery', () => {
  it.effect('finishes a terminal denied remainder without dispatching owners or repeating accepted siblings', () =>
    Effect.gen(function* terminalDeniedRemainder() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        effects: initialJob.effects.map((saved): SymmyExecutionJob['effects'][number] =>
          saved.state === 'settled'
            ? saved
            : {
                ...saved,
                outcome: Option.some({
                  effectId: saved.effect.ref.effectId,
                  owner: saved.effect.ref.operation.moduleId,
                  status: 'denied',
                }),
                state: 'settled',
                version: saved.version + 1,
              },
        ),
      });
      fixture.originalEligible(false);
      yield* (yield* fixture.makeWorker([])).execute({ jobId }, context);
      expect(fixture.executed).toEqual([]);
      expect(fixture.recovered).toEqual([]);
      expect(fixture.job().effects[0]).toEqual(initialJob.effects[0]);
      const projection = yield* projectSymmyExecutionJob(fixture.job());
      expect(projection.phase).toBe('completed_partial');
      expect(projection.items[0]?.effects.map(({ status }) => status)).toEqual(['accepted_change', 'denied']);
    }),
  );
  it.effect('defers an unattempted future initial price until its original effective time', () =>
    Effect.gen(function* futureInitialPrice() {
      const fixture = harness();
      const price = priceEffect();
      fixture.replaceJob(
        parseJob({
          ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
          effects: [{ effect: price, outcome: null, state: 'planned', version: 0 }],
          plan: { items: [{ effects: [price], itemId, itemKey: 'item' }] },
        }),
      );
      const due = DateTime.toEpochMillis(DateTime.makeUnsafe(futureAt));
      yield* TestClock.setTime(due - 2 * 86_400_000);
      const worker = yield* fixture.makeWorker();
      const longWait = yield* Effect.flip(worker.execute({ jobId }, context));
      expect(longWait).toMatchObject({ wakeAtMs: due - 86_400_000 });
      yield* TestClock.setTime(due - 60_000);
      const result = yield* Effect.result(worker.execute({ jobId }, context));
      expect(fixture.claimed).toEqual([]);
      expect(fixture.executed).toEqual([]);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(Schema.is(OutboxWorkerDeferred)(result.failure)).toBe(true);
        expect(result.failure).toMatchObject({ wakeAtMs: due });
      }
      expect(fixture.job().effects[0]).toMatchObject({ state: 'planned', version: 0 });
      yield* TestClock.setTime(due);
      yield* worker.execute({ jobId }, context);
      expect(fixture.executed).toEqual([fixture.job().effects[0]?.effect]);
      expect(fixture.job().effects[0]?.state).toBe('settled');
    }),
  );
  it.effect('defers dependent price forms while allowing independent dependency waves to finish', () =>
    Effect.gen(function* dependentPrices() {
      const base = priceEffect();
      const { catalogSelection: _selection, ...dependentIdentity } = base.intent.payload.identityKey;
      const { priceGroupRef: _group, ...selector } = base.intent.payload.identityKey.priceGroupSelector;
      const variants = [
        {
          _tag: 'PriceDefineFromGroupEffect',
          fromPriceGroupEffect: { effectKey: 'parent', itemKey: 'item' },
          payload: {
            ...base.intent.payload,
            identityKey: { ...base.intent.payload.identityKey, priceGroupSelector: selector },
          },
        },
        {
          _tag: 'CatalogProductDependentEffect',
          parent: { effectKey: 'parent', itemKey: 'item' },
          request: { _tag: 'DefinePrice', payload: { ...base.intent.payload, identityKey: dependentIdentity } },
        },
      ];
      const now = DateTime.toEpochMillis(DateTime.makeUnsafe(futureAt)) - 60_000;
      yield* TestClock.setTime(now);
      for (const intent of variants) {
        const fixture = harness();
        const parent = pinned(siblingId, 'parent');
        const price = { ...base, dependsOn: ['parent'], intent };
        fixture.replaceJob(
          parseJob({
            ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
            effects: [
              { effect: price, outcome: null, state: 'planned', version: 0 },
              { effect: parent, outcome: null, state: 'planned', version: 0 },
            ],
            plan: { items: [{ effects: [price, parent], itemId, itemKey: 'item' }] },
          }),
        );
        const result = yield* Effect.result((yield* fixture.makeWorker()).execute({ jobId }, context));
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure).toMatchObject({ wakeAtMs: now + 60_000 });
        }
        expect(fixture.claimed).toEqual([siblingId]);
        expect(fixture.job().effects.map(({ state }) => state)).toEqual(['planned', 'settled']);
      }
    }),
  );

  it.effect('does not defer future corrections or supersessions in any Define form', () =>
    Effect.gen(function* nonInitialDefinitions() {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(futureAt)) - 60_000);
      for (const lineage of [
        {
          correctedSourceAssertionId: '10000000-0000-4000-8000-000000000027',
          kind: 'CORRECTION',
          reason: 'Correct source assertion',
        },
        {
          kind: 'SUPERSESSION',
          reason: 'Supersede source assertion',
          supersededSourceAssertionId: '10000000-0000-4000-8000-000000000027',
        },
      ]) {
        const base = priceEffect();
        const payload = {
          ...base.intent.payload,
          sourceAssertion: { ...base.intent.payload.sourceAssertion, lineage },
        };
        const { catalogSelection: _selection, ...dependentIdentity } = payload.identityKey;
        const { priceGroupRef: _group, ...selector } = payload.identityKey.priceGroupSelector;
        for (const intent of [
          { _tag: 'PriceDefine', payload },
          {
            _tag: 'PriceDefineFromGroupEffect',
            fromPriceGroupEffect: { effectKey: 'parent', itemKey: 'item' },
            payload: { ...payload, identityKey: { ...payload.identityKey, priceGroupSelector: selector } },
          },
          {
            _tag: 'CatalogProductDependentEffect',
            parent: { effectKey: 'parent', itemKey: 'item' },
            request: { _tag: 'DefinePrice', payload: { ...payload, identityKey: dependentIdentity } },
          },
        ]) {
          const fixture = harness();
          const parent = pinned(siblingId, 'parent');
          const price = { ...base, dependsOn: ['parent'], intent };
          fixture.replaceJob(
            parseJob({
              ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
              effects: [
                { effect: price, outcome: null, state: 'planned', version: 0 },
                { effect: parent, outcome: null, state: 'planned', version: 0 },
              ],
              plan: { items: [{ effects: [price, parent], itemId, itemKey: 'item' }] },
            }),
          );
          yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
          expect(fixture.claimed).toEqual([siblingId, effectId]);
          expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([siblingId, effectId]);
          expect(fixture.job().effects.map(({ state }) => state)).toEqual(['settled', 'settled']);
        }
      }
    }),
  );

  it.effect('keeps the earliest price wake without hiding sibling or refresh failures', () =>
    Effect.gen(function* priceWakeAndFailure() {
      const due = DateTime.toEpochMillis(DateTime.makeUnsafe(futureAt));
      yield* TestClock.setTime(due - 120_000);
      const earlier = {
        ...priceEffect(siblingId, 'earlier'),
        intent: {
          ...priceEffect().intent,
          payload: {
            ...priceEffect().intent.payload,
            effectiveFrom: '2026-11-29T20:41:01.057Z',
            sourceAssertion: {
              ...priceEffect().intent.payload.sourceAssertion,
              timing: {
                ...priceEffect().intent.payload.sourceAssertion.timing,
                ownerBusinessEffectiveAt: '2026-11-29T20:41:01.057Z',
                sourceEffectiveAt: '2026-11-29T20:41:01.057Z',
              },
            },
          },
        },
      };
      const later = priceEffect();
      const fixture = harness();
      fixture.replaceJob(
        parseJob({
          ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
          effects: [later, earlier].map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
          plan: { items: [{ effects: [later, earlier], itemId, itemKey: 'item' }] },
        }),
      );
      const result = yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(result).toMatchObject({ wakeAtMs: due - 50_000 });
      expect(fixture.claimed).toEqual([]);
      for (const refreshFails of [false, true]) {
        const mixed = harness();
        const sibling = pinned(siblingId, 'sibling');
        mixed.replaceJob(
          parseJob({
            ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
            effects: [
              { effect: later, outcome: null, state: 'planned', version: 0 },
              { effect: sibling, outcome: null, state: 'planned', version: 0 },
            ],
            plan: { items: [{ effects: [later, sibling], itemId, itemKey: 'item' }] },
          }),
        );
        if (refreshFails) {
          mixed.outageAfterExecutions(1);
        } else {
          mixed.execute(loseAcknowledgement);
        }
        const failure = yield* Effect.flip((yield* mixed.makeWorker()).execute({ jobId }, context));
        expect(Schema.is(OutboxWorkerDeferred)(failure)).toBe(false);
        expect(Schema.is(SymmyJobWorkerError)(failure)).toBe(true);
        expect(failure).toMatchObject({ code: 'symmy_job_worker_unavailable' });
        expect(mixed.executed.map(({ ref }) => ref.effectId)).toEqual([siblingId]);
        expect(mixed.job().effects[0]).toMatchObject({ state: 'planned', version: 0 });
      }
    }),
  );

  it.effect('immediately recovers uncertain prices and settles prices whose parent was rejected', () =>
    Effect.gen(function* recoveryAndRejection() {
      const now = DateTime.toEpochMillis(DateTime.makeUnsafe(futureAt)) - 60_000;
      yield* TestClock.setTime(now);
      for (const state of ['attempting', 'indeterminate'] as const) {
        const fixture = harness();
        const price = priceEffect();
        fixture.replaceJob(
          parseJob({
            ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
            effects: [{ effect: price, outcome: null, state, version: 1 }],
            plan: { items: [{ effects: [price], itemId, itemKey: 'item' }] },
          }),
        );
        yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
        expect(fixture.recovered).toHaveLength(1);
      }
      const pinnedFixture = harness();
      const pinnedPrice = priceEffect();
      pinnedFixture.replaceJob(
        parseJob({
          ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
          effects: [
            { effect: pinnedPrice, outcome: null, ownerExecutorPrincipalId: systemId, state: 'planned', version: 0 },
          ],
          plan: { items: [{ effects: [pinnedPrice], itemId, itemKey: 'item' }] },
        }),
      );
      yield* (yield* pinnedFixture.makeWorker()).execute({ jobId }, context);
      expect(pinnedFixture.claimed).toEqual([effectId]);
      const fixture = harness();
      const parent = pinned(siblingId, 'parent');
      const price = { ...priceEffect(), dependsOn: ['parent'] };
      fixture.replaceJob(
        parseJob({
          ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
          effects: [
            { effect: price, outcome: null, state: 'planned', version: 0 },
            {
              effect: parent,
              outcome: { effectId: siblingId, owner: 'integration.symmy', status: 'denied' },
              state: 'settled',
              version: 1,
            },
          ],
          plan: { items: [{ effects: [price, parent], itemId, itemKey: 'item' }] },
        }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.claimed).toEqual([effectId]);
      expect(Option.getOrUndefined(fixture.job().effects[0]?.outcome ?? Option.none())?.status).toBe('unsupported');
    }),
  );

  it.effect('refuses an absent stored job before any owner effect or notification', () =>
    Effect.gen(function* absentStoredJob() {
      const fixture = harness();
      fixture.jobPresent(false);
      const failure = yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(failure).toMatchObject({ code: 'symmy_job_worker_invalid' });
      expect(fixture.executed).toHaveLength(0);
      expect(fixture.recovered).toHaveLength(0);
      expect(fixture.notified()).toBe(0);
      expect(fixture.job()).toEqual(initialJob);
    }),
  );

  it.effect('does not repeat a settled effect when the refreshed job becomes absent', () =>
    Effect.gen(function* absentAfterSettlement() {
      const fixture = harness();
      fixture.execute((effect) => {
        fixture.jobPresent(false);
        return defaultExecute(effect);
      });
      const worker = yield* fixture.makeWorker();
      const firstFailure = yield* Effect.flip(worker.execute({ jobId }, context));
      expect(firstFailure).toMatchObject({ code: 'symmy_job_worker_invalid' });
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([effectId]);
      expect(fixture.job().effects.map(({ state }) => state)).toEqual(['settled', 'settled']);
      const repeatedFailure = yield* Effect.flip(worker.execute({ jobId }, context));
      expect(repeatedFailure).toMatchObject({ code: 'symmy_job_worker_invalid' });
      expect(fixture.executed).toHaveLength(1);
      expect(fixture.recovered).toHaveLength(0);
      expect(fixture.notified()).toBe(0);
    }),
  );

  it.effect(
    'defers an effect behind an unsettled earlier membership order without claiming it, calling an owner or spending an attempt',
    () =>
      Effect.gen(function* laterOrderWaits() {
        const fixture = harness();
        fixture.orderReady(false);
        const now = DateTime.toEpochMillis(DateTime.makeUnsafe('2026-11-20T10:00:00.000Z'));
        yield* TestClock.setTime(now);
        const failure = yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
        // A deferral, not a failure: the delivery wakes after an earlier attempt's lease and keeps its retry budget.
        expect(Schema.is(OutboxWorkerDeferred)(failure)).toBe(true);
        expect(failure).toMatchObject({ wakeAtMs: now + 120_000 });
        expect(fixture.executed).toHaveLength(0);
        expect(fixture.recovered).toHaveLength(0);
        expect(fixture.job()).toEqual(initialJob);
        fixture.orderReady(true);
        yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
        expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([effectId]);
        expect(fixture.job().effects.map(({ state }) => state)).toEqual(['settled', 'settled']);
      }),
  );

  it.effect(
    'keeps a waiting membership awake when a sibling fails, and counts the failure again once the wait has ended',
    () =>
      Effect.gen(function* siblingFailsBesideWaitingOrder() {
        const fixture = harness();
        fixture.replaceJob({
          ...initialJob,
          effects: initialJob.effects.map((saved) => ({ ...saved, outcome: Option.none(), state: 'planned' as const })),
        });
        // The sibling's owner call is lost on every attempt; the other effect waits for an earlier order of its lineage.
        fixture.execute((effect, pin) =>
          effect.ref.effectId === siblingId ? loseAcknowledgement(effect, pin) : defaultExecute(effect),
        );
        fixture.recover(() => Effect.fail(unavailable()));
        fixture.lineage(effectId, 'waiting');
        const now = DateTime.toEpochMillis(DateTime.makeUnsafe('2026-11-20T10:00:00.000Z'));
        yield* TestClock.setTime(now);
        const deferred = yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
        // Were this the delivery's last attempt, the sibling's failure would have ended it and the waiting membership
        // would never wake. The deferral spends no attempt, and the sibling's possibly committed call is kept.
        expect(Schema.is(OutboxWorkerDeferred)(deferred)).toBe(true);
        expect(deferred).toMatchObject({ wakeAtMs: now + 120_000 });
        expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([siblingId]);
        expect(fixture.job().effects.map(({ state }) => state)).toEqual(['indeterminate', 'planned']);
        // The claim ends the bounded wait by refusing the membership for good: nothing waits, so the failure counts.
        fixture.lineage(effectId, 'refused');
        const failed = yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
        expect(Schema.is(OutboxWorkerDeferred)(failed)).toBe(false);
        expect(failed).toMatchObject({ code: 'symmy_job_worker_unavailable' });
        expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([siblingId]);
        expect(
          fixture.job().effects.map(({ outcome, state }) => [state, Option.getOrUndefined(outcome)?.status]),
        ).toEqual([
          ['indeterminate', undefined],
          ['settled', 'unresolved'],
        ]);
      }),
  );

  it.effect('keeps a waiting membership deferred when the job refresh after its wave fails', () =>
    Effect.gen(function* refreshFailsBesideWaitingOrder() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        effects: initialJob.effects.map((saved) => ({ ...saved, outcome: Option.none(), state: 'planned' as const })),
      });
      fixture.lineage(effectId, 'waiting');
      // The sibling's owner call runs and settles; the only load after it is the refresh that ends the wave.
      fixture.outageAfterExecutions(1);
      const now = DateTime.toEpochMillis(DateTime.makeUnsafe('2026-11-20T10:00:00.000Z'));
      yield* TestClock.setTime(now);
      const deferred = yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([siblingId]);
      expect(Schema.is(OutboxWorkerDeferred)(deferred)).toBe(true);
      expect(deferred).toMatchObject({ wakeAtMs: now + 120_000 });
      // Without a waiting membership the same refresh failure, after both owner calls ran, fails the delivery.
      const plain = harness();
      plain.replaceJob({
        ...initialJob,
        effects: initialJob.effects.map((saved) => ({ ...saved, outcome: Option.none(), state: 'planned' as const })),
      });
      plain.outageAfterExecutions(2);
      const failed = yield* Effect.flip((yield* plain.makeWorker()).execute({ jobId }, context));
      expect(plain.executed).toHaveLength(2);
      expect(Schema.is(OutboxWorkerDeferred)(failed)).toBe(false);
      expect(failed).toMatchObject({ code: 'symmy_job_worker_unavailable' });
    }),
  );

  it.effect('shows fresh revoked authority as blocked and reactivates only the same effect', () =>
    Effect.gen(function* blockedOriginal() {
      const fixture = harness();
      fixture.originalEligible(false);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.job().effects[1]?.state).toBe('blocked');
      expect(fixture.executed).toHaveLength(0);
      expect(fixture.recovered).toHaveLength(0);
      fixture.originalEligible(true);
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed).toEqual([initialJob.effects[1]?.effect]);
      expect(fixture.recovered).toHaveLength(0);
      expect(fixture.job().effects.map(({ state }) => state)).toEqual(['settled', 'settled']);
    }),
  );

  it.effect('recovers a lost acknowledgement after restart and never replays an accepted sibling', () =>
    Effect.gen(function* lostAcknowledgement() {
      const fixture = harness();
      fixture.execute(loseAcknowledgement);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.job().effects[1]?.state).toBe('indeterminate');
      expect(Option.isNone(fixture.job().effects[1]?.outcome ?? Option.none())).toBe(true);
      fixture.originalEligible(false);
      fixture.routeEligible(false);
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([effectId]);
      expect(fixture.recovered).toEqual([initialJob.effects[1]?.effect]);
      expect(fixture.job().effects.map(({ state }) => state)).toEqual(['settled', 'settled']);
    }),
  );

  it.effect('settles a retry from the result the owner committed under the same key after the caller timed out', () =>
    Effect.gen(function* ownerCommittedCallerTimedOut() {
      const fixture = harness();
      // The owner keeps each committed result under the caller's idempotency key, the effect id.
      const committed = new Map<string, { readonly changed: boolean }>();
      const ownerCommitted = yield* Deferred.make<string>();
      fixture.execute((effect, pin) =>
        pinOriginalRequest(pin).pipe(
          Effect.andThen(Effect.sync(() => committed.set(effect.ref.effectId, { changed: false }))),
          Effect.andThen(Deferred.succeed(ownerCommitted, effect.ref.effectId)),
          // The owner has committed; its reply never reaches the caller before the attempt's time limit.
          Effect.andThen(Effect.never),
          Effect.timeoutOrElse({ duration: '20 millis', orElse: () => Effect.fail(unavailable()) }),
        ),
      );
      fixture.recover((effect) => {
        const result = committed.get(effect.ref.effectId);
        return Effect.succeed(
          result === undefined
            ? { status: 'not_committed' as const }
            : {
                outcome: {
                  effectId: effect.ref.effectId,
                  owner: effect.ref.operation.moduleId,
                  status: result.changed ? ('accepted_change' as const) : ('accepted_no_change' as const),
                },
                status: 'settled' as const,
              },
        );
      });
      const worker = yield* fixture.makeWorker();
      const timedOut = yield* Effect.flip(worker.execute({ jobId }, context)).pipe(Effect.forkChild);
      yield* Deferred.await(ownerCommitted);
      yield* TestClock.adjust('20 millis');
      expect(yield* Fiber.join(timedOut)).toMatchObject({ code: 'symmy_job_worker_unavailable' });
      expect(fixture.job().effects[1]?.state).toBe('indeterminate');
      yield* worker.execute({ jobId }, context);
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([effectId]);
      expect(fixture.recovered.map(({ ref }) => ref.effectId)).toEqual([effectId]);
      expect(fixture.job().effects[1]?.state).toBe('settled');
      expect(Option.getOrUndefined(fixture.job().effects[1]?.outcome ?? Option.none())).toEqual({
        effectId,
        owner: 'integration.symmy',
        status: 'accepted_no_change',
      });
      expect((yield* projectSymmyExecutionJob(fixture.job())).phase).toBe('completed_all');
    }),
  );

  it.effect('retains a pre-dispatch unavailable result across failed recovery and repeated dispatch preparation', () =>
    Effect.gen(function* unavailableBeforeDispatch() {
      const fixture = harness();
      fixture.execute(() => Effect.fail(unavailable()));
      const worker = yield* fixture.makeWorker();
      yield* Effect.flip(worker.execute({ jobId }, context));
      const projected = yield* projectSymmyExecutionJob(fixture.job());
      expect(projected.phase).toBe('running');
      const [projectedItem] = projected.items;
      assert.isDefined(projectedItem);
      expect(projectedItem.effects).toEqual([
        { effectId: siblingId, owner: 'integration.symmy', status: 'accepted_change' },
        { effectId, owner: 'integration.symmy', status: 'unavailable' },
      ]);

      fixture.recover(() => Effect.fail(unavailable()));
      yield* Effect.flip(worker.execute({ jobId }, context));
      expect(fixture.recovered.map(({ ref }) => ref.effectId)).toEqual([effectId]);
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([effectId]);
      expect(yield* projectSymmyExecutionJob(fixture.job())).toEqual(projected);

      fixture.recover(() => Effect.succeed({ status: 'not_committed' }));
      yield* Effect.flip(worker.execute({ jobId }, context));
      expect(fixture.recovered.map(({ ref }) => ref.effectId)).toEqual([effectId, effectId]);
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([effectId, effectId]);
      expect(yield* projectSymmyExecutionJob(fixture.job())).toEqual(projected);

      fixture.execute(loseAcknowledgement);
      yield* Effect.flip(worker.execute({ jobId }, context));
      const uncertain = yield* projectSymmyExecutionJob(fixture.job());
      expect(uncertain.phase).toBe('indeterminate');
      const [uncertainItem] = uncertain.items;
      assert.isDefined(uncertainItem);
      expect(uncertainItem.effects[1]?.status).toBe('indeterminate');
    }),
  );

  it.effect('ends a step the owner refused for authority as denied instead of retrying it forever', () =>
    Effect.gen(function* refusedForAuthority() {
      const fixture = harness();
      fixture.execute(() =>
        Effect.fail(new SymmyJobWorkerError({ code: 'symmy_job_worker_refused', reason: 'Fixture refused' })),
      );
      const worker = yield* fixture.makeWorker();
      yield* worker.execute({ jobId }, context);
      const projected = yield* projectSymmyExecutionJob(fixture.job());
      expect(projected.phase).toBe('completed_partial');
      expect(projected.items[0]?.effects).toEqual([
        { effectId: siblingId, owner: 'integration.symmy', status: 'accepted_change' },
        { effectId, owner: 'integration.symmy', status: 'denied' },
      ]);
    }),
  );

  it.effect('ends a refused step that an earlier release left unavailable when its delivery resumes', () =>
    Effect.gen(function* stuckThenRefused() {
      const fixture = harness();
      fixture.execute(() => Effect.fail(unavailable()));
      const worker = yield* fixture.makeWorker();
      yield* Effect.flip(worker.execute({ jobId }, context));
      expect((yield* projectSymmyExecutionJob(fixture.job())).phase).toBe('running');
      fixture.recover(() => Effect.succeed({ status: 'not_committed' }));
      fixture.execute(() =>
        Effect.fail(new SymmyJobWorkerError({ code: 'symmy_job_worker_refused', reason: 'Fixture refused' })),
      );
      yield* worker.execute({ jobId }, context);
      const projected = yield* projectSymmyExecutionJob(fixture.job());
      expect(projected.phase).toBe('completed_partial');
      expect(projected.items[0]?.effects[1]).toEqual({ effectId, owner: 'integration.symmy', status: 'denied' });
    }),
  );

  it.effect(
    'ends every unfinished step unavailable on the last attempt of its delivery, never leaving it running',
    () =>
      Effect.gen(function* exhaustedRetries() {
        const fixture = harness();
        fixture.execute(() => Effect.fail(unavailable()));
        const worker = yield* fixture.makeWorker();
        const last = attestOutboxWorkerHandlerContext({
          ...rawContext,
          attemptNumber: symmyJobRetryPolicy.maxAttempts,
        });
        yield* worker.execute({ jobId }, last);
        const projected = yield* projectSymmyExecutionJob(fixture.job());
        expect(projected.phase).toBe('completed_partial');
        expect(projected.items[0]?.effects[1]).toEqual({ effectId, owner: 'integration.symmy', status: 'unavailable' });

        // A step sent without a confirmed answer also ends unavailable: no retry would come to recover it, and the job
        // must reach a final phase Symmy can act on (it resends the customer).
        const sent = harness();
        sent.execute(loseAcknowledgement);
        yield* (yield* sent.makeWorker()).execute({ jobId }, last);
        const unconfirmed = yield* projectSymmyExecutionJob(sent.job());
        expect(unconfirmed.phase).toBe('completed_partial');
        expect(unconfirmed.items[0]?.effects[1]).toEqual({
          effectId,
          owner: 'integration.symmy',
          status: 'unavailable',
        });

        // A step an earlier attempt left uncertain settles the same way when the last attempt cannot recover it.
        const uncertain = harness();
        uncertain.execute(loseAcknowledgement);
        yield* Effect.flip((yield* uncertain.makeWorker()).execute({ jobId }, context));
        expect((yield* projectSymmyExecutionJob(uncertain.job())).phase).toBe('indeterminate');
        uncertain.recover(() => Effect.succeed({ status: 'unavailable' }));
        yield* (yield* uncertain.makeWorker()).execute({ jobId }, last);
        expect((yield* projectSymmyExecutionJob(uncertain.job())).phase).toBe('completed_partial');
      }),
  );

  it.effect('preserves legacy uncertainty when recovery fails without a known unavailable result', () =>
    Effect.gen(function* unknownLegacyDispatch() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        effects: initialJob.effects.map((entry) =>
          entry.effect.ref.effectId === effectId ? { ...entry, state: 'indeterminate', version: 2 } : entry,
        ),
      });
      fixture.recover(() => Effect.fail(unavailable()));
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.recovered.map(({ ref }) => ref.effectId)).toEqual([effectId]);
      expect(fixture.executed).toHaveLength(0);
      expect((yield* projectSymmyExecutionJob(fixture.job())).phase).toBe('indeterminate');
    }),
  );

  it.effect('requires definite not-committed recovery and fresh authorization before reusing the same effect', () =>
    Effect.gen(function* definiteRecovery() {
      const fixture = harness();
      fixture.execute(loseAcknowledgement);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      fixture.recover(() => Effect.succeed({ status: 'not_committed' }));
      fixture.execute((effect) =>
        Effect.succeed({ effectId: effect.ref.effectId, owner: 'integration.symmy', status: 'accepted_no_change' }),
      );
      fixture.originalEligible(false);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed).toHaveLength(1);
      fixture.originalEligible(true);
      fixture.routeEligible(false);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed).toHaveLength(1);
      fixture.routeEligible(true);
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed).toEqual([initialJob.effects[1]?.effect, initialJob.effects[1]?.effect]);
    }),
  );

  it.effect('keeps ambiguous recovery retryable without attempting another mutation', () =>
    Effect.gen(function* ambiguousRecovery() {
      const fixture = harness();
      fixture.execute(loseAcknowledgement);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      fixture.recover(() => Effect.succeed({ status: 'unavailable' }));
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed).toHaveLength(1);
      expect(fixture.job().effects[1]?.state).toBe('indeterminate');
    }),
  );

  it.effect('does not run without the current exact system workload binding', () =>
    Effect.gen(function* systemRevoked() {
      const fixture = harness();
      fixture.systemEligible(false);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed).toHaveLength(0);
      expect(fixture.recovered).toHaveLength(0);
    }),
  );

  it.effect('keeps unconfigured production dispatch unavailable and rejects unattested deliveries', () =>
    Effect.gen(function* unavailableDispatch() {
      const fixture = harness();
      yield* Effect.flip((yield* fixture.makeWorker([])).execute({ jobId }, context));
      const failure = yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, rawContext));
      expect(failure).toMatchObject({ code: 'symmy_job_worker_invalid' });
      expect(fixture.job().effects[1]?.state).toBe('planned');
      expect(fixture.executed).toHaveLength(0);
    }),
  );

  it.effect('rejects a receipt for another effect without settling the original', () =>
    Effect.gen(function* wrongReceipt() {
      const fixture = harness();
      const [wrong] = initialJob.plan.items[0].effects;
      assert.isDefined(wrong);
      fixture.execute((_effect, pin) =>
        pinOriginalRequest(pin).pipe(
          Effect.as({
            effectId: wrong.ref.effectId,
            owner: 'integration.symmy',
            status: 'accepted_change',
          } as const),
        ),
      );
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.job().effects[1]?.state).toBe('indeterminate');
      expect(Option.isNone(fixture.job().effects[1]?.outcome ?? Option.none())).toBe(true);
    }),
  );
  it.effect('continues an independent branch after an uncertain owner response', () =>
    Effect.gen(function* independentBranches() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        effects: initialJob.effects.map((saved) => ({ ...saved, outcome: Option.none(), state: 'planned' as const })),
      });
      fixture.execute((effect, pin) =>
        effect.ref.effectId === siblingId ? loseAcknowledgement(effect, pin) : defaultExecute(effect),
      );
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([siblingId, effectId]);
      expect(fixture.job().effects.map(({ state }) => state)).toEqual(['indeterminate', 'settled']);
    }),
  );

  it.effect('overlaps independent ready effects, loads the full job once and refreshes wave states narrowly', () =>
    Effect.gen(function* independentOverlap() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        effects: initialJob.effects.map((saved) => ({ ...saved, outcome: Option.none(), state: 'planned' as const })),
      });
      const started = yield* Ref.make(0);
      const maxInFlight = yield* Ref.make(0);
      const bothStarted = yield* Deferred.make<null>();
      fixture.execute((effect) =>
        Effect.gen(function* overlap() {
          const inFlight = yield* Ref.updateAndGet(started, (count) => count + 1);
          yield* Ref.update(maxInFlight, (max) => Math.max(max, inFlight));
          if (inFlight === 2) {
            yield* Deferred.succeed(bothStarted, null);
          }
          yield* Deferred.await(bothStarted).pipe(Effect.timeoutOption(Duration.seconds(2)));
          return {
            effectId: effect.ref.effectId,
            owner: effect.ref.operation.moduleId,
            status: 'accepted_change' as const,
          };
        }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(yield* Ref.get(maxInFlight)).toBe(2);
      expect(fixture.claimed).toHaveLength(2);
      expect(fixture.effectReads()).toBeGreaterThanOrEqual(2);
      // The admitted job is loaded once; the wave refresh reads only compact effect states.
      expect(fixture.fullLoads()).toBe(1);
      expect(fixture.systemEligibilityReads()).toBe(1);
    }),
  );

  it.effect('spends three transactions and one authority read on each independent effect', () =>
    Effect.gen(function* independentEffectWork() {
      const fixture = harness();
      const effects = Array.from({ length: 8 }, (_, index) =>
        pinned(`10000000-0000-4000-8000-00000000010${index}`, `effect-${index}`),
      );
      fixture.replaceJob(
        parseJob({
          ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
          effects: effects.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
          plan: { items: [{ effects, itemId, itemKey: 'item' }] },
        }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed).toHaveLength(8);
      expect(fixture.job().effects.every(({ state }) => state === 'settled')).toBe(true);
      expect(fixture.work()).toEqual({
        authorityReads: 8,
        effectReads: 8,
        originalEligibilityReads: 8,
        // Claim, authority and settle per effect; load, system eligibility, wave refresh and staff entry per delivery.
        transactions: 8 * 3 + 4,
      });
    }),
  );

  it.effect('reloads the owner identity a parent recorded in the same delivery, and only that of a parent', () =>
    Effect.gen(function* parentIdentityReload() {
      const fixture = harness();
      const leafId = '10000000-0000-4000-8000-000000000033';
      const invocationId = '10000000-0000-4000-8000-0000000000ee';
      const parent = pinned(siblingId, 'parent');
      const leaf = pinned(leafId, 'leaf');
      const child = { ...pinned(effectId, 'child'), dependsOn: ['parent'] };
      const effects = [child, leaf, parent];
      fixture.replaceJob(
        parseJob({
          ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
          effects: effects.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
          plan: { items: [{ effects, itemId, itemKey: 'item' }] },
        }),
      );
      let dependencies: SymmyEffectAdapterInput['dependencies'] = [];
      fixture.execute((effect, pin, input) =>
        Effect.gen(function* recordOwnerIdentity() {
          if (effect.ref.effectId === effectId) {
            ({ dependencies } = input);
          } else {
            yield* pinOriginalRequest(pin);
            yield* input.recordInvocationId(invocationId);
          }
          return yield* defaultExecute(effect);
        }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed.at(-1)?.ref.effectId).toBe(effectId);
      expect(dependencies).toHaveLength(1);
      expect(dependencies[0]).toMatchObject({
        effect: { ref: { effectId: siblingId } },
        ownerAuthContextRef: Option.some('fixture-owner-authorization'),
        ownerInvocationId: Option.some(invocationId),
        state: 'settled',
      });
      // One read before each owner call, and one reload of the parent for its child.
      expect(fixture.work().effectReads).toBe(4);
    }),
  );

  it.effect('reads authority again after recovery, so a revocation during it stops the owner call', () =>
    Effect.gen(function* revokedDuringRecovery() {
      const fixture = harness();
      fixture.execute(loseAcknowledgement);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed).toHaveLength(1);
      fixture.recover(() => {
        fixture.originalEligible(false);
        return Effect.succeed({ status: 'not_committed' });
      });
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.recovered).toHaveLength(1);
      expect(fixture.executed).toHaveLength(1);
      expect(fixture.job().effects[1]?.state).toBe('indeterminate');
    }),
  );

  it.effect(
    'serializes Price Group creates that read the tenant catalog head while independent ready effects overlap',
    () =>
      Effect.gen(function* catalogHeadCreateOrder() {
        const fixture = harness();
        const groupA = priceGroupAtHeadEffect('10000000-0000-4000-8000-000000000031', 'group-a', 'A');
        const groupB = priceGroupAtHeadEffect('10000000-0000-4000-8000-000000000032', 'group-b', 'B');
        const independent = pinned('10000000-0000-4000-8000-000000000033', 'independent');
        const effects = [groupA, groupB, independent];
        fixture.replaceJob(
          parseJob({
            effects: effects.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
            jobId,
            legalEntityId: null,
            mappingVersion: 'mapping-1',
            originalPrincipalId: principalId,
            plan: { items: [{ effects, itemId, itemKey: 'item' }] },
            routeId,
            routeRevision: 'route-1',
          }),
        );
        const events: string[] = [];
        const started = yield* Deferred.make<null>();
        const independentDone = yield* Deferred.make<null>();
        let firstGroup = true;
        let activeGroups = 0;
        let maxActiveGroups = 0;
        fixture.execute((effect) =>
          Effect.gen(function* trackCatalogHeadEffect() {
            const label = effect.effectKey;
            events.push(`${label}:start`);
            if (label.startsWith('group-')) {
              activeGroups += 1;
              maxActiveGroups = Math.max(maxActiveGroups, activeGroups);
              if (firstGroup) {
                firstGroup = false;
                yield* Deferred.succeed(started, null);
              }
              yield* Deferred.await(independentDone);
              activeGroups -= 1;
              events.push(`${label}:end`);
            } else {
              yield* Deferred.await(started);
              events.push(`${label}:end`);
              yield* Deferred.succeed(independentDone, null);
            }
            return {
              effectId: effect.ref.effectId,
              owner: effect.ref.operation.moduleId,
              status: 'accepted_change' as const,
            };
          }),
        );
        yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
        expect(maxActiveGroups).toBe(1);
        expect(events.filter((event) => event.endsWith(':start'))).toHaveLength(3);
        const groupStarts = events.filter((event) => event.startsWith('group-') && event.endsWith(':start'));
        expect(groupStarts).toHaveLength(2);
        const first = groupStarts.at(0)?.slice(0, -':start'.length) ?? '';
        const second = groupStarts.at(1)?.slice(0, -':start'.length) ?? '';
        expect(events.indexOf('independent:start')).toBeGreaterThan(events.indexOf(`${first}:start`));
        expect(events.indexOf('independent:end')).toBeLessThan(events.indexOf(`${first}:end`));
        expect(events.indexOf(`${second}:start`)).toBeGreaterThan(events.indexOf(`${first}:end`));
        expect(fixture.claimed).toHaveLength(3);
      }),
  );

  it.effect('rewrites the job staff entry once per delivery with its final phase', () =>
    Effect.gen(function* staffEntryFollowsDelivery() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        effects: initialJob.effects.map((saved) => ({ ...saved, outcome: Option.none(), state: 'planned' as const })),
      });
      const statuses: string[] = [];
      fixture.staffEntries((facts) =>
        Effect.sync(() => {
          const entry = symmyJobStaffIndexEntry({
            jobId: facts.jobId,
            legalEntityId: facts.legalEntityId,
            partnerPrincipalId: facts.partnerPrincipalId,
            routeKey: Option.getOrUndefined(facts.routeKey),
            status: facts.status,
            version: facts.version,
          });
          statuses.push(entry.fields.status?.value ?? '');
        }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      // Claim, settle and refresh are one delivery: the staff index sees the settled job once, not every transition.
      expect(statuses).toEqual(['completed all']);
    }),
  );

  it.effect('executes a named cross-item parent before its child regardless of array order', () =>
    Effect.gen(function* dependencyOrder() {
      const fixture = harness();
      const childItem = '10000000-0000-4000-8000-000000000020';
      const parent = pinned(siblingId, 'parent-effect');
      const child = {
        ...pinned(effectId, 'child-effect'),
        dependsOn: [{ effectKey: 'parent-effect', itemKey: 'parent-item' }],
        itemId: childItem,
      };
      fixture.replaceJob(
        parseJob({
          ...initialJob,
          effects: [
            { effect: child, outcome: null, state: 'planned', version: 0 },
            { effect: parent, outcome: null, state: 'planned', version: 0 },
          ],
          legalEntityId: null,
          plan: {
            items: [
              { effects: [child], itemId: childItem, itemKey: 'child-item' },
              { effects: [parent], itemId, itemKey: 'parent-item' },
            ],
          },
        }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([siblingId, effectId]);
      expect(fixture.job().effects.every(({ state }) => state === 'settled')).toBe(true);
    }),
  );

  it.effect('does not call a child owner when its exact parent effect was rejected', () =>
    Effect.gen(function* rejectedDependency() {
      const fixture = harness();
      const parent = pinned(siblingId, 'parent');
      const child = { ...pinned(effectId, 'child'), dependsOn: ['parent'] };
      fixture.replaceJob(
        parseJob({
          ...initialJob,
          effects: [
            { effect: child, outcome: null, state: 'planned', version: 0 },
            { effect: parent, outcome: null, state: 'planned', version: 0 },
          ],
          legalEntityId: null,
          plan: { items: [{ effects: [child, parent], itemId, itemKey: 'item' }] },
        }),
      );
      fixture.execute((effect) =>
        Effect.succeed({ effectId: effect.ref.effectId, owner: 'integration.symmy', status: 'denied' }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([siblingId]);
      expect(Option.getOrUndefined(fixture.job().effects[0]?.outcome ?? Option.none())).toEqual({
        owner: 'integration.symmy',
        reason: 'missing_context',
        status: 'unsupported',
      });
    }),
  );
  it.effect('does not send a completion callback for a retention-only policy', () =>
    Effect.gen(function* retentionOnly() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        lifecyclePolicy: Schema.decodeUnknownSync(SymmyExecutionJobSchema.fields.lifecyclePolicy)({
          policyId: 'retention-policy',
          revision: '1',
        }),
      });
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.notified()).toBe(0);
    }),
  );
  it.effect('retries a requested failed callback without running settled owner effects again', () =>
    Effect.gen(function* callbackRetry() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        lifecyclePolicy: Schema.decodeUnknownSync(SymmyExecutionJobSchema.fields.lifecyclePolicy)({
          notificationRequested: true,
          policyId: 'retention-policy',
          revision: '1',
        }),
      });
      fixture.notificationFails(true);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed).toHaveLength(1);
      fixture.notificationFails(false);
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed).toHaveLength(1);
      expect(fixture.notified()).toBe(2);
    }),
  );
  for (const stamped of [false, true]) {
    it.effect(
      stamped
        ? 'preserves indeterminate original work after an executor pin despite a later invalid result'
        : 'settles a finite invalid command with no durable owner attempt as unsupported',
      () =>
        Effect.gen(function* definitiveInvalid() {
          const fixture = harness();
          const raw = Schema.encodeSync(SymmyExecutionJobSchema)(initialJob);
          const effect = {
            ...pinned(effectId, 'effect'),
            intent: {
              _tag: 'CatalogCreateProduct',
              payload: {
                name: 'Internal fixture Product',
                sourceCorrelation: {
                  issuerId: 'internal',
                  mappingRevision: 'mapping-1',
                  recordId: 'fixture-record',
                  recordNamespace: 'internal',
                  routeScope: routeId,
                },
              },
            },
          };
          const state = { effect, outcome: null, state: 'planned', version: 0 };
          const selectedState = stamped ? { ...state, ownerExecutorPrincipalId: systemId } : state;
          fixture.replaceJob(
            parseJob({
              ...raw,
              effects: [raw.effects[0], selectedState],
              plan: { items: [{ effects: [pinned(siblingId, 'sibling'), effect], itemId, itemKey: 'item' }] },
            }),
          );
          fixture.execute(() =>
            Effect.fail(
              new SymmyJobWorkerError({
                code: 'symmy_job_worker_invalid',
                reason: 'Fixture finite command rejected before dispatch',
              }),
            ),
          );
          if (stamped) {
            yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
            expect(fixture.job().effects[1]?.state).toBe('indeterminate');
          } else {
            yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
            expect(fixture.job().effects[1]?.state).toBe('settled');
            expect(Option.getOrUndefined(fixture.job().effects[1]?.outcome ?? Option.none())).toMatchObject({
              reason: 'missing_context',
              status: 'unsupported',
            });
          }
          expect(fixture.job().effects[0]?.state).toBe('settled');
        }),
    );
  }

  const originalParent = {
    effect: {
      ...pinned(siblingId, 'parent'),
      ref: {
        ...pinned(siblingId, 'parent').ref,
        operation: {
          ...operation,
          entrypointKey: 'integration.symmy.fixture-parent',
        },
      },
    },
    outcome: { effectId: siblingId, owner: operation.moduleId, status: 'accepted_change' },
    ownerAuthContextRef: 'fixture-original-parent-authorization',
    ownerExecutorPrincipalId: systemId,
    ownerInvocationId: '10000000-0000-4000-8000-0000000000ee',
    ownerRequestHash: 'b'.repeat(64),
    state: 'settled',
    version: 2,
  };
  const dependentAxes = {
    ...pinned(effectId, 'dependent-axes'),
    dependsOn: ['parent'],
  };
  const parentQuery = {
    actionKey: originalParent.effect.ref.operation.entrypointKey,
    idempotencyKey: siblingId,
    originalPrincipalId: systemId,
    requestHash: originalParent.ownerRequestHash,
  };
  const { dependsOn: _declaredParent, ...undeclaredAxes } = dependentAxes;
  type DependencyChild = typeof dependentAxes | typeof undeclaredAxes;
  const dependencyJob = (
    parent: { readonly effect: typeof originalParent.effect } = originalParent,
    child: DependencyChild = dependentAxes,
  ) =>
    parseJob({
      ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
      effects: [{ effect: child, outcome: null, state: 'planned', version: 0 }, parent],
      plan: { items: [{ effects: [child, parent.effect], itemId, itemKey: 'item' }] },
    });
  const acceptedOutcome = Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
    effectId,
    owner: operation.moduleId,
    status: 'accepted_change',
  });

  it.effect('reads the original parent invocation through a declared, settled dependency', () =>
    Effect.gen(function* readDeclaredDependency() {
      const fixture = harness();
      fixture.replaceJob(dependencyJob(originalParent, { ...dependentAxes }));
      fixture.execute((_effect, _pin, input) =>
        Effect.gen(function* executeDependentAxes() {
          const original = yield* input.readOriginalActionInvocation(parentQuery);
          expect(Option.getOrUndefined(original)?.status).toBe('succeeded');
          return acceptedOutcome;
        }),
      );
      fixture.readOriginal(() =>
        Effect.succeed(Option.some({ actionInvocationId: originalParent.ownerInvocationId, status: 'succeeded' })),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.originalReads).toEqual([
        {
          ...parentQuery,
          authContextRef: originalParent.ownerAuthContextRef,
        },
      ]);
      expect(fixture.job().effects.map(({ state }) => state)).toEqual(['settled', 'settled']);
    }),
  );

  it.effect('keeps the current effect identity readable while refusing undeclared and altered owner tuples', () =>
    Effect.gen(function* refuseOriginalInvocationBypass() {
      const cases = [
        {
          child: undeclaredAxes,
          label: 'undeclared sibling',
          query: parentQuery,
        },
        {
          child: dependentAxes,
          label: 'wrong action key',
          query: { ...parentQuery, actionKey: dependentAxes.ref.operation.entrypointKey },
        },
        {
          child: dependentAxes,
          label: 'wrong request hash',
          query: { ...parentQuery, requestHash: 'c'.repeat(64) },
        },
        {
          child: dependentAxes,
          label: 'wrong original principal',
          query: { ...parentQuery, originalPrincipalId: '10000000-0000-4000-8000-0000000000cc' },
        },
      ];
      for (const { child, label, query } of cases) {
        const fixture = harness();
        fixture.replaceJob(dependencyJob(originalParent, child));
        let failure: string | undefined;
        fixture.execute((_effect, _pin, input) =>
          Effect.gen(function* tryUndocumentedParent() {
            const result = yield* Effect.result(input.readOriginalActionInvocation(query));
            if (Result.isFailure(result)) {
              failure = result.failure.code;
            }
            return acceptedOutcome;
          }),
        );
        const result = yield* Effect.result((yield* fixture.makeWorker()).execute({ jobId }, context));
        expect(Result.isSuccess(result), label).toBe(true);
        expect(failure, label).toBe('symmy_job_worker_unavailable');
        expect(fixture.originalReads, label).toEqual([]);
      }

      const unavailableParents = [
        { ...originalParent, outcome: null, state: 'indeterminate', version: 1 },
        { ...originalParent, outcome: { effectId: siblingId, owner: operation.moduleId, status: 'denied' } },
      ];
      for (const parent of unavailableParents) {
        const fixture = harness();
        fixture.replaceJob(dependencyJob());
        let failure: string | undefined;
        fixture.execute((_effect, _pin, input) =>
          Effect.gen(function* tryUnavailableParent() {
            fixture.replaceJob(dependencyJob(parent));
            const result = yield* Effect.result(input.readOriginalActionInvocation(parentQuery));
            if (Result.isFailure(result)) {
              failure = result.failure.code;
            }
            return acceptedOutcome;
          }),
        );
        yield* Effect.result((yield* fixture.makeWorker()).execute({ jobId }, context));
        expect(failure).toBe('symmy_job_worker_unavailable');
        expect(fixture.originalReads).toEqual([]);
      }

      const current = harness();
      const currentEffect = undeclaredAxes;
      current.replaceJob(
        parseJob({
          ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
          effects: [
            {
              effect: currentEffect,
              outcome: null,
              ownerAuthContextRef: originalParent.ownerAuthContextRef,
              ownerExecutorPrincipalId: systemId,
              ownerInvocationId: originalParent.ownerInvocationId,
              ownerRequestHash: originalParent.ownerRequestHash,
              state: 'planned',
              version: 0,
            },
          ],
          plan: { items: [{ effects: [currentEffect], itemId, itemKey: 'item' }] },
        }),
      );
      current.execute((_effect, _pin, input) =>
        Effect.gen(function* readCurrent() {
          const original = yield* input.readOriginalActionInvocation({
            ...parentQuery,
            actionKey: currentEffect.ref.operation.entrypointKey,
            idempotencyKey: effectId,
          });
          expect(Option.getOrUndefined(original)?.status).toBe('succeeded');
          return acceptedOutcome;
        }),
      );
      current.readOriginal(() =>
        Effect.succeed(Option.some({ actionInvocationId: originalParent.ownerInvocationId, status: 'succeeded' })),
      );
      yield* (yield* current.makeWorker()).execute({ jobId }, context);
      expect(current.originalReads).toHaveLength(1);
    }),
  );
});
