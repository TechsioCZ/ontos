import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { identity } from 'effect';

// <generated-governed-http-api-imports>
import { ChangeExternalDomainActionApi } from './apis/change-external-domain-action.ts';
import { ChangeSelectionActionApi } from './apis/change-selection-action.ts';
import { ContentChangesApi } from '@app/content-contracts/content-changes';
import { ContentExternalDomainsApi } from '@app/content-contracts/content-external-domains';
import { ContentHistoryApi } from '@app/content-contracts/content-history';
import { ContentManagementDetailApi } from '@app/content-contracts/content-management-detail';
import { ContentManagementListApi } from '@app/content-contracts/content-management-list';
import { ContentMediaCurrentApi } from '@app/content-contracts/content-media-current';
import { ContentRevisionPreviewApi } from '@app/content-contracts/content-revision-preview';
import { ContentSelectionListApi } from '@app/content-contracts/content-selection-list';
import { CreateContentActionApi } from './apis/create-content-action.ts';
import { CreateVariantActionApi } from './apis/create-variant-action.ts';
import { PublishedContentApi } from '@app/content-contracts/published-content';
import { PublishedContentSearchApi } from '@app/content-contracts/published-content-search';
import { PublishedContentSetApi } from '@app/content-contracts/published-content-set';
import { PublishedWordingApi } from '@app/content-contracts/published-wording';
import { PublishRevisionActionApi } from './apis/publish-revision-action.ts';
import { RenameContentActionApi } from './apis/rename-content-action.ts';
import { SaveRevisionActionApi } from './apis/save-revision-action.ts';
import { WithdrawPublicationActionApi } from './apis/withdraw-publication-action.ts';
// </generated-governed-http-api-imports>

export type OperationContext = MicroVerticalOperationContext;

export const contentMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type ContentMarker = typeof contentMarkerSchema.Type;

export const contentReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: contentMarkerSchema,
});
export type ContentReadiness = typeof contentReadinessSchema.Type;

export const contentFoundationApi = HttpApi.make('ContentApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/content/readiness', { success: contentReadinessSchema }),
  ),
);
export const contentApi = HttpApi.make('ContentApi')
  .addHttpApi(contentFoundationApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(ChangeExternalDomainActionApi)
  .addHttpApi(ChangeSelectionActionApi)
  .addHttpApi(ContentChangesApi)
  .addHttpApi(ContentExternalDomainsApi)
  .addHttpApi(ContentHistoryApi)
  .addHttpApi(ContentManagementDetailApi)
  .addHttpApi(ContentManagementListApi)
  .addHttpApi(ContentMediaCurrentApi)
  .addHttpApi(ContentRevisionPreviewApi)
  .addHttpApi(ContentSelectionListApi)
  .addHttpApi(CreateContentActionApi)
  .addHttpApi(CreateVariantActionApi)
  .addHttpApi(PublishedContentApi)
  .addHttpApi(PublishedContentSearchApi)
  .addHttpApi(PublishedContentSetApi)
  .addHttpApi(PublishedWordingApi)
  .addHttpApi(PublishRevisionActionApi)
  .addHttpApi(RenameContentActionApi)
  .addHttpApi(SaveRevisionActionApi)
  .addHttpApi(WithdrawPublicationActionApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const contentOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'ContentApi:content:readiness',
    routePath: '/content/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const contentApiContract = {
  apiPrefix: '/content-api',
  basePath: '/content-api/content',
  ownerId: 'content',
  readinessPath: '/content-api/content/readiness',
} as const;
