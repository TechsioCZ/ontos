import { withoutModuleOperationExecution } from '../modules/module-operation-execution.ts';
import { nativeOutboxClaimRevision, withNativeOutboxClaimExecution } from './worker-runtime-binding.ts';
/* eslint-disable unicorn/no-array-method-this-argument -- Effect's dual flatMap API is intentional. expires: 2026-12-31. */
// @effect-diagnostics effectFnOpportunity:off globalDateInEffect:off instanceOfSchema:off -- Existing compatibility boundary; expires: 2026-12-31.
import { Context, DateTime, Effect, Exit, Layer, Option, Ref, Schema } from 'effect';

import type {
  AnyOutboxWorkerRegistration,
  OutboxWorkerHandlerContext,
  OutboxWorkerRequirements,
  OutboxWorkerSubscription,
} from './definition.ts';
import {
  getOutboxWorkerHandler,
  attestOutboxWorkerHandlerContext,
  validateOutboxWorkerRegistrations,
  validateOutboxWorkerSubscriptions,
} from './definition.ts';
import {
  OutboxHandlerExecutionError,
  OutboxPayloadDecodeError,
  OutboxWorkerDeferred,
  OutboxWorkerDescriptorError,
} from './errors.ts';
import type { PersistenceFailure } from '../database/persistence-failure.ts';
import type { OutboxClaimLostError } from './errors.ts';
import { OUTBOX_DEFERRED_ATTEMPT_MESSAGE } from './outbox-worker-deferred.ts';
import { OutboxRepository } from './repository.ts';
import {
  OutboxDeclaredFailureIdentitySchema,
  outboxDeclaredFailureDiagnostics,
} from './declared-failure-diagnostics.ts';
import type { ApplicationCompositionAuthorityError } from '../modules/application-composition-authority.ts';
import type { OutboxClaim, OutboxRepositoryService as OutboxRepositoryPort } from './repository.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

export interface RunOutboxCycleInput<Registration extends AnyOutboxWorkerRegistration = AnyOutboxWorkerRegistration> {
  readonly claimOwner: string;
  readonly compositionRevision: string;
  readonly maxDeliveries?: number;
  /**
   * Fixed timestamp for deterministic tests. Every claim and success/failure settlement in the
   * cycle uses this value, without advancing with the Effect Clock. Omit in production so each
   * operation reads fresh Effect time.
   */
  readonly now?: Date;
  readonly registrations: readonly Registration[];
  readonly subscriptions: readonly OutboxWorkerSubscription[];
}

export interface MatchOutboxMessagesInput {
  readonly compositionRevision: string;
  readonly now?: Date;
}

export interface OutboxMatchResult {
  readonly deliveriesCreated: number;
  readonly messagesMatched: number;
}

export interface OutboxCycleResult {
  readonly claimed: number;
  readonly dead: number;
  readonly deliveriesCreated: number;
  readonly failed: number;
  readonly messagesMatched: number;
  readonly retried: number;
  readonly succeeded: number;
}

export type OutboxCycleError =
  | ApplicationCompositionAuthorityError
  | OutboxClaimLostError
  | PersistenceFailure
  | OutboxWorkerDescriptorError;

export interface OutboxRuntimeService {
  readonly matchMessages: (
    input: MatchOutboxMessagesInput,
  ) => Effect.Effect<
    OutboxMatchResult,
    ApplicationCompositionAuthorityError | PersistenceFailure | OutboxWorkerDescriptorError
  >;
  readonly runCycle: <Registration extends AnyOutboxWorkerRegistration>(
    input: RunOutboxCycleInput<Registration>,
  ) => Effect.Effect<OutboxCycleResult, OutboxCycleError, OutboxWorkerRequirements<Registration>>;
}

const descriptorFailure = (reason: string): OutboxWorkerDescriptorError =>
  new OutboxWorkerDescriptorError({
    code: 'outbox_worker_descriptor_invalid',
    reason,
  });

const validateCycleInput = Effect.fn('OutboxRuntime.validateCycleInput')(function* validateCycleInputEffect<
  Registration extends AnyOutboxWorkerRegistration,
>(input: RunOutboxCycleInput<Registration>) {
  if (!/^[a-f0-9]{64}$/u.test(input.compositionRevision)) {
    return yield* descriptorFailure('compositionRevision must identify an approved Application Composition');
  }
  if (input.claimOwner.trim().length === 0 || input.claimOwner.length > 200) {
    return yield* descriptorFailure('claimOwner must be a non-empty stable runtime identity');
  }
  const maxDeliveries = input.maxDeliveries ?? 100;
  if (!Number.isSafeInteger(maxDeliveries) || maxDeliveries < 1 || maxDeliveries > 1000) {
    return yield* descriptorFailure('maxDeliveries must be an integer from 1 through 1000');
  }
  const clockOverride = input.now;
  if (clockOverride !== undefined && Option.isNone(DateTime.make(clockOverride))) {
    return yield* descriptorFailure('now must be a valid timestamp');
  }
  const registrations = yield* Effect.try({
    catch: (error) =>
      Schema.is(OutboxWorkerDescriptorError)(error)
        ? error
        : descriptorFailure('The Outbox Worker descriptor set is invalid'),
    try: () => validateOutboxWorkerRegistrations(input.registrations),
  });
  return {
    claimOwner: input.claimOwner,
    clockOverride,
    compositionRevision: input.compositionRevision,
    maxDeliveries,
    registrations,
  };
});

const claimAnnotations = (claim: OutboxClaim, outcome?: string) =>
  withOptionalProperty(
    withOptionalProperty(
      {
        attempt: claim.attemptNumber,
        claimId: claim.claimId,
        consumerModuleKey: claim.consumerModuleKey,
      },
      claim.correlationId !== undefined,
      'correlationId',
      claim.correlationId,
      {
        deliveryId: claim.deliveryId,
        messageId: claim.messageId,
      },
    ),
    outcome !== undefined,
    'outcome',
    outcome,
    {
      producerModuleKey: claim.producerModuleKey,
      tenantId: claim.tenantId,
      topic: claim.topic,
      workerKey: claim.workerKey,
    },
  );

const logUnexpectedPersistence = (claim?: OutboxClaim) =>
  Effect.annotateLogs(
    Effect.logError('Unexpected Outbox persistence failure'),
    claim === undefined ? { outcome: 'persistence_failure' } : claimAnnotations(claim, 'persistence_failure'),
  );

const withOutcomeSpan = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
  claim: OutboxClaim,
  outcome: string,
): Effect.Effect<Value, Failure, Requirements> =>
  effect.pipe(
    Effect.withSpan('OutboxWorker.finalize', {
      attributes: claimAnnotations(claim, outcome),
    }),
  );

const handlerContext = (
  claim: OutboxClaim,
  legalEntityScope: 'forbidden' | 'required',
  compositionRevision: string,
): OutboxWorkerHandlerContext =>
  attestOutboxWorkerHandlerContext(
    withOptionalProperty(
      withOptionalProperty(
        withOptionalProperty(
          withOptionalProperty(
            {
              attemptNumber: claim.attemptNumber,
              claimId: claim.claimId,
              compositionRevision,
            },
            claim.originatorInvocationId !== undefined,
            'originatorInvocationId',
            claim.originatorInvocationId,
            {},
          ),
          claim.originatorLegalEntityId !== undefined,
          'originatorLegalEntityId',
          claim.originatorLegalEntityId,
          {},
        ),
        claim.actorPrincipalId !== undefined,
        'actorPrincipalId',
        claim.actorPrincipalId,
        {},
      ),
      claim.correlationId !== undefined,
      'correlationId',
      claim.correlationId,
      {
        consumerModuleKey: claim.consumerModuleKey,
        deliveryId: claim.deliveryId,
        domainEventId: claim.domainEventId,
        legalEntityScope,
        messageId: claim.messageId,
        producerModuleKey: claim.producerModuleKey,
        tenantId: claim.tenantId,
        tenantSequenceNo: claim.tenantSequenceNo,
        topic: claim.topic,
        workerKey: claim.workerKey,
      },
    ),
  );

const subscriptionMatchesRegistration = (
  subscription: OutboxWorkerSubscription | undefined,
  registration: AnyOutboxWorkerRegistration,
): boolean =>
  subscription !== undefined &&
  subscription.consumerModuleKey === registration.descriptor.consumerModuleKey &&
  subscription.entrypoint.entrypointKey === registration.descriptor.entrypoint.entrypointKey &&
  subscription.entrypoint.moduleKey === registration.descriptor.entrypoint.moduleKey &&
  subscription.entrypoint.role === registration.descriptor.entrypoint.role &&
  subscription.entrypoint.access === registration.descriptor.entrypoint.access &&
  subscription.entrypoint.scope === registration.descriptor.entrypoint.scope &&
  subscription.producerModuleKey === registration.descriptor.producerModuleKey &&
  subscription.topic === registration.descriptor.topic;

const validateDeployedRegistrationSnapshot = Effect.fn('OutboxRuntime.validateDeployedRegistrationSnapshot')(
  function* validateDeployedRegistrationSnapshotEffect(
    registrations: readonly AnyOutboxWorkerRegistration[],
    subscriptions: readonly OutboxWorkerSubscription[],
  ) {
    const subscriptionsByKey = new Map(subscriptions.map((subscription) => [subscription.workerKey, subscription]));
    for (const registration of registrations) {
      if (!subscriptionMatchesRegistration(subscriptionsByKey.get(registration.descriptor.workerKey), registration)) {
        return yield* descriptorFailure(
          `worker ${registration.descriptor.workerKey} is absent from the installed subscription catalog`,
        );
      }
    }
    if (subscriptions.length !== registrations.length) {
      return yield* descriptorFailure(
        'the owner-local worker registration set contradicts its deployed descriptor snapshot',
      );
    }
  },
);

interface OutboxCycleProgress {
  readonly claimed: number;
  readonly dead: number;
  readonly failed: number;
  readonly retried: number;
  readonly stopped: boolean;
  readonly succeeded: number;
}

const initialCycleProgress = (): OutboxCycleProgress => ({
  claimed: 0,
  dead: 0,
  failed: 0,
  retried: 0,
  stopped: false,
  succeeded: 0,
});

interface OutboxCycleExecution<Registration extends AnyOutboxWorkerRegistration> {
  readonly claimOwner: string;
  /** Deterministic clock for tests only; production cycles read a fresh clock per delivery. */
  readonly clockOverride: Date | undefined;
  readonly compositionRevision: string;
  readonly registrations: readonly Registration[];
  readonly registrationsByKey: ReadonlyMap<string, Registration>;
}

const matchMessagesWithRepository = Effect.fn('makeOutboxRuntime.matchMessages')(
  function* matchMessagesWithRepositoryEffect(repository: OutboxRepositoryPort, input: MatchOutboxMessagesInput) {
    if (!/^[a-f0-9]{64}$/u.test(input.compositionRevision)) {
      return yield* descriptorFailure('compositionRevision must identify an approved Application Composition');
    }
    const now = input.now ?? (yield* DateTime.nowAsDate);
    if (Number.isNaN(now.getTime())) {
      return yield* descriptorFailure('now must be a valid timestamp');
    }
    return yield* repository
      .matchUnmatched(input.compositionRevision, now)
      .pipe(Effect.tapErrorTag('PersistenceFailure', () => logUnexpectedPersistence()));
  },
);

const failOutboxDelivery = Effect.fn('OutboxRuntime.failDelivery')(function* failOutboxDeliveryEffect(
  repository: OutboxRepositoryPort,
  claim: OutboxClaim,
  now: Date,
  state: OutboxCycleProgress,
  reason: string,
  outcome: string,
  wakeAt?: Date,
) {
  const status = yield* repository.fail(claim, reason, now, wakeAt).pipe(
    Effect.tapErrorTag('PersistenceFailure', () => logUnexpectedPersistence(claim)),
    (effect) => withOutcomeSpan(effect, claim, outcome),
  );
  return {
    ...state,
    dead: state.dead + (status === 'dead' ? 1 : 0),
    failed: state.failed + (wakeAt === undefined ? 1 : 0),
    retried: state.retried + (status === 'pending' ? 1 : 0),
  };
});

const processNextOutboxDelivery = Effect.fn('makeOutboxRuntime.processNextDelivery')(
  function* processNextOutboxDeliveryEffect<Registration extends AnyOutboxWorkerRegistration>(
    repository: OutboxRepositoryPort,
    execution: OutboxCycleExecution<Registration>,
    state: OutboxCycleProgress,
  ) {
    // Read the claim clock per delivery. Reusing one cycle-start timestamp wrote leases that had already
    // expired by the time the claim reached the handler, so a second runtime could reclaim and execute the
    // same delivery concurrently.
    const deliveryNow = execution.clockOverride ?? (yield* DateTime.nowAsDate);
    const claimOption = yield* repository
      .claimNext(execution.registrations, execution.claimOwner, deliveryNow, execution.compositionRevision)
      .pipe(Effect.tapError(() => logUnexpectedPersistence()));
    if (Option.isNone(claimOption)) {
      return { ...state, stopped: true };
    }
    const claim = claimOption.value;
    const claimedState = { ...state, claimed: state.claimed + 1 };
    const registration = execution.registrationsByKey.get(claim.workerKey);
    if (registration === undefined) {
      return yield* descriptorFailure(`claimed delivery references unknown worker ${claim.workerKey}`);
    }
    const decoded = yield* Effect.exit(
      Schema.decodeUnknownEffect(registration.descriptor.payloadSchema, { onExcessProperty: 'error' })(
        claim.payloadJson,
      ),
    );
    if (Exit.isFailure(decoded)) {
      const decodeError = new OutboxPayloadDecodeError({
        code: 'outbox_payload_invalid',
        reason: 'The Outbox Message payload does not match its published schema',
      });
      return yield* failOutboxDelivery(
        repository,
        claim,
        execution.clockOverride ?? (yield* DateTime.nowAsDate),
        claimedState,
        decodeError.reason,
        'payload_decode_failure',
      );
    }

    const context = handlerContext(
      claim,
      registration.descriptor.legalEntityScope ?? 'required',
      nativeOutboxClaimRevision(claim, registration) ?? execution.compositionRevision,
    );
    const handler = getOutboxWorkerHandler(registration);
    const handlerExit = yield* Effect.exit(
      withNativeOutboxClaimExecution(
        claim,
        registration,
        context,
        Effect.suspend(() => handler(decoded.value, context)),
      ).pipe(
        Effect.matchEffect({
          onFailure: (error): Effect.Effect<'declared_failure' | OutboxWorkerDeferred> =>
            Schema.is(OutboxWorkerDeferred)(error)
              ? Effect.succeed(error)
              : Effect.annotateLogs(Effect.logWarning('Outbox Worker handler returned a declared failure'), {
                  ...claimAnnotations(claim, 'declared_failure'),
                  ...outboxDeclaredFailureDiagnostics(
                    Schema.decodeUnknownResult(OutboxDeclaredFailureIdentitySchema)(error),
                  ),
                }).pipe(Effect.as('declared_failure' as const)),
          onSuccess: (): Effect.Effect<'success'> => Effect.succeed('success' as const),
        }),
        Effect.withSpan('OutboxWorker.handle', {
          attributes: claimAnnotations(claim),
        }),
      ),
    );
    if (Exit.isFailure(handlerExit)) {
      yield* Effect.annotateLogs(
        Effect.logError('Unexpected Outbox Worker handler defect'),
        claimAnnotations(claim, 'handler_defect'),
      );
    }
    // Read settlement time again. A handler may have used most of its lease.
    const settledAt = execution.clockOverride ?? (yield* DateTime.nowAsDate);
    if (Exit.isSuccess(handlerExit) && Schema.is(OutboxWorkerDeferred)(handlerExit.value)) {
      const delay = handlerExit.value.wakeAtMs - settledAt.getTime();
      if (delay > 0 && delay <= (registration.descriptor.maxDeferralMs ?? 0)) {
        return yield* failOutboxDelivery(
          repository,
          claim,
          settledAt,
          claimedState,
          OUTBOX_DEFERRED_ATTEMPT_MESSAGE,
          'deferred',
          DateTime.toDateUtc(DateTime.makeUnsafe(handlerExit.value.wakeAtMs)),
        );
      }
    }
    if (Exit.isFailure(handlerExit) || handlerExit.value !== 'success') {
      const executionError = new OutboxHandlerExecutionError({
        code: 'outbox_handler_execution_failed',
        reason: Exit.isFailure(handlerExit)
          ? 'The Outbox Worker handler failed unexpectedly'
          : 'The Outbox Worker handler returned a declared failure',
      });
      return yield* failOutboxDelivery(
        repository,
        claim,
        settledAt,
        claimedState,
        executionError.reason,
        'handler_failure',
      );
    }

    yield* repository.complete(claim, settledAt).pipe(
      Effect.tapErrorTag('PersistenceFailure', () => logUnexpectedPersistence(claim)),
      (effect) => withOutcomeSpan(effect, claim, 'success'),
    );
    return { ...claimedState, succeeded: claimedState.succeeded + 1 };
  },
);

const runCycleWithRepository = Effect.fn('makeOutboxRuntime.runCycle')(function* runCycleWithRepositoryEffect<
  Registration extends AnyOutboxWorkerRegistration,
>(repository: OutboxRepositoryPort, input: RunOutboxCycleInput<Registration>) {
  const validated = yield* validateCycleInput(input);
  const deployedSubscriptions = yield* Effect.try({
    catch: (error) =>
      Schema.is(OutboxWorkerDescriptorError)(error)
        ? error
        : descriptorFailure('The deployed subscription snapshot is invalid'),
    try: () => validateOutboxWorkerSubscriptions(input.subscriptions),
  });
  yield* validateDeployedRegistrationSnapshot(validated.registrations, deployedSubscriptions);
  const registrationsByKey = new Map<string, Registration>(
    validated.registrations.map((registration) => [registration.descriptor.workerKey, registration] as const),
  );
  // Every worker that keeps the default shares one lane: the sequential loop, in claim order. A worker that declares
  // a concurrency claims through that many lanes of its own, so only its deliveries overlap.
  const sequential = validated.registrations.filter(({ descriptor }) => (descriptor.concurrency ?? 1) === 1);
  const lanes = [
    ...(sequential.length === 0 ? [] : [sequential]),
    ...validated.registrations.flatMap((registration) => {
      const concurrency = registration.descriptor.concurrency ?? 1;
      return concurrency > 1 ? Array.from({ length: concurrency }, () => [registration]) : [];
    }),
  ];
  // The cycle's delivery budget is shared: every lane takes its next claim from it.
  const budget = yield* Ref.make(validated.maxDeliveries);
  const takeClaim = Ref.modify(budget, (left): readonly [boolean, number] => [left > 0, Math.max(0, left - 1)]);
  // A lane that fails must not interrupt a handler another lane is running: each lane ends on its own, and the
  // first failure is raised once every lane has settled what it claimed.
  const settled = yield* Effect.forEach(
    lanes,
    (registrations) => {
      const execution: OutboxCycleExecution<Registration> = {
        claimOwner: validated.claimOwner,
        clockOverride: validated.clockOverride,
        compositionRevision: validated.compositionRevision,
        registrations,
        registrationsByKey,
      };
      return Effect.exit(
        Effect.reduce(Array.from({ length: validated.maxDeliveries }), initialCycleProgress, (state) =>
          state.stopped
            ? Effect.succeed(state)
            : takeClaim.pipe(
                Effect.flatMap((granted) =>
                  granted
                    ? processNextOutboxDelivery(repository, execution, state)
                    : Effect.succeed({ ...state, stopped: true }),
                ),
              ),
        ),
      );
    },
    // One fiber per lane: the lanes are the declared concurrency.
    { concurrency: lanes.length },
  );
  const failure = settled.find(Exit.isFailure);
  if (failure !== undefined) {
    return yield* Effect.failCause(failure.cause);
  }
  const progress = settled.flatMap((exit) => (Exit.isSuccess(exit) ? [exit.value] : []));
  const total = (count: (lane: OutboxCycleProgress) => number) => progress.reduce((sum, lane) => sum + count(lane), 0);

  return Object.freeze({
    claimed: total((lane) => lane.claimed),
    dead: total((lane) => lane.dead),
    deliveriesCreated: 0,
    failed: total((lane) => lane.failed),
    messagesMatched: 0,
    retried: total((lane) => lane.retried),
    succeeded: total((lane) => lane.succeeded),
  });
});

export const makeOutboxRuntime = (repository: OutboxRepositoryPort): OutboxRuntimeService => {
  const matchMessages: OutboxRuntimeService['matchMessages'] = (input) =>
    matchMessagesWithRepository(repository, input).pipe(Effect.withSpan('OutboxMatcher.matchMessages'));
  const runCycle: OutboxRuntimeService['runCycle'] = (input) =>
    withoutModuleOperationExecution(runCycleWithRepository(repository, input)).pipe(
      Effect.withSpan('OutboxWorker.runCycle', {
        attributes: { claimOwner: input.claimOwner },
      }),
    );

  return Object.freeze({ matchMessages, runCycle });
};

export class OutboxRuntime extends Context.Service<OutboxRuntime, OutboxRuntimeService>()(
  '@app/core-runtime/outbox/runtime/OutboxRuntime',
) {}

export const OutboxRuntimeLive = Layer.effect(
  OutboxRuntime,
  Effect.gen(function* makeOutboxRuntimeService() {
    const repository = yield* OutboxRepository;
    return makeOutboxRuntime(repository);
  }),
);

export const runOutboxCycle = <Registration extends AnyOutboxWorkerRegistration>(
  input: RunOutboxCycleInput<Registration>,
): Effect.Effect<OutboxCycleResult, OutboxCycleError, OutboxRuntime | OutboxWorkerRequirements<Registration>> =>
  Effect.flatMap(OutboxRuntime, (runtime) => runtime.runCycle(input));

export const matchOutboxMessages = (
  input: MatchOutboxMessagesInput,
): Effect.Effect<
  OutboxMatchResult,
  ApplicationCompositionAuthorityError | PersistenceFailure | OutboxWorkerDescriptorError,
  OutboxRuntime
> => Effect.flatMap(OutboxRuntime, (runtime) => runtime.matchMessages(input));
