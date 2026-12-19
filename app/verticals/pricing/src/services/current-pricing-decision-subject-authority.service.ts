import {
  OperationContextUnavailable,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { OperationalScope, TrustedPrincipalContext } from '@app/core-runtime';
import type { PricingPurchaseContextVerificationEvidence } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import {
  CurrentPricingDecisionRequestSchema,
  PricingDecisionSubjectSchema,
} from '@app/pricing-contracts/current-pricing-decision';
import type { CurrentPricingDecisionRequest } from '@app/pricing-contracts/current-pricing-decision';
import { Context, Data, Effect, Schema } from 'effect';
import type { Redacted } from 'effect';

export interface CurrentPricingDecisionSubjectAuthorityScope {
  /** Exact trusted caller context received by Pricing; used to mint a fresh CCC-audience assertion. */
  readonly principal: TrustedPrincipalContext;
  readonly sellingLegalEntityId: string;
}

export interface CurrentPricingDecisionSubjectAuthorityInput {
  /**
   * The complete request is one indivisible authority binding. In particular, the owner verifies
   * the exact subject, Purchase Context revision, operation time, and Pricing Decision rather than
   * accepting independently reusable references.
   */
  readonly request: CurrentPricingDecisionRequest;
  readonly scope: CurrentPricingDecisionSubjectAuthorityScope;
}

export interface CurrentPricingDecisionSubjectAuthorityVerified {
  readonly evidence: CurrentPricingDecisionSubjectAuthorityEvidence;
  readonly input: CurrentPricingDecisionSubjectAuthorityInput;
  readonly kind: 'CURRENT_PRICING_DECISION_SUBJECT_AUTHORITY_VERIFIED';
}

export type CurrentPricingDecisionSubjectAuthorityEvidence = PricingPurchaseContextVerificationEvidence;

export const CurrentPricingDecisionSubjectAuthorityRejected = Data.TaggedError(
  'CurrentPricingDecisionSubjectAuthorityRejected',
)<{
  readonly reason: 'SUBJECT_NOT_AUTHORIZED';
}>;
export type CurrentPricingDecisionSubjectAuthorityRejectedError = InstanceType<
  typeof CurrentPricingDecisionSubjectAuthorityRejected
>;

export const CurrentPricingDecisionSubjectAuthorityUnavailable = Data.TaggedError(
  'CurrentPricingDecisionSubjectAuthorityUnavailable',
)<{
  readonly reason: 'OWNER_VERIFICATION_UNAVAILABLE';
  readonly retryable: true;
}>;
export type CurrentPricingDecisionSubjectAuthorityUnavailableError = InstanceType<
  typeof CurrentPricingDecisionSubjectAuthorityUnavailable
>;

export const CurrentPricingDecisionSubjectAuthorityUnverifiable = Data.TaggedError(
  'CurrentPricingDecisionSubjectAuthorityUnverifiable',
)<{
  readonly reason: 'OWNER_EVIDENCE_UNVERIFIABLE';
  readonly retryable: true;
}>;
export type CurrentPricingDecisionSubjectAuthorityUnverifiableError = InstanceType<
  typeof CurrentPricingDecisionSubjectAuthorityUnverifiable
>;

/**
 * The owner stated that the Purchase Context revision named in the request is no longer the Current one. Unlike an
 * outage, asking again with the same revision cannot succeed: the caller needs the revision the owner now holds.
 */
export const CurrentPricingDecisionSubjectAuthorityStale = Data.TaggedError(
  'CurrentPricingDecisionSubjectAuthorityStale',
)<{
  readonly currentContextRevision: string;
  readonly reason: 'PURCHASE_CONTEXT_STALE';
  readonly retryable: false;
}>;
export type CurrentPricingDecisionSubjectAuthorityStaleError = InstanceType<
  typeof CurrentPricingDecisionSubjectAuthorityStale
>;

export type CurrentPricingDecisionSubjectAuthorityFailure =
  | CurrentPricingDecisionSubjectAuthorityRejectedError
  | CurrentPricingDecisionSubjectAuthorityStaleError
  | CurrentPricingDecisionSubjectAuthorityUnavailableError
  | CurrentPricingDecisionSubjectAuthorityUnverifiableError;

export interface CurrentPricingDecisionCustomerContextGatewayConnection {
  readonly baseUrl: URL;
  readonly credential: Redacted.Redacted;
}

export const CurrentPricingDecisionCustomerContextGatewayUnavailable = Data.TaggedError(
  'CurrentPricingDecisionCustomerContextGatewayUnavailable',
)<{
  readonly cause?: unknown;
  readonly reason: 'GATEWAY_ISSUER_UNAVAILABLE' | 'SAME_PRINCIPAL_ASSERTION_UNAVAILABLE';
}>;
export type CurrentPricingDecisionCustomerContextGatewayUnavailableError = InstanceType<
  typeof CurrentPricingDecisionCustomerContextGatewayUnavailable
>;

export interface CurrentPricingDecisionCustomerContextGatewayIssuerService {
  readonly issue: (input: {
    readonly audience: 'commerce-customer-context';
    readonly compositionRevision: string;
    readonly principal: TrustedPrincipalContext;
    readonly requestCorrelation: string;
  }) => Effect.Effect<
    CurrentPricingDecisionCustomerContextGatewayConnection,
    CurrentPricingDecisionCustomerContextGatewayUnavailableError
  >;
}

/** Installed by the application composition that owns fresh same-principal assertion issuance. */
export class CurrentPricingDecisionCustomerContextGatewayIssuer extends Context.Service<
  CurrentPricingDecisionCustomerContextGatewayIssuer,
  CurrentPricingDecisionCustomerContextGatewayIssuerService
>()(
  '@app/pricing/services/current-pricing-decision-subject-authority.service/CurrentPricingDecisionCustomerContextGatewayIssuer',
) {}

export const unavailableCurrentPricingDecisionCustomerContextGatewayIssuer: CurrentPricingDecisionCustomerContextGatewayIssuerService =
  Object.freeze({
    issue: () =>
      Effect.fail(
        new CurrentPricingDecisionCustomerContextGatewayUnavailable({
          reason: 'GATEWAY_ISSUER_UNAVAILABLE',
        }),
      ),
  });

export interface CurrentPricingDecisionSubjectAuthorityService {
  readonly verify: (
    input: CurrentPricingDecisionSubjectAuthorityInput,
  ) => Effect.Effect<CurrentPricingDecisionSubjectAuthorityVerified, CurrentPricingDecisionSubjectAuthorityFailure>;
}

/** Customer Context supplies this verifier; Pricing never derives subject authority from claims. */
export class CurrentPricingDecisionSubjectAuthority extends Context.Service<
  CurrentPricingDecisionSubjectAuthority,
  CurrentPricingDecisionSubjectAuthorityService
>()(
  '@app/pricing/services/current-pricing-decision-subject-authority.service/CurrentPricingDecisionSubjectAuthority',
) {}

export interface CurrentPricingDecisionTrustedScope {
  readonly legalEntityId: string;
  /** The receiving request's own verified context. Owner connections need its gateway provenance, so it is never copied. */
  readonly principal: TrustedPrincipalContext;
}

export const resolveCurrentPricingDecisionTrustedScope = (
  scope: OperationalScope,
): Effect.Effect<CurrentPricingDecisionTrustedScope, OperationContextUnavailable> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(
      new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Current Pricing Decision requires a trusted Legal Entity scope',
      }),
    );
  }
  return Schema.decodeEffect(TrustedPrincipalContextSchema)(scope).pipe(
    Effect.map((): CurrentPricingDecisionTrustedScope => ({ legalEntityId, principal: scope })),
    Effect.mapError((cause) =>
      Object.defineProperty(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Current Pricing Decision requires a valid trusted Principal context',
        }),
        'cause',
        { configurable: true, enumerable: false, value: cause },
      ),
    ),
  );
};

const sameRequest = Schema.toEquivalence(CurrentPricingDecisionRequestSchema);
type PricingDecisionSubject = typeof PricingDecisionSubjectSchema.Type;
type VerifiedPurchaseSubject =
  CurrentPricingDecisionSubjectAuthorityVerified['evidence']['subjectAuthority']['subject'];
const sameSubject = (left: VerifiedPurchaseSubject, right: PricingDecisionSubject): boolean =>
  Schema.is(PricingDecisionSubjectSchema)(left) && Schema.toEquivalence(PricingDecisionSubjectSchema)(left, right);

const requestMatchesTrustedScope = (
  input: CurrentPricingDecisionRequest,
  trusted: CurrentPricingDecisionTrustedScope,
): boolean =>
  input.decision.tenantId === trusted.principal.tenantId &&
  input.decision.commercialScope.sellingLegalEntityId === trusted.legalEntityId;

export const currentPricingDecisionScopeDenied = (cause?: unknown): ReadPermissionDenied => {
  const failure = new ReadPermissionDenied({
    code: 'read_permission_denied',
    reason: 'The Pricing Decision request does not match the trusted Tenant and Legal Entity context',
  });
  return cause === undefined
    ? failure
    : Object.defineProperty(failure, 'cause', {
        configurable: true,
        enumerable: false,
        value: cause,
      });
};

const subjectAuthorityUnavailable = (cause?: unknown): ReadHandlerUnavailable => {
  const failure = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'Current Pricing Decision subject authority could not be verified',
  });
  return cause === undefined
    ? failure
    : Object.defineProperty(failure, 'cause', {
        configurable: true,
        enumerable: false,
        value: cause,
      });
};

const verifiedAuthorityMatches = (
  verified: CurrentPricingDecisionSubjectAuthorityVerified,
  expected: CurrentPricingDecisionSubjectAuthorityInput,
): boolean =>
  verified.kind === 'CURRENT_PRICING_DECISION_SUBJECT_AUTHORITY_VERIFIED' &&
  Schema.toEquivalence(TrustedPrincipalContextSchema)(verified.input.scope.principal, expected.scope.principal) &&
  verified.input.scope.sellingLegalEntityId === expected.scope.sellingLegalEntityId &&
  sameRequest(verified.input.request, expected.request) &&
  verified.evidence.ownerRef === expected.request.decision.purchasingContext.contextRef &&
  verified.evidence.ownerRevisionRef === expected.request.decision.purchasingContext.contextRevision &&
  verified.evidence.verifiedScope.tenantId === expected.scope.principal.tenantId &&
  verified.evidence.verifiedScope.legalEntityId === expected.scope.sellingLegalEntityId &&
  verified.evidence.verifiedScope.channelId === expected.request.decision.commercialScope.channelId &&
  verified.evidence.verifiedScope.marketId === expected.request.decision.commercialScope.marketId &&
  verified.evidence.currentness.evaluatedAt === expected.request.decision.operationTime &&
  verified.evidence.subjectAuthority.kind === expected.request.subject.kind &&
  sameSubject(verified.evidence.subjectAuthority.subject, expected.request.subject) &&
  (verified.evidence.subjectAuthority.kind !== 'PROFILE' ||
    verified.evidence.subjectAuthority.actorPrincipalId === expected.scope.principal.principalId);

/** Bind the whole request to the original caller before any Pricing source can observe it. */
export const verifyCurrentPricingDecisionSubject = Effect.fn('CurrentPricingDecision.verifySubject')(
  function* verifySubject(
    input: CurrentPricingDecisionRequest,
    trusted: CurrentPricingDecisionTrustedScope,
    verifySubjectAuthority: CurrentPricingDecisionSubjectAuthorityService['verify'],
  ) {
    if (!requestMatchesTrustedScope(input, trusted)) {
      return yield* currentPricingDecisionScopeDenied();
    }
    const authorityInput = {
      request: input,
      scope: {
        principal: trusted.principal,
        sellingLegalEntityId: trusted.legalEntityId,
      },
    } satisfies CurrentPricingDecisionSubjectAuthorityInput;
    const verifiedAuthority = yield* verifySubjectAuthority(authorityInput).pipe(
      Effect.catchTags({
        CurrentPricingDecisionSubjectAuthorityRejected: (cause) =>
          cause.pipe(currentPricingDecisionScopeDenied, Effect.fail),
        CurrentPricingDecisionSubjectAuthorityUnavailable: (cause) =>
          cause.pipe(subjectAuthorityUnavailable, Effect.fail),
        CurrentPricingDecisionSubjectAuthorityUnverifiable: (cause) =>
          cause.pipe(subjectAuthorityUnavailable, Effect.fail),
      }),
    );
    if (!verifiedAuthorityMatches(verifiedAuthority, authorityInput)) {
      return yield* subjectAuthorityUnavailable();
    }
    return verifiedAuthority;
  },
);
