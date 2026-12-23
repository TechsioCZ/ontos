import { HttpApi, HttpApiEndpoint, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
import { createMicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
// <generated-governed-http-api-imports>
import { ActivateStorefrontSearchConfigurationActionApi } from './apis/activate-storefront-search-configuration-action.ts';
import { ActivateTenantSearchConfigurationActionApi } from './apis/activate-tenant-search-configuration-action.ts';
import { GuestPreviewApi } from '@app/commerce-search-contracts/guest-preview';
import { PublishStorefrontSearchActionApi } from './apis/publish-storefront-search-action.ts';
import { RequestSearchProjectionWorkActionApi } from './apis/request-search-projection-work-action.ts';
import { SaveStorefrontSearchConfigurationDraftActionApi } from './apis/save-storefront-search-configuration-draft-action.ts';
import { SaveStorefrontSearchLexiconDraftActionApi } from './apis/save-storefront-search-lexicon-draft-action.ts';
import { SaveStorefrontSearchMerchandisingDraftActionApi } from './apis/save-storefront-search-merchandising-draft-action.ts';
import { SaveTenantSearchConfigurationDraftActionApi } from './apis/save-tenant-search-configuration-draft-action.ts';
import { SaveTenantSearchLexiconDraftActionApi } from './apis/save-tenant-search-lexicon-draft-action.ts';
import { SaveTenantSearchMerchandisingDraftActionApi } from './apis/save-tenant-search-merchandising-draft-action.ts';
import { SearchConfigurationActivationStatusApi } from './apis/search-configuration-activation-status.ts';
import { SearchConfigurationCapabilitiesApi } from './apis/search-configuration-capabilities.ts';
import { SearchConfigurationCurrentApi } from './apis/search-configuration-current.ts';
import { SearchConfigurationReadinessApi } from './apis/search-configuration-readiness.ts';
import { SearchConfigurationRevisionsApi } from './apis/search-configuration-revisions.ts';
import { SearchProjectionStatusApi } from './apis/search-projection-status.ts';
import { StaffPreviewAuthorizeApi } from './apis/staff-preview-authorize.ts';
import { StorefrontProductSearchApi } from '@app/commerce-search-contracts/storefront-product-search';
import { StorefrontSearchApi } from '@app/commerce-search-contracts/storefront-search';
import { StorefrontSearchSuggestionsApi } from '@app/commerce-search-contracts/storefront-search-suggestions';
import { ValidateStorefrontSearchConfigurationActionApi } from './apis/validate-storefront-search-configuration-action.ts';
import { ValidateTenantSearchConfigurationActionApi } from './apis/validate-tenant-search-configuration-action.ts';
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
  .addHttpApi(ActivateStorefrontSearchConfigurationActionApi)
  .addHttpApi(ActivateTenantSearchConfigurationActionApi)
  .addHttpApi(GuestPreviewApi)
  .addHttpApi(PublishStorefrontSearchActionApi)
  .addHttpApi(RequestSearchProjectionWorkActionApi)
  .addHttpApi(SaveStorefrontSearchConfigurationDraftActionApi)
  .addHttpApi(SaveStorefrontSearchLexiconDraftActionApi)
  .addHttpApi(SaveStorefrontSearchMerchandisingDraftActionApi)
  .addHttpApi(SaveTenantSearchConfigurationDraftActionApi)
  .addHttpApi(SaveTenantSearchLexiconDraftActionApi)
  .addHttpApi(SaveTenantSearchMerchandisingDraftActionApi)
  .addHttpApi(SearchConfigurationActivationStatusApi)
  .addHttpApi(SearchConfigurationCapabilitiesApi)
  .addHttpApi(SearchConfigurationCurrentApi)
  .addHttpApi(SearchConfigurationReadinessApi)
  .addHttpApi(SearchConfigurationRevisionsApi)
  .addHttpApi(SearchProjectionStatusApi)
  .addHttpApi(StaffPreviewAuthorizeApi)
  .addHttpApi(StorefrontProductSearchApi)
  .addHttpApi(StorefrontSearchApi)
  .addHttpApi(StorefrontSearchSuggestionsApi)
  .addHttpApi(ValidateStorefrontSearchConfigurationActionApi)
  .addHttpApi(ValidateTenantSearchConfigurationActionApi)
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
