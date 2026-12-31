import { isVerifiedOutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import {
  readModuleOperationRequirement,
  readWorkerModuleOperationRequirement,
  readWorkerExecutionContext,
} from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { ownModuleCredential, ownWorkloadCredential } from '@app/core-runtime/auth/owner-module-credential';
import { localCrypto } from '@app/core-runtime/crypto/local-crypto';
import { OutboxMessageCompany } from '@app/core-runtime/outbox/message-company';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import {
  readVerifiedGatewayCompositionRevision,
  VerifiedGatewayPrincipalContextSchema,
  readVerifiedGatewayScopeAssertion,
  readVerifiedGatewayWorkload,
  readVerifiedGatewayRouteScope,
  readVerifiedGatewayPrivacyDispatch,
  readVerifiedGatewayOrganizationGovernanceRead,
  readVerifiedGatewayOrganizationProcessingRead,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type { SecureRandom } from 'effect/crypto';
import {
  Cause,
  Clock,
  ConfigProvider,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Redacted,
  Result,
  Schema,
  SynchronizedRef,
} from 'effect';
import { Base64Url } from 'effect/encoding';

import {
  GatewayCapabilityKeySchema,
  GatewaySourceActionKeySchema,
  GatewayRecoveryIntentFields,
  GatewayPrivacyDispatchOperationSchema,
  REPEATABLE_READ_REUSE_SECONDS,
  organizationGovernanceReadOperationContract,
  privacyDispatchOperationContract,
} from './gateway-context.ts';
import { issueApiKeyGatewayContext, issueDelegatedGatewayContext } from './gateway-context-api-key.ts';
import { shellGatewayBaseUrlConfig } from './shell-gateway-url.ts';
import type {
  GatewayContextClientError,
  GatewayContextProblem,
  GatewayContextResponse,
  GatewayDelegatedContextRequest,
} from './gateway-context.ts';
import {
  privacyDispatchConsumerOfContinuationWorker,
  privacyDispatchConsumerOfWorker,
  privacyDispatchContinuationOperation,
  privacyDispatchOperationFitsConsumer,
  privacyDispatchReceiptVerdict,
} from './privacy-dispatch-consumers.ts';

export class GatewayDelegationSourceError extends Schema.TaggedError<GatewayDelegationSourceError>()(
  'GatewayDelegationSourceError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    reason: Schema.String,
  },
) {}

/** Every way getting a gateway context can fail at the caller. */
export type GatewayContextFailure = GatewayContextClientError | GatewayDelegationSourceError;

const describeShellRefusal = (problem: GatewayContextProblem): string =>
  Match.value(problem).pipe(
    Match.tag(
      'GatewayAuthenticationRequiredProblem',
      'GatewayForbiddenProblem',
      'GatewayReloadRequiredProblem',
      'GatewayUnavailableProblem',
      (refusal) =>
        refusal.reason === undefined
          ? `Shell refused (${refusal._tag})`
          : `Shell refused (${refusal._tag}, reason ${refusal.reason})`,
    ),
    Match.orElse((refusal) => `Shell refused (${refusal._tag})`),
  );

/**
 * What went wrong getting a gateway context, in words an operator can act on and nothing secret: the caller's own
 * reason, the Shell's problem with its refusal code, or the transport failure. Never a key, token or subject.
 */
export const describeGatewayContextFailure = (failure: GatewayContextFailure): string =>
  Match.value(failure).pipe(
    Match.tag('GatewayDelegationSourceError', ({ reason }) => reason),
    Match.tag('SchemaError', () => 'the Shell response could not be decoded'),
    Match.tag('HttpClientError', ({ reason }) => `transport failure (${reason._tag})`),
    Match.orElse(describeShellRefusal),
  );

/**
 * The Shell refusals that are an answer about authority, not an outage: no active workload binding, or a published
 * contract or conditional requirement that does not admit the call. Retrying the same call cannot change them; an
 * operator must change the enrollment. A refused release, rotating credential or unavailable step is not among them.
 */
export const GatewayAuthorityRefusalReasonSchema = Schema.Literals([
  'workload_binding_not_active',
  'registered_operation_refused',
  'conditional_requirement_refused',
]);
const isGatewayAuthorityRefusalReason = Schema.is(GatewayAuthorityRefusalReasonSchema);

/** The authority refusal the Shell answered, if a failure is one. */
export const gatewayAuthorityRefusalOf = (
  failure: GatewayContextFailure,
): Option.Option<typeof GatewayAuthorityRefusalReasonSchema.Type> =>
  Match.value(failure).pipe(
    Match.tag('GatewayForbiddenProblem', ({ reason }) =>
      isGatewayAuthorityRefusalReason(reason) ? Option.some(reason) : Option.none(),
    ),
    Match.orElse(() => Option.none()),
  );

/** The one warning a caller writes when its gateway context was not issued. */
const logGatewayContextFailure = (
  failure: GatewayContextFailure,
  request: { readonly audience: string; readonly callingAppId: string; readonly subjectTenant: string },
) =>
  Effect.logWarning('gateway context not issued').pipe(
    Effect.annotateLogs({
      audience: request.audience,
      callingAppId: request.callingAppId,
      reason: describeGatewayContextFailure(failure),
      subjectTenant: request.subjectTenant,
    }),
  );

const VerifiedScopeSchema = VerifiedGatewayPrincipalContextSchema;
const uuidString = Schema.String.check(Schema.isUUID());
const revisionString = Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u));

/**
 * Whom the call is done for. `Assertion` takes the receiving module's verified scope; `Originator`
 * names the action invocation of asynchronous work, the release that work was admitted under and, for work
 * started in the tenant context, the one company it belongs to.
 */
const RecoverySourceSchema = Schema.Union([
  Schema.TaggedStruct('HistoricalDelivery', {
    compositionRevision: revisionString,
    deliveryId: uuidString.pipe(Schema.brand('GatewayDeliveryId'), Schema.decodeTo(Schema.String)),
    legalEntityId: Schema.optionalKey(TrustedPrincipalContextSchema.fields.legalEntityId),
    tenantId: TrustedPrincipalContextSchema.fields.tenantId,
    workerKey: Schema.NonEmptyString.pipe(Schema.brand('GatewayWorkerKey'), Schema.decodeTo(Schema.String)),
  }),
  Schema.TaggedStruct('Worker', {
    context: Schema.declare<OutboxWorkerHandlerContext>(isVerifiedOutboxWorkerHandlerContext),
    legalEntityId: Schema.optionalKey(TrustedPrincipalContextSchema.fields.legalEntityId),
  }),
  Schema.TaggedStruct('Admission', {
    actionInvocationId: uuidString.pipe(Schema.brand('ActionInvocationId'), Schema.decodeTo(Schema.String)),
    compositionRevision: revisionString,
    legalEntityId: Schema.optionalKey(TrustedPrincipalContextSchema.fields.legalEntityId),
    sourceActionKey: GatewaySourceActionKeySchema,
    tenantId: TrustedPrincipalContextSchema.fields.tenantId,
  }),
]);
const PrivacyDispatchSourceSchema = Schema.Union([
  Schema.TaggedStruct('Worker', {
    context: Schema.declare<OutboxWorkerHandlerContext>(isVerifiedOutboxWorkerHandlerContext),
  }),
  Schema.TaggedStruct('Dispatch', {
    compositionRevision: revisionString,
    dispatchInvocationId: uuidString.pipe(Schema.brand('ActionInvocationId')),
    legalEntityId: uuidString.pipe(Schema.brand('LegalEntityId')),
    tenantId: TrustedPrincipalContextSchema.fields.tenantId,
  }),
  Schema.TaggedStruct('Assertion', { scope: VerifiedScopeSchema }),
  Schema.TaggedStruct('Continuation', {
    context: Schema.declare<OutboxWorkerHandlerContext>(isVerifiedOutboxWorkerHandlerContext),
  }),
]);
export const GatewayDelegationSubjectSchema = Schema.Union([
  Schema.TaggedStruct('NativeRouteRead', {
    operationRequirementKey: GatewayCapabilityKeySchema,
    requestHash: revisionString,
    scope: VerifiedScopeSchema,
  }),
  Schema.TaggedStruct('OrganizationGovernanceRead', { requestHash: revisionString, scope: VerifiedScopeSchema }),
  Schema.TaggedStruct('PrivacyDispatch', {
    operation: GatewayPrivacyDispatchOperationSchema,
    operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
    source: PrivacyDispatchSourceSchema,
  }),
  Schema.TaggedStruct('RegisteredRecovery', { ...GatewayRecoveryIntentFields, source: RecoverySourceSchema }),
  Schema.TaggedStruct('RegisteredAssertion', {
    declarationKey: GatewayCapabilityKeySchema,
    expectedPrincipalId: Schema.optionalKey(TrustedPrincipalContextSchema.fields.principalId),
    operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
    processingRequestHash: Schema.optionalKey(revisionString),
    recoveryRequestHash: Schema.optionalKey(revisionString),
    scope: VerifiedScopeSchema,
  }).check(
    Schema.makeFilter((subject) =>
      subject.processingRequestHash === undefined || subject.recoveryRequestHash === undefined
        ? undefined
        : 'Processing and recovery request restrictions cannot be combined',
    ),
  ),
  Schema.TaggedStruct('RegisteredAdmission', {
    actionInvocationId: uuidString.pipe(Schema.brand('ActionInvocationId'), Schema.decodeTo(Schema.String)),
    compositionRevision: revisionString,
    declarationKey: GatewayCapabilityKeySchema,
    expectedAuthContextRef: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(500))),
    expectedPrincipalId: Schema.optionalKey(TrustedPrincipalContextSchema.fields.principalId),
    legalEntityId: Schema.optionalKey(TrustedPrincipalContextSchema.fields.legalEntityId),
    operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
    sourceActionKey: GatewaySourceActionKeySchema,
    tenantId: TrustedPrincipalContextSchema.fields.tenantId,
  }),
  Schema.TaggedStruct('Assertion', { scope: VerifiedScopeSchema }),
  Schema.TaggedStruct('RegisteredWorkload', {
    context: Schema.declare<OutboxWorkerHandlerContext>(isVerifiedOutboxWorkerHandlerContext),
    declarationKey: GatewayCapabilityKeySchema,
    expectedPrincipalId: Schema.optionalKey(TrustedPrincipalContextSchema.fields.principalId),
    legalEntityId: Schema.optionalKey(TrustedPrincipalContextSchema.fields.legalEntityId),
    operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
  }),
  Schema.TaggedStruct('Originator', {
    actionInvocationId: uuidString.pipe(Schema.brand('ActionInvocationId')),
    compositionRevision: revisionString,
    legalEntityId: Schema.optionalKey(uuidString.pipe(Schema.brand('LegalEntityId'))),
    tenantId: uuidString.pipe(Schema.brand('TenantId')),
  }),
]);
export type GatewayDelegationSubject = typeof GatewayDelegationSubjectSchema.Encoded;
type RegisteredAssertionDelegationSubject = Extract<GatewayDelegationSubject, { readonly _tag: 'RegisteredAssertion' }>;
type RegisteredWorkloadDelegationSubject = Extract<GatewayDelegationSubject, { readonly _tag: 'RegisteredWorkload' }>;
type RegisteredRecoveryDelegationSubject = Extract<GatewayDelegationSubject, { readonly _tag: 'RegisteredRecovery' }>;
type PrivacyDispatchDelegationSubject = Extract<GatewayDelegationSubject, { readonly _tag: 'PrivacyDispatch' }>;
type OrganizationGovernanceReadDelegationSubject = Extract<
  GatewayDelegationSubject,
  { readonly _tag: 'OrganizationGovernanceRead' }
>;

const checkConditionalWorkerRequirement = Effect.fn('GatewayDelegation.checkConditionalWorkerRequirement')(
  function* checkConditionalWorkerRequirement(
    requirementKey: string,
    context: OutboxWorkerHandlerContext,
    audience: string,
  ) {
    const fact = yield* readWorkerModuleOperationRequirement(requirementKey, context).pipe(
      Effect.mapError(
        (cause) =>
          new GatewayDelegationSourceError({
            cause,
            reason: 'Conditional worker delegation requires its exact active operation lease',
          }),
      ),
    );
    if (
      fact.kind !== 'worker' ||
      fact.requirementKey !== requirementKey ||
      fact.providerAppId !== audience ||
      fact.workerKey !== context.workerKey ||
      fact.compositionRevision !== context.compositionRevision ||
      fact.tenantId !== context.tenantId
    ) {
      return yield* new GatewayDelegationSourceError({
        reason: 'Conditional delegation does not match the verified worker operation',
      });
    }
    return yield* Effect.void;
  },
);

export interface GatewayDelegationRequest {
  readonly audience: string;
  /**
   * The module making the call. Its own module credential authenticates the call: in a process that hosts several
   * owners, the one the host handed this module, never another owner's and never the shared environment's.
   */
  readonly callingAppId: string;
  readonly legalEntityScope: 'subject' | 'tenant';
  /**
   * The caller only reads with the context, for the requester it serves (`Assertion`). Its reads of one request then
   * share one context for `REPEATABLE_READ_REUSE_SECONDS` instead of asking Shell for each. The receiver still decides
   * the permission of every read, and refuses the context for an Action. Ignored for any other subject.
   */
  readonly repeatableRead?: true;
  readonly requestCorrelation: string;
  readonly subject: GatewayDelegationSubject;
}

export interface AcquiredDelegatedGatewayMetadata {
  readonly machineContext?: GatewayContextResponse['machineContext'];
  readonly recovery?: GatewayContextResponse['recovery'];
}

type WireSubject = GatewayDelegatedContextRequest['subject'];
interface WireSubjectRevision {
  readonly compositionRevision: string;
  readonly subject: WireSubject;
}

/** Subject evidence is read from Core-verified provenance only; Shell revalidates it independently. */
const assertionWire = ({
  scope,
}: {
  readonly scope: TrustedPrincipalContext;
}): Effect.Effect<WireSubjectRevision, GatewayDelegationSourceError> => {
  if (readVerifiedGatewayOrganizationProcessingRead(scope) !== undefined) {
    return Effect.fail(
      new GatewayDelegationSourceError({ reason: 'A finite processing Read cannot authorize onward delegation' }),
    );
  }
  const assertion = readVerifiedGatewayScopeAssertion(scope);
  const compositionRevision = readVerifiedGatewayCompositionRevision(scope);
  if (assertion === undefined || compositionRevision === undefined) {
    return Effect.fail(
      new GatewayDelegationSourceError({ reason: 'Verified gateway scope is required to act for the requester' }),
    );
  }
  return Effect.succeed({
    compositionRevision,
    subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(assertion.assertion) },
  });
};

type PrivacyDispatchSource = PrivacyDispatchDelegationSubject['source'];
type PrivacyDispatchWorker = Extract<PrivacyDispatchSource, { readonly _tag: 'Worker' }>;
type PrivacyDispatchAssertion = Extract<PrivacyDispatchSource, { readonly _tag: 'Assertion' }>;
type PrivacyDispatchContinuation = Extract<PrivacyDispatchSource, { readonly _tag: 'Continuation' }>;

const privacyDispatchWire = Effect.fn('GatewayDelegation.privacyDispatchWire')(function* privacyDispatchWire(
  subject: PrivacyDispatchDelegationSubject,
) {
  const { source, ...intent } = subject;
  return yield* Match.value(source).pipe(
    Match.tag('Worker', ({ context }: PrivacyDispatchWorker) =>
      Effect.succeed({
        compositionRevision: context.compositionRevision,
        subject: {
          ...intent,
          source: {
            _tag: 'Worker' as const,
            claimId: context.claimId,
            deliveryId: context.deliveryId,
            tenantId: context.tenantId,
            workerKey: context.workerKey,
          },
        },
      }),
    ),
    Match.tag('Dispatch', ({ compositionRevision, ...dispatch }) =>
      Effect.succeed({ compositionRevision, subject: { ...intent, source: dispatch } }),
    ),
    Match.tag('Continuation', ({ context }: PrivacyDispatchContinuation) =>
      Effect.succeed({
        compositionRevision: context.compositionRevision,
        subject: {
          ...intent,
          source: {
            _tag: 'Continuation' as const,
            claimId: context.claimId,
            deliveryId: context.deliveryId,
            tenantId: context.tenantId,
            workerKey: context.workerKey,
          },
        },
      }),
    ),
    Match.tag('Assertion', ({ scope }: PrivacyDispatchAssertion) => {
      const assertion = readVerifiedGatewayScopeAssertion(scope);
      const compositionRevision = readVerifiedGatewayCompositionRevision(scope);
      return assertion === undefined || compositionRevision === undefined
        ? Effect.fail(new GatewayDelegationSourceError({ reason: 'A verified Privacy dispatch assertion is required' }))
        : Effect.succeed({
            compositionRevision,
            subject: {
              ...intent,
              source: { _tag: 'Assertion' as const, sourceAssertion: Redacted.value(assertion.assertion) },
            },
          });
    }),
    Match.exhaustive,
  );
});

const checkPrivacyWorker = Effect.fn('GatewayDelegation.checkPrivacyWorker')(function* checkPrivacyWorker(
  subject: PrivacyDispatchDelegationSubject,
  { context }: PrivacyDispatchWorker,
) {
  yield* readWorkerExecutionContext(context).pipe(
    Effect.mapError(
      (cause) =>
        new GatewayDelegationSourceError({ cause, reason: 'Privacy dispatch requires its exact live worker lease' }),
    ),
  );
  const target = privacyDispatchOperationContract(subject.operation._tag);
  const eligibility = Match.value(subject.operation).pipe(
    Match.tag('PrivacyEligibility', () => true),
    Match.orElse(() => false),
  );
  const consumer = privacyDispatchConsumerOfWorker(context.workerKey);
  if (
    consumer === undefined ||
    eligibility ||
    !privacyDispatchOperationFitsConsumer(consumer, subject.operation._tag)
  ) {
    return yield* new GatewayDelegationSourceError({
      reason: 'Privacy dispatch does not match the actual worker operation',
    });
  }
  const key = subject.operationRequirementKey;
  if (key === undefined) {
    return target.appId === consumer.appId
      ? yield* Effect.void
      : yield* new GatewayDelegationSourceError({
          reason: 'Privacy worker follow-up requires its exact conditional contract',
        });
  }
  const fact = yield* readWorkerModuleOperationRequirement(key, context).pipe(
    Effect.mapError(
      (cause) =>
        new GatewayDelegationSourceError({ cause, reason: 'Privacy dispatch requires its exact worker contract' }),
    ),
  );
  if (
    fact.providerAppId !== target.appId ||
    fact.providerEntrypointKey !== target.entrypointKey ||
    fact.tenantId !== context.tenantId ||
    fact.compositionRevision !== context.compositionRevision
  ) {
    return yield* new GatewayDelegationSourceError({
      reason: 'Privacy dispatch does not match the actual worker contract',
    });
  }
  return yield* Effect.void;
});

/**
 * A consumer's own continuation worker, under its exact live lease, reporting exactly the one outcome a continuation may
 * carry through the requirement the consumer declares for that worker. Shell proves the rest from native evidence.
 */
const checkPrivacyContinuationWorker = Effect.fn('GatewayDelegation.checkPrivacyContinuationWorker')(
  function* checkPrivacyContinuationWorker(
    subject: PrivacyDispatchDelegationSubject,
    { context }: PrivacyDispatchContinuation,
  ) {
    yield* readWorkerExecutionContext(context).pipe(
      Effect.mapError(
        (cause) =>
          new GatewayDelegationSourceError({
            cause,
            reason: 'A Privacy continuation requires its exact live worker lease',
          }),
      ),
    );
    const consumer = privacyDispatchConsumerOfContinuationWorker(context.workerKey);
    const key = subject.operationRequirementKey;
    const reportsOutcome = Match.value(subject.operation).pipe(
      Match.tag(privacyDispatchContinuationOperation, () => true),
      Match.orElse(() => false),
    );
    if (consumer?.continuation === undefined || !reportsOutcome || key !== consumer.continuation.requirementKey) {
      return yield* new GatewayDelegationSourceError({
        reason: 'A Privacy continuation reports only its own outcome through its exact requirement',
      });
    }
    const target = privacyDispatchOperationContract(subject.operation._tag);
    const fact = yield* readWorkerModuleOperationRequirement(key, context).pipe(
      Effect.mapError(
        (cause) =>
          new GatewayDelegationSourceError({
            cause,
            reason: 'A Privacy continuation requires its exact worker contract',
          }),
      ),
    );
    if (
      fact.providerAppId !== target.appId ||
      fact.providerEntrypointKey !== target.entrypointKey ||
      fact.tenantId !== context.tenantId ||
      fact.compositionRevision !== context.compositionRevision
    ) {
      return yield* new GatewayDelegationSourceError({
        reason: 'A Privacy continuation does not match the actual worker contract',
      });
    }
    return yield* Effect.void;
  },
);

const checkPrivacyContinuation = Effect.fn('GatewayDelegation.checkPrivacyContinuation')(
  function* checkPrivacyContinuation(subject: PrivacyDispatchDelegationSubject, { scope }: PrivacyDispatchAssertion) {
    const metadata = readVerifiedGatewayPrivacyDispatch(scope);
    const key = subject.operationRequirementKey;
    if (metadata === undefined || key === undefined) {
      return yield* new GatewayDelegationSourceError({
        reason: 'A sealed finite Privacy dispatch scope and exact conditional contract are required',
      });
    }
    const source = metadata.target;
    const target = privacyDispatchOperationContract(subject.operation._tag);
    const consumer = privacyDispatchConsumerOfWorker(metadata.workerKey);
    if (consumer === undefined || !privacyDispatchOperationFitsConsumer(consumer, subject.operation._tag)) {
      return yield* new GatewayDelegationSourceError({
        reason: 'Privacy continuation does not belong to the consumer of its source dispatch',
      });
    }
    const fact = yield* readModuleOperationRequirement(key, scope).pipe(
      Effect.mapError(
        (cause) =>
          new GatewayDelegationSourceError({
            cause,
            reason: 'Privacy continuation requires its exact active operation lease',
          }),
      ),
    );
    if (
      fact.consumerEntrypointKey !== source.entrypointKey ||
      fact.consumerSchemaVersion !== source.schemaVersion ||
      fact.providerAppId !== target.appId ||
      fact.providerEntrypointKey !== target.entrypointKey ||
      fact.compositionRevision !== readVerifiedGatewayCompositionRevision(scope) ||
      fact.tenantId !== scope.tenantId
    ) {
      return yield* new GatewayDelegationSourceError({
        reason: 'Privacy continuation does not match its actual operation contract',
      });
    }
    return yield* Effect.void;
  },
);

const checkPrivacyDispatchSource = Effect.fn('GatewayDelegation.checkPrivacyDispatchSource')(
  function* checkPrivacyDispatchSource(request: GatewayDelegationRequest, subject: PrivacyDispatchDelegationSubject) {
    const target = privacyDispatchOperationContract(subject.operation._tag);
    if (request.audience !== target.appId || request.legalEntityScope !== 'subject') {
      return yield* new GatewayDelegationSourceError({
        reason: 'Finite Privacy dispatch requires its exact operation and governance scope',
      });
    }
    return yield* Match.value(subject.source).pipe(
      Match.tag('Worker', (worker: PrivacyDispatchWorker) => checkPrivacyWorker(subject, worker)),
      Match.tag('Assertion', (assertion: PrivacyDispatchAssertion) => checkPrivacyContinuation(subject, assertion)),
      Match.tag('Continuation', (continuation: PrivacyDispatchContinuation) =>
        checkPrivacyContinuationWorker(subject, continuation),
      ),
      Match.tag('Dispatch', () =>
        Match.value(privacyDispatchReceiptVerdict(subject.operation._tag, subject.operationRequirementKey)).pipe(
          Match.when('ALLOWED', () => Effect.void),
          Match.when('WRONG_REQUIREMENT', () =>
            Effect.fail(
              new GatewayDelegationSourceError({
                reason: 'Durable Privacy dispatch requires its exact receipt contract',
              }),
            ),
          ),
          Match.when('NOT_A_RECEIPT', () =>
            Effect.fail(
              new GatewayDelegationSourceError({
                reason: 'Durable Privacy dispatch permits only its exact receipt operation',
              }),
            ),
          ),
          Match.exhaustive,
        ),
      ),
      Match.exhaustive,
    );
  },
);

/**
 * The wire form of one subject. An `Originator` carries the company of the Outbox message being handled when the Outbox
 * runtime provides one (`OutboxMessageCompany`); the caller never sets it.
 */
const subjectWireOf = (
  subject: GatewayDelegationSubject,
): Effect.Effect<WireSubjectRevision, GatewayDelegationSourceError> =>
  Match.value(subject).pipe(
    Match.tag('NativeRouteRead', ({ operationRequirementKey, requestHash, scope }) =>
      assertionWire({ scope }).pipe(
        Effect.flatMap((source) =>
          Match.value(source.subject).pipe(
            Match.tag('Assertion', (proof) =>
              Effect.succeed({
                compositionRevision: source.compositionRevision,
                subject: {
                  _tag: 'NativeRouteRead' as const,
                  operationRequirementKey,
                  requestHash,
                  sourceAssertion: proof.sourceAssertion,
                },
              }),
            ),
            Match.orElse(() =>
              Effect.fail(
                new GatewayDelegationSourceError({
                  reason: 'A native route Read requires its original verified assertion',
                }),
              ),
            ),
          ),
        ),
      ),
    ),
    Match.tag('OrganizationGovernanceRead', ({ requestHash, scope }: OrganizationGovernanceReadDelegationSubject) => {
      const assertion = readVerifiedGatewayScopeAssertion(scope);
      const compositionRevision = readVerifiedGatewayCompositionRevision(scope);
      if (
        assertion?.audience !== 'privacy' ||
        compositionRevision === undefined ||
        scope.legalEntityId === undefined ||
        scope.authenticationNamespaceId === undefined ||
        (scope.authMethod !== 'session' && scope.authMethod !== 'api_key') ||
        scope.impersonatedByPrincipalId !== undefined ||
        readVerifiedGatewayWorkload(scope) !== undefined ||
        readVerifiedGatewayPrivacyDispatch(scope) !== undefined ||
        readVerifiedGatewayOrganizationGovernanceRead(scope) !== undefined
      ) {
        return Effect.fail(
          new GatewayDelegationSourceError({
            reason: 'Organization governance requires the original verified human Privacy scope',
          }),
        );
      }
      return Effect.succeed({
        compositionRevision,
        subject: {
          _tag: 'OrganizationGovernanceRead' as const,
          requestHash,
          sourceAssertion: Redacted.value(assertion.assertion),
        },
      });
    }),
    Match.tag('PrivacyDispatch', privacyDispatchWire),
    Match.tag('RegisteredRecovery', ({ source, ...intent }) =>
      Match.value(source).pipe(
        Match.tag('HistoricalDelivery', ({ compositionRevision, ...delivery }) =>
          Effect.succeed({ compositionRevision, subject: { ...intent, source: delivery } }),
        ),
        Match.tag('Worker', ({ context, legalEntityId }) => {
          if (!isVerifiedOutboxWorkerHandlerContext(context) || context.legalEntityScope !== 'forbidden') {
            return Effect.fail(
              new GatewayDelegationSourceError({
                reason: 'Recovery requires a current verified tenant-only worker context',
              }),
            );
          }
          const base = {
            _tag: 'Worker' as const,
            claimId: context.claimId,
            deliveryId: context.deliveryId,
            tenantId: context.tenantId,
            workerKey: context.workerKey,
          };
          return Effect.succeed({
            compositionRevision: context.compositionRevision,
            subject: { ...intent, source: legalEntityId === undefined ? base : { ...base, legalEntityId } },
          });
        }),
        Match.tag('Admission', ({ compositionRevision, ...admission }) =>
          Effect.succeed({ compositionRevision, subject: { ...intent, source: admission } }),
        ),
        Match.exhaustive,
      ),
    ),
    Match.tag('Originator', (originator) =>
      OutboxMessageCompany.pipe(
        Effect.map((messageCompany): WireSubjectRevision => ({
          compositionRevision: originator.compositionRevision,
          subject: {
            _tag: 'Originator',
            actionInvocationId: originator.actionInvocationId,
            tenantId: originator.tenantId,
            ...Option.match(Option.fromUndefinedOr(originator.legalEntityId), {
              onNone: () => ({}),
              onSome: (legalEntityId) => ({ legalEntityId }),
            }),
            ...Option.match(messageCompany, {
              onNone: () => ({}),
              onSome: (messageLegalEntityId) => ({ messageLegalEntityId }),
            }),
          },
        })),
      ),
    ),
    Match.tag('RegisteredAdmission', ({ compositionRevision, ...admission }) =>
      Effect.succeed({ compositionRevision, subject: admission }),
    ),
    Match.tag(
      'RegisteredWorkload',
      ({ context, declarationKey, expectedPrincipalId, legalEntityId, operationRequirementKey }) => {
        // A company-scoped worker always names its company. Shell admits it only when it equals the company of the
        // delivery's original workload admission, so the worker cannot choose another one.
        if (
          !isVerifiedOutboxWorkerHandlerContext(context) ||
          (context.legalEntityScope === 'required'
            ? legalEntityId === undefined
            : context.legalEntityScope !== 'forbidden')
        ) {
          return Effect.fail(
            new GatewayDelegationSourceError({
              reason: 'A current verified worker delivery in its declared company scope is required',
            }),
          );
        }
        const base = {
          _tag: 'RegisteredWorkload' as const,
          claimId: context.claimId,
          declarationKey,
          deliveryId: context.deliveryId,
          tenantId: context.tenantId,
          workerKey: context.workerKey,
        };
        const pinned = expectedPrincipalId === undefined ? base : { ...base, expectedPrincipalId };
        const conditional = operationRequirementKey === undefined ? pinned : { ...pinned, operationRequirementKey };
        return Effect.succeed({
          compositionRevision: context.compositionRevision,
          subject: legalEntityId === undefined ? conditional : { ...conditional, legalEntityId },
        });
      },
    ),
    Match.tag(
      'RegisteredAssertion',
      ({
        declarationKey,
        expectedPrincipalId,
        operationRequirementKey,
        processingRequestHash,
        recoveryRequestHash,
        scope,
      }) =>
        assertionWire({ scope }).pipe(
          Effect.flatMap((source) =>
            Match.value(source.subject).pipe(
              Match.tag('Assertion', (proof) => {
                const base = {
                  _tag: 'RegisteredAssertion' as const,
                  declarationKey,
                  sourceAssertion: proof.sourceAssertion,
                };
                const conditional = operationRequirementKey === undefined ? base : { ...base, operationRequirementKey };
                const recovered =
                  recoveryRequestHash === undefined ? conditional : { ...conditional, recoveryRequestHash };
                const constrained =
                  processingRequestHash === undefined ? recovered : { ...recovered, processingRequestHash };
                return Effect.succeed({
                  compositionRevision: source.compositionRevision,
                  subject: expectedPrincipalId === undefined ? constrained : { ...constrained, expectedPrincipalId },
                });
              }),
              Match.orElse(() =>
                Effect.fail(new GatewayDelegationSourceError({ reason: 'A verified source assertion is required' })),
              ),
            ),
          ),
        ),
    ),
    Match.tag('Assertion', assertionWire),
    Match.exhaustive,
  );

export const SEARCH_CURSOR_KEY_INFO = 'commerce.search.cursor.v1';

const sha256 = 'SHA-256';
const raw = 'raw';
const hkdf = 'HKDF';

/** Deriving a key from the credential in memory waits for nothing outside this process. */
const cursorKeyStepFailed = (cause: ConstructorParameters<typeof Cause.UnknownError>[0]) =>
  new Cause.UnknownError(cause);

/** Only purpose-bound, non-extractable keys leave this boundary. Keep the v1 HKDF layout across hosts. */
export const deriveSearchCursorKeys = Effect.fnUntraced(function* deriveSearchCursorKeys(
  credential: Redacted.Redacted,
) {
  const subtle = yield* Effect.try(() => globalThis.crypto.subtle);
  const bytes = new TextEncoder().encode(Redacted.value(credential));
  const material = yield* localCrypto({
    catch: cursorKeyStepFailed,
    try: subtle.importKey.bind(subtle, raw, bytes, hkdf, false, ['deriveBits']),
  }).pipe(Effect.ensuring(Effect.sync(() => bytes.fill(0))));
  const bits = yield* localCrypto({
    catch: cursorKeyStepFailed,
    try: subtle.deriveBits.bind(
      subtle,
      { hash: sha256, info: new TextEncoder().encode(SEARCH_CURSOR_KEY_INFO), name: hkdf, salt: new Uint8Array() },
      material,
      512,
    ),
  });
  const [encryption, binding] = yield* Effect.all(
    [
      localCrypto({
        catch: cursorKeyStepFailed,
        try: subtle.importKey.bind(subtle, raw, new Uint8Array(bits, 0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']),
      }),
      localCrypto({
        catch: cursorKeyStepFailed,
        try: subtle.importKey.bind(subtle, raw, new Uint8Array(bits, 32), { hash: sha256, name: 'HMAC' }, false, [
          'sign',
        ]),
      }),
    ],
    { concurrency: 2 },
  ).pipe(Effect.ensuring(Effect.sync(() => new Uint8Array(bits).fill(0))));
  return { binding: Redacted.make(binding), encryption: Redacted.make(encryption) };
});

export interface GatewayCursorKeyring {
  readonly active: Effect.Success<ReturnType<typeof deriveSearchCursorKeys>> & { readonly id: string };
}
interface PreparedCursorKeys {
  readonly fingerprint: Redacted.Redacted;
  readonly keyring: GatewayCursorKeyring;
}

export interface GatewayCursorReader {
  readonly read: Effect.Effect<Option.Option<GatewayCursorKeyring>, Cause.UnknownError>;
}

export const GatewaySearchCursorKeys = Context.Service<GatewayCursorReader, GatewayCursorReader>()(
  '@app/shared-contracts/gateway-context-server/GatewaySearchCursorKeys',
);

/** One slot per host, not a credential history. Serialize handoff and preparation so a slow import cannot
 * overwrite a rotation or revocation. Neither the raw credential nor an effect closing over it is retained. */
export const GatewaySearchCursorKeysLive = Layer.effect(
  GatewaySearchCursorKeys,
  Effect.gen(function* prepareCursorReader() {
    const slot = yield* Effect.acquireRelease(SynchronizedRef.make<PreparedCursorKeys | null>(null), (current) =>
      SynchronizedRef.set(current, null),
    );
    const refresh = Effect.fnUntraced(function* refresh(previous: PreparedCursorKeys | null) {
      const credential = yield* ownModuleCredential('commerce-search');
      if (Option.isNone(credential) || Redacted.value(credential.value).length === 0) {
        return null;
      }
      const subtle = yield* Effect.try(() => globalThis.crypto.subtle);
      const bytes = new TextEncoder().encode(Redacted.value(credential.value));
      const digest = yield* localCrypto({
        catch: cursorKeyStepFailed,
        try: subtle.digest.bind(subtle, sha256, bytes),
      }).pipe(Effect.ensuring(Effect.sync(() => bytes.fill(0))));
      const fingerprint = Base64Url.encode(new Uint8Array(digest));
      if (previous !== null && Redacted.value(previous.fingerprint) === fingerprint) {
        return previous;
      }
      const keys = yield* deriveSearchCursorKeys(credential.value);
      return { fingerprint: Redacted.make(fingerprint), keyring: { active: { ...keys, id: 'module' } } };
    });
    const read = SynchronizedRef.modifyEffect(slot, (previous) =>
      refresh(previous).pipe(
        Effect.result,
        // A failed refresh evicts the old keyring before reporting the failure to the caller.
        Effect.map((outcome) => [outcome, Result.isSuccess(outcome) ? outcome.success : null] as const),
      ),
    ).pipe(
      Effect.flatMap(Effect.fromResult),
      Effect.map((prepared) => Option.fromUndefinedOr(prepared?.keyring)),
    );
    return { read };
  }),
);

const ShellGatewayBaseUrl = shellGatewayBaseUrlConfig;

/** The tenant a delegated request is for, as its refusal warning names it: never the subject itself. */
const subjectTenantOf = (subject: GatewayDelegationSubject): string =>
  Match.value(subject).pipe(
    Match.tag('Originator', 'RegisteredAdmission', ({ tenantId }) => tenantId),
    Match.tag(
      'Assertion',
      'OrganizationGovernanceRead',
      'RegisteredAssertion',
      'NativeRouteRead',
      ({ scope }) => scope.tenantId,
    ),
    Match.tag('RegisteredWorkload', ({ context }) => context.tenantId),
    Match.tag('RegisteredRecovery', ({ source }) =>
      Match.value(source).pipe(
        Match.tag('Worker', ({ context }) => context.tenantId),
        Match.tag('HistoricalDelivery', 'Admission', ({ tenantId }) => tenantId),
        Match.exhaustive,
      ),
    ),
    Match.tag('PrivacyDispatch', ({ source }) =>
      Match.value(source).pipe(
        Match.tag('Worker', 'Continuation', ({ context }) => context.tenantId),
        Match.tag('Dispatch', ({ tenantId }) => tenantId),
        Match.tag('Assertion', ({ scope }) => scope.tenantId),
        Match.exhaustive,
      ),
    ),
    Match.exhaustive,
  );

/** The Shell transport of one exchange made with the calling module's own credential. */
export interface OwnModuleGatewayTransport {
  readonly apiKey: Redacted.Redacted;
  readonly baseUrl: URL;
  readonly requestCorrelation: string;
}

/**
 * Runs one Shell exchange whose payload the calling module states itself, authenticated by that module's own
 * credential from the slot the host claimed for it, read on every call. The Commerce Storefront API edge relays its
 * client's access token this way, as the source of a delegated or an external context. Without a handed-over key or a
 * usable Shell gateway address it fails closed before any request; nothing is read from the environment as a key.
 */
export const withOwnModuleCredential = Effect.fn('GatewayDelegation.withOwnModuleCredential')(
  function* ownModuleExchange<Value, Failure, Requirements>(
    request: { readonly callingAppId: string; readonly requestCorrelation: string },
    exchange: (transport: OwnModuleGatewayTransport) => Effect.Effect<Value, Failure, Requirements>,
  ) {
    const apiKey = yield* ownModuleCredential(request.callingAppId);
    if (Option.isNone(apiKey)) {
      return yield* new GatewayDelegationSourceError({
        reason: `No module credential of ${request.callingAppId} in this process: the host has not handed one over`,
      });
    }
    const baseUrl = yield* ShellGatewayBaseUrl.parse(yield* ConfigProvider.ConfigProvider).pipe(
      Effect.mapError(
        (cause) => new GatewayDelegationSourceError({ cause, reason: 'Gateway delegation transport is unavailable' }),
      ),
    );
    return yield* exchange({ apiKey: apiKey.value, baseUrl, requestCorrelation: request.requestCorrelation });
  },
);

/** One Shell exchange for one delegated context, exactly as the calling module stated it. */
const issueFreshContext = Effect.fn('GatewayDelegation.issueFresh')(function* issueFresh(
  payload: GatewayDelegatedContextRequest,
  transport: OwnModuleGatewayTransport,
  repeatableRead: boolean,
) {
  const { baseUrl } = transport;
  const response = yield* issueDelegatedGatewayContext(
    repeatableRead ? { ...payload, repeatableRead } : payload,
    transport,
  );
  if (response.compositionRevision !== payload.compositionRevision) {
    return yield* new GatewayDelegationSourceError({ reason: 'Gateway delegation changed the admitted release' });
  }
  const authorization: `Bearer ${string}` = `Bearer ${response.token}`;
  const destination = {
    apiBaseUrl: new URL(response.apiBaseUrl, baseUrl).toString(),
    authorization,
    compositionRevision: response.compositionRevision,
    expiresAt: response.expiresAt,
  };
  let metadata: AcquiredDelegatedGatewayMetadata = {};
  if (response.machineContext !== undefined) {
    metadata = { ...metadata, machineContext: response.machineContext };
  }
  if (response.recovery !== undefined) {
    metadata = { ...metadata, recovery: response.recovery };
  }
  return { ...destination, ...metadata };
});

type AcquiredDelegatedGatewayContext = Effect.Success<ReturnType<typeof issueFreshContext>>;

/** How many held contexts one process keeps before it drops the ones past their reuse. */
const HELD_READ_CONTEXT_SWEEP_SIZE = 1024;

/**
 * The repeatable read contexts this process holds, by the exact two parties, scope and source assertion they were
 * issued for. The source assertion belongs to one admitted request, so a context never serves another requester. Reads
 * that ask while one is being issued wait for it; a refused or failed issuance is never kept.
 */
const makeHeldReadContexts = () => {
  const held = new Map<
    string,
    { readonly context: Redacted.Redacted<AcquiredDelegatedGatewayContext>; readonly reuseUntil: number }
  >();
  const issuing = new Map<string, Deferred.Deferred<Option.Option<AcquiredDelegatedGatewayContext>>>();
  const keep = (key: string, context: AcquiredDelegatedGatewayContext, nowMillis: number) => {
    if (held.size >= HELD_READ_CONTEXT_SWEEP_SIZE) {
      for (const [candidate, { reuseUntil }] of held) {
        if (reuseUntil <= nowMillis) {
          held.delete(candidate);
        }
      }
    }
    held.set(key, {
      context: Redacted.make(context),
      reuseUntil: nowMillis + Duration.toMillis(Duration.seconds(REPEATABLE_READ_REUSE_SECONDS)),
    });
  };
  return Effect.fnUntraced(function* share<Failure, Requirements>(
    key: string,
    issue: Effect.Effect<AcquiredDelegatedGatewayContext, Failure, Requirements>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const kept = held.get(key);
    if (kept !== undefined && now < kept.reuseUntil) {
      return Redacted.value(kept.context);
    }
    const pending = issuing.get(key);
    if (pending !== undefined) {
      const answered = yield* Deferred.await(pending);
      return Option.isSome(answered) ? answered.value : yield* issue;
    }
    const answer = Deferred.makeUnsafe<Option.Option<AcquiredDelegatedGatewayContext>>();
    issuing.set(key, answer);
    return yield* issue.pipe(
      // The window starts before Shell signed the context, so it always ends before the receiver's.
      Effect.tap((context) => Effect.sync(() => keep(key, context, now))),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          issuing.delete(key);
          return Deferred.succeed(answer, Exit.isSuccess(exit) ? Option.some(exit.value) : Option.none());
        }),
      ),
    );
  });
};
const shareHeldReadContext = makeHeldReadContexts();

/**
 * A module-to-module context authenticated by this deployment's own module credential: a fresh one, or for a repeatable
 * read the one this process already holds for the same requester, target and scope.
 */
export const acquireDelegatedGatewayContext = Effect.fn('GatewayDelegation.acquire')(
  function* acquire(request: GatewayDelegationRequest, crypto: SecureRandom.SecureRandom['Service']) {
    // Every delegated call reads its caller's own key from the slot the host claimed for that module, whichever
    // runtime, worker or background fiber it runs in; nothing else in a process reads a module credential.
    const apiKey = yield* ownModuleCredential(request.callingAppId);
    if (Option.isNone(apiKey)) {
      // Owners turn this into a generic unavailable problem; the warning below keeps the reason visible to the operator.
      return yield* new GatewayDelegationSourceError({
        reason: `No module credential of ${request.callingAppId} in this process: the host has not handed one over`,
      });
    }
    const [baseUrl, source] = yield* Effect.all(
      [
        ShellGatewayBaseUrl.parse(yield* ConfigProvider.ConfigProvider).pipe(
          Effect.mapError(
            (cause) =>
              new GatewayDelegationSourceError({ cause, reason: 'Gateway delegation transport is unavailable' }),
          ),
        ),
        subjectWireOf(request.subject),
      ],
      { concurrency: 1 },
    );
    yield* Match.value(request.subject).pipe(
      Match.tag(
        'NativeRouteRead',
        Effect.fn('GatewayDelegation.checkNativeReadRequirement')(function* checkNativeReadRequirement(
          subject: Extract<GatewayDelegationSubject, { readonly _tag: 'NativeRouteRead' }>,
        ) {
          const route =
            readVerifiedGatewayRouteScope(subject.scope) ??
            readVerifiedGatewayScopeAssertion(subject.scope)?.prerequisiteRoute;
          const fact = yield* readModuleOperationRequirement(subject.operationRequirementKey, subject.scope).pipe(
            Effect.mapError(
              (cause) =>
                new GatewayDelegationSourceError({
                  cause,
                  reason: 'A native route Read requires its active declared operation lease',
                }),
            ),
          );
          if (
            route === undefined ||
            request.legalEntityScope !== 'subject' ||
            fact.providerAppId !== request.audience ||
            fact.compositionRevision !== readVerifiedGatewayCompositionRevision(subject.scope) ||
            fact.tenantId !== subject.scope.tenantId ||
            !route.operations.some(
              (operation) =>
                operation.entrypointKey === fact.consumerEntrypointKey &&
                operation.schemaVersion === fact.consumerSchemaVersion,
            )
          ) {
            return yield* new GatewayDelegationSourceError({
              reason: 'A native route Read does not match the signed route and current declared operation',
            });
          }
          return yield* Effect.void;
        }),
      ),
      Match.tag('OrganizationGovernanceRead', () =>
        request.audience === organizationGovernanceReadOperationContract().appId &&
        request.legalEntityScope === 'subject'
          ? Effect.void
          : Effect.fail(
              new GatewayDelegationSourceError({
                reason: 'Organization governance permits only its fixed Read and original governance scope',
              }),
            ),
      ),
      Match.tag('PrivacyDispatch', (subject) => checkPrivacyDispatchSource(request, subject)),
      Match.tag(
        'RegisteredWorkload',
        Effect.fn('GatewayDelegation.checkConditionalWorkerLease')(function* conditionalWorkerLease(
          subject: RegisteredWorkloadDelegationSubject,
        ) {
          if (subject.operationRequirementKey === undefined) {
            return yield* Effect.void;
          }
          return yield* checkConditionalWorkerRequirement(
            subject.operationRequirementKey,
            subject.context,
            request.audience,
          );
        }),
      ),
      Match.tag(
        'RegisteredRecovery',
        Effect.fn('GatewayDelegation.checkConditionalRecoverySource')(function* conditionalRecoverySource(
          subject: RegisteredRecoveryDelegationSubject,
        ) {
          const key = subject.operationRequirementKey;
          if (key === undefined) {
            return yield* Effect.void;
          }
          return yield* Match.value(subject.source).pipe(
            Match.tag('Worker', ({ context }) => checkConditionalWorkerRequirement(key, context, request.audience)),
            // Historical and post-commit Admission witnesses are independently bound by Shell's native source checks.
            Match.orElse(() => Effect.void),
          );
        }),
      ),
      Match.tag(
        'RegisteredAssertion',
        Effect.fn('GatewayDelegation.checkConditionalLease')(function* conditionalLease(
          subject: RegisteredAssertionDelegationSubject,
        ) {
          const sourceWorkload = readVerifiedGatewayWorkload(subject.scope);
          if (readVerifiedGatewayOrganizationProcessingRead(subject.scope) !== undefined) {
            return yield* new GatewayDelegationSourceError({
              reason: 'A finite processing Read cannot authorize onward delegation',
            });
          }
          if (
            subject.processingRequestHash !== undefined &&
            (sourceWorkload === undefined ||
              sourceWorkload.recovery !== undefined ||
              subject.recoveryRequestHash !== undefined ||
              request.audience !== 'symmy-integration' ||
              subject.declarationKey !== 'integration.symmy.symmy-source-organization-facts.read' ||
              request.legalEntityScope !== 'subject')
          ) {
            return yield* new GatewayDelegationSourceError({
              reason: 'Processing request authority requires its exact scoped workload Read',
            });
          }
          if (subject.operationRequirementKey === undefined) {
            return yield* Effect.void;
          }
          const fact = yield* readModuleOperationRequirement(subject.operationRequirementKey, subject.scope).pipe(
            Effect.mapError(
              (cause) =>
                new GatewayDelegationSourceError({
                  cause,
                  reason: 'Conditional delegation requires its exact active operation lease',
                }),
            ),
          );
          const workload = readVerifiedGatewayWorkload(subject.scope);
          if (
            workload === undefined ||
            fact.providerAppId !== request.audience ||
            fact.consumerEntrypointKey !== workload.entrypointKey ||
            fact.consumerSchemaVersion !== workload.schemaVersion ||
            fact.compositionRevision !== readVerifiedGatewayCompositionRevision(subject.scope) ||
            fact.tenantId !== subject.scope.tenantId
          ) {
            return yield* new GatewayDelegationSourceError({
              reason: 'Conditional delegation does not match the verified operation',
            });
          }
          return yield* Effect.void;
        }),
      ),
      Match.orElse(() => Effect.void),
    );
    const { subject } = source;
    const repeatedSource =
      request.repeatableRead === true
        ? Match.value(subject).pipe(
            Match.tag('Assertion', ({ sourceAssertion }) => Option.some(sourceAssertion)),
            Match.orElse(() => Option.none<string>()),
          )
        : Option.none<string>();
    const issue = issueFreshContext(
      {
        audience: request.audience,
        compositionRevision: source.compositionRevision,
        exchangeId: yield* crypto.uuidV4(),
        legalEntityScope: request.legalEntityScope,
        subject,
      },
      { apiKey: apiKey.value, baseUrl, requestCorrelation: request.requestCorrelation },
      Option.isSome(repeatedSource),
    );
    return yield* Option.match(repeatedSource, {
      onNone: () => issue,
      onSome: (sourceAssertion) =>
        shareHeldReadContext(
          [
            request.callingAppId,
            request.audience,
            request.legalEntityScope,
            source.compositionRevision,
            baseUrl.href,
            sourceAssertion,
          ].join('\u0000'),
          issue,
        ),
    });
  },
  (effect, request) =>
    effect.pipe(
      Effect.tapError((failure) =>
        logGatewayContextFailure(failure, {
          audience: request.audience,
          callingAppId: request.callingAppId,
          subjectTenant: subjectTenantOf(request.subject),
        }),
      ),
    ),
);

/** One internal workload context request: the calling module, its own workload and the tenant and company. */
export interface WorkloadGatewayRequest {
  readonly audience: string;
  /** The module whose own internal workload acts; it holds that workload's key for the tenant. */
  readonly callingAppId: string;
  readonly compositionRevision: string;
  readonly legalEntityId: string;
  readonly requestCorrelation: string;
  readonly tenantId: string;
  readonly workloadKey: string;
}

/**
 * Requests a gateway context AS a module's internal workload (O73): the principal the operator registered for that
 * workload in the tenant, authenticated by its own key, which the platform issued and the host handed to this module
 * (never an environment variable). The Shell admits it exactly as any API key of that principal: through the
 * workload's binding and the carriers that declare it. Without a key for that tenant it fails closed.
 */
export const acquireWorkloadGatewayContext = Effect.fn('GatewayWorkload.acquire')(
  function* acquireWorkload(request: WorkloadGatewayRequest) {
    const key = yield* ownWorkloadCredential({
      appId: request.callingAppId,
      legalEntityId: request.legalEntityId,
      tenantId: request.tenantId,
      workloadKey: request.workloadKey,
    });
    if (Option.isNone(key)) {
      // The caller shows its own unavailable answer; the warning below keeps which tenant and company had no key.
      return yield* new GatewayDelegationSourceError({
        reason: `No credential of ${request.workloadKey} for tenant ${request.tenantId} company ${request.legalEntityId}: the workload is not registered there, or not provisioned yet`,
      });
    }
    const baseUrl = yield* ShellGatewayBaseUrl.parse(yield* ConfigProvider.ConfigProvider).pipe(
      Effect.mapError(
        (cause) => new GatewayDelegationSourceError({ cause, reason: 'Gateway workload transport is unavailable' }),
      ),
    );
    const response = yield* issueApiKeyGatewayContext(
      {
        audience: request.audience,
        compositionRevision: request.compositionRevision,
        legalEntityId: request.legalEntityId,
      },
      { apiKey: key.value, baseUrl, requestCorrelation: request.requestCorrelation },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new GatewayDelegationSourceError({
            cause,
            reason: `The workload gateway context was not issued: ${describeGatewayContextFailure(cause)}`,
          }),
      ),
    );
    const authorization: `Bearer ${string}` = `Bearer ${response.token}`;
    return {
      apiBaseUrl: new URL(response.apiBaseUrl, baseUrl).toString(),
      authorization,
      compositionRevision: response.compositionRevision,
      expiresAt: response.expiresAt,
    };
  },
  (effect, request) =>
    effect.pipe(
      Effect.tapError((failure) =>
        logGatewayContextFailure(failure, {
          audience: request.audience,
          callingAppId: request.callingAppId,
          subjectTenant: request.tenantId,
        }),
      ),
    ),
);

export { GatewayCapabilityKeySchema } from './gateway-context.ts';
