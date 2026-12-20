import { Context, Effect, Layer } from 'effect';
import { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { commerceSearchFoundationApi } from './api.ts';

/** Infrastructure-only client. Use the generated purpose-specific operation clients for Search. */
export class CommerceSearchInfrastructureClient extends Context.Service<
  CommerceSearchInfrastructureClient,
  HttpApiClient.ForApi<typeof commerceSearchFoundationApi>
>()('@app/commerce-search/shared/commerce-search-client/CommerceSearchInfrastructureClient') {}

/**
 * Construct once per Layer lifetime from the caller's injected transport. The transport owns its
 * trusted BFF origin and API-prefix mapping; request data cannot select a destination.
 */
export const CommerceSearchInfrastructureClientLive = Layer.effect(
  CommerceSearchInfrastructureClient,
  Effect.gen(function* makeInfrastructureClient() {
    const httpClient = yield* HttpClient.HttpClient;
    return yield* HttpApiClient.makeWith(commerceSearchFoundationApi, { httpClient });
  }),
);

// <generated-action-http-client-exports>
export {
  executeSaveStorefrontSearchConfigurationDraft,
  executeSaveStorefrontSearchConfigurationDraftWithAuthorization,
} from '../src/api/save-storefront-search-configuration-draft-action-client.ts';
export type { SaveStorefrontSearchConfigurationDraftActionClientOptions } from '../src/api/save-storefront-search-configuration-draft-action-client.ts';
export {
  executeSaveTenantSearchConfigurationDraft,
  executeSaveTenantSearchConfigurationDraftWithAuthorization,
} from '../src/api/save-tenant-search-configuration-draft-action-client.ts';
export type { SaveTenantSearchConfigurationDraftActionClientOptions } from '../src/api/save-tenant-search-configuration-draft-action-client.ts';
export {
  executeSaveStorefrontSearchLexiconDraft,
  executeSaveStorefrontSearchLexiconDraftWithAuthorization,
} from '../src/api/save-storefront-search-lexicon-draft-action-client.ts';
export type { SaveStorefrontSearchLexiconDraftActionClientOptions } from '../src/api/save-storefront-search-lexicon-draft-action-client.ts';
export {
  executeSaveTenantSearchLexiconDraft,
  executeSaveTenantSearchLexiconDraftWithAuthorization,
} from '../src/api/save-tenant-search-lexicon-draft-action-client.ts';
export type { SaveTenantSearchLexiconDraftActionClientOptions } from '../src/api/save-tenant-search-lexicon-draft-action-client.ts';
export {
  executeSaveStorefrontSearchMerchandisingDraft,
  executeSaveStorefrontSearchMerchandisingDraftWithAuthorization,
} from '../src/api/save-storefront-search-merchandising-draft-action-client.ts';
export type { SaveStorefrontSearchMerchandisingDraftActionClientOptions } from '../src/api/save-storefront-search-merchandising-draft-action-client.ts';
export {
  executeSaveTenantSearchMerchandisingDraft,
  executeSaveTenantSearchMerchandisingDraftWithAuthorization,
} from '../src/api/save-tenant-search-merchandising-draft-action-client.ts';
export type { SaveTenantSearchMerchandisingDraftActionClientOptions } from '../src/api/save-tenant-search-merchandising-draft-action-client.ts';
export {
  executeValidateStorefrontSearchConfiguration,
  executeValidateStorefrontSearchConfigurationWithAuthorization,
} from '../src/api/validate-storefront-search-configuration-action-client.ts';
export type { ValidateStorefrontSearchConfigurationActionClientOptions } from '../src/api/validate-storefront-search-configuration-action-client.ts';
export {
  executeValidateTenantSearchConfiguration,
  executeValidateTenantSearchConfigurationWithAuthorization,
} from '../src/api/validate-tenant-search-configuration-action-client.ts';
export type { ValidateTenantSearchConfigurationActionClientOptions } from '../src/api/validate-tenant-search-configuration-action-client.ts';
export {
  executeActivateTenantSearchConfiguration,
  executeActivateTenantSearchConfigurationWithAuthorization,
} from '../src/api/activate-tenant-search-configuration-action-client.ts';
export type { ActivateTenantSearchConfigurationActionClientOptions } from '../src/api/activate-tenant-search-configuration-action-client.ts';
export {
  executeActivateStorefrontSearchConfiguration,
  executeActivateStorefrontSearchConfigurationWithAuthorization,
} from '../src/api/activate-storefront-search-configuration-action-client.ts';
export type { ActivateStorefrontSearchConfigurationActionClientOptions } from '../src/api/activate-storefront-search-configuration-action-client.ts';
export {
  executeRequestSearchProjectionWork,
  executeRequestSearchProjectionWorkWithAuthorization,
} from '../src/api/request-search-projection-work-action-client.ts';
export type { RequestSearchProjectionWorkActionClientOptions } from '../src/api/request-search-projection-work-action-client.ts';
export {
  executePublishStorefrontSearch,
  executePublishStorefrontSearchWithAuthorization,
} from '../src/api/publish-storefront-search-action-client.ts';
export type { PublishStorefrontSearchActionClientOptions } from '../src/api/publish-storefront-search-action-client.ts';
// </generated-action-http-client-exports>
