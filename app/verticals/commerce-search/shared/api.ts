import { HttpApi, HttpApiEndpoint, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
import { createMicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
// <generated-governed-http-api-imports>
import { RebuildProductTitleProjectionActionApi } from './apis/rebuild-product-title-projection-action.ts';
import { SaveSearchConfigurationDraftActionApi } from './apis/save-search-configuration-draft-action.ts';
import { SaveSearchLexiconDraftActionApi } from './apis/save-search-lexicon-draft-action.ts';
import { SaveSearchMerchandisingDraftActionApi } from './apis/save-search-merchandising-draft-action.ts';
import { StorefrontProductSearchApi } from './apis/storefront-product-search.ts';
import { StorefrontSearchApi } from './apis/storefront-search.ts';
// </generated-governed-http-api-imports>

import { identity as governedHttpApiIdentity } from 'effect';

import { CommerceSearchInfrastructureHealthSchema } from './infrastructure-health.ts';

export const commerceSearchFoundationApi = HttpApi.make('CommerceSearchApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/commerce-search/readiness', {
      success: CommerceSearchInfrastructureHealthSchema,
    }),
  ),
);

export const commerceSearchApi = HttpApi.make('CommerceSearchApi')
  .addHttpApi(commerceSearchFoundationApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(RebuildProductTitleProjectionActionApi)
  .addHttpApi(SaveSearchConfigurationDraftActionApi)
  .addHttpApi(SaveSearchLexiconDraftActionApi)
  .addHttpApi(SaveSearchMerchandisingDraftActionApi)
  .addHttpApi(StorefrontProductSearchApi)
  .addHttpApi(StorefrontSearchApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(governedHttpApiIdentity);

export const commerceSearchOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'CommerceSearchApi:foundation:readiness',
    routePath: '/commerce-search/readiness',
  }),
} satisfies Record<string, MicroVerticalOperationContext>;
export const commerceSearchApiContract = {
  apiPrefix: '/commerce-search-api',
  basePath: '/commerce-search-api/commerce-search',
  ownerId: 'commerce-search',
  readinessPath: '/commerce-search-api/commerce-search/readiness',
} as const;
