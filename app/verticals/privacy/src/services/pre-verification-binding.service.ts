import type { OperationalScope } from '@app/core-runtime';
import { OperationContextUnavailable, trustedNow } from '@app/core-runtime';
import {
  readVerifiedGatewayActor,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { Config, DateTime, Effect, Option, Schema } from 'effect';

import { PreVerificationBindingNotFound } from '../../shared/actions/pre-verification-binding-not-found.ts';
import { PreVerificationBindingRejected } from '../../shared/actions/pre-verification-binding-rejected.ts';
import type {
  BindPreVerificationSubjectPayload,
  BindPreVerificationSubjectResult,
  WithdrawPreVerificationBindingPayload,
} from '../../shared/actions/pre-verification-binding-operations.ts';
import type {
  PreVerificationEligibilityRequest,
  PreVerificationEligibilityResponse,
  PreVerificationNotEvaluatedCause,
} from '@app/privacy-contracts/pre-verification-eligibility';
import {
  evaluatePreVerificationEligibility,
  PreVerificationBindingPolicySchema,
  preVerificationConsumerAppIdOf,
  preVerificationSourceAppIdOf,
  preVerificationSubjectRefOf,
  resolvePreVerificationIntendedUse,
  resolvePreVerificationPolicy,
} from '../../shared/domain/pre-verification-binding.ts';
import type {
  PreVerificationBindingPolicy,
  PreVerificationSourceSubject,
} from '../../shared/domain/pre-verification-binding.ts';
import { createPrivacyEligibilityEvidence } from '../../shared/domain/privacy-processing-eligibility.ts';
import { isPrivacyInstantAfter } from '../../shared/domain/privacy-subject.ts';
import type { PrivacyOperationPersistenceError } from '../persistence/privacy-operation-persistence-error.ts';
import type { PreVerificationBindingRepositoryService } from '../persistence/pre-verification-binding-repository.ts';

/**
 * The Privacy owner's pre-verification binding policies of this deployment: a JSON array. Each one is a Privacy product
 * and legal decision (controller, purpose version, operation, scope, legal basis, validity) that belongs to the Privacy
 * owner; there is no default policy, so a deployment where the variable is unset binds nothing and evaluates nothing.
 * Only Privacy code reads it, and only two operations do: the bind Action and the eligibility Read. The variable is
 * passed to every service that runs Privacy code (`privacy`, `privacy-worker` and `outbox-worker-host`); Portal Auth and
 * the invitation source worker ask Privacy over those operations and never decide a policy themselves.
 *
 * Exactly these values mean no policy: unset (`Config.withDefault` applies to a missing variable only), empty or
 * whitespace, and a reference the platform left unresolved (`${migrator_...}`, the way every deployment variable of this
 * kind is passed). Any other set value is decoded as a JSON array of at
 * most 1024 policies, and one that is not (malformed JSON, another shape, a policy that does not decode) fails only the
 * two operations above with `operation_context_unavailable`: it is never read as "no policy" and never partly applied.
 */
export const PRE_VERIFICATION_BINDING_POLICIES_KEY = 'ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES';

const UNRESOLVED_REFERENCE = /^\$\{[^}]*\}$/u;
const PoliciesDocumentSchema = Schema.fromJsonString(
  Schema.Array(PreVerificationBindingPolicySchema).check(Schema.isMaxLength(1024)),
);
const decodePolicies = Schema.decodeUnknownEffect(PoliciesDocumentSchema);

const isNotSet = (value: string) => value.trim() === '' || UNRESOLVED_REFERENCE.test(value.trim());

const configuredPolicies = Config.String(PRE_VERIFICATION_BINDING_POLICIES_KEY).pipe(
  Config.withDefault(''),
  Effect.flatMap((value) =>
    isNotSet(value) ? Effect.succeed<readonly PreVerificationBindingPolicy[]>([]) : decodePolicies(value),
  ),
);

export const preVerificationBindingPolicies = configuredPolicies.pipe(
  Effect.mapError((cause) =>
    Object.defineProperty(
      new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Pre-verification binding policy configuration is unavailable',
      }),
      'cause',
      { configurable: true, value: cause },
    ),
  ),
);

/** What binding needs besides the request: a fresh Privacy identity, the current policies and the binding store. */
export interface PreVerificationBindingServices {
  readonly newBindingRef: Effect.Effect<string>;
  readonly policies: readonly PreVerificationBindingPolicy[];
  readonly repository: Pick<PreVerificationBindingRepositoryService, 'bind'>;
}

/** What answering needs besides the request: the current policies, the binding store and Privacy's interventions. */
export interface PreVerificationEligibilityServices {
  readonly policies: readonly PreVerificationBindingPolicy[];
  readonly repository: Pick<PreVerificationBindingRepositoryService, 'get' | 'interventions'>;
}

/**
 * The registered workloads that may call the two pre-verification operations without a delegated actor (#1752): the
 * source owner's worker binds, and the Communications module asks. Core admits a principal that merely HOLDS the key as
 * itself too, so the handler checks the sealed registered call of that exact module: no recovery, no other module.
 */
const SOURCE_WORKLOAD_OF = {
  'commerce.customer-context': 'privacy.core.pre-verification-subject-source',
} as const;
const CONSUMER_WORKLOAD_OF = {
  'communications.core': 'privacy.core.communications-pre-verification-check',
} as const;

const isRegisteredCallOf = (scope: OperationalScope, appId: string, workloadKey: string): boolean => {
  const workload = readVerifiedGatewayWorkload(scope);
  return (
    workload !== undefined &&
    workload.sourceAppId === appId &&
    workload.workloadKey === workloadKey &&
    workload.recovery === undefined
  );
};

const rejected = (reason: PreVerificationBindingRejected['reason']) =>
  new PreVerificationBindingRejected({ code: 'pre_verification_binding_rejected', reason });

/**
 * Binds the Privacy subject of one not yet verified source account. Only the verified module that owns the account may
 * bind it, only while the occurrence the source names is still usable, and only under exactly one current Privacy
 * policy of its exact Tenant and (possibly absent) Legal Entity. A subject Privacy already withdrew stays withdrawn.
 */
export const bindPreVerificationSubject = Effect.fn('PrivacyPreVerification.bind')(function* bind(
  payload: BindPreVerificationSubjectPayload,
  scope: OperationalScope,
  services: PreVerificationBindingServices,
): Effect.fn.Return<
  BindPreVerificationSubjectResult,
  PreVerificationBindingRejected | PrivacyOperationPersistenceError
> {
  const sourceAppId = preVerificationSourceAppIdOf[payload.source.moduleId];
  if (
    readVerifiedGatewayActor(scope)?.appId !== sourceAppId &&
    !isRegisteredCallOf(scope, sourceAppId, SOURCE_WORKLOAD_OF[payload.source.moduleId])
  ) {
    return yield* rejected('CALLER_NOT_SOURCE');
  }
  const now = DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie));
  if (!isPrivacyInstantAfter(payload.occurrence.validUntil, now)) {
    return yield* rejected('OCCURRENCE_NOT_CURRENT');
  }
  const resolved = resolvePreVerificationPolicy(
    services.policies,
    {
      legalEntityId: scope.legalEntityId,
      sourceModuleId: payload.source.moduleId,
      sourcePurposeRef: payload.sourcePurposeRef,
      sourceResourceType: payload.source.resourceType,
      tenantId: scope.tenantId,
    },
    now,
  );
  if (resolved.kind === 'NOT_EVALUATED') {
    return yield* rejected(resolved.reasonCode === 'MULTIPLE_CONTEXTS' ? 'AMBIGUOUS_POLICY' : 'NO_CURRENT_POLICY');
  }
  const bound = yield* services.repository.bind({
    bindingRef: yield* services.newBindingRef,
    occurrenceValidUntil: payload.occurrence.validUntil,
    source: payload.source,
  });
  if (bound.kind === 'SCOPE_CONFLICT') {
    return yield* rejected('SCOPE_CONFLICT');
  }
  const { policy } = resolved;
  return {
    bindingRef: bound.record.bindingRef,
    policy: { policyRef: policy.policyRef, revision: policy.revision },
    scope: { ...policy.scope, subjectRef: preVerificationSubjectRefOf(bound.record) },
    status: bound.record.status,
    validUntil: bound.record.validUntil,
  };
});

/** Withdraws one binding of the exact scope as the acting Privacy principal; withdrawing it again changes nothing. */
export const withdrawPreVerificationBinding = Effect.fn('PrivacyPreVerification.withdraw')(function* withdraw(
  payload: WithdrawPreVerificationBindingPayload,
  scope: OperationalScope,
  repository: Pick<PreVerificationBindingRepositoryService, 'withdraw'>,
) {
  const withdrawn = yield* repository.withdraw({
    bindingRef: payload.bindingRef,
    evidenceRef: payload.evidenceRef,
    withdrawnBy: scope.principalId,
  });
  return yield* Effect.fromOption(withdrawn).pipe(
    Effect.catchTag('NoSuchElementError', () =>
      Effect.fail(new PreVerificationBindingNotFound({ code: 'pre_verification_binding_not_found' })),
    ),
  );
});

/** Only the verified Communications module may ask: as the delegated actor or as its registered workload. */
export const preVerificationConsumerAdmitted = (
  consumerModuleId: PreVerificationEligibilityRequest['consumerModuleId'],
  scope: OperationalScope,
): boolean => {
  const appId = preVerificationConsumerAppIdOf[consumerModuleId];
  return (
    readVerifiedGatewayActor(scope)?.appId === appId ||
    isRegisteredCallOf(scope, appId, CONSUMER_WORKLOAD_OF[consumerModuleId])
  );
};

/** The stated recipient is the very account the binding was made for; another account is never answered for it. */
const recipientIsBound = (
  recipient: PreVerificationEligibilityRequest['recipientRef'],
  bound: PreVerificationSourceSubject,
): boolean =>
  recipient.moduleId === bound.moduleId &&
  recipient.resourceType === bound.resourceType &&
  recipient.resourceId === bound.resourceId;

/** The facts Privacy evaluated and the reference they were evaluated under, echoed as received. */
const echoOf = ({ consumerModuleId: _consumer, intendedUse, ...facts }: PreVerificationEligibilityRequest) => ({
  facts,
  intendedUse,
});

/**
 * The eligibility of one bound subject Now. The request is trusted only to name Privacy's own binding and the versioned
 * intended use and to state the facts of the message, which must belong to that binding and that use: the scope is the
 * policy's, the subject Privacy's own, and a fact that does not belong is never evaluated.
 */
export const evaluatePreVerificationEligibilityRequest = Effect.fn('PrivacyPreVerification.evaluate')(
  function* evaluate(
    request: PreVerificationEligibilityRequest,
    scope: OperationalScope,
    services: PreVerificationEligibilityServices,
  ): Effect.fn.Return<PreVerificationEligibilityResponse, PrivacyOperationPersistenceError> {
    const evaluatedAt = DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie));
    const notEvaluated = (reasonCode: PreVerificationNotEvaluatedCause) =>
      ({
        eligibility: { outcome: 'NOT_EVALUATED', reasonCode },
        evaluatedAt,
        outcome: 'DENIED',
        reason: 'AUTHORITY_NOT_CURRENT',
      }) as const;
    if (!preVerificationConsumerAdmitted(request.consumerModuleId, scope)) {
      return { evaluatedAt, outcome: 'DENIED', reason: 'AUTHORITY_NOT_CURRENT' };
    }
    const binding = yield* services.repository.get(request.bindingRef);
    if (Option.isNone(binding)) {
      return notEvaluated('SUBJECT_NOT_FOUND');
    }
    if (!recipientIsBound(request.recipientRef, binding.value.source)) {
      return notEvaluated('RECIPIENT_MISMATCH');
    }
    const resolved = resolvePreVerificationIntendedUse(
      services.policies,
      {
        channel: request.channel,
        intendedUse: request.intendedUse,
        legalEntityId: scope.legalEntityId,
        sourceModuleId: binding.value.source.moduleId,
        sourcePurposeRef: request.sourcePurposeRef,
        sourceResourceType: binding.value.source.resourceType,
        tenantId: scope.tenantId,
      },
      evaluatedAt,
    );
    if (resolved.kind === 'NOT_EVALUATED') {
      return notEvaluated(resolved.reasonCode);
    }
    const allowedCategories = new Set(resolved.policy.scope.dataCategoryRefs);
    if (request.dataCategoryRefs?.some((category) => !allowedCategories.has(category)) === true) {
      return notEvaluated('DATA_CATEGORY_OUTSIDE_USE');
    }
    const interventions = yield* services.repository.interventions(resolved.policy.scope.processingScopeRef.scopeId);
    const evaluation = evaluatePreVerificationEligibility({
      asOf: evaluatedAt,
      binding,
      interventions,
      legalEntityId: scope.legalEntityId,
      policy: resolved.policy,
    });
    if (evaluation.kind === 'NOT_EVALUATED') {
      return notEvaluated(evaluation.reasonCode);
    }
    const evidence = createPrivacyEligibilityEvidence(evaluation);
    const { outcome } = evaluation.outcome;
    return outcome === 'ALLOWED'
      ? {
          ...echoOf(request),
          authorityIncarnation: resolved.policy.policyRef,
          authorityRevision: resolved.policy.revision,
          evaluatedAt,
          evidence,
          outcome,
        }
      : {
          eligibility: { ...echoOf(request), evidence, outcome },
          evaluatedAt,
          outcome: 'DENIED',
          reason: 'PROCESSING_NOT_ALLOWED',
        };
  },
);
