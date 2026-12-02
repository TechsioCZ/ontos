import { HttpApi, HttpApiEndpoint, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
// <generated-governed-http-api-imports>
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

/** No business endpoint is published before Current D24 admission and owner disclosure are wired. */
export const commerceSearchApi = HttpApi.make('CommerceSearchApi')
  .addHttpApi(commerceSearchFoundationApi)
  // <generated-governed-http-api-additions>
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(governedHttpApiIdentity);

export const governedHttpApi = commerceSearchApi;
export const commerceSearchOperationContexts = {} satisfies Record<string, MicroVerticalOperationContext>;
export const commerceSearchApiContract = {
  apiPrefix: '/commerce-search-api',
  basePath: '/commerce-search-api/commerce-search',
  ownerId: 'commerce-search',
  readinessPath: '/commerce-search-api/commerce-search/readiness',
} as const;
