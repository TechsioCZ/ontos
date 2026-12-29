import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { identity } from 'effect';

// <generated-governed-http-api-imports>
import { ActivateFeedActionApi } from './apis/activate-feed-action.ts';
import { AdmitOwnerRefreshActionApi } from './apis/admit-owner-refresh-action.ts';
import { AdmitScheduledRefreshActionApi } from './apis/admit-scheduled-refresh-action.ts';
import { AttestRegistrationReleaseActionApi } from './apis/attest-registration-release-action.ts';
import { ChangeExclusionActionApi } from './apis/change-exclusion-action.ts';
import { CreateTargetActionApi } from './apis/create-target-action.ts';
import { CurrentSitemapTargetsApi } from '@app/channel-publication-contracts/current-sitemap-targets';
import { DeactivateFeedActionApi } from './apis/deactivate-feed-action.ts';
import { IssueRevisionActionApi } from './apis/issue-revision-action.ts';
import { ItemExplanationApi } from './apis/item-explanation.ts';
import { ListTargetsApi } from './apis/list-targets.ts';
import { OperationOutcomeApi } from './apis/operation-outcome.ts';
import { ProblemGroupsApi } from './apis/problem-groups.ts';
import { RecordInvalidationActionApi } from './apis/record-invalidation-action.ts';
import { RecoverTargetActionApi } from './apis/recover-target-action.ts';
import { RequestManualRefreshActionApi } from './apis/request-manual-refresh-action.ts';
import { SetCategoryMappingActionApi } from './apis/set-category-mapping-action.ts';
import { SetOfferOverrideActionApi } from './apis/set-offer-override-action.ts';
import { SetRefreshIntervalActionApi } from './apis/set-refresh-interval-action.ts';
import { StatusSummaryApi } from './apis/status-summary.ts';
import { TargetDetailApi } from './apis/target-detail.ts';
import { UpdateConfigurationActionApi } from './apis/update-configuration-action.ts';
import { WithdrawTargetActionApi } from './apis/withdraw-target-action.ts';
// </generated-governed-http-api-imports>
import { PublicDocumentsApi } from './public-documents-api.ts';

export type OperationContext = MicroVerticalOperationContext;

export const channelPublicationMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type ChannelPublicationMarker = typeof channelPublicationMarkerSchema.Type;

export const channelPublicationReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: channelPublicationMarkerSchema,
});
export type ChannelPublicationReadiness = typeof channelPublicationReadinessSchema.Type;

export const channelPublicationFoundationApi = HttpApi.make('ChannelPublicationApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/channel-publication/readiness', { success: channelPublicationReadinessSchema }),
  ),
);
export const channelPublicationApi = HttpApi.make('ChannelPublicationApi')
  .addHttpApi(channelPublicationFoundationApi)
  // The anonymous public documents (#1736), hand-written and declared to `api:check:ontos`.
  .addHttpApi(PublicDocumentsApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(ActivateFeedActionApi)
  .addHttpApi(AdmitOwnerRefreshActionApi)
  .addHttpApi(AdmitScheduledRefreshActionApi)
  .addHttpApi(AttestRegistrationReleaseActionApi)
  .addHttpApi(ChangeExclusionActionApi)
  .addHttpApi(CreateTargetActionApi)
  .addHttpApi(CurrentSitemapTargetsApi)
  .addHttpApi(DeactivateFeedActionApi)
  .addHttpApi(IssueRevisionActionApi)
  .addHttpApi(ItemExplanationApi)
  .addHttpApi(ListTargetsApi)
  .addHttpApi(OperationOutcomeApi)
  .addHttpApi(ProblemGroupsApi)
  .addHttpApi(RecordInvalidationActionApi)
  .addHttpApi(RecoverTargetActionApi)
  .addHttpApi(RequestManualRefreshActionApi)
  .addHttpApi(SetCategoryMappingActionApi)
  .addHttpApi(SetOfferOverrideActionApi)
  .addHttpApi(SetRefreshIntervalActionApi)
  .addHttpApi(StatusSummaryApi)
  .addHttpApi(TargetDetailApi)
  .addHttpApi(UpdateConfigurationActionApi)
  .addHttpApi(WithdrawTargetActionApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const channelPublicationOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'ChannelPublicationApi:channelPublication:readiness',
    routePath: '/channel-publication/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const channelPublicationApiContract = {
  apiPrefix: '/channel-publication-api',
  basePath: '/channel-publication-api/channel-publication',
  ownerId: 'channel-publication',
  readinessPath: '/channel-publication-api/channel-publication/readiness',
} as const;
