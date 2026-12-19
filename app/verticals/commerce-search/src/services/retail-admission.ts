import {
  SignedInDiscoveryDisclosureRequestSchema,
  SignedInDiscoveryDisclosureResponseSchema,
} from '@app/assortment-contracts/discovery-disclosure';
import type { discoveryDisclosureOperation } from '@app/assortment-contracts/discovery-disclosure';
import {
  CatalogRetailSearchPricingRequestSchema,
  CatalogRetailSearchPricingResponseSchema,
  catalogRetailBasisCurrent,
  catalogRetailSearchPricingCurrent,
  catalogRetailSearchPricingMatchesRequest,
} from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import type {
  CatalogRetailSearchPricingRequest,
  CatalogRetailSearchPricingResponse,
  catalogRetailSearchPricingOperation,
} from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { SignedInStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type {
  SignedInStorefrontDiscoveryContext,
  signedInStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { StorefrontRetailSelection } from '@app/commerce-search-contracts/domain/company-selection';
import { STOREFRONT_SEARCH_PARSE_OPTIONS } from '@app/commerce-search-contracts/domain/storefront-search';
import { ReadPermissionDenied } from '@app/core-runtime';
import { readVerifiedStorefrontSearchRead } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CallForbiddenSchema, callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome, DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect, Option, Schema } from 'effect';
import { SignedInSelectionDenied } from '../../shared/domain/signed-in-selection-denied.ts';
import { QueryUnavailable } from '../query/outcome.ts';
import { storefrontEdgeRelay } from './guest-admission.ts';

/** Every storefront read admits and discloses for a Retail shopper; only the listing also prices. */
type RetailRunContext = Pick<
  ReadRunContext<
    unknown,
    {
      disclosure: DeclaredCall<typeof discoveryDisclosureOperation>;
      signedIn: DeclaredCall<typeof signedInStorefrontDiscoveryContextOperation>;
    },
    NoAccessQuestions
  >,
  'call' | 'scope'
>;
type RetailPricingCall = Pick<
  ReadRunContext<
    unknown,
    { catalogPricing: DeclaredCall<typeof catalogRetailSearchPricingOperation> },
    NoAccessQuestions
  >,
  'call'
>['call'];
type RetailFailure = InstanceType<typeof QueryUnavailable> | ReadPermissionDenied;
/** Admission adds the shopper's own refusal to the storefront's: Customer Context denied the selected profile. */
type AdmissionFailure = RetailFailure | SignedInSelectionDenied;

export interface RetailDisclosure {
  readonly approvedResourceIds: readonly string[];
  readonly policyGeneration: string;
  readonly validUntil: DateTime.Utc;
}

export interface RetailAdmission {
  readonly context: SignedInStorefrontDiscoveryContext;
  readonly disclose: (productRefs: readonly ProductRef[]) => Effect.Effect<RetailDisclosure, RetailFailure>;
  /** Catalog's priced roster, or `too_many` when the Products have more selections than one priced batch holds. */
  readonly pricing?: (
    request: CatalogRetailSearchPricingRequest,
  ) => Effect.Effect<Exclude<CatalogRetailSearchPricingResponse, { kind: 'unavailable' }>, RetailFailure>;
}

const unavailable = () => new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
const denied = () =>
  new ReadPermissionDenied({
    code: 'read_permission_denied',
    reason: 'Storefront discovery is outside the trusted scope',
  });

const ownerAnswer = <A>(outcome: CallOutcome<A>): Effect.Effect<A, RetailFailure> =>
  Option.match(callAnswer(outcome), {
    onNone: () => Effect.fail(Schema.is(CallForbiddenSchema)(outcome) ? denied() : unavailable()),
    onSome: Effect.succeed,
  });

const readAdmission = Schema.decodeUnknownEffect(
  Schema.toType(SignedInStorefrontDiscoveryContextSchema),
  STOREFRONT_SEARCH_PARSE_OPTIONS,
);
const readDisclosure = Schema.decodeUnknownEffect(
  Schema.toType(SignedInDiscoveryDisclosureResponseSchema),
  STOREFRONT_SEARCH_PARSE_OPTIONS,
);
const readProducts = Schema.decodeUnknownEffect(
  Schema.toType(SignedInDiscoveryDisclosureRequestSchema.fields.productRefs.check(Schema.isMinLength(1))),
  STOREFRONT_SEARCH_PARSE_OPTIONS,
);
const sameAdmission = Schema.toEquivalence(SignedInStorefrontDiscoveryContextSchema);

/** Re-admission can renew the timestamps, never the subject, scope, or evidence that selected the listing. */
const disclosureFor = (
  admitted: SignedInStorefrontDiscoveryContext,
  discoveryProof: string,
  call: RetailRunContext['call'],
): RetailAdmission['disclose'] =>
  Effect.fnUntraced(function* disclose(refs) {
    const productRefs = yield* readProducts(refs).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(unavailable())),
    );
    if (
      productRefs.some(
        ({ resourceId, tenantId }) => tenantId !== admitted.tenantId || resourceId !== resourceId.toLowerCase(),
      ) ||
      DateTime.Order(yield* DateTime.now, admitted.nextApplicabilityBoundary) >= 0
    ) {
      return yield* unavailable();
    }
    const requestedIds = productRefs.map(({ resourceId }) => resourceId);
    const { channel, evidenceRef, languageTag, marketId } = admitted;
    const response = yield* call('disclosure', {
      channel,
      discoveryProof,
      evidenceRef,
      languageTag,
      marketId,
      productRefs,
    }).pipe(Effect.flatMap(ownerAnswer));

    // Missing evidence is not a denial. Require a disjoint decision for every observed Product,
    // including those without a published document, before opening the dictionary.
    const { admission, context, excludedProductRefs, inclusions, policyBoundary, policyGeneration } =
      yield* readDisclosure(response).pipe(Effect.catchTag('SchemaError', () => Effect.fail(unavailable())));
    const { evaluatedAt, nextApplicabilityBoundary } = admission;
    const remaining = new Set(requestedIds);
    if (
      !sameAdmission(admission, { ...admitted, evaluatedAt, nextApplicabilityBoundary }) ||
      DateTime.Order(context.trustedContext.operationTime, admitted.evaluatedAt) < 0 ||
      !inclusions.every(({ productRef }) => remaining.delete(productRef.resourceId))
    ) {
      return yield* unavailable();
    }
    // Keep Catalog order regardless of the order in which the owner evaluated the Products.
    const approvedResourceIds = requestedIds.filter((id) => !remaining.has(id));
    if (
      !excludedProductRefs.every(
        ({ resourceId, tenantId }) => tenantId === admitted.tenantId && remaining.delete(resourceId),
      ) ||
      remaining.size !== 0
    ) {
      return yield* unavailable();
    }
    const expires = DateTime.min(admitted.nextApplicabilityBoundary, nextApplicabilityBoundary);
    const validUntil = policyBoundary === undefined ? expires : DateTime.min(expires, policyBoundary);
    const now = yield* DateTime.now;
    if (DateTime.Order(now, evaluatedAt) < 0 || DateTime.Order(now, validUntil) >= 0) {
      return yield* unavailable();
    }
    return { approvedResourceIds, policyGeneration, validUntil };
  });

const readPricingRequest = Schema.decodeUnknownEffect(
  Schema.toType(CatalogRetailSearchPricingRequestSchema),
  STOREFRONT_SEARCH_PARSE_OPTIONS,
);
const readPricingResponse = Schema.decodeUnknownEffect(
  Schema.toType(CatalogRetailSearchPricingResponseSchema),
  STOREFRONT_SEARCH_PARSE_OPTIONS,
);

const admissionCurrent = (context: SignedInStorefrontDiscoveryContext, now: DateTime.Utc) =>
  DateTime.Order(now, context.evaluatedAt) >= 0 && DateTime.Order(now, context.nextApplicabilityBoundary) < 0;

const pricingFor = (
  context: SignedInStorefrontDiscoveryContext,
  call: RetailPricingCall,
): NonNullable<RetailAdmission['pricing']> =>
  Effect.fnUntraced(function* pricing(input) {
    const request = yield* readPricingRequest(input).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(unavailable())),
    );
    const { expectedBasis } = request;
    const start = yield* DateTime.now;
    if (
      request.amount !== '1' ||
      expectedBasis.tenantId !== context.tenantId ||
      expectedBasis.locale !== context.languageTag ||
      !admissionCurrent(context, start) ||
      !catalogRetailBasisCurrent(start, expectedBasis.nextBoundary)
    ) {
      return yield* unavailable();
    }
    const answer = yield* call('catalogPricing', request).pipe(Effect.flatMap(ownerAnswer));
    const verified = yield* readPricingResponse(answer).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(unavailable())),
    );
    if (verified.kind === 'too_many') {
      return verified;
    }
    if (verified.kind !== 'verified' || !catalogRetailSearchPricingMatchesRequest(request, verified)) {
      return yield* unavailable();
    }
    const now = yield* DateTime.now;
    if (
      DateTime.Order(now, start) < 0 ||
      !admissionCurrent(context, now) ||
      !catalogRetailSearchPricingCurrent(verified, now)
    ) {
      return yield* unavailable();
    }
    return verified;
  });

/**
 * The relay is a storefront client, not the customer. Only CCC can bind the proof to a current public Retail subject.
 * The admission is fresh on every request of every storefront read, so a revoked profile is refused on the next one.
 * Only CCC's denial of the profile is the shopper's refusal; a relay Search does not admit and a call CCC refuses the
 * storefront workload stay the storefront's.
 */
export const admitStorefrontRetail = Effect.fn('CommerceSearch.admitStorefrontRetail')(function* admit(
  languageTag: string,
  { discoveryProof, marketId }: StorefrontRetailSelection,
  { call, scope }: RetailRunContext,
): Effect.fn.Return<RetailAdmission, AdmissionFailure> {
  const relay = storefrontEdgeRelay(scope);
  // A reusable search assertion is Guest-only, even on first use with a matching correlation.
  if (
    relay === undefined ||
    scope.authBindingId === undefined ||
    scope.impersonatedByPrincipalId !== undefined ||
    readVerifiedStorefrontSearchRead(scope) !== undefined
  ) {
    return yield* denied();
  }
  const [language] = Intl.getCanonicalLocales(languageTag);
  if (language === undefined) {
    return yield* unavailable();
  }
  const answer = yield* call('signedIn', {
    channel: 'B2C',
    discoveryProof,
    languageTag: language,
    marketId,
    storefrontAppId: relay.storefrontAppId,
    tenantId: scope.tenantId,
  }).pipe(Effect.flatMap(ownerAnswer));
  if (answer.outcome !== 'ADMITTED') {
    return yield* answer.outcome === 'DENIED' ? new SignedInSelectionDenied() : unavailable();
  }
  const context = yield* readAdmission(answer.context).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(unavailable())),
  );
  const now = yield* DateTime.now;
  if (
    context.tenantId !== scope.tenantId ||
    context.sellingLegalEntityId !== relay.legalEntityId ||
    context.storefrontAppId !== relay.storefrontAppId ||
    (scope.trustedStorefrontResourceId !== undefined &&
      context.storefrontApplicationId !== scope.trustedStorefrontResourceId) ||
    context.marketId !== marketId ||
    context.languageTag !== language ||
    !admissionCurrent(context, now)
  ) {
    return yield* unavailable();
  }
  return { context, disclose: disclosureFor(context, discoveryProof, call) };
});

/** A listing that asked for one-unit prices: the admitted shopper's own prices, from Catalog. */
export const withRetailPricing = (admission: RetailAdmission, call: RetailPricingCall): RetailAdmission => ({
  ...admission,
  pricing: pricingFor(admission.context, call),
});
