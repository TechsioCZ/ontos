import { createHash } from 'node:crypto';

import {
  OutboxWake,
  OutboxWorkerDeferred,
  OutboxWorkerTenantScope,
  OutboxWorkerTenantScopeError,
} from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerTenantScopeView } from '@app/core-runtime/outbox/worker';
import { NodeCrypto } from '@effect/platform-node';
import type { OutboxWorkerHandlerContext, ScopedRoutineInvoker } from '@app/core-runtime';
import { trustResolvedSystemPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import {
  Layer,
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Logger,
  Option,
  Predicate,
  Ref,
  References,
  Result,
  Schema,
} from 'effect';
import type { Context } from 'effect';
import { TestClock } from 'effect/testing';
import { FetchHttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { BULK_OWNER_ACTION_ITEM_LIMIT } from '@app/shared-contracts/bulk-owner-action';
import { summarizeSymmyItemOutcome, SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { SymmyJobNotification, SymmyJobNotificationError } from '../../src/services/symmy-job-notification.service.ts';
import { SymmyJobNotificationStore } from '../../src/services/symmy-job-notification-store.ts';
import { accessDecisionUnavailable } from '../../../../packages/core-runtime/src/access/decision/errors.ts';
import type { SymmyJobCompletionNotification } from '../../shared/domain/symmy-job-notification.ts';
import { assert, describe, expect, it } from 'effect-rstest';

import {
  SymmyExecutionEffectStateSchema,
  SymmyExecutionJobSchema,
  SymmyFixtureExecutionPlanSchema,
  SymmyOwnerCallSchema,
  SymmyOwnerReceiptSchema,
} from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyEffectClaim,
  SymmyExecutionEffectStateUpdate,
  SymmyExecutionOutcome,
  SymmyPinnedEffect,
  SymmyExecutionJob,
  SymmyJobStaffFacts,
  SymmyOwnerReceipt,
} from '../../shared/domain/symmy-job-execution.ts';
import { symmyAdmissionUnits, symmyCustomerPlanItems } from '../../shared/domain/symmy-admission-units.ts';
import { symmyBulkOwnerOperationOf } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import { SymmyPriceBatchSchema } from '../../shared/domain/symmy-price-batch.ts';
import { SymmyRequestTenantSchema } from '../../shared/domain/symmy-price-list-batch.ts';
import { buildSymmyPriceBatchPlan } from '../../src/persistence/symmy-price-batch-plan.ts';
import { SymmyCustomerRowsSchema } from '../../shared/domain/symmy-customer-batch.ts';
import { buildSymmyCustomerPlan, symmyCustomerPlannedOperations } from '../../src/persistence/symmy-customer-plan.ts';
import type {
  SymmyCallClaim,
  SymmyComparedStep,
  SymmyNewerJobVerdict,
  symmyJobExecutionStore,
} from '../../src/persistence/symmy-job-execution-store.ts';
import {
  SymmyJobExecutionStoreError,
  projectSymmyExecutionJob,
} from '../../src/persistence/symmy-job-execution-store.ts';
import { symmyJobStaffIndexEntry } from '../../src/services/symmy-staff-index.service.ts';
import { isRetryableOwnerFailure, symmyJobWorkerUnavailable } from '../../src/services/symmy-job-worker-error.ts';
import { symmyJobRetryPolicy } from '../../src/services/symmy-worker-identity.service.ts';
import {
  collectSymmyWorkerDefectFrames,
  makeSymmyJobWorker,
  SymmyJobWorkerError,
  SymmyEffectAdapters,
  SymmyWorkerIdentity,
  SymmyJobExecutionPersistence,
  mergeSymmyWaveSnapshot,
} from '../../src/services/symmy-job-worker.service.ts';
import type {
  SymmyBulkEffectAdapter,
  SymmyBulkOwnerAnswer,
  SymmyBulkOwnerCallInput,
  SymmyBulkOwnerReply,
} from '../../src/services/symmy-effect-adapters.service.ts';
import type {
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
  SymmyOriginalEffectRecovery,
} from '../../src/services/symmy-job-worker.service.ts';

import { readinessOperations } from '../../src/persistence/symmy-product-plan.ts';
import { measureProductThroughput, smallPricedProductJob } from '../support/symmy-product-throughput.fixture.ts';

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
const priceEffect = (id = effectId, key = 'effect', currencyCode = 'CZK') => {
  const unitRef = priceFixtureRef(
    'commerce.catalog',
    'commerce.catalog.product-unit',
    '10000000-0000-4000-8000-000000000024',
  );
  const amount = { amount: '25', currencyCode };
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
          currencyCode,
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

const claimMode = (state: string): SymmyCallClaim['mode'] => {
  if (state === 'planned' || state === 'blocked') {
    return 'execute';
  }
  return state === 'settled' ? 'settled' : 'recover';
};

const ownerCallOf = (effectIds: readonly string[], idempotencyKey = jobId) =>
  Schema.decodeUnknownEffect(SymmyOwnerCallSchema)({ effectIds, idempotencyKey });
type PinCall = ReturnType<typeof symmyJobExecutionStore>['pinCall'];
/**
 * Whether `pin_symmy_owner_call` takes these pins: the whole call in its order while nothing of it is pinned, and
 * afterwards any distinct effects of it that this claim holds under exactly the same call and request.
 */
const pinsAccepted = (
  effects: SymmyExecutionJob['effects'],
  { authContextRef, executorPrincipalId, ownerCall, requestHash }: Parameters<PinCall>[2],
  pins: Parameters<PinCall>[3],
): boolean => {
  const saved = new Map<string, (typeof effects)[number]>(effects.map((entry) => [entry.effect.ref.effectId, entry]));
  const { effectIds, idempotencyKey } = ownerCall;
  const pinnedIds = pins.map((pin): string => pin.effectId);
  const callIds = new Set<string>(effectIds);
  const operations = new Set(effectIds.map((id) => JSON.stringify(saved.get(id)?.effect.ref.operation)));
  return (
    pins.length > 0 &&
    callIds.size === effectIds.length &&
    effectIds.every((id) => saved.has(id)) &&
    operations.size === 1 &&
    new Set(pinnedIds).size === pinnedIds.length &&
    pins.every((pin) => {
      const entry = saved.get(pin.effectId);
      if (entry?.state !== 'attempting' || entry.version !== pin.version || !callIds.has(pin.effectId)) {
        return false;
      }
      const executor = Option.getOrUndefined(entry.ownerExecutorPrincipalId ?? Option.none());
      const hash = Option.getOrUndefined(entry.ownerRequestHash ?? Option.none());
      const authority = Option.getOrUndefined(entry.ownerAuthContextRef ?? Option.none());
      const call = Option.getOrUndefined(entry.ownerCall ?? Option.none());
      if (executor !== undefined && executor !== executorPrincipalId) {
        return false;
      }
      return hash === undefined && authority === undefined && call === undefined
        ? pinnedIds.join(',') === effectIds.join(',')
        : hash === requestHash &&
            authority === authContextRef &&
            call?.idempotencyKey === idempotencyKey &&
            call.effectIds.join(',') === effectIds.join(',');
    })
  );
};

/**
 * What OutboxWorkerTenantScope spends on every transaction around the engine's own statements: BEGIN, the composition
 * fence lock, the authority read, the scope settings, the tenant read and COMMIT.
 */
const scopeStatements = 6;

const harness = () => {
  let job = initialJob;
  let jobPresent = true;
  let outageAfterExecutions = Number.POSITIVE_INFINITY;
  let fullLoads = 0;
  let effectReads = 0;
  let systemEligibilityReads = 0;
  let originalEligibilityReads = 0;
  let authorityReads = 0;
  let stateRefreshes = 0;
  let stateRefreshRows = 0;
  /**
   * What fails the first transaction that reads every state: the read itself, the commit after it, or only the answer to
   * that commit, which the ledger did apply.
   */
  let refreshOutage: 'acknowledgement' | 'commit' | 'none' | 'read' = 'none';
  /** How long a transaction that wrote something takes to commit. */
  let commitDelay: Duration.Input = 0;
  /** The effects still being attempted at each read of every state. */
  const attemptingAtRefresh: number[] = [];
  let beforeNextRefresh: ((current: SymmyExecutionJob) => SymmyExecutionJob) | null = null;
  let beforeNextClaim: ((current: SymmyExecutionJob) => SymmyExecutionJob) | null = null;
  const movedBeforeClaim = () => {
    job = beforeNextClaim?.(job) ?? job;
    beforeNextClaim = null;
  };
  let transactions = 0;
  let statements = 0;
  /** Whether a failed transaction restores the job, as the database does. Only for deliveries of one effect at a time. */
  let atomic = false;
  let receiptAccepted = true;
  let settleFails = false;
  /** Effects whose claim the ledger no longer accepts when they settle. */
  const lostClaims = new Set<string>();
  const settleOrder: string[] = [];
  let originalEligible = true;
  let systemEligible = true;
  let routeEligible = true;
  let orderReady = true;
  /** Whether an older job that names a record of this one is still open. */
  let olderJobOpen = false;
  /** The steps a newer job has overtaken. */
  const supersededSteps = new Set<string>();
  /** The steps a newer job has started on and not ended yet. */
  const undecidedSteps = new Set<string>();
  /** What the claim makes of one effect: held by another delivery, waiting for an earlier order, or refused for good. */
  const lineage = new Map<string, 'busy' | 'free' | 'waiting' | 'refused'>();
  let notified = 0;
  let notificationFails = false;
  let requestReads = 0;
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
  const holdsClaim = (heldId: string) =>
    !lostClaims.has(heldId) &&
    job.effects.some(({ effect, state }) => effect.ref.effectId === heldId && state === 'attempting');
  const bulkStore: Pick<ReturnType<typeof symmyJobExecutionStore>, 'answerCall' | 'claimCall' | 'pinCall'> = {
    answerCall: (_job, _token, proof, answers) =>
      Effect.gen(function* applyAnswers() {
        statements += 1;
        if (
          settleFails ||
          answers.some((answer) => !answer.release && Option.isSome(answer.receipt) && !receiptAccepted)
        ) {
          return yield* new SymmyJobExecutionStoreError({ code: 'unavailable' });
        }
        // As the routine does: every answer needs the live claim of its effect, or the whole call is refused.
        if (answers.some((answer) => !holdsClaim(answer.effectId))) {
          return yield* new SymmyJobExecutionStoreError({ code: 'unavailable' });
        }
        const byId = new Map(answers.map((answer) => [answer.effectId, answer]));
        job = {
          ...job,
          effects: job.effects.map((saved) => {
            const { effectId: id } = saved.effect.ref;
            const answer = byId.get(id);
            if (answer === undefined) {
              return saved;
            }
            expect(Option.getOrThrow(saved.ownerCall ?? Option.none()).idempotencyKey).toBe(proof.idempotencyKey);
            expect(answer.version).toBe(saved.version);
            const version = saved.version + 1;
            if (answer.release) {
              return {
                ...saved,
                outcome: Option.some({
                  effectId: id,
                  owner: saved.effect.ref.operation.moduleId,
                  status: 'unavailable' as const,
                }),
                ownerAuthContextRef: Option.none(),
                ownerCall: Option.none(),
                ownerExecutorPrincipalId: Option.none(),
                ownerInvocationId: Option.none(),
                ownerRequestHash: Option.none(),
                state: 'indeterminate',
                version,
              };
            }
            return {
              ...saved,
              outcome: Option.some(answer.outcome),
              ownerInvocationId: answer.invocationId ?? Option.none(),
              ownerReceipt: answer.receipt,
              state: 'settled',
              version,
            };
          }),
        };
        return yield* Effect.void;
      }),
    claimCall: (_job, ids) =>
      Effect.sync(() => {
        statements += 1;
        movedBeforeClaim();
        claimed.push(...ids);
        const wanted = new Set(ids);
        const modes = new Map(job.effects.map(({ effect, state }) => [effect.ref.effectId, claimMode(state)]));
        job = {
          ...job,
          effects: job.effects.map((saved) => {
            const id = saved.effect.ref.effectId;
            return !wanted.has(id) || lineage.get(id) === 'busy' || saved.state === 'settled'
              ? saved
              : { ...saved, outcome: Option.none(), state: 'attempting', version: saved.version + 1 };
          }),
        };
        const rows = new Map<string, SymmyCallClaim>();
        for (const saved of job.effects.toReversed()) {
          const id = saved.effect.ref.effectId;
          if (wanted.has(id)) {
            const mode = lineage.get(id) === 'busy' ? 'busy' : modes.get(id);
            rows.set(id, { active: routeEligible, effect_id: id, mode: mode ?? 'blocked', saved: Option.some(saved) });
          }
        }
        return rows;
      }),
    pinCall: (_job, _token, identity, pins) =>
      Effect.gen(function* applyPins() {
        statements += 1;
        if (!pinsAccepted(job.effects, identity, pins)) {
          return yield* new SymmyJobExecutionStoreError({ code: 'unavailable' });
        }
        const byId = new Map(pins.map((pin) => [pin.effectId, pin]));
        job = {
          ...job,
          effects: job.effects.map((saved) => {
            const pin = byId.get(saved.effect.ref.effectId);
            if (pin === undefined) {
              return saved;
            }
            return {
              ...saved,
              ownerAuthContextRef: Option.some(identity.authContextRef),
              ownerCall: Option.some(identity.ownerCall),
              ownerExecutorPrincipalId: Schema.decodeUnknownSync(
                SymmyExecutionEffectStateSchema.fields.ownerExecutorPrincipalId,
              )(identity.executorPrincipalId),
              ownerRequestHash: Option.some(identity.requestHash),
              resolvedEffect: Option.isSome(pin.resolved) ? pin.resolved : (saved.resolvedEffect ?? Option.none()),
            };
          }),
        };
        return yield* Effect.void;
      }),
  };
  const store = {
    ...bulkStore,
    canExecute: () =>
      Effect.sync(() => {
        authorityReads += 1;
        statements += 1;
        return routeEligible;
      }),
    claim: (_jobId: string, claimedId: string): Effect.Effect<SymmyEffectClaim> =>
      Effect.sync(() => {
        claimed.push(claimedId);
        statements += 1;
        movedBeforeClaim();
        const entry = job.effects.find(({ effect }) => effect.ref.effectId === claimedId);
        if (entry === undefined) {
          return { effect: Option.none(), mode: 'blocked', version: 0 };
        }
        if (entry.state === 'settled') {
          return { effect: Option.some(entry.effect), mode: 'settled', version: entry.version };
        }
        if (lineage.get(claimedId) === 'busy') {
          return { effect: Option.some(entry.effect), mode: 'busy', version: entry.version };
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
        statements += 1;
        return executed.length >= outageAfterExecutions
          ? Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }))
          : Effect.succeed(jobPresent ? Option.some(job) : Option.none());
      }),
    markBlocked: (_jobId: string, markedId: string) =>
      Effect.sync(() => {
        statements += 1;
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
        statements += 1;
        if (!holdsClaim(markedId)) {
          return false;
        }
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
    nextJobInTurn: () => Effect.succeedNone,
    readEffect: (_jobId: string, markedId: string) =>
      Effect.suspend(() => {
        effectReads += 1;
        statements += 1;
        if (executed.length >= outageAfterExecutions) {
          return Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }));
        }
        const entry = jobPresent
          ? job.effects.find((candidate) => candidate.effect.ref.effectId === markedId)
          : undefined;
        return Effect.succeed(entry === undefined ? Option.none() : Option.some(entry));
      }),
    readEffectStates: (
      _jobId: string,
      known: ReadonlyMap<string, number>,
    ): Effect.Effect<Option.Option<readonly SymmyExecutionEffectStateUpdate[]>, SymmyJobExecutionStoreError> =>
      Effect.suspend(() => {
        statements += 1;
        if (beforeNextRefresh !== null) {
          job = beforeNextRefresh(job);
          beforeNextRefresh = null;
        }
        stateRefreshes += 1;
        stateRefreshRows += jobPresent ? job.effects.length : 0;
        attemptingAtRefresh.push(job.effects.filter(({ state }) => state === 'attempting').length);
        if (refreshOutage === 'read') {
          refreshOutage = 'none';
          return Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }));
        }
        if (executed.length >= outageAfterExecutions) {
          return Effect.fail(new SymmyJobExecutionStoreError({ code: 'unavailable' }));
        }
        return Effect.succeed(
          jobPresent
            ? Option.some(
                job.effects.map((saved) => {
                  const { effect, outcome, state, version } = saved;
                  const update = { effectId: effect.ref.effectId, outcome, state, version };
                  const knownVersion = known.get(effect.ref.effectId);
                  return knownVersion === undefined || knownVersion === version ? update : { ...update, full: saved };
                }),
              )
            : Option.none(),
        );
      }),
    readOutcomes: () => Effect.die('A request that is one job is reported from the job itself'),
    readRequest: () =>
      Effect.sync(() => {
        requestReads += 1;
        statements += 1;
        return { state: 'SINGLE' as const };
      }),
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
        statements += 1;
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
        statements += 1;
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
        statements += 1;
        if (!receiptAccepted) {
          return false;
        }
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
        // The executor pin and the request pin are two routines.
        statements += 2;
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved.effect.ref.effectId === markedId
              ? {
                  ...saved,
                  ownerAuthContextRef: Option.some(identity.authContextRef),
                  ownerCall: Option.fromUndefinedOr(identity.ownerCall),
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
        statements += 1;
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved.effect.ref.effectId === markedId ? { ...saved, resolvedEffect: Option.some(effect) } : saved,
          ),
        };
        return true;
      }),
    releaseOwnerCall: (_jobId: string, releasedId: string) =>
      Effect.sync(() => {
        statements += 1;
        job = {
          ...job,
          effects: job.effects.map((saved) =>
            saved.effect.ref.effectId === releasedId
              ? {
                  ...saved,
                  outcome: Option.some({
                    effectId: saved.effect.ref.effectId,
                    owner: saved.effect.ref.operation.moduleId,
                    status: 'unavailable' as const,
                  }),
                  ownerAuthContextRef: Option.none(),
                  ownerCall: Option.none(),
                  ownerExecutorPrincipalId: Option.none(),
                  ownerInvocationId: Option.none(),
                  ownerRequestHash: Option.none(),
                  state: 'indeterminate',
                  version: saved.version + 1,
                }
              : saved,
          ),
        };
        return true;
      }),
    settle: (_jobId: string, settledId: string, _token: string, _version: number, outcome: SymmyExecutionOutcome) =>
      Effect.sync(() => {
        statements += 1;
        settleOrder.push(settledId);
        if (settleFails || !holdsClaim(settledId)) {
          return false;
        }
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
    supersededSteps: (_jobId: string, steps: readonly SymmyComparedStep[]) =>
      Effect.sync(() => {
        statements += 1;
        const verdicts = new Map<string, SymmyNewerJobVerdict>();
        for (const step of steps) {
          if (supersededSteps.has(step.effectId)) {
            verdicts.set(step.effectId, 'overtaken');
          } else if (undecidedSteps.has(step.effectId)) {
            verdicts.set(step.effectId, 'undecided');
          }
        }
        return verdicts;
      }),
    waitsForOlder: () =>
      Effect.sync(() => {
        statements += 1;
        return olderJobOpen;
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
      statements += scopeStatements;
      const before = job;
      const refreshesBefore = stateRefreshes;
      let applied = false;
      return observe({
        completionPublisher: { publish: () => Effect.die('Completion belongs to Core delivery') },
        readOriginalActionInvocation: (query) =>
          Effect.suspend(() => {
            originalReads.push(query);
            statements += 1;
            return readOriginal(query);
          }),
        readWorkloadPrincipalEligibility: ({ kind }) =>
          Effect.sync(() => {
            statements += 1;
            if (kind === 'system') {
              systemEligibilityReads += 1;
            } else {
              originalEligibilityReads += 1;
            }
            return kind === 'system' ? systemEligible : originalEligible;
          }),
        routineInvoker: unusedInvoker,
        tenantId,
      }).pipe(
        Effect.tap(() => (job === before ? Effect.void : Effect.sleep(commitDelay))),
        Effect.tap(() => {
          if (
            (refreshOutage !== 'commit' && refreshOutage !== 'acknowledgement') ||
            stateRefreshes === refreshesBefore
          ) {
            return Effect.void;
          }
          applied = refreshOutage === 'acknowledgement';
          refreshOutage = 'none';
          return Effect.fail(
            new OutboxWorkerTenantScopeError({
              code: 'outbox_worker_tenant_scope_unavailable',
              reason: 'The commit failed',
              retryable: true,
            }),
          );
        }),
        Effect.tapCause(() =>
          Effect.sync(() => {
            if (atomic && !applied) {
              job = before;
            }
          }),
        ),
      );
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
  const reported: SymmyJobCompletionNotification[] = [];
  const deliverNotification = ({ notification }: { readonly notification: SymmyJobCompletionNotification }) =>
    Effect.suspend(() => {
      notified += 1;
      reported.push(notification);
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
  const workerPlatform = Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer);
  const workerFor = (
    platform: Context.Context<Layer.Success<typeof workerPlatform>>,
    adapters: readonly SymmyEffectAdapter[],
  ) => ({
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
        Effect.provideService(OutboxWake, { advance: () => Effect.die('No job is called before its time') }),
        Effect.provideService(SymmyJobNotification, { deliver: deliverNotification }),
        Effect.provideService(SymmyJobNotificationStore, {
          claim: () => Effect.die('Unexpected native notification store'),
          settle: () => Effect.die('Unexpected native notification store'),
        }),
        Effect.provideContext(platform),
        Effect.provideService(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
      ),
  });
  const makeWorker = (adapters: readonly SymmyEffectAdapter[] = [adapter, { ...adapter, operation: priceOperation }]) =>
    Layer.build(workerPlatform).pipe(Effect.map((platform) => workerFor(platform, adapters)));
  return {
    adapter,
    atomic: (value: boolean) => {
      atomic = value;
    },
    attemptingAtRefresh,
    /** What another delivery did after this one last read the job and before its next claim. */
    beforeClaim: (transition: (current: SymmyExecutionJob) => SymmyExecutionJob) => {
      beforeNextClaim = transition;
    },
    beforeRefresh: (transition: (current: SymmyExecutionJob) => SymmyExecutionJob) => {
      beforeNextRefresh = transition;
    },
    claimed,
    commitDelay: (value: Duration.Input) => {
      commitDelay = value;
    },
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
    lineage: (claimedId: string, state: 'busy' | 'free' | 'waiting' | 'refused') => {
      lineage.set(claimedId, state);
    },
    /** The effects whose settlement the ledger refuses, as it does once another delivery took the claim over. */
    lostClaims,
    makeWorker,
    notificationFails: (value: boolean) => {
      notificationFails = value;
    },
    notified: () => notified,
    /** Every callback handed to the notification service, in order. */
    olderJobOpen: (value: boolean) => {
      olderJobOpen = value;
    },
    orderReady: (value: boolean) => {
      orderReady = value;
    },
    originalReads,
    reported,
    requestReads: () => requestReads,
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
    receiptAccepted: (value: boolean) => {
      receiptAccepted = value;
    },
    recover: (value: typeof recover) => {
      recover = value;
    },
    recovered,
    refreshOutage: (value: typeof refreshOutage) => {
      refreshOutage = value;
    },
    replaceJob: (value: SymmyExecutionJob) => {
      job = value;
    },
    routeEligible: (value: boolean) => {
      routeEligible = value;
    },
    settleFails: (value: boolean) => {
      settleFails = value;
    },
    /** Every settlement asked of the ledger one effect at a time, in order. */
    settleOrder,
    staffEntries: (value: (facts: SymmyJobStaffFacts) => Effect.Effect<void>) => {
      staffEntries = value;
    },
    stateRefreshes: () => stateRefreshes,
    stateRefreshRows: () => stateRefreshRows,
    supersededSteps,
    systemEligibilityReads: () => systemEligibilityReads,
    systemEligible: (value: boolean) => {
      systemEligible = value;
    },
    undecidedSteps,
    /** Database work of every delivery so far: tenant transactions, all their statements, and the reads among them. */
    work: () => ({ authorityReads, effectReads, originalEligibilityReads, statements, transactions }),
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

const compact = ({ effect, outcome, state, version }: SymmyExecutionJob['effects'][number]) => ({
  effectId: effect.ref.effectId,
  outcome,
  state,
  version,
});
const waveIndex = (job: SymmyExecutionJob): ReadonlyMap<string, SymmyExecutionJob['effects'][number]> =>
  new Map(job.effects.map((saved) => [saved.effect.ref.effectId, saved]));

describe('Symmy durable execution and original-effect recovery', () => {
  it.effect('rests a job and calls no owner while an older job of the same record is open, then runs it', () =>
    Effect.gen(function* olderJobFirst() {
      const fixture = harness();
      const worker = yield* fixture.makeWorker();
      fixture.olderJobOpen(true);
      const now = yield* Clock.currentTimeMillis;
      const waiting = yield* worker.execute({ jobId }, context).pipe(Effect.flip);
      assert(Schema.is(OutboxWorkerDeferred)(waiting));
      expect(waiting.wakeAtMs).toBe(now + 60_000);
      expect(fixture.claimed).toEqual([]);
      expect(fixture.executed).toHaveLength(0);
      fixture.olderJobOpen(false);
      yield* worker.execute({ jobId }, context);
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([effectId]);
      // Everything of it is written now, so it waits for nobody any more.
      fixture.olderJobOpen(true);
      yield* worker.execute({ jobId }, context);
      expect(fixture.executed).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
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
          ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
            ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
              ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
          ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
            ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
            ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
          ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
          ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
      expect(fixture.effectReads()).toBe(0);
      // The admitted job is loaded once; the wave refresh reads only compact effect states.
      expect(fixture.fullLoads()).toBe(1);
      expect(fixture.systemEligibilityReads()).toBe(1);
    }),
  );

  const plannedJob = (effects: readonly ReturnType<typeof pinned>[]) =>
    parseJob({
      ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
      effects: effects.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
      plan: { items: [{ effects, itemId, itemKey: 'item' }] },
    });
  const eightEffects = Array.from({ length: 8 }, (_, index) =>
    pinned(`10000000-0000-4000-8000-00000000010${index}`, `effect-${index}`),
  );
  /** A job of `count` items, each a chain of four effects, that counts how often the key of a plan item is read. */
  const countedImportJob = (count: number) => {
    let reads = 0;
    const items = Array.from({ length: count }, (_, item) => {
      const id = (part: number) => `10000000-0000-4000-8000-1${String(item * 10 + part).padStart(11, '0')}`;
      const effects = ['create', 'name', 'confirm', 'activate'].map((key, part, keys) => ({
        ...pinned(id(part), key),
        dependsOn: keys.slice(Math.max(0, part - 1), part),
        itemId: id(9),
      }));
      return { effects, itemId: id(9), itemKey: `product-${item}` };
    });
    const job = parseJob({
      ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
      effects: items.flatMap(({ effects }) =>
        effects.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
      ),
      plan: { items },
    });
    const [firstItem, ...otherItems] = job.plan.items;
    const counted = (item: typeof firstItem): typeof firstItem => ({
      ...item,
      get itemKey() {
        reads += 1;
        return item.itemKey;
      },
    });
    const plan: typeof job.plan = { ...job.plan, items: [counted(firstItem), ...otherItems.map(counted)] };
    return { job: { ...job, plan }, reads: () => reads };
  };
  const committedInvocationId = '10000000-0000-4000-8000-0000000000ee';
  const ownerReceipt: SymmyOwnerReceipt = Schema.decodeUnknownSync(SymmyOwnerReceiptSchema)({
    _tag: 'PartyCreated',
    partyRef: {
      moduleId: 'party.registry',
      resourceId: '10000000-0000-4000-8000-0000000000dd',
      resourceType: 'party.registry.party',
      tenantId,
    },
  });
  /** What an owner adapter asks of the engine around one write: its pins, the Core proof of the call and a receipt. */
  const ownerWrite =
    (records: { readonly receipt: boolean; readonly resolved: boolean }) =>
    (
      effect: SymmyPinnedEffect,
      pin: SymmyEffectAdapterInput['recordOwnerRequest'],
      input: SymmyEffectAdapterInput,
    ): Effect.Effect<SymmyExecutionOutcome, SymmyJobWorkerError> =>
      Effect.gen(function* callOwner() {
        if (records.resolved) {
          yield* input.recordResolvedEffect(effect);
        }
        yield* pinOriginalRequest(pin);
        const original = yield* input.readOriginalActionInvocation({
          actionKey: effect.ref.operation.entrypointKey,
          idempotencyKey: effect.ref.effectId,
          originalPrincipalId: systemId,
          requestHash: 'a'.repeat(64),
        });
        const invocationId = Option.getOrUndefined(original)?.actionInvocationId;
        if (invocationId === undefined) {
          return yield* unavailable();
        }
        yield* input.recordInvocationId(invocationId);
        if (records.receipt) {
          yield* input.recordOwnerReceipt(ownerReceipt);
        }
        return yield* defaultExecute(effect);
      });
  const committedOriginal: OriginalActionInvocationRead = () =>
    Effect.succeed(Option.some({ actionInvocationId: committedInvocationId, status: 'succeeded' }));

  it.effect('counts the transactions and statements the engine spends around the owner writes of a job', () =>
    Effect.gen(function* ownerWriteWork() {
      const one = eightEffects.slice(0, 1);
      const update = { receipt: false, resolved: false };
      const dependentCreate = { receipt: true, resolved: true };
      // `before` is what the same delivery spent when every fact, the authority and the claim had its own transaction.
      // Load, system eligibility, wave refresh, staff entry and the call of the next job are five transactions of every delivery.
      const cases = [
        // Per update: claim with authority, request pins, proof with its invocation, outcome.
        {
          after: { statements: 65, transactions: 9 },
          before: { statements: 73, transactions: 10 },
          effects: one,
          records: update,
        },
        {
          after: { statements: 282, transactions: 37 },
          before: { statements: 395, transactions: 52 },
          effects: eightEffects,
          records: update,
        },
        // A dependent create also stores its resolved command, with the pins, and its receipt, with the outcome.
        {
          after: { statements: 67, transactions: 9 },
          before: { statements: 87, transactions: 12 },
          effects: one,
          records: dependentCreate,
        },
        {
          after: { statements: 298, transactions: 37 },
          before: { statements: 507, transactions: 68 },
          effects: eightEffects,
          records: dependentCreate,
        },
      ];
      for (const { after, before, effects, records } of cases) {
        const fixture = harness();
        fixture.replaceJob(plannedJob(effects));
        fixture.readOriginal(committedOriginal);
        fixture.execute(ownerWrite(records));
        yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
        expect(fixture.executed).toHaveLength(effects.length);
        for (const saved of fixture.job().effects) {
          expect(saved.state).toBe('settled');
          expect(Option.getOrUndefined(saved.ownerInvocationId ?? Option.none())).toBe(committedInvocationId);
          expect(Option.isSome(saved.ownerReceipt ?? Option.none())).toBe(records.receipt);
          expect(Option.isSome(saved.resolvedEffect ?? Option.none())).toBe(records.resolved);
        }
        expect(fixture.work()).toMatchObject(after);
        expect(after.statements).toBeLessThan(before.statements);
        expect(after.transactions).toBeLessThan(before.transactions);
      }
    }),
  );

  const childrenOfEight = eightEffects.map((parent, index) => ({
    ...pinned(`10000000-0000-4000-8000-00000000020${index}`, `child-${index}`),
    dependsOn: [parent.effectKey],
  }));

  /** What an owner answers when its request pool is exhausted, and when it cannot tell whether it committed. */
  const ownerOverloaded = { _tag: 'FixtureUnavailableProblem', retryable: true, status: 503 };
  const commitIndeterminate = { _tag: 'FixtureCommitIndeterminateProblem', retryCommand: false, status: 503 };
  const [refusedEffect, ...siblingEffects] = eightEffects;
  const refusedId = refusedEffect?.ref.effectId ?? '';
  /**
   * An owner that refuses the calls of one effect as `answers` says, in order, and accepts every other call. It keeps
   * each call with its idempotency key and its instant, and signals once every other effect was accepted.
   */
  const refusingOwner = Effect.fnUntraced(function* refusingOwner(
    fixture: ReturnType<typeof harness>,
    answers: readonly unknown[],
    others: number,
  ) {
    const calls: { readonly at: number; readonly key: string }[] = [];
    const othersDone = yield* Deferred.make<null>();
    fixture.execute((effect, pin) =>
      Effect.gen(function* answerCall() {
        yield* pinOriginalRequest(pin);
        const key = effect.ref.effectId;
        const refusal = key === refusedId ? answers[calls.filter((call) => call.key === key).length] : undefined;
        calls.push({ at: yield* Clock.currentTimeMillis, key });
        if (calls.filter((call) => call.key !== refusedId).length === others) {
          yield* Deferred.succeed(othersDone, null);
        }
        return refusal === undefined ? yield* defaultExecute(effect) : yield* symmyJobWorkerUnavailable(refusal);
      }),
    );
    fixture.recover(() => Effect.succeed({ status: 'retry_original_key' }));
    return {
      callsOf: (id: string) => calls.filter(({ key }) => key === id),
      othersDone: Deferred.await(othersDone),
    };
  });
  const refusals = (count: number) => Array.from({ length: count }, () => ownerOverloaded);

  it.effect('sends an effect its owner refused for load again within the delivery, without delaying the others', () =>
    Effect.gen(function* transientRefusals() {
      const fixture = harness();
      const children = siblingEffects.map((parent, index) => ({
        ...pinned(`10000000-0000-4000-8000-00000000030${index}`, `after-${index}`),
        dependsOn: [parent.effectKey],
      }));
      fixture.replaceJob(plannedJob([...eightEffects, ...children]));
      const owner = yield* refusingOwner(fixture, refusals(3), siblingEffects.length + children.length);
      const start = yield* Clock.currentTimeMillis;
      const delivery = yield* Effect.forkChild((yield* fixture.makeWorker()).execute({ jobId }, context));
      // The siblings and what depends on them finish while the clock stands still: nothing waits for the retry.
      yield* owner.othersDone;
      for (const { ref } of [...siblingEffects, ...children]) {
        expect(owner.callsOf(ref.effectId)).toEqual([{ at: start, key: ref.effectId }]);
      }
      yield* TestClock.adjust('12 seconds');
      yield* Fiber.join(delivery);

      const calls = owner.callsOf(refusedId);
      expect(calls).toHaveLength(4);
      const pauses = calls.slice(1).map(({ at }, index) => at - (calls[index]?.at ?? 0));
      for (const [index, pause] of pauses.entries()) {
        expect(pause).toBeGreaterThanOrEqual(250 * 2 ** index);
        expect(pause).toBeLessThanOrEqual(750 * 2 ** index);
      }
      // Every call after the first went through the recovery of the original request.
      expect(fixture.recovered.map(({ ref }) => ref.effectId)).toEqual([refusedId, refusedId, refusedId]);
      expect(fixture.job().effects.every(({ state }) => state === 'settled')).toBe(true);
      expect((yield* projectSymmyExecutionJob(fixture.job())).phase).toBe('completed_all');
      expect(fixture.fullLoads()).toBe(1);
    }),
  );

  it.effect('leaves an effect to the next delivery once its owner refused every retry of this one', () =>
    Effect.gen(function* lastingRefusal() {
      const fixture = harness();
      fixture.replaceJob(plannedJob(eightEffects));
      const owner = yield* refusingOwner(fixture, refusals(5), siblingEffects.length);
      const worker = yield* fixture.makeWorker();
      const delivery = yield* Effect.forkChild(Effect.flip(worker.execute({ jobId }, context)));
      yield* owner.othersDone;
      yield* TestClock.adjust('12 seconds');
      expect(yield* Fiber.join(delivery)).toMatchObject({ code: 'symmy_job_worker_unavailable' });
      expect(owner.callsOf(refusedId)).toHaveLength(5);
      expect(fixture.job().effects[0]?.state).toBe('indeterminate');
      yield* worker.execute({ jobId }, context);
      expect(owner.callsOf(refusedId)).toHaveLength(6);
      expect(fixture.executed).toHaveLength(6 + siblingEffects.length);
      expect(fixture.job().effects.every(({ state }) => state === 'settled')).toBe(true);
    }),
  );

  it.effect('calls the owner once in a delivery when it cannot tell what became of the call', () =>
    Effect.gen(function* undecidable() {
      for (const answer of [commitIndeterminate, unavailable()]) {
        const fixture = harness();
        fixture.replaceJob(plannedJob(eightEffects));
        const owner = yield* refusingOwner(fixture, [answer], siblingEffects.length);
        yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
        expect(owner.callsOf(refusedId)).toHaveLength(1);
        expect(fixture.job().effects[0]?.state).toBe('indeterminate');
      }
    }),
  );

  it.effect('shows a call its owner did not take as running, never as unclear, and repeats it under the same key', () =>
    Effect.gen(function* refusedByOwner() {
      const fixture = harness();
      fixture.replaceJob(plannedJob(eightEffects));
      const owner = yield* refusingOwner(fixture, [...refusals(5), commitIndeterminate], siblingEffects.length);
      const worker = yield* fixture.makeWorker();
      const delivery = yield* Effect.forkChild(Effect.flip(worker.execute({ jobId }, context)));
      yield* owner.othersDone;
      yield* TestClock.adjust('12 seconds');
      yield* Fiber.join(delivery);
      expect((yield* projectSymmyExecutionJob(fixture.job())).phase).toBe('running');
      // Once the owner cannot tell whether it committed, the job says so, until the same key is answered.
      yield* Effect.flip(worker.execute({ jobId }, context));
      expect((yield* projectSymmyExecutionJob(fixture.job())).phase).toBe('indeterminate');
      yield* worker.execute({ jobId }, context);
      expect((yield* projectSymmyExecutionJob(fixture.job())).phase).toBe('completed_all');
      expect(new Set(owner.callsOf(refusedId).map(({ key }) => key)).size).toBe(1);
    }),
  );

  it.effect('settles a retry from the original call when the owner had committed it, without calling it again', () =>
    Effect.gen(function* committedWithoutReply() {
      const fixture = harness();
      fixture.replaceJob(plannedJob(eightEffects));
      const owner = yield* refusingOwner(fixture, refusals(1), siblingEffects.length);
      fixture.recover(defaultRecover);
      const delivery = yield* Effect.forkChild((yield* fixture.makeWorker()).execute({ jobId }, context));
      yield* owner.othersDone;
      yield* TestClock.adjust('1 second');
      yield* Fiber.join(delivery);
      expect(owner.callsOf(refusedId)).toHaveLength(1);
      expect(fixture.recovered).toHaveLength(1);
      expect(fixture.job().effects[0]?.state).toBe('settled');
    }),
  );

  it.effect('checks the original principal before each retry, so a revocation during the pause stops the call', () =>
    Effect.gen(function* revokedDuringPause() {
      const fixture = harness();
      fixture.replaceJob(plannedJob(eightEffects));
      const owner = yield* refusingOwner(fixture, refusals(1), siblingEffects.length);
      const delivery = yield* Effect.forkChild(Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context)));
      yield* owner.othersDone;
      fixture.originalEligible(false);
      yield* TestClock.adjust('1 second');
      yield* Fiber.join(delivery);
      expect(fixture.recovered).toHaveLength(1);
      expect(owner.callsOf(refusedId)).toHaveLength(1);
    }),
  );

  it.effect('starts no retry late in a delivery, and none on its last attempt', () =>
    Effect.gen(function* boundedRetries() {
      const late = harness();
      late.replaceJob(plannedJob(eightEffects.slice(0, 1)));
      const called = yield* Deferred.make<null>();
      late.execute(() =>
        Deferred.succeed(called, null).pipe(
          Effect.andThen(Effect.sleep('120 seconds')),
          Effect.andThen(Effect.fail(symmyJobWorkerUnavailable(ownerOverloaded))),
        ),
      );
      const delivery = yield* Effect.forkChild(Effect.flip((yield* late.makeWorker()).execute({ jobId }, context)));
      yield* Deferred.await(called);
      yield* TestClock.adjust('120 seconds');
      yield* Fiber.join(delivery);
      expect(late.executed).toHaveLength(1);

      const ending = harness();
      ending.replaceJob(plannedJob(eightEffects.slice(0, 1)));
      ending.execute(() => Effect.fail(symmyJobWorkerUnavailable(ownerOverloaded)));
      const last = attestOutboxWorkerHandlerContext({ ...rawContext, attemptNumber: symmyJobRetryPolicy.maxAttempts });
      yield* (yield* ending.makeWorker()).execute({ jobId }, last);
      expect(ending.executed).toHaveLength(1);
      expect((yield* projectSymmyExecutionJob(ending.job())).phase).toBe('completed_none');
    }),
  );

  it('tells an owner that asks for a retry from one whose answer decides nothing', () => {
    const request = HttpClientRequest.post('https://owner.invalid/action');
    const answered = (status: number) =>
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({
          request,
          response: HttpClientResponse.fromWeb(request, new Response('proxy', { status })),
        }),
      });
    const transport = new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) });
    for (const cause of [ownerOverloaded, { retryable: true, status: 409 }, transport, answered(502), answered(503)]) {
      expect(isRetryableOwnerFailure(symmyJobWorkerUnavailable(cause))).toBe(true);
      expect(isRetryableOwnerFailure(symmyJobWorkerUnavailable(symmyJobWorkerUnavailable(cause)))).toBe(true);
    }
    // This module's own database outage is marked retryable for Core, but no owner answered it.
    const ownOutage = { _tag: 'OutboxWorkerTenantScopeError', retryable: true };
    for (const cause of [undefined, commitIndeterminate, { status: 500 }, { status: 409 }, answered(200), ownOutage]) {
      expect(isRetryableOwnerFailure(symmyJobWorkerUnavailable(cause))).toBe(false);
    }
  });

  it.effect('refreshes a wave with one statement however many parents it changed', () =>
    Effect.gen(function* waveRefreshWork() {
      const fixture = harness();
      fixture.replaceJob(plannedJob([...eightEffects, ...childrenOfEight]));
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed).toHaveLength(16);
      // Before: 53 transactions and 410 statements, 24 of them reads of one effect: one per attempt, one per parent.
      expect(fixture.work()).toEqual({
        authorityReads: 0,
        effectReads: 0,
        originalEligibilityReads: 16,
        statements: 281,
        transactions: 16 * 2 + 6,
      });
    }),
  );

  it.effect('settles the child of a rejected parent in the transaction that claims it', () =>
    Effect.gen(function* rejectedChildWork() {
      const fixture = harness();
      fixture.replaceJob(plannedJob([...eightEffects, ...childrenOfEight]));
      fixture.execute((effect) =>
        Effect.succeed({ effectId: effect.ref.effectId, owner: 'integration.symmy', status: 'denied' }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed).toHaveLength(8);
      expect(fixture.job().effects.every(({ state }) => state === 'settled')).toBe(true);
      // Before: 45 transactions and 338 statements.
      expect(fixture.work()).toMatchObject({ statements: 225, transactions: 8 * 2 + 8 + 6 });
    }),
  );

  it.effect('reads each plan item once, whatever the size of the job', () =>
    Effect.gen(function* linearPlanWork() {
      // Before: 3,192 item key reads for 16 items and 176,064 for 128, with 199 and 1,543 transactions.
      for (const { count, transactions } of [
        { count: 16, transactions: 136 },
        { count: 128, transactions: 1032 },
      ]) {
        const { job, reads } = countedImportJob(count);
        const fixture = harness();
        fixture.replaceJob(job);
        yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
        expect(fixture.executed).toHaveLength(count * 4);
        expect(reads()).toBe(count);
        expect(fixture.work().transactions).toBe(transactions);
      }
    }),
  );

  it.effect('reads every effect once per wave, even on a legacy 1024 item job', () =>
    Effect.gen(function* waveSnapshotReads() {
      for (const count of [128, 1024]) {
        const { job } = countedImportJob(count);
        const fixture = harness();
        fixture.replaceJob(job);
        yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
        expect(fixture.executed).toHaveLength(count * 4);
        expect(fixture.fullLoads()).toBe(1);
        expect(fixture.stateRefreshes()).toBe(4);
        expect(fixture.stateRefreshRows()).toBe(count * 4 * 4);
      }
    }),
  );

  it('carries forward only unchanged states, preserving job order when the store returns a different order', () => {
    for (const count of [128, 1024]) {
      let { job } = countedImportJob(count);
      let savedEffects = waveIndex(job);
      for (const layer of ['create', 'name', 'confirm', 'activate']) {
        const updates = job.effects.map((saved) => {
          const { effectId: settledId } = saved.effect.ref;
          return saved.effect.effectKey === layer
            ? {
                effectId: settledId,
                outcome: Option.some({
                  effectId: settledId,
                  owner: 'integration.symmy',
                  status: 'accepted_change' as const,
                }),
                state: 'settled' as const,
                version: saved.version + 1,
              }
            : compact(saved);
        });
        const next = Option.getOrThrow(mergeSymmyWaveSnapshot(job, savedEffects, new Map(), updates.toReversed()));
        expect(next.current.effects.map(compact)).toEqual(updates);
        expect(next.current.effects.every((saved) => next.savedEffects.get(saved.effect.ref.effectId) === saved)).toBe(
          true,
        );
        expect(job.effects.filter((saved) => next.savedEffects.get(saved.effect.ref.effectId) === saved)).toHaveLength(
          count * 3,
        );
        ({ current: job, savedEffects } = next);
      }
    }
  });

  it('observes lease expiry and outcome-only changes even without a new version', () => {
    const [first, second] = initialJob.effects;
    assert.isDefined(first);
    assert.isDefined(second);
    const active = { ...second, state: 'attempting' as const, version: 1 };
    const job = { ...initialJob, effects: [first, active] };
    const prior = waveIndex(job);
    const known = new Map(job.effects.map((saved) => [saved.effect.ref.effectId, saved.version]));
    const expired = { ...compact(active), state: 'indeterminate' as const };
    const changed = {
      ...compact(first),
      outcome: Option.some({
        effectId: first.effect.ref.effectId,
        owner: 'integration.symmy',
        status: 'accepted_no_change' as const,
      }),
    };
    const next = Option.getOrThrow(mergeSymmyWaveSnapshot(job, prior, known, [expired, changed]));
    expect(next.current.effects.map(compact)).toEqual([changed, expired]);
    expect(next.unsettled.map(compact)).toEqual([expired]);
    expect(prior.get(expired.effectId)?.state).toBe('attempting');
    expect(Option.getOrThrow(first.outcome).status).toBe('accepted_change');
    const equal = { ...changed, outcome: Option.some({ ...Option.getOrThrow(changed.outcome) }) };
    const repeated = Option.getOrThrow(
      mergeSymmyWaveSnapshot(next.current, next.savedEffects, known, [equal, expired]),
    );
    expect(repeated.current.effects[0]).toBe(next.current.effects[0]);
    expect(repeated.current.effects[1]).toBe(next.current.effects[1]);
    const advanced = { ...expired, version: expired.version + 1 };
    const moved = Option.getOrThrow(
      mergeSymmyWaveSnapshot(next.current, next.savedEffects, new Map(), [equal, advanced]),
    );
    expect(moved.current.effects[1]?.version).toBe(advanced.version);
    expect(next.current.effects[1]?.version).toBe(expired.version);
  });

  it('rejects incomplete, duplicate, foreign, stale or contradictory snapshots without partially applying them', () => {
    const [first, second] = initialJob.effects;
    assert.isDefined(first);
    assert.isDefined(second);
    const before = waveIndex(initialJob);
    const a = compact(first);
    const b = compact(second);
    const moved = { ...b, version: b.version + 1 };
    const known = new Map([[b.effectId, b.version]]);
    const full = { ...second, version: moved.version };
    const invalid: readonly SymmyExecutionEffectStateUpdate[][] = [
      [a],
      [a, a],
      [a, moved],
      [{ ...a, version: a.version - 1 }, b],
      [a, { ...moved, full: second }],
      [a, { ...moved, full: { ...full, effect: first.effect } }],
      [a, { ...moved, full: { ...full, state: 'attempting' } }],
      [a, { ...moved, full: { ...full, outcome: first.outcome } }],
    ];
    for (const updates of invalid) {
      expect(Option.isNone(mergeSymmyWaveSnapshot(initialJob, before, known, updates))).toBe(true);
    }
    const { job } = countedImportJob(1);
    const [foreign] = job.effects;
    assert.isDefined(foreign);
    expect(Option.isNone(mergeSymmyWaveSnapshot(initialJob, before, known, [a, compact(foreign)]))).toBe(true);
    expect(
      Option.isNone(mergeSymmyWaveSnapshot(initialJob, before, new Map([[b.effectId, moved.version]]), [a, b])),
    ).toBe(true);
    expect(before.get(a.effectId)).toBe(first);
    expect(before.get(b.effectId)).toBe(second);
    expect(initialJob.effects.map(compact)).toEqual([a, b]);
  });

  it.effect('uses every fresh pin when another delivery settles the next step before the wave refresh', () =>
    Effect.gen(function* concurrentSettlement() {
      const { job } = countedImportJob(1);
      const [, parent] = job.effects;
      assert.isDefined(parent);
      const { effectId: parentId } = parent.effect.ref;
      const encoded = yield* Schema.encodeEffect(SymmyExecutionEffectStateSchema)(parent);
      const committed = yield* Schema.decodeUnknownEffect(SymmyExecutionEffectStateSchema)({
        ...encoded,
        outcome: { effectId: parentId, owner: 'integration.symmy', status: 'accepted_change' },
        ownerAuthContextRef: 'fixture-owner-authorization',
        ownerCall: { effectIds: [parentId], idempotencyKey: jobId },
        ownerExecutorPrincipalId: systemId,
        ownerInvocationId: committedInvocationId,
        ownerReceipt: yield* Schema.encodeEffect(SymmyOwnerReceiptSchema)(ownerReceipt),
        ownerRequestHash: 'a'.repeat(64),
        resolvedEffect: encoded.effect,
        state: 'settled',
        version: 2,
      });
      const fixture = harness();
      fixture.replaceJob(job);
      fixture.beforeRefresh((live) => ({
        ...live,
        effects: live.effects.map((saved) => (saved.effect.ref.effectId === parentId ? committed : saved)),
      }));
      let dependencies: SymmyEffectAdapterInput['dependencies'] = [];
      fixture.execute((effect, _pin, input) => {
        if (effect.effectKey === 'confirm') {
          ({ dependencies } = input);
        }
        return defaultExecute(effect);
      });
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(dependencies).toEqual([{ ...committed, itemKey: 'product-0' }]);
      expect(fixture.executed.map(({ effectKey }) => effectKey)).toEqual(['create', 'confirm', 'activate']);
      expect(fixture.stateRefreshes()).toBe(3);
      expect(parent.state).toBe('planned');
    }),
  );

  it.effect('reads the system workload again once its bound passed, so a revocation stops a delivery under way', () =>
    Effect.gen(function* systemRevokedUnderWay() {
      const chain = eightEffects.slice(0, 3).map((effect, index, all) => ({
        ...effect,
        dependsOn: all.slice(Math.max(0, index - 1), index).map(({ effectKey }) => effectKey),
      }));
      const fixture = harness();
      fixture.replaceJob(plannedJob(chain));
      fixture.execute((effect) =>
        Effect.gen(function* revokeAfterSecond() {
          yield* TestClock.adjust(effect.effectKey === 'effect-1' ? '30 seconds' : '10 seconds');
          fixture.systemEligible(effect.effectKey !== 'effect-1');
          return yield* defaultExecute(effect);
        }),
      );
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.systemEligibilityReads()).toBe(2);
      expect(fixture.executed.map(({ effectKey }) => effectKey)).toEqual(['effect-0', 'effect-1']);
      expect(fixture.job().effects.map(({ state }) => state)).toEqual(['settled', 'settled', 'indeterminate']);
    }),
  );

  it.effect('never sends an effect again after a crash between the owner answer and the stored outcome', () =>
    Effect.gen(function* crashAfterAnswer() {
      const fixture = harness();
      fixture.replaceJob(plannedJob(eightEffects.slice(0, 1)));
      fixture.readOriginal(committedOriginal);
      fixture.execute((effect, pin, input) =>
        ownerWrite({ receipt: true, resolved: true })(effect, pin, input).pipe(
          Effect.andThen(Effect.die('The worker stops here')),
        ),
      );
      yield* Effect.exit((yield* fixture.makeWorker()).execute({ jobId }, context));
      const [crashed] = fixture.job().effects;
      expect(crashed?.state).toBe('attempting');
      // The request pins, the command they belong to and the proof of the commit are stored; the receipt is recovered.
      expect(Option.isSome(crashed?.resolvedEffect ?? Option.none())).toBe(true);
      expect(Option.isSome(crashed?.ownerRequestHash ?? Option.none())).toBe(true);
      expect(Option.getOrUndefined(crashed?.ownerInvocationId ?? Option.none())).toBe(committedInvocationId);
      expect(Option.isNone(crashed?.ownerReceipt ?? Option.none())).toBe(true);
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed).toHaveLength(1);
      expect(fixture.recovered).toHaveLength(1);
      expect(fixture.job().effects[0]?.state).toBe('settled');
    }),
  );

  it.effect('stores a receipt with the outcome or, when that transaction fails, before it releases the effect', () =>
    Effect.gen(function* outcomeNotStored() {
      const fixture = harness();
      fixture.atomic(true);
      fixture.replaceJob(plannedJob(eightEffects.slice(0, 1)));
      fixture.readOriginal(committedOriginal);
      fixture.execute(ownerWrite({ receipt: true, resolved: false }));
      fixture.settleFails(true);
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.job().effects[0]?.state).toBe('indeterminate');
      expect(Option.getOrUndefined(fixture.job().effects[0]?.ownerReceipt ?? Option.none())).toEqual(ownerReceipt);
      fixture.settleFails(false);
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.executed).toHaveLength(1);
      expect(fixture.recovered).toHaveLength(1);
      expect(fixture.job().effects[0]?.state).toBe('settled');
    }),
  );

  it.effect('leaves an effect whose receipt the ledger refuses uncertain, and ends it on the last attempt', () =>
    Effect.gen(function* refusedReceipt() {
      const last = attestOutboxWorkerHandlerContext({ ...rawContext, attemptNumber: symmyJobRetryPolicy.maxAttempts });
      for (const { ends, state } of [
        { ends: context, state: 'indeterminate' },
        { ends: last, state: 'settled' },
      ]) {
        const fixture = harness();
        fixture.atomic(true);
        fixture.replaceJob(plannedJob(eightEffects.slice(0, 1)));
        fixture.readOriginal(committedOriginal);
        fixture.execute(ownerWrite({ receipt: true, resolved: false }));
        fixture.receiptAccepted(false);
        yield* Effect.exit((yield* fixture.makeWorker()).execute({ jobId }, ends));
        const [saved] = fixture.job().effects;
        expect(saved?.state).toBe(state);
        expect(Option.isNone(saved?.ownerReceipt ?? Option.none())).toBe(true);
        expect(Option.getOrUndefined(saved?.outcome ?? Option.none())?.status).toBe(
          state === 'settled' ? 'unavailable' : undefined,
        );
      }
    }),
  );

  it.effect('stores a resolved command no later than the pins of its request, and also when no request follows', () =>
    Effect.gen(function* resolvedBeforeSent() {
      const fixture = harness();
      fixture.replaceJob(plannedJob(eightEffects.slice(0, 1)));
      const stored: boolean[] = [];
      const resolvedStored = () => Option.isSome(fixture.job().effects[0]?.resolvedEffect ?? Option.none());
      fixture.execute((effect, pin, input) =>
        Effect.gen(function* resolveAndSend() {
          yield* input.recordResolvedEffect(effect);
          stored.push(resolvedStored());
          yield* pinOriginalRequest(pin);
          stored.push(resolvedStored());
          return yield* defaultExecute(effect);
        }),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(stored).toEqual([false, true]);
      const unsent = harness();
      unsent.replaceJob(plannedJob(eightEffects.slice(0, 1)));
      unsent.execute((effect, _pin, input) =>
        input.recordResolvedEffect(effect).pipe(Effect.andThen(Effect.fail(unavailable()))),
      );
      yield* Effect.flip((yield* unsent.makeWorker()).execute({ jobId }, context));
      const [released] = unsent.job().effects;
      expect(Option.isSome(released?.resolvedEffect ?? Option.none())).toBe(true);
      expect(Option.getOrUndefined(released?.outcome ?? Option.none())?.status).toBe('unavailable');
    }),
  );

  it.effect('reads the pins of an effect that another delivery claimed after this one read the job', () =>
    Effect.gen(function* movedByAnotherDelivery() {
      const fixture = harness();
      const effects = eightEffects.slice(0, 5);
      fixture.replaceJob(plannedJob(effects));
      const pinsSeen: (string | undefined)[] = [];
      fixture.execute((effect, _pin, input) =>
        Effect.sync(() => {
          // The fifth effect waits for a free lane while another delivery claims it, pins it and gives it back.
          if (effect.effectKey === 'effect-0') {
            fixture.replaceJob({
              ...fixture.job(),
              effects: fixture
                .job()
                .effects.map((saved) =>
                  saved.effect.effectKey === 'effect-4'
                    ? { ...saved, ownerAuthContextRef: Option.some('other-delivery'), state: 'blocked', version: 2 }
                    : saved,
                ),
            });
          }
          if (effect.effectKey === 'effect-4') {
            pinsSeen.push(input.originalAuthContextRef);
          }
        }).pipe(Effect.andThen(defaultExecute(effect))),
      );
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(pinsSeen).toEqual(['other-delivery']);
      expect(fixture.work().effectReads).toBe(1);
    }),
  );

  it.effect('sends nothing for an effect another delivery still holds, and finishes the rest', () =>
    Effect.gen(function* heldElsewhere() {
      const fixture = harness();
      const effects = eightEffects.slice(0, 3);
      const [held] = effects;
      assert.isDefined(held);
      fixture.replaceJob(plannedJob(effects));
      fixture.lineage(held.ref.effectId, 'busy');
      yield* Effect.flip((yield* fixture.makeWorker()).execute({ jobId }, context));
      expect(fixture.executed.map(({ effectKey }) => effectKey)).toEqual(['effect-1', 'effect-2']);
      expect(fixture.recovered).toEqual([]);
      expect(fixture.job().effects.map(({ state }) => state)).toEqual(['planned', 'settled', 'settled']);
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
          ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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
      // The wave refresh carries the parent for its child, and an own claim needs no read: before, these were four.
      expect(fixture.work().effectReads).toBe(0);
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
        lifecyclePolicy: yield* Schema.decodeUnknownEffect(SymmyExecutionJobSchema.fields.lifecyclePolicy)({
          policyId: 'retention-policy',
          revision: '1',
        }),
      });
      yield* (yield* fixture.makeWorker()).execute({ jobId }, context);
      expect(fixture.notified()).toBe(0);
      expect(fixture.requestReads()).toBe(0);
    }),
  );
  it.effect('retries a requested failed callback without running settled owner effects again', () =>
    Effect.gen(function* callbackRetry() {
      const fixture = harness();
      fixture.replaceJob({
        ...initialJob,
        lifecyclePolicy: yield* Schema.decodeUnknownEffect(SymmyExecutionJobSchema.fields.lifecyclePolicy)({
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
      // A request that is one job is reported as that job, by both attempts alike.
      const { items } = yield* projectSymmyExecutionJob(fixture.job());
      const callback = {
        contract: 'INTERNAL_C14_NOTIFICATION_V1',
        event: 'symmy.import_job.completed',
        job: { id: jobId, items, status: 'completed_all' },
      };
      expect(fixture.reported).toEqual([callback, callback]);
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
          const raw = yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob);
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
          ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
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

const customerId = (index: number) => `10000000-0000-4000-8000-0000000005${String(index).padStart(2, '0')}`;
const customer = (index: number, dependsOn: readonly { effectKey: string; itemKey: string }[] = []) => ({
  ...pinned(customerId(index), 'step'),
  dependsOn,
  itemId: `10000000-0000-4000-8000-0000000006${String(index).padStart(2, '0')}`,
});
const customersJob = (customers: readonly ReturnType<typeof customer>[]) =>
  parseJob({
    ...Schema.encodeSync(SymmyExecutionJobSchema)(initialJob),
    effects: customers.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
    plan: {
      items: customers.map((effect, index) => ({
        effects: [effect],
        itemId: effect.itemId,
        itemKey: `customer-${index}`,
      })),
    },
  });
const group = (count: number) => Array.from({ length: count }, (_, index) => customer(index));
const requestDigest = (value: string) => Effect.succeed(createHash('sha256').update(value).digest('hex'));
const CustomerKindSchema = Schema.Literals(['ORGANIZATION', 'PERSON']);
/** The jobs OntOS cuts one customers request into, each with the effects of the plan it really builds for its rows. */
const requestedCustomerJobs = Effect.fnUntraced(function* requestedJobs(
  kind: typeof CustomerKindSchema.Type,
  count: number,
) {
  const names = kind === 'PERSON' ? { firstName: 'Ada', lastName: 'Lovelace' } : { businessName: 'Acme' };
  const rows = yield* Schema.decodeUnknownEffect(SymmyCustomerRowsSchema)(
    Array.from({ length: count }, (_, index) => ({
      ...names,
      addresses: [],
      contacts: [],
      customerId: `customer-${index}`,
      kind,
      officialIdentifiers: [],
    })),
  );
  const template = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: [
      {
        effects: symmyCustomerPlannedOperations(rows).map((planned, index) => ({
          effectKey: `enrolled-${index}`,
          operation: planned,
        })),
        itemKey: 'customer',
        source: {
          entityKind: 'CUSTOMER',
          issuerId: 'route-issuer',
          sourceNamespace: 'route-namespace',
          sourceRecordId: 'enrollment',
        },
      },
    ],
    sourceRouteId: routeId,
  });
  return yield* Effect.forEach(
    symmyAdmissionUnits(rows, symmyCustomerPlanItems),
    Effect.fnUntraced(function* plannedJob(unit) {
      const plan = yield* buildSymmyCustomerPlan({
        authority: { mappingRevision: 'mapping-1', routeId, routeRevision: 'route-1' },
        digest: requestDigest,
        idempotencyKey: 'customers-request',
        legalEntityId: '10000000-0000-4000-8000-000000000009',
        priceGroups: [],
        receivedAt: DateTime.makeUnsafe('2026-11-16T10:00:00.000Z'),
        rows: unit,
        template,
        tenantId,
      }).pipe(Effect.flatMap(Effect.fromOption));
      const items = plan.items.map(({ effects, itemKey }) => {
        const plannedItemId = crypto.randomUUID();
        return {
          effects: effects.map(({ dependsOn, effectKey, operation: planned }) => {
            const bare = pinned(crypto.randomUUID(), effectKey);
            return {
              ...bare,
              dependsOn: dependsOn ?? [],
              itemId: plannedItemId,
              ref: {
                ...bare.ref,
                operation: planned,
                originalTarget: priceFixtureRef(planned.moduleId, `${planned.moduleId}.target`, 'original-resource'),
              },
            };
          }),
          itemId: plannedItemId,
          itemKey,
        };
      });
      return parseJob({
        ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
        effects: items.flatMap(({ effects }) =>
          effects.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
        ),
        plan: { items },
      });
    }),
    { concurrency: 1 },
  );
});
/** The job of one price list request, with the effects of the plan OntOS really builds for its rows. */
const requestedPriceJob = Effect.fnUntraced(function* requestedPrices(count: number) {
  const fixtureRef = priceEffect().intent.payload.identityKey;
  const mapping = { mappingContractRef: 'SYMMY_PRICE_MAPPING', mappingContractVersion: 'mapping-v1' };
  const plan = yield* buildSymmyPriceBatchPlan({
    batch: yield* Schema.decodeUnknownEffect(SymmyPriceBatchSchema)({
      priceGroupRef: fixtureRef.priceGroupSelector.priceGroupRef,
      prices: Array.from({ length: count }, (_, index) => ({
        amount: '25.50',
        commercialScope: { channelId: 'B2B', marketId: 'cz-market' },
        currencyCode: 'CZK',
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        operation: 'DEFINE',
        productRef: fixtureRef.catalogSelection.productRef,
        unitBasis: fixtureRef.unitBasis,
        variantRef: { ...fixtureRef.catalogSelection.variantRef, resourceId: customerId(index) },
      })),
    }),
    digest: requestDigest,
    idempotencyKey: 'prices-request',
    legalEntityId: '10000000-0000-4000-8000-000000000009',
    receivedAt: DateTime.makeUnsafe('2026-11-16T10:00:00.000Z'),
    reviseFacts: [],
    template: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      items: [
        {
          effects: [{ effectKey: 'enrolled', operation: priceOperation }],
          itemKey: 'price-enrollment',
          source: {
            entityKind: 'PRICE',
            issuerId: 'route-issuer',
            sourceNamespace: 'route-namespace',
            sourceRecordId: 'price-enrollment',
          },
        },
      ],
      priceSource: { mapping, sourceAuthority: { sourceAuthorityRef: 'SYMMY_PRICES', sourceAuthorityVersion: '1' } },
      pricingSourceSystem: { ownerModuleId: 'external.symmy', sourceSystemRef: 'SYMMY_PRICES' },
      sourceMappingVersion: 'mapping-v1',
      sourceRouteId: routeId,
    }),
    tenantId: yield* Schema.decodeUnknownEffect(SymmyRequestTenantSchema)(tenantId),
  }).pipe(Effect.flatMap(Effect.fromOption));
  return customersJob(
    plan.items.flatMap(({ effects }, index) =>
      effects.map(({ intent, operation: planned }) => {
        const step = customer(index);
        const { originalTarget } = priceEffect().ref;
        return { ...step, intent, ref: { ...step.ref, operation: planned, originalTarget } };
      }),
    ),
  );
});
const ownerUnreachable = { _tag: 'FixtureUnavailableProblem', retryable: true, status: 503 };
const undecidable = { _tag: 'FixtureCommitIndeterminateProblem', retryable: false, status: 503 };
/** What becomes of one request: answered, committed with its reply lost, or lost before the owner saw it. */
const DeliverySchema = Schema.Literals(['answered', 'reply_lost', 'request_lost', 'worker_dies']);
type Delivery = typeof DeliverySchema.Type;
const ItemAnswerSchema = Schema.Literals(['completed', 'refused', 'unavailable']);
/** What the owner makes of an effect the given time it sees it. */
type ItemAnswer = (id: string, time: number) => typeof ItemAnswerSchema.Type;
const completesEvery: ItemAnswer = () => 'completed';

/** What another delivery leaves behind when it settled every step with this key. */
const settledElsewhere =
  (effectKey: string) =>
  (current: SymmyExecutionJob): SymmyExecutionJob => ({
    ...current,
    effects: current.effects.map((saved) => {
      const { ref } = saved.effect;
      const status = 'accepted_change' as const;
      return saved.effect.effectKey === effectKey
        ? {
            ...saved,
            outcome: Option.some({ effectId: ref.effectId, owner: ref.operation.moduleId, status }),
            state: 'settled' as const,
            version: saved.version + 2,
          }
        : saved;
    }),
  });

describe('Symmy bulk owner calls', () => {
  const bulkActionKey = 'integration.symmy.fixture-effects-bulk';
  const invocationId = '10000000-0000-4000-8000-0000000000ee';
  type Fixture = ReturnType<typeof harness>;
  /** An owner operation the worker finds an adapter for, with its bulk Action when it has one. */
  interface OwnedOperation {
    readonly bulkActionKey: string | undefined;
    readonly bulkItemLimit?: number | undefined;
    readonly operation: SymmyEffectAdapter['operation'];
    readonly resolve?: SymmyBulkEffectAdapter['resolve'];
    readonly settleUnsent?: NonNullable<SymmyBulkEffectAdapter['settleUnsent']>;
    readonly singleWhenAlone?: boolean;
  }
  /**
   * An owner of source records behind Core. Core saves the reply of a committed call and answers it for the same key;
   * the owner writes a record once, under whatever key it comes.
   */
  const bulkOwner = (fixture: Fixture, owned: readonly OwnedOperation[] = [{ bulkActionKey, operation }]) => {
    const calls: { readonly effectIds: readonly string[]; readonly key: string }[] = [];
    const deliveries: Delivery[] = [];
    const replies = new Map<string, Option.Option<readonly SymmyBulkOwnerAnswer[]>>();
    /** How often the owner ran each effect: a saved reply is answered without running it. */
    const ran = new Map<string, number>();
    const writes = new Set<string>();
    let item = completesEvery;
    let lost = ownerUnreachable;
    let minted = 0;
    let namesItems = false;
    const itemInvocations: string[] = [];
    const answer = ({ ref }: SymmyPinnedEffect): SymmyBulkOwnerAnswer => {
      const { effectId: id } = ref;
      const time = (ran.get(id) ?? 0) + 1;
      ran.set(id, time);
      const outcome = item(id, time);
      if (outcome === 'unavailable') {
        return { effectId: id, status: 'unavailable' };
      }
      if (outcome === 'completed') {
        writes.add(id);
      }
      return {
        completed: outcome === 'completed',
        effectId: id,
        outcome: {
          effectId: id,
          owner: ref.operation.moduleId,
          status: outcome === 'completed' ? 'accepted_change' : 'denied',
        },
        receipt: Option.none(),
        status: 'settled',
      };
    };
    const send = (input: SymmyBulkOwnerCallInput): Effect.Effect<SymmyBulkOwnerReply, SymmyJobWorkerError> =>
      Effect.gen(function* sendCall() {
        const key = input.idempotencyKey;
        const effectIds = input.effects.map(({ ref }) => ref.effectId);
        const requestHash = Buffer.from(effectIds.join(',')).toString('hex').slice(-64);
        // As the owner adapter does: a pin that is not the request it makes now is never sent.
        if (input.original !== undefined && input.original.requestHash !== requestHash) {
          return yield* symmyJobWorkerUnavailable();
        }
        yield* input.recordOwnerRequest({
          authContextRef: 'fixture-owner-authorization',
          executorPrincipalId: systemId,
          requestHash,
        });
        const delivery = deliveries[calls.length] ?? 'answered';
        calls.push({ effectIds, key });
        if (delivery === 'request_lost') {
          return yield* symmyJobWorkerUnavailable(lost);
        }
        const saved = replies.get(key);
        const answers = saved ?? Option.some(input.effects.map(answer));
        replies.set(key, answers);
        if (namesItems) {
          // It reads the invocation of exactly this call, which the ids of its items derive from.
          const identity = input.original ?? {
            authContextRef: 'fixture-owner-authorization',
            executorPrincipalId: systemId,
            requestHash,
          };
          itemInvocations.push(yield* input.readInvocationId(identity));
        }
        expect(input.acceptedPlan).toEqual(fixture.job().plan);
        if (delivery === 'worker_dies') {
          return yield* Effect.die('The worker stops here');
        }
        if (delivery === 'reply_lost') {
          return yield* symmyJobWorkerUnavailable(lost);
        }
        return yield* Option.match(answers, {
          onNone: () => Effect.fail(symmyJobWorkerUnavailable(undecidable)),
          onSome: (value) => Effect.succeed<SymmyBulkOwnerReply>({ answers: value, status: 'answered' }),
        });
      });
    const unsentOf = ({ settleUnsent }: OwnedOperation) => (settleUnsent === undefined ? {} : { settleUnsent });
    const bulkFor = (actionKey: string, itemLimit: number = BULK_OWNER_ACTION_ITEM_LIMIT): SymmyBulkEffectAdapter => ({
      actionKey,
      call: (claimed) => {
        minted += 1;
        return Schema.decodeUnknownEffect(SymmyOwnerCallSchema)({
          effectIds: claimed.map(({ effectId: id }) => id),
          idempotencyKey: `20000000-0000-4000-8000-${String(minted).padStart(12, '0')}`,
        }).pipe(Effect.mapError(unavailable));
      },
      itemLimit,
      resolve: ({ effect }) => Effect.succeed(effect),
      send,
    });
    fixture.readOriginal(({ actionKey, idempotencyKey }) => {
      expect(owned.map((each) => each.bulkActionKey)).toContain(actionKey);
      return Effect.succeed(
        replies.has(idempotencyKey)
          ? Option.some({ actionInvocationId: invocationId, status: 'succeeded' as const })
          : Option.none(),
      );
    });
    return {
      calls,
      deliver: (...values: readonly Delivery[]) => deliveries.push(...values),
      /** The replies Core no longer holds. */
      forgetReplies: () => {
        for (const key of replies.keys()) {
          replies.set(key, Option.none());
        }
      },
      item: (value: ItemAnswer) => {
        item = value;
      },
      itemInvocations,
      /** Makes the owner one whose answers are read under ids of its items, as Catalog's creations are. */
      nameItems: () => {
        namesItems = true;
      },
      /** What a lost request or reply fails as: by default one that may be sent again at once. */
      lostAs: (value: typeof ownerUnreachable) => {
        lost = value;
      },
      ran,
      /** The worker of the release that ends bulk calls it finds and starts none. */
      recoveryWorker: fixture.makeWorker(
        owned.map((each) => {
          const adapter = { ...fixture.adapter, operation: each.operation };
          return each.bulkActionKey === undefined
            ? adapter
            : { ...adapter, bulkRecovery: { actionKey: each.bulkActionKey, send } };
        }),
      ),
      sizes: () => calls.map(({ effectIds }) => effectIds.length),
      worker: fixture.makeWorker(
        owned.map((each) => {
          const adapter = { ...fixture.adapter, operation: each.operation };
          return each.bulkActionKey === undefined
            ? adapter
            : {
                ...adapter,
                bulk: {
                  ...bulkFor(each.bulkActionKey, each.bulkItemLimit),
                  ...unsentOf(each),
                  singleWhenAlone: each.singleWhenAlone === true,
                  ...(each.resolve !== undefined && { resolve: each.resolve }),
                },
              };
        }),
      ),
      writes,
    };
  };
  const statusOf = (fixture: Fixture, index: number) => {
    const saved = fixture.job().effects.find(({ effect }) => effect.ref.effectId === customerId(index));
    return Option.getOrUndefined(saved?.outcome ?? Option.none())?.status;
  };
  const allAccepted = (fixture: Fixture) =>
    fixture
      .job()
      .effects.every(
        ({ outcome, state }) => state === 'settled' && Option.getOrThrow(outcome).status === 'accepted_change',
      );
  const lastContext = attestOutboxWorkerHandlerContext({
    ...rawContext,
    attemptNumber: symmyJobRetryPolicy.maxAttempts,
  });

  it.effect('keeps all four prices per product through a lost bulk reply and a completed redelivery', () =>
    Effect.gen(function* pricedRetry() {
      const { groups, job, owned } = yield* smallPricedProductJob();
      const fixture = harness();
      fixture.replaceJob(job);
      const owner = bulkOwner(fixture, owned);
      // Each operation fits one call. The final wave defines the base and three group prices for both products.
      const preceding = owned.filter(({ operation: op }) => op.entrypointKey !== priceOperation.entrypointKey);
      owner.deliver(...preceding.map(() => 'answered' as const), 'reply_lost');
      const worker = yield* owner.worker;
      const foreign = attestOutboxWorkerHandlerContext({
        ...rawContext,
        tenantId: '10000000-0000-4000-8000-000000000099',
      });
      expect(yield* Effect.flip(worker.execute({ jobId }, foreign))).toMatchObject({
        code: 'symmy_job_worker_invalid',
      });
      expect(fixture.claimed).toHaveLength(0);
      const delivery = yield* Effect.forkChild(worker.execute({ jobId }, context));
      yield* TestClock.adjust('2 seconds');
      yield* Fiber.join(delivery);
      const committed = fixture.job();
      const prices = committed.effects.filter(({ effect }) => effect.effectKey === 'price-define');
      expect(prices).toHaveLength(8);
      const sent = owner.calls.at(-2);
      expect(sent?.effectIds).toEqual(prices.map(({ effect }) => effect.ref.effectId));
      expect(owner.calls.at(-1)).toEqual(sent);
      const amounts = new Map<string, Map<string, string>>();
      for (const { effect, ownerCall, ownerInvocationId } of prices) {
        expect(Option.getOrThrow(ownerCall ?? Option.none()).idempotencyKey).toBe(sent?.key);
        expect(Option.getOrThrow(ownerInvocationId ?? Option.none())).toBe(invocationId);
        const { intent } = effect;
        if (
          !Predicate.isTagged(intent, 'CatalogProductDependentEffect') ||
          !Predicate.isTagged(intent.request, 'DefinePrice')
        ) {
          return yield* Effect.die('Expected the original product price');
        }
        const { identityKey, monetaryAmount } = intent.request.payload;
        const selector = identityKey.priceGroupSelector;
        expect(monetaryAmount.currencyCode).toBe('CZK');
        const byGroup = amounts.get(intent.parent.itemKey) ?? new Map<string, string>();
        byGroup.set(selector.kind === 'NO_GROUP' ? 'base' : selector.priceGroupRef.resourceId, monetaryAmount.amount);
        amounts.set(intent.parent.itemKey, byGroup);
      }
      const expected = new Map<string, string>([
        ['base', '25'],
        ...groups.map(({ priceGroupRef }, index) => [priceGroupRef.resourceId, String(20 - index)] as const),
      ]);
      expect([...amounts.values()]).toEqual([expected, expected]);
      expect(allAccepted(fixture)).toBe(true);
      expect((yield* projectSymmyExecutionJob(committed)).phase).toBe('completed_all');
      const claimed = fixture.claimed.length;
      yield* worker.execute({ jobId }, context);
      expect(fixture.claimed).toHaveLength(claimed);
      expect(fixture.job()).toEqual(committed);
      expect(owner.writes.size).toBe(job.effects.length);
      expect([...owner.ran.values()].every((runs) => runs === 1)).toBe(true);
      return yield* Effect.void;
    }),
  );

  /** Delivers two products of four prices in one price call, in which the owner answers the last price otherwise. */
  const deliverOddPrice = Effect.fnUntraced(function* deliverOddPrice(
    odd: ItemAnswer,
    ...replies: readonly Delivery[]
  ) {
    const { job, owned } = yield* smallPricedProductJob();
    const fixture = harness();
    fixture.replaceJob({
      ...job,
      lifecyclePolicy: yield* Schema.decodeUnknownEffect(SymmyExecutionJobSchema.fields.lifecyclePolicy)({
        notificationRequested: true,
        policyId: 'retention-policy',
        revision: '1',
      }),
    });
    const prices = job.effects.flatMap(({ effect }) =>
      effect.effectKey === 'price-define' ? [effect.ref.effectId] : [],
    );
    expect(prices).toHaveLength(8);
    const oddId = prices.at(-1);
    assert.isDefined(oddId);
    const owner = bulkOwner(fixture, owned);
    owner.item((id, time) => (id === oddId ? odd(id, time) : 'completed'));
    // Every other operation fits one call, and the prices are sent in the last wave.
    const preceding = owned.filter(({ operation: op }) => op.entrypointKey !== priceOperation.entrypointKey);
    owner.deliver(...preceding.map(() => 'answered' as const), ...replies);
    const delivery = yield* Effect.forkChild((yield* owner.worker).execute({ jobId }, context));
    yield* TestClock.adjust('2 seconds');
    yield* Fiber.join(delivery);
    const times = (id: string) => ({
      claimed: fixture.claimed.filter((claimedId) => claimedId === id).length,
      ran: owner.ran.get(id),
    });
    return {
      callbacks: fixture.reported.map(({ job: reported }) => ({
        products: 'items' in reported ? reported.items.map(summarizeSymmyItemOutcome).toSorted() : [],
        status: reported.status,
      })),
      odd: { ...times(oddId), written: owner.writes.has(oddId) },
      oddId,
      peers: prices.slice(0, -1).map(times),
      priceCalls: owner.calls.slice(preceding.length),
      prices,
    };
  });

  it.effect('sends again only the one price its owner could not take, and reports both products once', () =>
    Effect.gen(function* oneUnavailablePrice() {
      const { callbacks, odd, oddId, peers, priceCalls, prices } = yield* deliverOddPrice((_id, time) =>
        time === 1 ? 'unavailable' : 'completed',
      );
      expect(priceCalls.map(({ effectIds }) => effectIds)).toEqual([prices, [oddId]]);
      expect(new Set(priceCalls.map(({ key }) => key)).size).toBe(2);
      expect(odd).toEqual({ claimed: 2, ran: 2, written: true });
      expect(peers).toEqual(peers.map(() => ({ claimed: 1, ran: 1 })));
      expect(callbacks).toEqual([{ products: ['accepted', 'accepted'], status: 'completed_all' }]);
    }),
  );

  it.effect('keeps a product partial when the reply that refused one of its prices was lost', () =>
    Effect.gen(function* oneRefusedPrice() {
      const { callbacks, odd, peers, priceCalls, prices } = yield* deliverOddPrice(() => 'refused', 'reply_lost');
      const [sent, resent] = priceCalls;
      expect(priceCalls).toHaveLength(2);
      expect(sent?.effectIds).toEqual(prices);
      expect(resent).toEqual(sent);
      expect(odd).toEqual({ claimed: 2, ran: 1, written: false });
      expect(peers).toEqual(peers.map(() => ({ claimed: 2, ran: 1 })));
      expect(callbacks).toEqual([{ products: ['accepted', 'partial'], status: 'completed_partial' }]);
    }),
  );

  it.effect('reports a finished product job once, through lost answers, retries and replays, and names nobody', () =>
    Effect.gen(function* creditedOnce() {
      const { job, owned } = yield* smallPricedProductJob();
      const [created] = job.effects;
      assert.isDefined(created);
      const { effectId: firstId } = created.effect.ref;
      const report = {
        acceptedRows: 2,
        distinctAcceptedCatalogProductsWithReceiptAndFourAcceptedPricesInJob: 0,
        distinctAcceptedCatalogProductsWithReceiptInJob: 0,
        distinctAcceptedSourcesInJob: 2,
        distinctAcceptedSourcesWithFourAcceptedPricesInJob: 2,
        distinctAcceptedSourcesWithFourChangedPricesInJob: 2,
        event: 'symmy.products.job_terminal',
        persistedPriceReadback: 'unavailable',
        terminalJobs: 1,
        terminalRows: 2,
      };
      type Owner = ReturnType<typeof bulkOwner>;
      const cases: readonly {
        /** The reports after the first delivery, and after the job was delivered again with nothing in its way. */
        readonly reports: readonly [first: number, replayed: number];
        readonly set?: (fixture: Fixture, owner: Owner) => void;
        /** Every step is sent alone instead of in the bulk calls of its operation. */
        readonly single?: boolean;
        readonly when: string;
      }[] = [
        { reports: [1, 1], when: 'every step succeeds' },
        {
          reports: [1, 1],
          set: (_fixture, owner) => {
            owner.item((id, time) => (id === firstId && time === 1 ? 'unavailable' : 'completed'));
          },
          when: 'one step is released and sent again',
        },
        {
          reports: [1, 1],
          set: (_fixture, owner) => {
            owner.deliver('reply_lost');
          },
          when: 'the owner committed and its reply was lost',
        },
        {
          reports: [0, 1],
          set: (fixture) => {
            fixture.lineage(firstId, 'busy');
          },
          when: 'a step is blocked until the next delivery',
        },
        {
          // The ledger holds these settlements, but this delivery never learnt that: a missed report, never a second.
          reports: [0, 0],
          set: (fixture) => {
            fixture.atomic(true);
            fixture.refreshOutage('acknowledgement');
          },
          when: 'the ledger committed and its answer was lost',
        },
        {
          reports: [0, 0],
          set: (fixture) => {
            fixture.beforeRefresh(settledElsewhere('price-define'));
          },
          when: 'another delivery settled some of the steps',
        },
        ...[false, true].map((single) => ({
          reports: [0, 0] as const,
          set: (fixture: Fixture) => {
            fixture.beforeClaim(settledElsewhere(created.effect.effectKey));
          },
          single,
          when: `another delivery settled a step right before the ${single ? 'single' : 'bulk'} claim`,
        })),
      ];
      for (const { reports, set, single, when } of cases) {
        const fixture = harness();
        fixture.replaceJob(job);
        const owner = bulkOwner(
          fixture,
          owned.map((each) => ({ ...each, bulkActionKey: single === true ? undefined : each.bulkActionKey })),
        );
        set?.(fixture, owner);
        const worker = yield* owner.worker;
        const messages: unknown[] = [];
        const logger = Logger.make(({ message }) => {
          const logged = JSON.stringify(message);
          if (logged.includes('symmy.products.job_terminal')) {
            messages.push(message);
          }
        });
        const deliver = Effect.gen(function* deliverJob() {
          const delivery = yield* worker
            .execute({ jobId }, context)
            .pipe(Effect.provideService(References.CurrentLoggers, new Set([logger])), Effect.exit, Effect.forkChild);
          yield* TestClock.adjust('30 seconds');
          yield* Fiber.join(delivery);
        });
        yield* deliver;
        expect({ reports: messages.length, when }).toEqual({ reports: reports[0], when });
        fixture.lineage(firstId, 'free');
        yield* deliver;
        yield* deliver;
        expect({ reports: messages.length, when }).toEqual({ reports: reports[1], when });
        expect(fixture.job().effects.every(({ state }) => state === 'settled')).toBe(true);
        expect([...owner.ran.values()].every((runs) => runs === 1 || when.startsWith('one step'))).toBe(true);
        // Counts and fixed words only: no id, name, price or text of the request.
        expect(messages).toEqual(messages.map(() => [report]));
      }
    }),
  );

  it.effect(
    'counts completed products with all four prices across a 150-row import',
    () =>
      measureProductThroughput(
        Effect.fnUntraced(function* run(job, owned) {
          const fixture = harness();
          fixture.replaceJob(job);
          fixture.execute((effect, pin) => pinOriginalRequest(pin).pipe(Effect.andThen(defaultExecute(effect))));
          const owner = bulkOwner(fixture, owned);
          yield* (yield* owner.worker).execute({ jobId }, context);
          return { ...fixture.work(), bulk: owner.calls.length, job: fixture.job(), single: fixture.executed.length };
        }),
      ),
    30_000,
  );

  it.effect('leaves what a newer job has overtaken out of a new call, but still recovers a call that was sent', () =>
    Effect.gen(function* leavesOutSuperseded() {
      const overtaken = harness();
      overtaken.replaceJob({ ...customersJob(group(3)), routeKey: 'customersBatch' });
      overtaken.supersededSteps.add(customerId(1));
      const owner = bulkOwner(overtaken, [{ bulkActionKey, operation }]);
      yield* (yield* owner.worker).execute({ jobId }, context);
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[customerId(0), customerId(2)]]);
      expect([0, 1, 2].map((index) => statusOf(overtaken, index))).toEqual([
        'accepted_change',
        'stale',
        'accepted_change',
      ]);

      for (const { answers, calls, delivery } of [
        // The owner wrote the call and its reply was lost: it is recovered whatever a newer job did since.
        {
          answers: ['accepted_change', 'accepted_change'],
          calls: [
            [0, 1],
            [0, 1],
          ],
          delivery: 'reply_lost' as const,
        },
        // The call never arrived: the overtaken effect is not sent again, and the other one goes without it.
        { answers: ['stale', 'accepted_change'], calls: [[0, 1], [1]], delivery: 'request_lost' as const },
      ]) {
        const sent = harness();
        sent.replaceJob({ ...customersJob(group(2)), routeKey: 'customersBatch' });
        const lost = bulkOwner(sent);
        lost.lostAs(undecidable);
        lost.deliver(delivery);
        const worker = yield* lost.worker;
        yield* worker.execute({ jobId }, context).pipe(Effect.flip);
        sent.supersededSteps.add(customerId(0));
        const next = yield* Effect.forkChild(worker.execute({ jobId }, context));
        yield* TestClock.adjust('30 seconds');
        yield* Fiber.join(next);
        expect(lost.calls.map(({ effectIds }) => effectIds)).toEqual(calls.map((call) => call.map(customerId)));
        expect([0, 1].map((index) => statusOf(sent, index))).toEqual(answers);
      }
    }),
  );

  it.effect('logs how many steps ended stale and how many were not written behind one, by job id and counts only', () =>
    Effect.gen(function* logsStale() {
      const fixture = harness();
      const behind = [0, 0, 1].map((parent, index) =>
        customer(3 + index, [{ effectKey: 'step', itemKey: `customer-${parent}` }]),
      );
      // 3 and 4 need the stale step 0. 5 needs the refused step 1, which has nothing to do with a newer job.
      fixture.replaceJob(customersJob([...group(3), ...behind]));
      const refusals = new Map([
        [customerId(0), 'stale' as const],
        [customerId(1), 'denied' as const],
      ]);
      fixture.execute((effect) => {
        const status = refusals.get(effect.ref.effectId);
        return status === undefined
          ? defaultExecute(effect)
          : Effect.succeed({ effectId: effect.ref.effectId, owner: effect.ref.operation.moduleId, status });
      });
      const messages: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (JSON.stringify(message).includes('symmy.job.steps_ended_stale')) {
          messages.push(message);
        }
      });
      const worker = yield* fixture.makeWorker();
      const deliver = worker
        .execute({ jobId }, context)
        .pipe(Effect.provideService(References.CurrentLoggers, new Set([logger])));
      yield* deliver;
      expect([0, 1, 2, 3, 4, 5].map((index) => statusOf(fixture, index))).toEqual([
        'stale',
        'denied',
        'accepted_change',
        'unsupported',
        'unsupported',
        'unsupported',
      ]);
      const line = {
        boundary: 'symmy-job-worker',
        event: 'symmy.job.steps_ended_stale',
        jobId,
        steps: 1,
        unsupportedBehindStale: 2,
      };
      expect(messages).toEqual([[line]]);
      // Each delivery counts only what it ended itself.
      yield* deliver;
      expect(messages).toHaveLength(1);
    }),
  );

  it.effect('keeps a step a newer job has not ended yet out of a new call and out of the repeat of a lost one', () =>
    Effect.gen(function* keepsOutUndecided() {
      const fresh = harness();
      fresh.replaceJob({ ...customersJob(group(3)), routeKey: 'customersBatch' });
      fresh.undecidedSteps.add(customerId(1));
      const owner = bulkOwner(fresh, [{ bulkActionKey, operation }]);
      const worker = yield* owner.worker;
      expect(yield* worker.execute({ jobId }, context).pipe(Effect.flip)).toBeInstanceOf(OutboxWorkerDeferred);
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[customerId(0), customerId(2)]]);
      expect(statusOf(fresh, 1)).toBeUndefined();
      // The newer job was refused, so the step is this job's to write after all.
      fresh.undecidedSteps.clear();
      yield* worker.execute({ jobId }, context);
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[customerId(0), customerId(2)], [customerId(1)]]);
      expect([0, 1, 2].map((index) => statusOf(fresh, index))).toEqual([
        'accepted_change',
        'accepted_change',
        'accepted_change',
      ]);

      const sent = harness();
      sent.replaceJob({ ...customersJob(group(2)), routeKey: 'customersBatch' });
      const lost = bulkOwner(sent);
      lost.lostAs(undecidable);
      lost.deliver('request_lost');
      const again = yield* lost.worker;
      yield* again.execute({ jobId }, context).pipe(Effect.flip);
      sent.undecidedSteps.add(customerId(0));
      const next = yield* Effect.forkChild(again.execute({ jobId }, context).pipe(Effect.flip));
      yield* TestClock.adjust('30 seconds');
      expect(yield* Fiber.join(next)).toBeInstanceOf(OutboxWorkerDeferred);
      expect(lost.calls.map(({ effectIds }) => effectIds)).toEqual([[customerId(0), customerId(1)], [customerId(1)]]);
      sent.undecidedSteps.clear();
      sent.supersededSteps.add(customerId(0));
      yield* again.execute({ jobId }, context);
      expect(lost.calls).toHaveLength(2);
      expect([0, 1].map((index) => statusOf(sent, index))).toEqual(['stale', 'accepted_change']);
    }),
  );

  it.effect('ends what needs no call before the call, which carries the others alone', () =>
    Effect.gen(function* endsUnsent() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(4)));
      const unsent = new Map([
        [customerId(1), 'accepted_no_change' as const],
        [customerId(2), 'conflict' as const],
      ]);
      const owner = bulkOwner(fixture, [
        {
          bulkActionKey,
          operation,
          settleUnsent: ({ effect: { ref } }) =>
            Effect.succeed(
              Option.fromUndefinedOr(unsent.get(ref.effectId)).pipe(
                Option.map((status) => ({ effectId: ref.effectId, owner: ref.operation.moduleId, status })),
              ),
            ),
        },
      ]);
      yield* (yield* owner.worker).execute({ jobId }, context);
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[customerId(0), customerId(3)]]);
      expect([0, 1, 2, 3].map((index) => statusOf(fixture, index))).toEqual([
        'accepted_change',
        'accepted_no_change',
        'conflict',
        'accepted_change',
      ]);
      const ended = fixture.job().effects.filter(({ effect: { ref } }) => unsent.has(ref.effectId));
      expect(ended.every(({ ownerCall }) => Option.isNone(ownerCall ?? Option.none()))).toBe(true);

      // A job whose every effect needs no call makes none.
      const settled = harness();
      settled.replaceJob(customersJob([customer(1)]));
      const idle = bulkOwner(settled, [
        {
          bulkActionKey,
          operation,
          settleUnsent: ({ effect: { ref } }) =>
            Effect.succeed(
              Option.some({ effectId: ref.effectId, owner: ref.operation.moduleId, status: 'accepted_no_change' }),
            ),
        },
      ]);
      yield* (yield* idle.worker).execute({ jobId }, context);
      expect(idle.calls).toEqual([]);
      expect(statusOf(settled, 1)).toBe('accepted_no_change');
    }),
  );

  const noCallNeeded = (status: 'accepted_no_change' | 'unavailable' = 'accepted_no_change'): OwnedOperation => ({
    bulkActionKey,
    operation,
    settleUnsent: ({ effect: { ref } }) =>
      Effect.succeed(Option.some({ effectId: ref.effectId, owner: ref.operation.moduleId, status })),
  });

  it.effect('settles sixteen effects that need no call in one transaction, in the order of their ids', () =>
    Effect.gen(function* settlesTogether() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(16).toReversed()));
      const owner = bulkOwner(fixture, [noCallNeeded()]);
      yield* (yield* owner.worker).execute({ jobId }, context);
      expect(owner.calls).toEqual([]);
      expect(group(16).map((_, index) => statusOf(fixture, index))).toEqual(
        Array.from({ length: 16 }, () => 'accepted_no_change'),
      );
      // The claim and the outcomes, with the end of the wave, are two transactions beside load, system eligibility and
      // staff entry and the call of the next job. Before: 21, and 6 while the end of the wave was read in one of its own.
      expect(fixture.work().transactions).toBe(6);
      expect(fixture.settleOrder).toEqual(group(16).map((_, index) => customerId(index)));
    }),
  );

  it.effect('settles the others alone when the ledger refuses one effect of a shared settlement', () =>
    Effect.gen(function* oneClaimLost() {
      const fixture = harness();
      fixture.atomic(true);
      fixture.replaceJob(customersJob(group(4)));
      fixture.lostClaims.add(customerId(2));
      const owner = bulkOwner(fixture, [noCallNeeded()]);
      const delivery = yield* Effect.result((yield* owner.worker).execute({ jobId }, context));
      expect(Result.isFailure(delivery)).toBe(true);
      expect(owner.calls).toEqual([]);
      expect([0, 1, 2, 3].map((index) => statusOf(fixture, index))).toEqual([
        'accepted_no_change',
        'accepted_no_change',
        undefined,
        'accepted_no_change',
      ]);
      const lost = fixture.job().effects.find(({ effect }) => effect.ref.effectId === customerId(2));
      expect(lost?.state).toBe('attempting');
    }),
  );

  it.effect('releases an unavailable effect for a later attempt, and settles it only on the last one', () =>
    Effect.gen(function* unavailableUnsent() {
      for (const { delivered, state } of [
        { delivered: context, state: 'indeterminate' },
        { delivered: lastContext, state: 'settled' },
      ]) {
        const fixture = harness();
        fixture.replaceJob(customersJob(group(3)));
        const owner = bulkOwner(fixture, [noCallNeeded('unavailable')]);
        yield* Effect.result((yield* owner.worker).execute({ jobId }, delivered));
        expect(fixture.job().effects.map((saved) => saved.state)).toEqual([state, state, state]);
        expect(fixture.settleOrder).toHaveLength(state === 'settled' ? 3 : 0);
      }
    }),
  );

  it.effect('keeps staggered readiness steps separate when both use the same bulk Action', () =>
    Effect.gen(function* staggered() {
      const fixture = harness();
      const [axes, confirm] = readinessOperations;
      const steps = [axes, confirm, axes].map((step, index) => {
        const effect = customer(index, index === 1 ? [{ effectKey: 'step', itemKey: 'customer-0' }] : []);
        const originalTarget = priceFixtureRef(step.moduleId, 'commerce.catalog.product', customerId(index));
        return { ...effect, ref: { ...effect.ref, operation: step, originalTarget } };
      });
      const job = yield* Schema.encodeEffect(SymmyExecutionJobSchema)(customersJob(steps));
      fixture.replaceJob(
        parseJob({
          ...job,
          effects: job.effects.map((saved, index) =>
            index === 0
              ? {
                  ...saved,
                  outcome: { effectId: customerId(0), owner: axes.moduleId, status: 'accepted_change' },
                  state: 'settled',
                  version: 2,
                }
              : saved,
          ),
        }),
      );
      const owner = bulkOwner(
        fixture,
        [axes, confirm].map((step) => ({ bulkActionKey, operation: step })),
      );
      yield* (yield* owner.worker).execute({ jobId }, context);
      expect(owner.sizes()).toEqual([1, 1]);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('sends a lone new command directly but keeps a grouped command together after a local decision', () =>
    Effect.gen(function* oneOrSeveral() {
      for (const count of [1, 2]) {
        const fixture = harness();
        fixture.replaceJob(customersJob(group(count)));
        fixture.execute((effect, pin) => pinOriginalRequest(pin).pipe(Effect.andThen(defaultExecute(effect))));
        const owner = bulkOwner(fixture, [
          {
            bulkActionKey,
            operation,
            resolve: ({ effect }) =>
              Effect.succeed(
                effect.ref.effectId === customerId(1)
                  ? {
                      effectId: effect.ref.effectId,
                      owner: effect.ref.operation.moduleId,
                      status: 'accepted_no_change' as const,
                    }
                  : effect,
              ),
            singleWhenAlone: true,
          },
        ]);
        yield* (yield* owner.worker).execute({ jobId }, context);
        expect(fixture.executed).toHaveLength(count === 1 ? 1 : 0);
        expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual(count === 1 ? [] : [[customerId(0)]]);
        if (count === 2) {
          expect(statusOf(fixture, 1)).toBe('accepted_no_change');
        }
      }
    }),
  );

  it.effect('sends the prices of a request in calls of sixteen instead of one by one', () =>
    Effect.gen(function* realPrices() {
      const fixture = harness();
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe('2026-11-16T10:00:00.000Z')));
      fixture.replaceJob(yield* requestedPriceJob(84));
      const owner = bulkOwner(fixture, [
        {
          bulkActionKey: symmyBulkOwnerOperationOf(priceOperation.entrypointKey)?.actionKey,
          operation: priceOperation,
        },
      ]);
      yield* (yield* owner.worker).execute({ jobId }, context);
      expect(fixture.executed).toEqual([]);
      expect(owner.sizes().toSorted((left, right) => left - right)).toEqual([
        4,
        ...Array.from({ length: 5 }, () => 16),
      ]);
      expect(owner.writes.size).toBe(84);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('holds a price that is not in force yet out of the call, and sends it when it is', () =>
    Effect.gen(function* futurePrice() {
      const fixture = harness();
      const due = DateTime.toEpochMillis(DateTime.makeUnsafe(futureAt));
      const later = { ...priceEffect(customerId(1), 'step'), dependsOn: [], itemId: customer(1).itemId };
      const { payload } = priceEffect().intent;
      const inForce = {
        ...priceEffect(customerId(0), 'step'),
        dependsOn: [],
        intent: { _tag: 'PriceDefine', payload: { ...payload, effectiveFrom: '2026-11-01T00:00:00.000Z' } },
        itemId: customer(0).itemId,
      };
      fixture.replaceJob(customersJob([inForce, later]));
      const owner = bulkOwner(fixture, [{ bulkActionKey, operation: priceOperation }]);
      const worker = yield* owner.worker;
      yield* TestClock.setTime(due - 60_000);
      const early = yield* Effect.result(worker.execute({ jobId }, context));
      expect(Option.getOrThrow(Result.getFailure(early))).toMatchObject({ wakeAtMs: due });
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[customerId(0)]]);
      expect(fixture.claimed).toEqual([customerId(0)]);
      yield* TestClock.setTime(due);
      yield* worker.execute({ jobId }, context);
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[customerId(0)], [customerId(1)]]);
      expect(fixture.executed).toEqual([]);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('groups ready prices by currency without splitting a currency by input position', () =>
    Effect.gen(function* currencies() {
      const fixture = harness();
      const prices = ['CZK', 'EUR', 'CZK'].map((currency, index) =>
        priceEffect(customerId(index), `price-${index}`, currency),
      );
      fixture.replaceJob(
        parseJob({
          ...(yield* Schema.encodeEffect(SymmyExecutionJobSchema)(initialJob)),
          effects: prices.map((effect) => ({ effect, outcome: null, state: 'planned', version: 0 })),
          plan: { items: [{ effects: prices, itemId, itemKey: 'item' }] },
        }),
      );
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(futureAt)));
      const owner = bulkOwner(fixture, [{ bulkActionKey, operation: priceOperation }]);
      yield* (yield* owner.worker).execute({ jobId }, context);
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual(
        expect.arrayContaining([[customerId(0), customerId(2)], [customerId(1)]]),
      );
      expect(owner.calls).toHaveLength(2);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('sends forty ready effects in three calls and one alone in a call of one', () =>
    Effect.gen(function* waves() {
      for (const { count, sizes } of [
        { count: 40, sizes: [8, 16, 16] },
        { count: 1, sizes: [1] },
      ]) {
        const fixture = harness();
        fixture.replaceJob(customersJob(group(count)));
        const owner = bulkOwner(fixture);
        yield* (yield* owner.worker).execute({ jobId }, context);
        expect(owner.sizes().toSorted((left, right) => left - right)).toEqual(sizes);
        expect(new Set(owner.calls.map(({ key }) => key)).size).toBe(sizes.length);
        expect(owner.writes.size).toBe(count);
        expect(allAccepted(fixture)).toBe(true);
        expect(fixture.executed).toHaveLength(0);
        for (const { effect, ownerCall, ownerInvocationId } of fixture.job().effects) {
          const call = Option.getOrThrow(ownerCall ?? Option.none());
          expect(owner.calls.find(({ key }) => key === call.idempotencyKey)?.effectIds).toContain(effect.ref.effectId);
          expect(Option.getOrUndefined(ownerInvocationId ?? Option.none())).toBe(invocationId);
        }
      }
    }),
  );

  // A person is created, onboarded and given a retail profile; a company is created, onboarded and given a purchasing
  // profile. A company takes two items of a plan, so sixteen of them are two jobs of eight.
  for (const { after, before, count, kind } of [
    { after: [1, 1, 1], before: 3, count: 1, kind: 'PERSON' as const },
    { after: [16, 16, 16], before: 48, count: 16, kind: 'PERSON' as const },
    { after: [1, 1, 1], before: 3, count: 1, kind: 'ORGANIZATION' as const },
    { after: [8, 8, 8, 8, 8, 8], before: 48, count: 16, kind: 'ORGANIZATION' as const },
  ]) {
    it.effect(`a request of ${count} ${kind} makes ${after.length} owner calls instead of ${before}`, () =>
      Effect.gen(function* realPlan() {
        const bulkSizes: number[] = [];
        let oneByOne = 0;
        for (const job of yield* requestedCustomerJobs(kind, count)) {
          const operations = [
            ...new Map(
              job.effects.map(({ effect: { ref } }) => [ref.operation.entrypointKey, ref.operation] as const),
            ).values(),
          ];
          for (const bulkForms of [true, false]) {
            const fixture = harness();
            fixture.replaceJob(job);
            const owner = bulkOwner(
              fixture,
              operations.map((each) => ({
                // A name that settles without its owner is in no call, in either form.
                bulkActionKey:
                  bulkForms && each.entrypointKey !== 'party.registry.update-party'
                    ? symmyBulkOwnerOperationOf(each.entrypointKey)?.actionKey
                    : undefined,
                operation: each,
              })),
            );
            yield* (yield* owner.worker).execute({ jobId }, context);
            expect(allAccepted(fixture)).toBe(true);
            // The name a new company was just created with settles from that answer: its adapter calls no owner.
            const alone = fixture.executed.filter(
              ({ ref }) => ref.operation.entrypointKey !== 'party.registry.update-party',
            );
            if (bulkForms) {
              expect(alone).toEqual([]);
              bulkSizes.push(...owner.sizes());
            } else {
              oneByOne += alone.length;
            }
          }
        }
        expect({ bulkSizes, oneByOne }).toEqual({ bulkSizes: after, oneByOne: before });
      }),
    );
  }

  it.effect('spends the database work of one owner write on sixteen effects', () =>
    Effect.gen(function* engineWork() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(16)));
      yield* (yield* bulkOwner(fixture).worker).execute({ jobId }, context);
      // Claim, pins, and proof with outcomes are three transactions beside load, system eligibility, staff entry and the
      // call of the next job. The last of them reads the end of the wave as well: a transaction of its own did before.
      expect(fixture.work().transactions).toBe(7);
      const single = harness();
      single.replaceJob(customersJob(group(1)));
      yield* (yield* bulkOwner(single).worker).execute({ jobId }, context);
      expect(fixture.work().statements).toBe(single.work().statements);
    }),
  );

  it.effect('reads the end of a wave with its last answers, and never while another call is open', () =>
    Effect.gen(function* lastCallReads() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(32)));
      const slow = new Set(group(16).map(({ ref }) => ref.effectId));
      const owner = bulkOwner(fixture, [
        {
          bulkActionKey,
          operation,
          resolve: ({ effect }) => Effect.sleep(slow.has(effect.ref.effectId) ? '1 second' : 0).pipe(Effect.as(effect)),
        },
      ]);
      const delivery = yield* Effect.forkChild((yield* owner.worker).execute({ jobId }, context));
      yield* TestClock.adjust('10 seconds');
      yield* Fiber.join(delivery);
      expect(owner.sizes()).toEqual([16, 16]);
      expect(fixture.attemptingAtRefresh).toEqual([0]);
      expect(fixture.work().transactions).toBe(2 * 3 + 4);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('reads the end of a wave alone when its last two calls commit at the same time', () =>
    Effect.gen(function* simultaneousCalls() {
      for (const local of [false, true]) {
        const fixture = harness();
        fixture.commitDelay('1 second');
        fixture.replaceJob(customersJob([...group(32), customer(32, [{ effectKey: 'step', itemKey: 'customer-31' }])]));
        const owner = bulkOwner(fixture, local ? [noCallNeeded()] : undefined);
        const delivery = yield* Effect.forkChild((yield* owner.worker).execute({ jobId }, context));
        yield* TestClock.adjust('30 seconds');
        yield* Fiber.join(delivery);
        expect(owner.sizes()).toEqual(local ? [] : [16, 16, 1]);
        // Neither call sees the other committed, so neither keeps a state that misses it.
        expect(fixture.attemptingAtRefresh).toEqual([0, 0]);
        const [callTransactions, lastWaveRead] = local ? [2, 1] : [3, 0];
        expect(fixture.work().transactions).toBe(3 * callTransactions + 4 + 1 + lastWaveRead);
        expect(fixture.job().effects.every(({ state }) => state === 'settled')).toBe(true);
        expect(fixture.claimed).toHaveLength(33);
      }
    }),
  );

  it.effect('replays nothing when the ledger stored the last answers of a wave but its commit got no answer', () =>
    Effect.gen(function* unknownCommit() {
      for (const local of [false, true]) {
        const fixture = harness();
        fixture.atomic(true);
        fixture.refreshOutage('acknowledgement');
        fixture.replaceJob(customersJob(group(3)));
        const owner = bulkOwner(fixture, local ? [noCallNeeded()] : undefined);
        const worker = yield* owner.worker;
        // Nothing proves the commit to this delivery, so it does not report the job as done.
        expect(Result.isFailure(yield* Effect.result(worker.execute({ jobId }, context)))).toBe(true);
        const stored = fixture.job();
        expect(stored.effects.every(({ state }) => state === 'settled')).toBe(true);
        yield* worker.execute({ jobId }, context);
        expect(fixture.job()).toEqual(stored);
        expect(fixture.claimed).toHaveLength(3);
        expect(owner.sizes()).toEqual(local ? [] : [3]);
        expect([...owner.ran.values()]).toEqual(local ? [] : [1, 1, 1]);
      }
    }),
  );

  it.effect('stores the other answers of a last call when one effect lost its lease, and fails the delivery', () =>
    Effect.gen(function* lostLease() {
      const fixture = harness();
      fixture.atomic(true);
      fixture.replaceJob(customersJob(group(3)));
      fixture.lostClaims.add(customerId(1));
      const owner = bulkOwner(fixture);
      const delivery = yield* Effect.result((yield* owner.worker).execute({ jobId }, context));
      expect(Result.isFailure(delivery)).toBe(true);
      expect([0, 1, 2].map((index) => statusOf(fixture, index))).toEqual([
        'accepted_change',
        undefined,
        'accepted_change',
      ]);
      expect(fixture.attemptingAtRefresh).toEqual([1]);
      expect([...owner.ran.values()]).toEqual([1, 1, 1]);
    }),
  );

  it.effect('takes over what another delivery settled or claimed by the end of the wave, and sends none of it', () =>
    Effect.gen(function* otherDelivery() {
      const child = customer(3, [{ effectKey: 'step', itemKey: 'customer-1' }]);
      const planned = customersJob([...group(3), child]).effects.at(-1);
      assert.isDefined(planned);
      const outcome = Option.some(yield* defaultExecute(planned.effect));
      for (const taken of ['settled', 'claimed'] as const) {
        const fixture = harness();
        fixture.replaceJob(customersJob([...group(3), child]));
        if (taken === 'claimed') {
          // Claimed after the state was read: the state is out of date, and the claim still refuses.
          fixture.lineage(customerId(3), 'busy');
        } else {
          fixture.beforeRefresh((live) => ({
            ...live,
            effects: live.effects.map((saved) =>
              saved.effect.ref.effectId === customerId(3)
                ? { ...saved, outcome, state: 'settled' as const, version: saved.version + 2 }
                : saved,
            ),
          }));
        }
        const owner = bulkOwner(fixture);
        const delivery = yield* Effect.result((yield* owner.worker).execute({ jobId }, context));
        expect(Result.isSuccess(delivery)).toBe(taken === 'settled');
        expect(owner.sizes()).toEqual([3]);
        expect(fixture.claimed).toHaveLength(taken === 'settled' ? 3 : 4);
      }
    }),
  );

  it.effect('settles locally again without the read of the end of the wave when that or its commit fails', () =>
    Effect.gen(function* failedLocalWaveEnd() {
      for (const outage of ['read', 'commit'] as const) {
        const fixture = harness();
        fixture.atomic(true);
        fixture.refreshOutage(outage);
        fixture.replaceJob(customersJob([...group(3), customer(3, [{ effectKey: 'step', itemKey: 'customer-1' }])]));
        const owner = bulkOwner(fixture, [noCallNeeded()]);
        yield* (yield* owner.worker).execute({ jobId }, context);
        expect(owner.calls).toEqual([]);
        expect([0, 1, 2, 3].map((index) => statusOf(fixture, index))).toEqual(
          Array.from({ length: 4 }, () => 'accepted_no_change'),
        );
        expect(fixture.claimed).toHaveLength(4);
      }
    }),
  );

  it.effect('loses no answer when the read of the end of the wave or its commit fails', () =>
    Effect.gen(function* failedWaveEnd() {
      for (const outage of ['read', 'commit'] as const) {
        const fixture = harness();
        fixture.atomic(true);
        fixture.refreshOutage(outage);
        fixture.replaceJob(customersJob([...group(3), customer(3, [{ effectKey: 'step', itemKey: 'customer-1' }])]));
        const parents: SymmyEffectAdapterInput['dependencies'][number][] = [];
        const owner = bulkOwner(fixture, [
          {
            bulkActionKey,
            operation,
            resolve: ({ dependencies, effect }) =>
              Effect.sync(() => {
                parents.push(...dependencies);
                return effect;
              }),
          },
        ]);
        yield* (yield* owner.worker).execute({ jobId }, context);
        expect(owner.sizes()).toEqual([3, 1]);
        expect([...owner.ran.values()]).toEqual([1, 1, 1, 1]);
        expect(allAccepted(fixture)).toBe(true);
        // The next wave starts from what was committed, with the pins and the invocation of the parent.
        const committed = fixture.job().effects.find(({ effect }) => effect.ref.effectId === customerId(1));
        expect(parents).toEqual([{ ...committed, itemKey: 'customer-1' }]);
        expect(Option.getOrThrow(committed?.ownerInvocationId ?? Option.none())).toBe(invocationId);
      }
    }),
  );

  it.effect('settles only the refused effect as refused, and only its dependents as unsupported', () =>
    Effect.gen(function* oneRefused() {
      const fixture = harness();
      const children = [5, 6].map((parent, index) =>
        customer(16 + index, [{ effectKey: 'step', itemKey: `customer-${parent}` }]),
      );
      fixture.replaceJob(customersJob([...group(16), ...children]));
      const owner = bulkOwner(fixture);
      owner.item((id) => (id === customerId(5) ? 'refused' : 'completed'));
      yield* (yield* owner.worker).execute({ jobId }, context);
      expect(owner.sizes()).toEqual([16, 1]);
      expect(owner.writes.size).toBe(16);
      expect([5, 6, 16, 17].map((index) => statusOf(fixture, index))).toEqual([
        'denied',
        'accepted_change',
        'unsupported',
        'accepted_change',
      ]);
      expect(group(16).filter((_, index) => statusOf(fixture, index) === 'accepted_change')).toHaveLength(15);
      const refused = fixture.job().effects.find(({ effect }) => effect.ref.effectId === customerId(5));
      expect(Option.isNone(refused?.ownerInvocationId ?? Option.none())).toBe(true);
    }),
  );

  it.effect('recovers a lost reply within the delivery under the one key, without a second write', () =>
    Effect.gen(function* lostReply() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(16)));
      const owner = bulkOwner(fixture);
      owner.deliver('reply_lost');
      const delivery = yield* Effect.forkChild((yield* owner.worker).execute({ jobId }, context));
      yield* TestClock.adjust('2 seconds');
      yield* Fiber.join(delivery);
      const [first, second] = owner.calls;
      expect(owner.calls).toHaveLength(2);
      expect(second).toEqual(first);
      expect([...owner.ran.values()]).toEqual(Array.from({ length: 16 }, () => 1));
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('recovers every effect after a crash at any point between the pins and the stored answers', () =>
    Effect.gen(function* crashes() {
      for (const { delivery, storing } of [
        { delivery: 'request_lost' as const, storing: true },
        { delivery: 'reply_lost' as const, storing: true },
        { delivery: 'worker_dies' as const, storing: true },
        { delivery: 'answered' as const, storing: false },
      ]) {
        const fixture = harness();
        fixture.atomic(true);
        fixture.replaceJob(customersJob(group(3)));
        const owner = bulkOwner(fixture);
        owner.lostAs(undecidable);
        owner.deliver(delivery);
        fixture.settleFails(!storing);
        const worker = yield* owner.worker;
        yield* Effect.exit(worker.execute({ jobId }, context));
        expect(fixture.job().effects.some(({ state }) => state === 'settled')).toBe(false);
        fixture.settleFails(false);
        yield* worker.execute({ jobId }, context);
        // The next delivery sends the pinned call as it was: one key, one set, one write of each effect.
        expect(owner.sizes()).toEqual([3, 3]);
        expect(new Set(owner.calls.map(({ key }) => key)).size).toBe(1);
        expect([...owner.ran.values()]).toEqual([1, 1, 1]);
        expect(allAccepted(fixture)).toBe(true);
      }
    }),
  );

  it.effect('repeats the pinned set when some of it settled meanwhile, and sends new work in another call', () =>
    Effect.gen(function* changedSet() {
      const fixture = harness();
      fixture.atomic(true);
      fixture.replaceJob(customersJob(group(4)));
      fixture.lineage(customerId(3), 'busy');
      const owner = bulkOwner(fixture);
      owner.lostAs(undecidable);
      owner.deliver('reply_lost');
      const worker = yield* owner.worker;
      yield* Effect.exit(worker.execute({ jobId }, context));
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[0, 1, 2].map(customerId)]);
      const interrupted = fixture.job();
      const [first, ...others] = interrupted.effects;
      assert.isDefined(first);
      const outcome = Option.some(yield* defaultExecute(first.effect));
      fixture.replaceJob({ ...interrupted, effects: [{ ...first, outcome, state: 'settled' }, ...others] });
      fixture.lineage(customerId(3), 'free');
      yield* worker.execute({ jobId }, context);
      const later = owner.calls.slice(1).toSorted((left, right) => right.effectIds.length - left.effectIds.length);
      expect(later).toEqual([owner.calls[0], { effectIds: [customerId(3)], key: expect.any(String) }]);
      expect(new Set(owner.calls.map(({ key }) => key)).size).toBe(2);
      expect([...owner.ran.values()]).toEqual([1, 1, 1, 1]);
      expect(fixture.claimed.filter((id) => id === customerId(0))).toHaveLength(1);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('pins a call as the ledger does: whole at first, then only what is held under exactly that call', () =>
    Effect.gen(function* ledgerPins() {
      const { effects } = customersJob(group(3));
      const ids = [0, 1, 2].map(customerId);
      const request = {
        authContextRef: 'fixture-owner-authorization',
        executorPrincipalId: systemId,
        requestHash: 'a'.repeat(64),
      };
      const identity = { ...request, ownerCall: yield* ownerCallOf(ids) };
      const fresh = effects.map((saved) => ({ ...saved, state: 'attempting' as const, version: 1 }));
      const pinnedAlready = yield* Effect.all(
        fresh.map((saved) =>
          Schema.encodeEffect(SymmyExecutionEffectStateSchema)(saved).pipe(
            Effect.flatMap((encoded) =>
              Schema.decodeUnknownEffect(SymmyExecutionEffectStateSchema)({
                ...encoded,
                ownerAuthContextRef: request.authContextRef,
                ownerCall: { effectIds: ids, idempotencyKey: jobId },
                ownerExecutorPrincipalId: systemId,
                ownerRequestHash: request.requestHash,
              }),
            ),
          ),
        ),
        { concurrency: 1 },
      );
      const pinsOf = (indexes: readonly number[], version = 1) =>
        indexes.flatMap((index) =>
          fresh
            .slice(index, index + 1)
            .map(({ effect }) => ({ effectId: effect.ref.effectId, resolved: Option.none(), version })),
        );
      expect(pinsAccepted(fresh, identity, pinsOf([0, 1, 2]))).toBe(true);
      expect(pinsAccepted(pinnedAlready, identity, pinsOf([1, 2]))).toBe(true);
      expect(pinsAccepted(pinnedAlready, identity, pinsOf([2, 0]))).toBe(true);
      // A first pin is the whole call in its own order.
      expect(pinsAccepted(fresh, identity, pinsOf([1, 2]))).toBe(false);
      expect(pinsAccepted(fresh, identity, pinsOf([1, 0, 2]))).toBe(false);
      for (const stored of [fresh, pinnedAlready]) {
        expect(pinsAccepted(stored, identity, [])).toBe(false);
        expect(pinsAccepted(stored, identity, pinsOf([0, 1, 1]))).toBe(false);
        expect(pinsAccepted(stored, identity, pinsOf([0, 1, 2], 2))).toBe(false);
      }
      const settledFirst = pinnedAlready.map((saved, index) =>
        index === 0 ? { ...saved, state: 'settled' as const } : saved,
      );
      expect(pinsAccepted(settledFirst, identity, pinsOf([1, 2]))).toBe(true);
      expect(pinsAccepted(settledFirst, identity, pinsOf([0, 1, 2]))).toBe(false);
      for (const other of [
        { ...identity, authContextRef: 'another-authorization' },
        { ...identity, executorPrincipalId: principalId },
        { ...identity, requestHash: 'b'.repeat(64) },
        { ...identity, ownerCall: yield* ownerCallOf(ids, routeId) },
        { ...identity, ownerCall: yield* ownerCallOf(ids.toReversed()) },
        { ...identity, ownerCall: yield* ownerCallOf(ids.slice(1)) },
        { ...identity, ownerCall: yield* ownerCallOf([...ids, routeId]) },
      ]) {
        expect(pinsAccepted(pinnedAlready, other, pinsOf([1, 2]))).toBe(false);
      }
    }),
  );

  it.effect('sends an effect its owner rolled back again in another call, without the settled ones', () =>
    Effect.gen(function* rolledBack() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(4)));
      const owner = bulkOwner(fixture);
      owner.item((id, time) => (id === customerId(2) && time === 1 ? 'unavailable' : 'completed'));
      const delivery = yield* Effect.forkChild((yield* owner.worker).execute({ jobId }, context));
      yield* TestClock.adjust('2 seconds');
      yield* Fiber.join(delivery);
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[0, 1, 2, 3].map(customerId), [customerId(2)]]);
      expect(new Set(owner.calls.map(({ key }) => key)).size).toBe(2);
      expect(owner.writes.size).toBe(4);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  for (const later of ['completed', 'refused'] as const) {
    it.effect(`keeps effects in a committed call without a reply, though the owner would now answer ${later}`, () =>
      Effect.gen(function* forgottenReply() {
        const fixture = harness();
        fixture.replaceJob(customersJob(group(3)));
        const owner = bulkOwner(fixture);
        owner.lostAs(undecidable);
        owner.deliver('reply_lost');
        yield* Effect.exit((yield* owner.worker).execute({ jobId }, context));
        owner.forgetReplies();
        owner.item(() => later);
        const states: (readonly string[])[] = [];
        for (const [worker, attempt] of [
          [owner.worker, context],
          [owner.recoveryWorker, context],
          [owner.recoveryWorker, lastContext],
        ] as const) {
          const delivery = yield* Effect.forkChild(Effect.exit((yield* worker).execute({ jobId }, attempt)));
          yield* TestClock.adjust('1 minute');
          yield* Fiber.join(delivery);
          states.push(fixture.job().effects.map(({ state }) => state));
        }
        // The last attempt leaves them open too: its delivery ends dead, and an operator settles them from the reply.
        expect(states.flat().every((state) => state === 'indeterminate')).toBe(true);
        // Every resend is the committed request itself, so the owner runs nothing again and no effect loses its call.
        expect(new Set(owner.calls.map(({ key }) => key)).size).toBe(1);
        expect(fixture.executed).toEqual([]);
        expect([...owner.ran.values()]).toEqual([1, 1, 1]);
        const [sent] = owner.calls;
        for (const { outcome, ownerCall } of fixture.job().effects) {
          expect(outcome).toEqual(Option.none());
          expect(Option.getOrUndefined(ownerCall ?? Option.none())?.idempotencyKey).toBe(sent?.key);
        }
      }),
    );
  }

  it.effect('ends what the owner never answered as unavailable on the last attempt, and nothing as applied', () =>
    Effect.gen(function* lastAttempt() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(3)));
      const owner = bulkOwner(fixture);
      owner.item((id) => (id === customerId(1) ? 'unavailable' : 'completed'));
      yield* (yield* owner.worker).execute({ jobId }, lastContext);
      expect([0, 1, 2].map((index) => statusOf(fixture, index))).toEqual([
        'accepted_change',
        'unavailable',
        'accepted_change',
      ]);
      const lost = harness();
      lost.replaceJob(customersJob(group(2)));
      const silent = bulkOwner(lost);
      silent.deliver('request_lost');
      yield* (yield* silent.worker).execute({ jobId }, lastContext);
      expect([0, 1].map((index) => statusOf(lost, index))).toEqual(['unavailable', 'unavailable']);
      expect(silent.writes.size).toBe(0);
    }),
  );

  it.effect(
    'still learns on the last attempt what a call it sent there committed, and fails the delivery if it cannot',
    () =>
      Effect.gen(function* committedOnLastAttempt() {
        for (const { ends, lostAs } of [
          { ends: 'settled', lostAs: ownerUnreachable },
          { ends: 'indeterminate', lostAs: undecidable },
        ]) {
          const fixture = harness();
          fixture.replaceJob(customersJob(group(2)));
          const owner = bulkOwner(fixture);
          owner.lostAs(lostAs);
          owner.deliver('reply_lost');
          const delivery = yield* Effect.forkChild(Effect.exit((yield* owner.worker).execute({ jobId }, lastContext)));
          yield* TestClock.adjust('1 minute');
          const exit = yield* Fiber.join(delivery);
          expect(Exit.isSuccess(exit)).toBe(ends === 'settled');
          expect(fixture.job().effects.map(({ state }) => state)).toEqual([ends, ends]);
          expect(allAccepted(fixture)).toBe(ends === 'settled');
          expect(owner.writes.size).toBe(2);
        }
      }),
  );

  it.effect('tells a call Core does not know from a Core that cannot be asked on the last attempt', () =>
    Effect.gen(function* lookupOutage() {
      const answers: readonly {
        readonly asked: ReturnType<OriginalActionInvocationRead>;
        readonly ends: readonly [state: string, status: string | null];
      }[] = [
        { asked: Effect.succeed(Option.none()), ends: ['settled', 'unavailable'] },
        { asked: Effect.fail(accessDecisionUnavailable('The lookup is down')), ends: ['indeterminate', null] },
      ];
      for (const { asked, ends } of answers) {
        const fixture = harness();
        fixture.replaceJob(customersJob(group(2)));
        const owner = bulkOwner(fixture);
        owner.lostAs(undecidable);
        owner.deliver('request_lost');
        const worker = yield* owner.worker;
        fixture.readOriginal(() => asked);
        const exit = yield* Effect.exit(worker.execute({ jobId }, lastContext));
        expect(Exit.isSuccess(exit)).toBe(ends[0] === 'settled');
        for (const { outcome, ownerCall, state } of fixture.job().effects) {
          expect([state, Option.getOrNull(outcome)?.status ?? null]).toEqual(ends);
          expect(Option.isSome(ownerCall ?? Option.none())).toBe(true);
        }
      }
    }),
  );

  it.effect('never ends an effect on the last attempt whose pin is not the request its call was sent as', () =>
    Effect.gen(function* wrongPins() {
      // One pin that differs from the others of the call, and a whole call of pins that agree and are all wrong.
      for (const wrong of [[0], [0, 1, 2]]) {
        for (const delivery of ['reply_lost', 'request_lost'] as const) {
          const fixture = harness();
          fixture.replaceJob(customersJob(group(3)));
          const owner = bulkOwner(fixture);
          owner.lostAs(undecidable);
          owner.deliver(delivery);
          yield* Effect.exit((yield* owner.worker).execute({ jobId }, context));
          const left = fixture.job();
          const tamper = Effect.fnUntraced(function* tamper(saved: (typeof left.effects)[number], index: number) {
            const encoded = yield* Schema.encodeEffect(SymmyExecutionEffectStateSchema)(saved);
            return yield* Schema.decodeUnknownEffect(SymmyExecutionEffectStateSchema)({
              ...encoded,
              ownerRequestHash: wrong.includes(index) ? 'b'.repeat(64) : encoded.ownerRequestHash,
            });
          });
          const effects = yield* Effect.all(left.effects.map(tamper), { concurrency: 1 });
          fixture.replaceJob({ ...left, effects });
          // Core finds an original only by its exact request, and it has none of these.
          fixture.readOriginal(() => Effect.succeed(Option.none()));
          const exit = yield* Effect.exit((yield* owner.recoveryWorker).execute({ jobId }, lastContext));
          expect(Exit.isSuccess(exit)).toBe(false);
          expect(owner.calls).toHaveLength(1);
          expect(fixture.executed).toEqual([]);
          for (const { outcome, ownerCall, state } of fixture.job().effects) {
            expect([state, Option.isNone(outcome)]).toEqual(['indeterminate', true]);
            expect(Option.isSome(ownerCall ?? Option.none())).toBe(true);
          }
        }
      }
    }),
  );

  it.effect(
    'ends a pinned call as unavailable on the last attempt once its exact request is known never to have arrived',
    () =>
      Effect.gen(function* neverArrived() {
        const fixture = harness();
        fixture.replaceJob(customersJob(group(2)));
        const owner = bulkOwner(fixture);
        owner.lostAs(undecidable);
        owner.deliver('request_lost', 'request_lost');
        yield* Effect.exit((yield* owner.worker).execute({ jobId }, context));
        yield* (yield* owner.recoveryWorker).execute({ jobId }, lastContext);
        expect(owner.calls).toHaveLength(2);
        expect([0, 1].map((index) => statusOf(fixture, index))).toEqual(['unavailable', 'unavailable']);
      }),
  );

  it.effect('finishes a job an earlier release left half sent: the call it made alone is recovered alone', () =>
    Effect.gen(function* earlierRelease() {
      const fixture = harness();
      const job = customersJob(group(3));
      const [sentAlone] = job.effects;
      assert.isDefined(sentAlone);
      const before = yield* Schema.decodeUnknownEffect(SymmyExecutionEffectStateSchema)({
        ...(yield* Schema.encodeEffect(SymmyExecutionEffectStateSchema)(sentAlone)),
        ownerAuthContextRef: 'fixture-owner-authorization',
        ownerExecutorPrincipalId: systemId,
        ownerRequestHash: 'a'.repeat(64),
        state: 'indeterminate',
        version: 1,
      });
      fixture.replaceJob({ ...job, effects: [before, ...job.effects.slice(1)] });
      const owner = bulkOwner(fixture);
      yield* (yield* owner.worker).execute({ jobId }, context);
      expect(fixture.recovered.map(({ ref }) => ref.effectId)).toEqual([customerId(0)]);
      expect(fixture.executed).toHaveLength(0);
      expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[1, 2].map(customerId)]);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('sends no open call again once the route is closed, but still learns what a committed one did', () =>
    Effect.gen(function* closedRoute() {
      for (const { calls, delivery } of [
        { calls: 1, delivery: 'request_lost' as const },
        { calls: 2, delivery: 'reply_lost' as const },
      ]) {
        const fixture = harness();
        fixture.replaceJob(customersJob(group(2)));
        const owner = bulkOwner(fixture);
        owner.lostAs(undecidable);
        owner.deliver(delivery);
        const worker = yield* owner.worker;
        yield* Effect.exit(worker.execute({ jobId }, context));
        fixture.routeEligible(false);
        yield* Effect.exit(worker.execute({ jobId }, context));
        expect(owner.calls).toHaveLength(calls);
        expect(allAccepted(fixture)).toBe(delivery === 'reply_lost');
        expect(owner.writes.size).toBe(delivery === 'reply_lost' ? 2 : 0);
      }
    }),
  );

  it.effect('ends every call a newer release left pinned, and starts none of its own', () =>
    Effect.gen(function* rolledBackRelease() {
      for (const delivery of ['request_lost', 'reply_lost', 'worker_dies'] as const) {
        const fixture = harness();
        fixture.replaceJob(customersJob(group(4)));
        fixture.lineage(customerId(3), 'busy');
        const owner = bulkOwner(fixture);
        owner.lostAs(undecidable);
        owner.deliver(delivery);
        yield* Effect.exit((yield* owner.worker).execute({ jobId }, context));
        expect(owner.calls.map(({ effectIds }) => effectIds)).toEqual([[0, 1, 2].map(customerId)]);
        expect(fixture.job().effects.some(({ state }) => state === 'settled')).toBe(false);
        fixture.lineage(customerId(3), 'free');
        yield* (yield* owner.recoveryWorker).execute({ jobId }, context);
        // The pinned call went out once more as it was, and what was never sent went alone.
        expect(owner.calls).toHaveLength(2);
        expect(owner.calls[1]).toEqual(owner.calls[0]);
        expect([...owner.ran.values()]).toEqual([1, 1, 1]);
        expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([customerId(3)]);
        expect(fixture.recovered).toEqual([]);
        expect(allAccepted(fixture)).toBe(true);
      }
    }),
  );

  it.effect('gives an owner that names its items the one committed invocation of the recovered call', () =>
    Effect.gen(function* namesItems() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(3)));
      const owner = bulkOwner(fixture);
      owner.lostAs(undecidable);
      owner.deliver('reply_lost');
      yield* Effect.exit((yield* owner.worker).execute({ jobId }, context));
      expect(owner.itemInvocations).toEqual([]);
      owner.nameItems();
      yield* (yield* owner.recoveryWorker).execute({ jobId }, context);
      expect(owner.itemInvocations).toEqual([invocationId]);
      expect(owner.calls).toHaveLength(2);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('leaves a call alone it cannot repeat exactly, and answers nothing for it', () =>
    Effect.gen(function* otherRequest() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(2)));
      const owner = bulkOwner(fixture);
      owner.lostAs(undecidable);
      owner.deliver('reply_lost');
      yield* Effect.exit((yield* owner.worker).execute({ jobId }, context));
      const left = fixture.job();
      const [first, ...others] = left.effects;
      assert.isDefined(first);
      const moved = yield* Schema.decodeUnknownEffect(SymmyExecutionEffectStateSchema)({
        ...(yield* Schema.encodeEffect(SymmyExecutionEffectStateSchema)(first)),
        ownerRequestHash: 'b'.repeat(64),
      });
      fixture.replaceJob({ ...left, effects: [moved, ...others] });
      yield* Effect.exit((yield* owner.recoveryWorker).execute({ jobId }, context));
      expect(owner.calls).toHaveLength(1);
      expect(fixture.executed).toEqual([]);
      expect(fixture.job().effects.some(({ state }) => state === 'settled')).toBe(false);
    }),
  );

  it.effect('sends alone what the owner rolled back in a recovered call', () =>
    Effect.gen(function* leavesTheCall() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(3)));
      fixture.recover(() => Effect.succeed({ status: 'not_committed' }));
      const owner = bulkOwner(fixture);
      owner.lostAs(undecidable);
      owner.deliver('reply_lost');
      owner.item((id) => (id === customerId(2) ? 'unavailable' : 'completed'));
      yield* Effect.exit((yield* owner.worker).execute({ jobId }, context));
      const delivery = yield* Effect.forkChild((yield* owner.recoveryWorker).execute({ jobId }, context));
      yield* TestClock.adjust('2 seconds');
      yield* Fiber.join(delivery);
      expect(owner.calls).toHaveLength(2);
      expect(fixture.executed.map(({ ref }) => ref.effectId)).toEqual([customerId(2)]);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );

  it.effect('sends every effect alone in the release that only recovers calls', () =>
    Effect.gen(function* startsNone() {
      const fixture = harness();
      fixture.replaceJob(customersJob(group(20)));
      const owner = bulkOwner(fixture);
      yield* (yield* owner.recoveryWorker).execute({ jobId }, context);
      expect(owner.calls).toEqual([]);
      expect(fixture.executed).toHaveLength(20);
      expect(fixture.job().effects.every(({ ownerCall }) => Option.isNone(ownerCall ?? Option.none()))).toBe(true);
      expect(allAccepted(fixture)).toBe(true);
    }),
  );
});
