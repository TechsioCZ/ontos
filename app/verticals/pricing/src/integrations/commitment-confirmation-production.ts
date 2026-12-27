import { OperationContextUnavailable } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { PricingCommitmentConfirmationIssuedSchema } from '@app/pricing-contracts/domain/commitment-confirmation';
import { PricingQuotationBindingSchema, PricingQuotationIssuedSchema } from '@app/pricing-contracts/domain/quotation';
import { PricingDecisionSchema } from '@app/pricing-contracts/pricing-decision';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { ManageCommitmentConfirmationActionServices } from '../actions/manage-commitment-confirmation.action.ts';
import { PricingCommitmentConfirmationProduction } from '../actions/manage-commitment-confirmation.action.ts';
import type { CommitmentConfirmationPersistence } from '../services/commitment-confirmation-persistence.service.ts';
import { commitmentConfirmationPersistenceForScope } from '../services/commitment-confirmation-persistence.service.ts';
import { makePricingCommitmentConfirmationRenewalService } from '../services/commitment-confirmation-renewal.service.ts';
import {
  makePricingCommitmentConfirmationVerificationService,
  PricingCommitmentConfirmationOwnerVerifier,
  PricingCommitmentConfirmationOwnerVerifierUnavailable,
} from '../services/commitment-confirmation-verification.service.ts';
import type {
  PricingQuotationBackedConfirmationIssuanceCandidate,
  PricingQuotationBackedConfirmationIssuanceService,
} from '../services/quotation-backed-confirmation-issuance.service.ts';
import type {
  PricingQuotationIssued,
  PricingQuotationAuthenticityVerificationEvidence,
} from '@app/pricing-contracts/domain/quotation';
import type { PricingCommitmentConfirmationOwnerVerificationInput } from '../services/commitment-confirmation-verification.service.ts';
import {
  makePricingQuotationBackedConfirmationIssuanceService,
  PricingCommitmentConfirmationProofIssuanceUnavailable,
} from '../services/quotation-backed-confirmation-issuance.service.ts';
import { PricingQuotationBackedConfirmationBindingUnavailable } from '../services/quotation-backed-confirmation-binding-unavailable.ts';
import { quotationPersistenceForScope } from '../services/quotation-persistence.service.ts';
import { makePricingQuotationRevalidationService } from '../services/quotation-revalidation.service.ts';
import { pricingCommitmentOwnerProof } from './commitment-confirmation-owner-proof.ts';
import { PricingCurrentIssuance } from './commitment-confirmation-current-authority.ts';
import { PricingCurrentBackedConfirmationUnavailable } from '../services/current-backed-confirmation-issuance.service.ts';
import { evaluateQuotationValidityAt } from '../services/quotation-validity.service.ts';
import { pricingFinalizationOwnerGateways } from './order-finalization-owner-gateways.ts';

import type { PricingCurrentBackedConfirmationIssuanceService } from '../services/current-backed-confirmation-issuance.service.ts';
import type { PricingCommitmentCurrentResolver } from './commitment-confirmation-current-authority.ts';

export class PricingCommitmentConfirmationCurrentAuthority extends Context.Service<
  PricingCommitmentConfirmationCurrentAuthority,
  {
    readonly forScope: (
      transaction: ScopedTransactionExecutor,
      scope: OperationalScope,
      compositionRevision: string,
    ) => Effect.Effect<PricingCommitmentCurrentResolver, OperationContextUnavailable>;
    readonly issue: (
      input: Parameters<PricingCurrentBackedConfirmationIssuanceService['issue']>[0],
      ports: Context.Context<PricingCurrentIssuance>,
    ) => ReturnType<PricingCurrentBackedConfirmationIssuanceService['issue']>;
  }
>()('@app/pricing/integrations/commitment-confirmation-production/PricingCommitmentConfirmationCurrentAuthority') {}

// One retained observation: signing may span a clock tick. The proof and its validity must agree.
export const verifyRetainedQuotationValidity = (
  { quotation }: { readonly quotation: PricingQuotationIssued },
  { verifiedAt }: PricingQuotationAuthenticityVerificationEvidence,
) => Effect.succeed(evaluateQuotationValidityAt(quotation, verifiedAt));

const sameQuotation = Schema.toEquivalence(PricingQuotationIssuedSchema);
const sameConfirmation = Schema.toEquivalence(PricingCommitmentConfirmationIssuedSchema);
const samePurchase = Schema.toEquivalence(PricingQuotationBindingSchema);
const sameDecision = Schema.toEquivalence(PricingDecisionSchema);
const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason: 'Production Pricing Commitment authority is unavailable',
    }),
    'cause',
    { value: cause },
  );
const proofUnavailable = (cause: unknown) =>
  new PricingCommitmentConfirmationProofIssuanceUnavailable({
    cause,
    reason: 'ISSUER_UNAVAILABLE',
    retryable: true,
  });
const bindingUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new PricingQuotationBackedConfirmationBindingUnavailable({
      reason: 'The permanent Order binding and final Cart authority could not be verified',
      retryable: true,
    }),
    'cause',
    { value: cause },
  );

/** Real owner-backed ports for both finalization paths. A Current result is always freshly evaluated, never synthesized. */
export type CommitmentConfirmationProductionServices = ManageCommitmentConfirmationActionServices & {
  readonly recoverIssuance: CommitmentConfirmationPersistence['recoverIssuance'];
};

export const commitmentConfirmationProductionForScope: ReadServiceFactory<
  CommitmentConfirmationProductionServices,
  SecureRandom.SecureRandom
> = Effect.fn('PricingCommitmentConfirmation.productionForScope')(function* productionForScope(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  compositionRevision: string | undefined,
) {
  // Core read factories can receive no revision; an absent revision must never reach an owner gateway.
  if (compositionRevision === undefined) {
    return yield* new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason: 'Pricing Commitment composition revision is unavailable',
    });
  }
  const proof = yield* pricingCommitmentOwnerProof.pipe(Effect.mapError(unavailable));
  const crypto = yield* SecureRandom.SecureRandom;
  const owners = yield* pricingFinalizationOwnerGateways(scope, compositionRevision, crypto).pipe(
    Effect.mapError(unavailable),
  );
  const persistence = yield* commitmentConfirmationPersistenceForScope(transaction, scope);
  const quotations = yield* quotationPersistenceForScope(transaction, scope);
  const currentAuthority = yield* Effect.serviceOption(PricingCommitmentConfirmationCurrentAuthority);
  const ports = PricingCurrentIssuance.context({
    issueProof: (unsigned) =>
      proof
        .issueProof(unsigned)
        .pipe(
          Effect.mapError(
            (cause) =>
              new PricingCurrentBackedConfirmationUnavailable({ cause, reason: 'ISSUER_UNAVAILABLE', retryable: true }),
          ),
        ),
    // Resolved per issuance and only when installed: verification and the Quotation path never build it.
    resolver: currentAuthority.pipe(
      Option.map((authority) => authority.forScope(transaction, scope, compositionRevision)),
    ),
    trusted: scope,
    verifyBinding: owners.verifyBinding,
  });
  const current: PricingCurrentBackedConfirmationIssuanceService = {
    issue: (input) =>
      Option.isSome(currentAuthority)
        ? currentAuthority.value.issue(input, ports)
        : Effect.succeed({
            _tag: 'SOURCE_UNVERIFIABLE',
            reason: 'CURRENT_CONFIRMATION_PRODUCTION_AUTHORITY_NOT_INSTALLED',
            retryable: true,
          }),
  };
  const verification = yield* makePricingCommitmentConfirmationVerificationService.pipe(
    Effect.provideService(PricingCommitmentConfirmationOwnerVerifier, {
      verifyImmutableConfirmation: Effect.fn('PricingCommitmentConfirmation.verifyRetainedProof')(
        function* verifyRetainedProof({
          confirmation,
          verifiedAt,
        }: PricingCommitmentConfirmationOwnerVerificationInput) {
          const stored = yield* persistence.recover(confirmation.confirmationRef).pipe(
            Effect.mapError(
              (cause) =>
                new PricingCommitmentConfirmationOwnerVerifierUnavailable({
                  cause,
                  reason: 'VERIFICATION_DEPENDENCY_UNAVAILABLE',
                }),
            ),
          );
          if (stored.outcome !== 'FOUND' || !sameConfirmation(stored.confirmation, confirmation)) {
            return {
              _tag: 'AUTHENTICITY_INVALID' as const,
              confirmationRef: confirmation.confirmationRef,
              reason: 'PAYLOAD_TAMPERED' as const,
              retryable: false as const,
            };
          }
          if (!proof.ownsKey(confirmation.authenticity)) {
            return {
              _tag: 'AUTHENTICITY_UNVERIFIABLE' as const,
              confirmationRef: confirmation.confirmationRef,
              reason: 'UNKNOWN_KEY' as const,
              retryable: false as const,
            };
          }
          const valid = yield* proof.verifyProof(confirmation).pipe(
            Effect.mapError(
              (cause) =>
                new PricingCommitmentConfirmationOwnerVerifierUnavailable({
                  cause,
                  reason: 'VERIFICATION_DEPENDENCY_UNAVAILABLE',
                }),
            ),
          );
          return valid
            ? {
                _tag: 'VERIFIED' as const,
                authenticityEvidence: {
                  authenticityRef: confirmation.authenticity.proofRef,
                  confirmationRef: confirmation.confirmationRef,
                  issuerRef: confirmation.authenticity.issuerRef,
                  keyRef: confirmation.authenticity.keyRef,
                  keyStatus: 'ACTIVE' as const,
                  keyVersion: confirmation.authenticity.keyVersion,
                  lineageRef: confirmation.authenticity.lineageRef,
                  payloadDigest: confirmation.authenticity.payloadDigest,
                  proofRef: confirmation.authenticity.proofRef,
                  proofVersion: confirmation.authenticity.proofVersion,
                  verifiedAt,
                },
              }
            : {
                _tag: 'AUTHENTICITY_INVALID' as const,
                confirmationRef: confirmation.confirmationRef,
                reason: 'INVALID_PROOF' as const,
                retryable: false as const,
              };
        },
      ),
    }),
  );
  const quotationIssuance: PricingQuotationBackedConfirmationIssuanceService = {
    issue: Effect.fn('PricingCommitmentConfirmation.issueQuotation')(function* issueQuotation(
      input: PricingQuotationBackedConfirmationIssuanceCandidate,
    ) {
      const authorized = yield* owners.verifyBinding(input.binding).pipe(Effect.option);
      if (Option.isNone(authorized)) {
        return {
          _tag: 'SOURCE_UNVERIFIABLE' as const,
          reason: 'PERMANENT_ORDER_BINDING_UNVERIFIABLE',
          retryable: true as const,
        };
      }
      if (
        (authorized.value.provenance === 'commerce.order.prepared-pricing-binding.v2' &&
          authorized.value.quotationRef !== input.quotation.quotationRef) ||
        !sameDecision(input.quotation.quotedResult.decision, {
          ...authorized.value.candidate.pricing.decision,
          operationTime: input.quotation.quotedResult.decision.operationTime,
        }) ||
        input.quotation.issuedAt < input.quotation.quotedResult.decision.operationTime
      ) {
        return { _tag: 'BINDING_MISMATCH' as const, reason: 'PURCHASE_CHANGED' as const, retryable: false as const };
      }
      const revalidation = makePricingQuotationRevalidationService({
        authenticity: {
          verify: Effect.fn('PricingQuotation.verifyRetainedOwnerInstance')(function* verify({
            quotation,
          }: {
            readonly quotation: PricingQuotationIssued;
          }) {
            const stored = yield* quotations.read(quotation.quotationRef).pipe(
              Effect.match({
                onFailure: (cause) => ({ cause, kind: 'UNAVAILABLE' as const }),
                onSuccess: (value) => ({ kind: 'READ' as const, value }),
              }),
            );
            if (stored.kind === 'UNAVAILABLE') {
              return {
                kind: 'QUOTATION_AUTHENTICITY_UNVERIFIABLE' as const,
                quotationRef: quotation.quotationRef,
                reason: 'DEPENDENCY_UNAVAILABLE' as const,
                retryable: true as const,
              };
            }
            if (Option.isNone(stored.value) || !sameQuotation(stored.value.value, quotation)) {
              return {
                kind: 'QUOTATION_AUTHENTICITY_INVALID' as const,
                quotationRef: quotation.quotationRef,
                reason: 'PAYLOAD_TAMPERED' as const,
              };
            }
            const evidence = yield* proof
              .quotationEvidence(quotation, DateTime.formatIso(yield* DateTime.now))
              .pipe(Effect.option);
            return Option.isSome(evidence)
              ? { evidence: evidence.value, kind: 'QUOTATION_AUTHENTIC' as const }
              : {
                  kind: 'QUOTATION_AUTHENTICITY_UNVERIFIABLE' as const,
                  quotationRef: quotation.quotationRef,
                  reason: 'DEPENDENCY_UNAVAILABLE' as const,
                  retryable: true as const,
                };
          }),
        },
        binding: {
          assess: (request) =>
            Effect.succeed(
              samePurchase(input.binding.purchase, request.requestedBinding) &&
                samePurchase(request.quotation.binding, request.requestedBinding) &&
                request.proposedEvidence === undefined
                ? { kind: 'EXACT_MATCH' as const, quotationRef: request.quotation.quotationRef }
                : {
                    kind: 'MISMATCH' as const,
                    quotationRef: request.quotation.quotationRef,
                    reason: 'AUTHORITY_CONTEXT_CHANGED' as const,
                  },
            ),
        },
        validity: { verify: verifyRetainedQuotationValidity },
      });
      return yield* makePricingQuotationBackedConfirmationIssuanceService({
        bindingAuthority: {
          verifyUnchangedBinding: ({ binding }) =>
            owners.verifyBinding(binding).pipe(Effect.asVoid, Effect.mapError(bindingUnavailable)),
        },
        proofIssuer: { issueProof: (unsigned) => proof.issueProof(unsigned).pipe(Effect.mapError(proofUnavailable)) },
        revalidation,
      }).issue(input);
    }),
  };
  const renewal = makePricingCommitmentConfirmationRenewalService({ currentIssuance: current, quotationIssuance });
  return {
    issueCurrent: current.issue,
    issueQuotation: quotationIssuance.issue,
    readQuotation: quotations.read,
    recoverConfirmation: persistence.recover,
    recoverIssuance: persistence.recoverIssuance,
    renew: renewal.renew,
    store: persistence.store,
    verify: verification.verify,
  } satisfies ManageCommitmentConfirmationActionServices & {
    readonly recoverIssuance: typeof persistence.recoverIssuance;
  };
});

export const pricingCommitmentConfirmationProductionLive = Layer.succeed(PricingCommitmentConfirmationProduction, {
  forScope: commitmentConfirmationProductionForScope,
});
