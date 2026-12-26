import { readVerifiedGatewayActor } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import type { PurchasePurposePricingVerificationRequest } from '@app/pricing-contracts/purchase-purpose-pricing-verification';
import { Effect, Result } from 'effect';
import { taxPurchaseCandidateAdmissionsFor } from '../persistence/purchase-candidate-admission-persistence.ts';
import { catalogTaxCategoryFromCall } from '../integrations/catalog-tax-category-owner.ts';
import type { CatalogTaxCategoryCall } from '../integrations/catalog-tax-category-owner.ts';
import {
  CatalogTaxCategoryUnavailableSchema,
  SellerPlaceUnavailableSchema,
} from '../integrations/purchase-owner-facts.ts';
import type { CatalogTaxCategoryAnswer } from '../integrations/purchase-owner-facts.ts';
import { sellerPlaceFromCall } from '../integrations/seller-place-owner.ts';
import type { SellerPlaceCall } from '../integrations/seller-place-owner.ts';

import { PricingTermsVerifierUnavailable, pricingTermsFromCall } from '../integrations/pricing-terms-verifier.ts';
import type { PricingTermsCall } from '../integrations/pricing-terms-verifier.ts';
import { catalogQuestionsOf, requestIsInTrustedScope } from '../services/purchase-purpose-tax.service.ts';
import type {
  PurchasePurposeTaxOwnerFacts,
  PurchasePurposeTaxPorts,
  PurchasePurposeTaxTrustedScope,
} from '../services/purchase-purpose-tax.service.ts';
import { buyerVatStatusDeclarationsForScope } from '../services/buyer-vat-status-declaration.service.ts';
import { taxEvaluationForScope } from '../services/tax-evaluation.service.ts';
import { taxGrossBasisEvidenceFor } from '../persistence/purchase-gross-basis-evidence-persistence.ts';

/** TAX's own part of the ports: its evaluation over its own state and the first-hop actor of the request. */
export interface PurchasePurposeTaxReadServices {
  readonly ports: Omit<PurchasePurposeTaxPorts, 'owners' | 'verifyPricing'>;
}

/** The GROSS basis Read: TAX's own ports and its record of what it stated. */
export interface PurchasePurposeGrossBasisReadServices extends PurchasePurposeTaxReadServices {
  readonly evidence: ReturnType<typeof taxGrossBasisEvidenceFor>;
}

/** The receiving operation's own verified context: the first-hop actor every answer is bound to. */
export const purchasePurposeTaxTrustedScopeOf = (scope: OperationalScope): PurchasePurposeTaxTrustedScope => ({
  legalEntityId: scope.legalEntityId ?? '',
  principalId: scope.principalId,
  storefrontId: scope.trustedStorefrontId,
  // The first hop is the Commerce Storefront API acting as the managed storefront client (E29 D2).
  storefrontWorkload:
    readVerifiedGatewayActor(scope)?.appId === 'commerce-storefront-api' &&
    scope.authMethod === 'api_key' &&
    scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID,
  tenantId: scope.tenantId,
});

const taxPortsFor = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
): PurchasePurposeTaxReadServices['ports'] => ({
  buyerVatStatus: buyerVatStatusDeclarationsForScope(transaction, scope).statusAt,
  evaluate: taxEvaluationForScope(transaction, scope).evaluate,
  isAdmitted: taxPurchaseCandidateAdmissionsFor(transaction, scope).isAdmitted,
  trusted: purchasePurposeTaxTrustedScopeOf(scope),
});

export const purchasePurposeTaxServiceFactory: ReadServiceFactory<PurchasePurposeTaxReadServices> = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) => Effect.succeed({ ports: taxPortsFor(transaction, scope) });

/**
 * The one question to Pricing, asked before any transaction opens (a declared call never runs inside one). A request
 * outside the trusted scope is never put to Pricing: the service refuses it first.
 */
export const askPricing = Effect.fn('PurchasePurposeTaxRead.askPricing')(function* askPricingTerms(
  request: PurchasePurposePricingVerificationRequest,
  trusted: PurchasePurposeTaxTrustedScope,
  actor: 'FIRST_HOP' | 'VERIFIER',
  call: PricingTermsCall,
): Effect.fn.Return<PurchasePurposeTaxPorts['verifyPricing']> {
  if (!requestIsInTrustedScope(request, trusted, actor) || (actor === 'FIRST_HOP' && !trusted.storefrontWorkload)) {
    return () => Effect.fail(new PricingTermsVerifierUnavailable({ reason: 'OWNER_UNAVAILABLE' }));
  }
  const answered = yield* Effect.result(pricingTermsFromCall(call)(request));
  return () =>
    Result.match(answered, {
      onFailure: (failure) => Effect.fail(failure),
      onSuccess: (response) => Effect.succeed(response),
    });
});

/** Core's Legal Entity as the one the seller of the request is: the operation's own trusted company, never the payload's. */
const sellerRefOf = (trusted: PurchasePurposeTaxTrustedScope) =>
  ({
    moduleId: 'core.identity',
    resourceId: trusted.legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId: trusted.tenantId,
  }) as const;

/** The owner calls TAX makes itself before the transaction opens, as the declared calls of the calling Read. */
export interface PurchasePurposeTaxOwnerCalls {
  readonly catalogCategory: CatalogTaxCategoryCall;
  readonly sellerPlace: SellerPlaceCall;
}

/**
 * TAX's own questions to the owners of the foreign facts (#892, E29): Catalog for the tax category of each selection of the
 * purchase and Core for the registration country of the seller. They are asked only for a request inside the trusted scope
 * (and, as the first hop, from the storefront workload): anything else is never put to an owner and every answer is
 * `UNAVAILABLE`, so no fact is ever taken for it.
 */
export const askOwners = Effect.fn('PurchasePurposeTaxRead.askOwners')(function* askOwnerFacts(
  request: {
    readonly pricing: Parameters<typeof requestIsInTrustedScope>[0];
    readonly tax: { readonly purchase: Parameters<typeof catalogQuestionsOf>[0] };
  },
  trusted: PurchasePurposeTaxTrustedScope,
  actor: 'FIRST_HOP' | 'VERIFIER',
  calls: PurchasePurposeTaxOwnerCalls,
): Effect.fn.Return<PurchasePurposeTaxOwnerFacts> {
  const questions = catalogQuestionsOf(request.tax.purchase);
  if (
    !requestIsInTrustedScope(request.pricing, trusted, actor) ||
    (actor === 'FIRST_HOP' && !trusted.storefrontWorkload)
  ) {
    return {
      catalog: new Map(questions.map(([key]) => [key, CatalogTaxCategoryUnavailableSchema.make({})])),
      sellerPlace: SellerPlaceUnavailableSchema.make({}),
    };
  }
  const answered = yield* Effect.forEach(
    questions,
    ([key, question]) =>
      catalogTaxCategoryFromCall(calls.catalogCategory)(question).pipe(
        Effect.map((answer): readonly [string, CatalogTaxCategoryAnswer] => [key, answer]),
      ),
    { concurrency: 1 },
  );
  const sellerPlace = yield* sellerPlaceFromCall(calls.sellerPlace)({
    legalEntityRef: sellerRefOf(trusted),
  });
  return { catalog: new Map(answered), sellerPlace };
});

export const purchasePurposeGrossBasisServiceFactory: ReadServiceFactory<PurchasePurposeGrossBasisReadServices> = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) => Effect.succeed({ evidence: taxGrossBasisEvidenceFor(transaction, scope), ports: taxPortsFor(transaction, scope) });
