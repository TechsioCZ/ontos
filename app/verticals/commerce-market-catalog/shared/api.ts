import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { identity } from 'effect';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';

// <generated-governed-http-api-imports>
import { ActivateMarketActionApi } from './apis/activate-market-action.ts';
import { AssociateStorefrontActionApi } from './apis/associate-storefront-action.ts';
import { AssortmentFixtureMarketAssociationApi } from './apis/assortment-fixture-market-association.ts';
import { B2bProjectionMarketTupleApi } from './apis/b2b-projection-market-tuple.ts';
import { CreateMarketActionApi } from './apis/create-market-action.ts';
import { CurrentMarketCatalogApi } from './apis/current-market-catalog.ts';
import { EligibleMarketTuplesApi } from './apis/eligible-market-tuples.ts';
import { GuestProjectionMarketTupleApi } from './apis/guest-projection-market-tuple.ts';
import { ListMarketsApi } from './apis/list-markets.ts';
import { MarketAdministrationApi } from './apis/market-administration.ts';
import { MarketHistoryApi } from './apis/market-history.ts';
import { MarketRetirementEffectRecoveryApi } from './apis/market-retirement-effect-recovery.ts';
import { PricingCurrentMarketEvidenceApi } from './apis/pricing-current-market-evidence.ts';
import { RemoveStorefrontAssociationActionApi } from './apis/remove-storefront-association-action.ts';
import { ResolveCommerceMarketApi } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { RetireMarketActionApi } from './apis/retire-market-action.ts';
import { ReviseMarketDefinitionActionApi } from './apis/revise-market-definition-action.ts';
import { ReviseStorefrontAssociationActionApi } from './apis/revise-storefront-association-action.ts';
import { StaffMarketEligibilityApi } from '@app/commerce-market-catalog-contracts/staff-market-eligibility';
import { SuspendMarketActionApi } from './apis/suspend-market-action.ts';
import { VerifyMarketEligibilityV1Api } from './apis/verify-market-eligibility-v1.ts';
// </generated-governed-http-api-imports>

export const commerceMarketCatalogMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type CommerceMarketCatalogMarker = typeof commerceMarketCatalogMarkerSchema.Type;

export const commerceMarketCatalogReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: commerceMarketCatalogMarkerSchema,
});
export type CommerceMarketCatalogReadiness = typeof commerceMarketCatalogReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const commerceMarketCatalogFoundationApi = HttpApi.make('CommerceMarketCatalogApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/commerce-market-catalog/readiness', {
      success: commerceMarketCatalogReadinessSchema,
    }),
  ),
);

export const commerceMarketCatalogApi = HttpApi.make('CommerceMarketCatalogApi')
  .addHttpApi(commerceMarketCatalogFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(ActivateMarketActionApi)
  .addHttpApi(AssociateStorefrontActionApi)
  .addHttpApi(AssortmentFixtureMarketAssociationApi)
  .addHttpApi(B2bProjectionMarketTupleApi)
  .addHttpApi(CreateMarketActionApi)
  .addHttpApi(CurrentMarketCatalogApi)
  .addHttpApi(EligibleMarketTuplesApi)
  .addHttpApi(GuestProjectionMarketTupleApi)
  .addHttpApi(ListMarketsApi)
  .addHttpApi(MarketAdministrationApi)
  .addHttpApi(MarketHistoryApi)
  .addHttpApi(MarketRetirementEffectRecoveryApi)
  .addHttpApi(PricingCurrentMarketEvidenceApi)
  .addHttpApi(RemoveStorefrontAssociationActionApi)
  .addHttpApi(ResolveCommerceMarketApi)
  .addHttpApi(RetireMarketActionApi)
  .addHttpApi(ReviseMarketDefinitionActionApi)
  .addHttpApi(ReviseStorefrontAssociationActionApi)
  .addHttpApi(StaffMarketEligibilityApi)
  .addHttpApi(SuspendMarketActionApi)
  .addHttpApi(VerifyMarketEligibilityV1Api)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const commerceMarketCatalogOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'CommerceMarketCatalogApi:commerceMarketCatalog:readiness',
    routePath: '/commerce-market-catalog/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const commerceMarketCatalogApiContract = {
  apiPrefix: '/commerce-market-catalog-api',
  basePath: '/commerce-market-catalog-api/commerce-market-catalog',
  ownerId: 'commerce-market-catalog',
  readinessPath: '/commerce-market-catalog-api/commerce-market-catalog/readiness',
} as const;
