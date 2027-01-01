import { Predicate, Schema } from 'effect';
import type { Effect } from 'effect';

import type { OwnerLocalBackgroundAuthorization } from '../authorization/entrypoint-classification.ts';
import type { SystemModuleEntrypoint, TenantModuleEntrypoint } from '../modules/module-entrypoint.ts';
import { OutboxWorkerDescriptorError } from './errors.ts';

const outboxWorkerRegistration: unique symbol = Symbol('@app/core-runtime/outbox/worker-registration');

export interface OutboxWorkerRetryPolicy {
  readonly initialBackoffMs: number;
  readonly maxAttempts: number;
  readonly maxBackoffMs: number;
  readonly multiplier: number;
}

export interface OutboxWorkerHandlerContext extends Readonly<
  Partial<Record<'actorPrincipalId' | 'correlationId' | 'originatorInvocationId' | 'originatorLegalEntityId', string>>
> {
  readonly attemptNumber: number;
  readonly claimId: string;
  readonly compositionRevision: string;
  /** Core-attested owner identity. Legacy test contexts may omit it but cannot publish. */
  readonly consumerModuleKey?: string;
  readonly deliveryId: string;
  readonly domainEventId: string;
  /** Core-attested owner database scope. Omitted legacy contexts are treated as required. */
  readonly legalEntityScope?: 'forbidden' | 'required';
  readonly messageId: string;
  readonly producerModuleKey: string;
  readonly tenantId: string;
  readonly tenantSequenceNo: bigint;
  readonly topic: string;
  readonly workerKey: string;
}

export { attestOutboxWorkerHandlerContext, isVerifiedOutboxWorkerHandlerContext } from './verified-handler-context.ts';

export interface OutboxWorkerDescriptor<
  PayloadSchema extends Schema.ConstraintDecoder<unknown>,
  Consumer extends string,
  Producer extends string,
> {
  /** Owner-local background work is not a user capability and cannot declare catalog access. */
  readonly accessDeclaration?: never;
  /**
   * For a worker that changes data its owner's pages show: each completed delivery tells open pages that the owner's
   * data changed (`liveChangeNotification`). Leave it out of a search projection, which changes no shown owner data.
   */
  readonly announcesLiveChange?: true;
  readonly consumerModuleKey: Consumer;
  readonly entrypoint:
    | SystemModuleEntrypoint<'worker', 'background', Consumer, OwnerLocalBackgroundAuthorization>
    | TenantModuleEntrypoint<'worker', 'background', Consumer, OwnerLocalBackgroundAuthorization>;
  /** How long a claim lasts. A handler still running then loses its delivery, unless `maxClaimDurationMs` is declared. */
  readonly leaseDurationMs: number;
  /** Defaults to required so existing Legal Entity workers cannot silently broaden their scope. */
  readonly legalEntityScope?: 'forbidden' | 'required';
  /**
   * Opts a worker whose handler may outlive its lease into renewing the claim while the handler runs, at most until
   * this long after it was claimed. Then the handler is stopped and another delivery takes over, so the bound must
   * cover the longest healthy run and is also how long a hung one keeps its delivery.
   */
  readonly maxClaimDurationMs?: number;
  /** Opts into rescheduling a persisted continuation independently of the failure budget. */
  readonly maxDeferralMs?: number;
  readonly payloadSchema: PayloadSchema;
  readonly producerModuleKey: Producer;
  readonly retryPolicy: OutboxWorkerRetryPolicy;
  readonly topic: string;
  readonly workerKey: string;
}

export type OutboxWorkerSubscription = Readonly<
  Pick<
    OutboxWorkerDescriptor<Schema.ConstraintDecoder<unknown>, string, string>,
    'accessDeclaration' | 'consumerModuleKey' | 'entrypoint' | 'producerModuleKey' | 'topic' | 'workerKey'
  >
>;

export type OutboxWorkerHandler<Payload, Failure, Requirements = never> = (
  payload: Payload,
  context: OutboxWorkerHandlerContext,
) => Effect.Effect<void, Failure, Requirements>;

type BivariantOutboxWorkerHandler<Payload, Failure, Requirements> = OutboxWorkerHandler<Payload, Failure, Requirements>;

export interface OutboxWorkerRegistration<
  PayloadSchema extends Schema.ConstraintDecoder<unknown>,
  Consumer extends string,
  Producer extends string,
  HandlerError,
  HandlerRequirements = never,
> {
  readonly _handlerError?: HandlerError;
  readonly _handlerRequirements?: HandlerRequirements;
  readonly descriptor: Readonly<OutboxWorkerDescriptor<PayloadSchema, Consumer, Producer>>;
  readonly [outboxWorkerRegistration]: true;
}

class OutboxWorkerRegistrationValue<
  PayloadSchema extends Schema.ConstraintDecoder<unknown>,
  Consumer extends string,
  Producer extends string,
  HandlerError,
  HandlerRequirements,
> implements OutboxWorkerRegistration<PayloadSchema, Consumer, Producer, HandlerError, HandlerRequirements> {
  readonly [outboxWorkerRegistration] = true;
  readonly #handler: BivariantOutboxWorkerHandler<PayloadSchema['Type'], HandlerError, HandlerRequirements>;
  readonly descriptor: Readonly<OutboxWorkerDescriptor<PayloadSchema, Consumer, Producer>>;

  constructor(
    descriptor: Readonly<OutboxWorkerDescriptor<PayloadSchema, Consumer, Producer>>,
    handler: BivariantOutboxWorkerHandler<PayloadSchema['Type'], HandlerError, HandlerRequirements>,
  ) {
    this.descriptor = descriptor;
    this.#handler = handler;
  }

  resolveHandler(): BivariantOutboxWorkerHandler<PayloadSchema['Type'], HandlerError, HandlerRequirements> {
    return this.#handler;
  }
}

const OutboxWorkerRegistrationValueSchema = Schema.instanceOf(OutboxWorkerRegistrationValue);
const isOutboxWorkerRegistrationValue = Schema.is(OutboxWorkerRegistrationValueSchema);

export type AnyOutboxWorkerRegistration = OutboxWorkerRegistration<
  Schema.ConstraintDecoder<unknown>,
  string,
  string,
  unknown,
  unknown
>;

/** Derive the schema-free deployment catalog without importing an owner's unrelated entrypoints. */
export const extractOutboxWorkerSubscriptions = (
  registrations: readonly AnyOutboxWorkerRegistration[],
): readonly OutboxWorkerSubscription[] =>
  Object.freeze(
    registrations
      .map(({ descriptor }) =>
        Object.freeze({
          consumerModuleKey: descriptor.consumerModuleKey,
          entrypoint: descriptor.entrypoint,
          producerModuleKey: descriptor.producerModuleKey,
          topic: descriptor.topic,
          workerKey: descriptor.workerKey,
        }),
      )
      .toSorted((left, right) => left.workerKey.localeCompare(right.workerKey)),
  );

/** Core-private execution validation; not part of the public package surface. */
export const isOutboxWorkerRegistration = <Value>(value: Value): value is Value & AnyOutboxWorkerRegistration =>
  Schema.is(OutboxWorkerRegistrationValueSchema)(value);

export type OutboxWorkerRequirements<Registration extends AnyOutboxWorkerRegistration> =
  Registration extends OutboxWorkerRegistration<
    Schema.ConstraintDecoder<unknown>,
    string,
    string,
    unknown,
    infer Requirements
  >
    ? Requirements
    : never;

type OutboxWorkerHandlerError<Registration extends AnyOutboxWorkerRegistration> =
  Registration extends OutboxWorkerRegistration<
    Schema.ConstraintDecoder<unknown>,
    string,
    string,
    infer HandlerError,
    unknown
  >
    ? HandlerError
    : unknown;

const moduleKeyPattern = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u;
const workerSlugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const topicPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/u;

/** No worker holds a delivery longer than an hour, by one lease or by renewing it. */
const MAX_CLAIM_MS = 3_600_000;

const descriptorError = (reason: string): OutboxWorkerDescriptorError =>
  new OutboxWorkerDescriptorError({
    code: 'outbox_worker_descriptor_invalid',
    reason,
  });

const assertFiniteInteger = (value: number, minimum: number, maximum: number, label: string): void => {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw descriptorError(`${label} must be an integer from ${minimum} through ${maximum}`);
  }
};

/** Core background work is independent of tenant module installation, never a vertical escape hatch. */
export const isCoreSystemOutboxSubscription = (descriptor: OutboxWorkerSubscription): boolean =>
  descriptor.entrypoint.scope === 'system' &&
  descriptor.consumerModuleKey.startsWith('core.') &&
  descriptor.producerModuleKey.startsWith('core.');

const assertWorkerEntrypoint = (descriptor: OutboxWorkerSubscription, reason: string): void => {
  if (
    (descriptor.entrypoint.scope !== 'tenant' && !isCoreSystemOutboxSubscription(descriptor)) ||
    descriptor.entrypoint.authorization.kind !== 'owner_local_background' ||
    descriptor.entrypoint.role !== 'worker' ||
    descriptor.entrypoint.access !== 'background' ||
    descriptor.entrypoint.moduleKey !== descriptor.consumerModuleKey ||
    descriptor.entrypoint.entrypointKey !== descriptor.workerKey ||
    !Object.isFrozen(descriptor.entrypoint)
  ) {
    throw descriptorError(reason);
  }
};

const assertWorkerSubscription = (descriptor: OutboxWorkerSubscription, entrypointError: string): void => {
  if (descriptor.accessDeclaration !== undefined) {
    throw descriptorError('Owner-local background Workers cannot carry accessDeclaration');
  }
  if (!moduleKeyPattern.test(descriptor.consumerModuleKey)) {
    throw descriptorError('consumerModuleKey must be a stable module key');
  }
  assertWorkerEntrypoint(descriptor, entrypointError);
  if (!moduleKeyPattern.test(descriptor.producerModuleKey)) {
    throw descriptorError('producerModuleKey must be a stable module key');
  }
  if (!topicPattern.test(descriptor.topic)) {
    throw descriptorError('topic must be an exact lowercase dot-separated identifier');
  }
  const expectedWorkerPrefix = `${descriptor.consumerModuleKey}.`;
  const workerSlug = descriptor.workerKey.slice(expectedWorkerPrefix.length);
  if (!descriptor.workerKey.startsWith(expectedWorkerPrefix) || !workerSlugPattern.test(workerSlug)) {
    throw descriptorError('workerKey must be owned by consumerModuleKey and end in lower-kebab-case');
  }
};

export const defineOutboxWorker = <
  PayloadSchema extends Schema.ConstraintDecoder<unknown>,
  const Consumer extends string,
  const Producer extends string,
  HandlerError,
  HandlerRequirements,
>(
  descriptor: OutboxWorkerDescriptor<PayloadSchema, Consumer, Producer>,
  handler: OutboxWorkerHandler<PayloadSchema['Type'], HandlerError, HandlerRequirements>,
): OutboxWorkerRegistration<PayloadSchema, Consumer, Producer, HandlerError, HandlerRequirements> => {
  assertWorkerSubscription(
    descriptor,
    'Worker entrypoint must be an immutable owner-local worker/background descriptor; system workers require Core owners',
  );
  if (descriptor.entrypoint.scope === 'system' && descriptor.legalEntityScope !== 'forbidden') {
    throw descriptorError('Core system workers must explicitly use tenant-wide owner database scope');
  }
  assertFiniteInteger(descriptor.leaseDurationMs, 1000, MAX_CLAIM_MS, 'leaseDurationMs');
  if (descriptor.maxClaimDurationMs !== undefined) {
    // A bound within the first lease would renew nothing.
    assertFiniteInteger(
      descriptor.maxClaimDurationMs,
      descriptor.leaseDurationMs + 1,
      MAX_CLAIM_MS,
      'maxClaimDurationMs',
    );
  }
  if (descriptor.maxDeferralMs !== undefined) {
    assertFiniteInteger(descriptor.maxDeferralMs, 1, 90_000_000, 'maxDeferralMs');
  }
  if (
    descriptor.legalEntityScope !== undefined &&
    descriptor.legalEntityScope !== 'forbidden' &&
    descriptor.legalEntityScope !== 'required'
  ) {
    throw descriptorError('legalEntityScope must be forbidden or required');
  }
  assertFiniteInteger(descriptor.retryPolicy.maxAttempts, 1, 100, 'retryPolicy.maxAttempts');
  assertFiniteInteger(descriptor.retryPolicy.initialBackoffMs, 0, 86_400_000, 'retryPolicy.initialBackoffMs');
  assertFiniteInteger(
    descriptor.retryPolicy.maxBackoffMs,
    descriptor.retryPolicy.initialBackoffMs,
    86_400_000,
    'retryPolicy.maxBackoffMs',
  );
  if (
    !Number.isFinite(descriptor.retryPolicy.multiplier) ||
    descriptor.retryPolicy.multiplier < 1 ||
    descriptor.retryPolicy.multiplier > 100
  ) {
    throw descriptorError('retryPolicy.multiplier must be a finite number from 1 through 100');
  }
  if (!Predicate.isFunction(handler)) {
    throw descriptorError('handler must be an Effect function');
  }

  const registration = new OutboxWorkerRegistrationValue(
    Object.freeze({
      ...descriptor,
      entrypoint: descriptor.entrypoint,
      legalEntityScope: descriptor.legalEntityScope ?? 'required',
      retryPolicy: Object.freeze({ ...descriptor.retryPolicy }),
    }),
    handler,
  );
  return Object.freeze(registration);
};

export const validateOutboxWorkerRegistrations = <Registration extends AnyOutboxWorkerRegistration>(
  registrations: readonly Registration[],
): readonly Registration[] => {
  const workerKeys = new Set<string>();
  for (const registration of registrations) {
    if (
      !isOutboxWorkerRegistrationValue(registration) ||
      !registration[outboxWorkerRegistration] ||
      !Object.isFrozen(registration)
    ) {
      throw descriptorError('every Outbox Worker must be created by defineOutboxWorker');
    }
    const { workerKey } = registration.descriptor;
    if (workerKeys.has(workerKey)) {
      throw descriptorError(`duplicate Outbox Worker key ${workerKey}`);
    }
    workerKeys.add(workerKey);
  }
  return Object.freeze([...registrations]);
};

export const validateOutboxWorkerSubscriptions = (
  subscriptions: readonly OutboxWorkerSubscription[],
): readonly OutboxWorkerSubscription[] => {
  const workerKeys = new Set<string>();
  for (const subscription of subscriptions) {
    assertWorkerSubscription(subscription, 'installed Worker entrypoint is inconsistent with its subscription owner');
    if (workerKeys.has(subscription.workerKey)) {
      throw descriptorError(`duplicate Outbox Worker key ${subscription.workerKey}`);
    }
    workerKeys.add(subscription.workerKey);
  }
  return Object.freeze(subscriptions.map((subscription) => Object.freeze({ ...subscription })));
};

/** Internal Core seam. Worker handlers are absent from public registrations. */
export function getOutboxWorkerHandler<Registration extends AnyOutboxWorkerRegistration>(
  registration: Registration,
): OutboxWorkerHandler<
  Registration['descriptor']['payloadSchema']['Type'],
  OutboxWorkerHandlerError<Registration>,
  OutboxWorkerRequirements<Registration>
>;
export function getOutboxWorkerHandler(registration: AnyOutboxWorkerRegistration) {
  if (!isOutboxWorkerRegistrationValue(registration)) {
    throw descriptorError('every Outbox Worker must be created by defineOutboxWorker');
  }
  return registration.resolveHandler();
}

export const retryBackoffMs = (policy: OutboxWorkerRetryPolicy, completedAttempts: number): number =>
  Math.min(
    policy.maxBackoffMs,
    Math.round(policy.initialBackoffMs * policy.multiplier ** Math.max(0, completedAttempts - 1)),
  );
