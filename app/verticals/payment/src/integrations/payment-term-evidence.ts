import { GuestPaymentTermsResolutionApi } from '@app/commerce-customer-context/api/guest-payment-terms-resolution';
import type { GuestPaymentTermsResolutionRequest } from '@app/commerce-customer-context/api/guest-payment-terms-resolution';
import {
  PaymentTermsResolutionApi,
  PaymentTermsResolutionRequestSchema,
} from '@app/commerce-customer-context/api/payment-terms-resolution';
import type {
  PaymentTermsResolutionRequest,
  PaymentTermsResolutionResponse,
} from '@app/commerce-customer-context/api/payment-terms-resolution';
import { requireModuleOperation, trustedNow } from '@app/core-runtime';
import { PaymentTermRefSchema } from '@app/payment-term-catalog-contracts/resources/payment-term';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Context, DateTime, Effect, Layer, Match, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { PaymentPurchasingContextSchema } from '../../shared/domain/applicability-purchasing-context.ts';
import type { PaymentTermOrigin } from '../../shared/domain/payment-vocabulary.ts';
import { sameAmount } from '../domain/money.ts';
import { computePaymentMaterialHash } from '../persistence/payment-aggregate-persistence.ts';
import { ownerEvidenceUnavailable } from '../ports/owner-evidence-unavailable.ts';
import { PaymentTermEvidencePort } from '../ports/payment-term-evidence-port.ts';
import type {
  PaymentTermEvidenceService,
  PaymentTermOwnerCall,
  PaymentTermUseEvidence,
} from '../ports/payment-term-evidence-port.ts';
import { PaymentPurchaseEvidencePort } from '../ports/purchase-evidence-port.ts';
import type { PaymentPurchaseEvidence } from '../ports/purchase-evidence-port.ts';

type VerifyInput = Parameters<PaymentTermEvidenceService['verifyTermUse']>[0];
/** The request with the origin it is verified for: stated by the caller, or the purchase owner's for a retained Payment. */
type OriginVerifyInput = VerifyInput & { readonly paymentTermOrigin: PaymentTermOrigin };
type ResolvedTerm = Extract<PaymentTermsResolutionResponse, { readonly _tag: PaymentTermOrigin }>;

export const paymentTermRequirements = {
  APPLICABILITY: {
    GUEST: 'payment.core.requirement.applicability-guest-terms',
    PROFILE: 'payment.core.requirement.applicability-profile-terms',
  },
  CREATE: {
    GUEST: 'payment.core.requirement.create-guest-terms',
    PROFILE: 'payment.core.requirement.create-profile-terms',
  },
  ISSUE: { PROFILE: 'payment.core.requirement.issue-profile-terms' },
  VALIDATE: { PROFILE: 'payment.core.requirement.validate-profile-terms' },
} as const;

const samePurchasingContext = Schema.toEquivalence(PaymentPurchasingContextSchema);
const sameTermRef = Schema.toEquivalence(PaymentTermRefSchema);
const unavailable = (reason: string, cause?: unknown) => {
  const failure = ownerEvidenceUnavailable('PAYMENT_TERM_EVIDENCE', reason);
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const ownerCallMatchesScope = (input: VerifyInput, call: PaymentTermOwnerCall): boolean =>
  call.operationScope.legalEntityId === input.scope.legalEntityId &&
  call.operationScope.tenantId === input.scope.tenantId &&
  call.operationScope.trustedStorefrontId !== undefined &&
  (call.consumer === 'APPLICABILITY' || call.purchaseCorrelationId !== undefined);

const purchaseMatches = (input: VerifyInput, call: PaymentTermOwnerCall, owner: PaymentPurchaseEvidence): boolean =>
  owner.tenantId === input.scope.tenantId &&
  owner.legalEntityId === input.scope.legalEntityId &&
  owner.principalId === call.operationScope.principalId &&
  owner.storefrontId === call.operationScope.trustedStorefrontId &&
  samePurchasingContext(owner.purchasingContext, input.purchase.purchasingContext) &&
  owner.customerConfigurationId === input.customerConfigurationId &&
  sameAmount(owner.payableAmount, call.payableAmount) &&
  sameTermRef(owner.paymentTermRef, input.paymentTermRef) &&
  (input.paymentTermOrigin === undefined || owner.paymentTermOrigin === input.paymentTermOrigin) &&
  (call.purchaseCorrelationId === undefined || owner.purchaseCorrelationId === call.purchaseCorrelationId);

/**
 * The resolved term is usable only when Customer Context resolved exactly the stated term from exactly the
 * stated origin (#1960): a policy default or an entitled preference is never verified as an explicit choice,
 * and an explicit request answered from another origin is contradictory evidence, not a substitute.
 */
const useResolvedTerm = (
  input: OriginVerifyInput,
  owner: PaymentPurchaseEvidence,
  origin: PaymentTermOrigin,
  resolved: ResolvedTerm,
) => {
  if (
    origin !== input.paymentTermOrigin ||
    resolved.purchasingContextRevision !== owner.purchasingContext.contextRevision ||
    !sameTermRef(resolved.definition.paymentTermRef, input.paymentTermRef) ||
    resolved.definition.semantics.calculationRuleVersion !== 2
  ) {
    return Effect.fail(
      unavailable('Customer Context did not verify the exact Current Payment Term, origin and purchase'),
    );
  }
  const material = {
    customerPaymentTermsRevision: resolved.customerPaymentTermsRevision,
    entitlementRef: resolved.sourceEntitlementRef ?? null,
    policyRevision: resolved.policyRevision,
    policySource: resolved.policySource,
    purchaseEvidenceRef: owner.evidenceRef,
    purchasingContextRevision: resolved.purchasingContextRevision,
    semanticRevisionId: resolved.definition.semanticRevisionId,
  };
  // Derive a stable audit reference from the exact authoritative evidence. Observation time is not material.
  // An explicit choice keeps its v1 material, so proofs already issued on it stay comparable.
  return computePaymentMaterialHash(
    origin === 'EXPLICIT_CHOICE'
      ? material
      : { ...material, origin, preferenceEffectiveFrom: resolved.sourcePreferenceEffectiveFrom ?? null },
  ).pipe(
    Effect.mapError((cause) => unavailable('The resolved Payment Term evidence could not be referenced', cause)),
    Effect.map((hash): PaymentTermUseEvidence => ({
      _tag: 'USABLE',
      entitlementEvidenceRef: `ccc:${hash}`,
      origin,
      paymentTermRef: input.paymentTermRef,
      semanticSnapshot: resolved.definition,
    })),
  );
};

const notUsable = (
  paymentTermRef: VerifyInput['paymentTermRef'],
  reason: 'ENTITLEMENT_NOT_CURRENT' | 'POLICY_DENIED',
) => Effect.succeed<PaymentTermUseEvidence>({ _tag: 'NOT_USABLE', paymentTermRef, reason });

const termUse = (input: OriginVerifyInput, owner: PaymentPurchaseEvidence, resolved: PaymentTermsResolutionResponse) =>
  Match.value(resolved).pipe(
    Match.tagsExhaustive({
      BROKEN_ENTITLEMENT: ({ reason }) =>
        reason === 'NOT_CURRENT'
          ? notUsable(input.paymentTermRef, 'ENTITLEMENT_NOT_CURRENT')
          : Effect.fail(unavailable('Customer Context could not establish the Payment Term entitlement')),
      BROKEN_PAYMENT_TERM_POLICY: () => Effect.fail(unavailable('The Current Payment Term policy is broken')),
      EXPLICIT_CHOICE: (term) => useResolvedTerm(input, owner, 'EXPLICIT_CHOICE', term),
      // Only an explicit choice can be invalid; the same answer to a default request is contradictory.
      EXPLICIT_CHOICE_INVALID: () =>
        input.paymentTermOrigin === 'EXPLICIT_CHOICE'
          ? notUsable(input.paymentTermRef, 'POLICY_DENIED')
          : Effect.fail(unavailable('Customer Context judged an explicit choice that Payment did not state')),
      INCONSISTENT_CONFIGURATION: () => Effect.fail(unavailable('The Current Payment Term configuration conflicts')),
      INCONSISTENT_PAYMENT_TERM_POLICY: () => Effect.fail(unavailable('The Current Payment Term policy conflicts')),
      MISSING_PAYMENT_TERM_POLICY: () => Effect.fail(unavailable('The Current Payment Term policy is missing')),
      NO_USABLE_PAYMENT_TERM: () => notUsable(input.paymentTermRef, 'ENTITLEMENT_NOT_CURRENT'),
      PAYMENT_TERM_POLICY_UNVERIFIABLE: () =>
        Effect.fail(unavailable('The Current Payment Term policy is unverifiable')),
      POLICY_FALLBACK: (term) => useResolvedTerm(input, owner, 'POLICY_FALLBACK', term),
      PREFERRED_ENTITLEMENT: (term) => useResolvedTerm(input, owner, 'PREFERRED_ENTITLEMENT', term),
    }),
  );

type AuthorizedTermCall = readonly [
  credential: string,
  requestCorrelation: string,
  target: { readonly baseUrl: string; readonly compositionRevision: string },
];
const ownerApiPrefix = '/commerce-customer-context-api';

const termOwnerTransport = Object.freeze({
  acquire: acquireDelegatedGatewayContext,
  executeGuest: (
    payload: GuestPaymentTermsResolutionRequest,
    ...[credential, requestCorrelation, target]: AuthorizedTermCall
  ) =>
    makeGovernedEffectBffClient(
      {
        api: GuestPaymentTermsResolutionApi,
        credential: Redacted.make(credential),
        defaultApiPrefix: ownerApiPrefix,
        requestCorrelation,
      },
      target,
    ).pipe(Effect.flatMap((client) => client.guestPaymentTermsResolution.execute({ payload }))),
  executeProfile: (
    payload: PaymentTermsResolutionRequest,
    ...[credential, requestCorrelation, target]: AuthorizedTermCall
  ) =>
    makeGovernedEffectBffClient(
      {
        api: PaymentTermsResolutionApi,
        credential: Redacted.make(credential),
        defaultApiPrefix: ownerApiPrefix,
        requestCorrelation,
      },
      target,
    ).pipe(Effect.flatMap((client) => client.paymentTermsResolution.execute({ payload }))),
});

/** Transport boundary for the actual CCC public clients. Test fixtures replace only remote calls. */
export const PaymentTermOwnerTransport = Context.Reference<typeof termOwnerTransport>(
  '@app/payment/integrations/payment-term-evidence/PaymentTermOwnerTransport',
  { defaultValue: () => termOwnerTransport },
);

const requirementFor = (consumer: PaymentTermOwnerCall['consumer'], subject: 'PROFILE' | 'GUEST') => {
  const requirements = paymentTermRequirements[consumer];
  if (subject === 'PROFILE') {
    return requirements.PROFILE;
  }
  return 'GUEST' in requirements ? requirements.GUEST : undefined;
};

/** The actual Payment-to-CCC path. CCC resolves the reusable C15 semantics and its own Current policy. */
const makeGovernedPaymentTermEvidence = Effect.fn('PaymentTermEvidence.makeGoverned')(function* makeGoverned() {
  const crypto = yield* SecureRandom.SecureRandom;
  const purchasing = yield* PaymentPurchaseEvidencePort;
  const { acquire, executeGuest, executeProfile } = yield* PaymentTermOwnerTransport;
  const verifyTermUse = Effect.fn('PaymentTermEvidence.verifyTermUse')(function* verifyTermUse(input: VerifyInput) {
    const { ownerCall: call } = input;
    if (call === undefined || !ownerCallMatchesScope(input, call)) {
      return yield* unavailable('Trusted Purchase and Storefront scope is required to verify the Payment Term');
    }
    const owner = yield* purchasing.readCurrent({
      purchasingContext: input.purchase.purchasingContext,
      scope: call.operationScope,
    });
    if (!purchaseMatches(input, call, owner)) {
      return yield* unavailable('The requested Payment does not match the Current purchasing-owner evidence');
    }
    const verified: OriginVerifyInput = {
      ...input,
      paymentTermOrigin: input.paymentTermOrigin ?? owner.paymentTermOrigin,
    };
    const { purchasingContext: purchase } = owner;
    const { subject } = purchase;
    if (
      input.method === 'DEFERRED_INVOICE' &&
      (subject.kind !== 'PROFILE' ||
        subject.profileRef.resourceType !== 'commerce.customer-context.counterparty-purchasing-profile')
    ) {
      return yield* notUsable(input.paymentTermRef, 'POLICY_DENIED');
    }
    // Guest resolution is policy-only (#1960): it has no profile, entitlement or preference to prefer.
    if (subject.kind === 'GUEST' && verified.paymentTermOrigin === 'PREFERRED_ENTITLEMENT') {
      return yield* unavailable('A Guest Payment Term cannot come from an entitled preference');
    }
    const requirement = requirementFor(call.consumer, subject.kind);
    if (requirement === undefined) {
      return yield* unavailable('This operation cannot use Guest Payment Term evidence');
    }
    yield* requireModuleOperation(requirement).pipe(
      Effect.mapError((cause) =>
        unavailable('The Current Customer Context Payment Term operation is unavailable', cause),
      ),
    );
    const { operationScope } = call;
    const issued = yield* acquire(
      {
        audience: 'commerce-customer-context',
        callingAppId: 'payment',
        legalEntityScope: 'subject',
        requestCorrelation: operationScope.correlationId,
        subject: { _tag: 'Assertion', scope: operationScope },
      },
      crypto,
    ).pipe(Effect.mapError((cause) => unavailable('The Customer Context delegation is unavailable', cause)));
    const options = { baseUrl: issued.apiBaseUrl, compositionRevision: issued.compositionRevision };
    const resolution = {
      at: DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie)),
      purchasingContext: {
        channelId: purchase.channelId,
        contextRevision: purchase.contextRevision,
        marketId: purchase.marketId,
        sellingLegalEntityId: owner.legalEntityId,
        storefrontId: owner.storefrontId,
      },
    };
    // Only an explicit choice is stated as one; a default is re-resolved by the owner without a choice.
    const common =
      verified.paymentTermOrigin === 'EXPLICIT_CHOICE'
        ? { ...resolution, explicitChoice: input.paymentTermRef }
        : resolution;
    if (subject.kind === 'GUEST') {
      const result = yield* executeGuest(common, issued.authorization, operationScope.correlationId, options).pipe(
        Effect.mapError((cause) =>
          unavailable('Customer Context could not verify the Current Guest Payment Term', cause),
        ),
      );
      return yield* termUse(verified, owner, result);
    }
    const member = yield* Schema.decodeUnknownEffect(PaymentTermsResolutionRequestSchema)({
      ...common,
      authorizationSubject: owner.authorizationSubject,
      profileRef: subject.profileRef,
    }).pipe(
      Effect.mapError((cause) =>
        unavailable('The purchase owner did not verify the exact member authorization subject', cause),
      ),
    );
    const result = yield* executeProfile(member, issued.authorization, operationScope.correlationId, options).pipe(
      Effect.mapError((cause) =>
        unavailable('Customer Context could not verify the Current member Payment Term', cause),
      ),
    );
    return yield* termUse(verified, owner, result);
  });
  return { verifyTermUse } satisfies PaymentTermEvidenceService;
});

export const governedPaymentTermEvidenceLive = Layer.effect(PaymentTermEvidencePort, makeGovernedPaymentTermEvidence());
