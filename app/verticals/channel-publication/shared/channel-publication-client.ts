import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { makeEffectBffClientOptions } from '@app/shared-contracts/client-runtime';
import type { EffectBffClientOptions } from '@app/shared-contracts/client-runtime';
import { Context, Layer } from 'effect';
import type { HttpApiClient } from 'effect/http-api';
import { channelPublicationApi, channelPublicationApiContract } from './api.ts';

// <generated-action-http-client-exports>
export { executeActivateFeed, executeActivateFeedWithAuthorization } from '../src/api/activate-feed-action-client.ts';
export type { ActivateFeedActionClientOptions } from '../src/api/activate-feed-action-client.ts';
export {
  executeAdmitScheduledRefresh,
  executeAdmitScheduledRefreshWithAuthorization,
} from '../src/api/admit-scheduled-refresh-action-client.ts';
export type { AdmitScheduledRefreshActionClientOptions } from '../src/api/admit-scheduled-refresh-action-client.ts';
export {
  executeAttestRegistrationRelease,
  executeAttestRegistrationReleaseWithAuthorization,
} from '../src/api/attest-registration-release-action-client.ts';
export type { AttestRegistrationReleaseActionClientOptions } from '../src/api/attest-registration-release-action-client.ts';
export {
  executeChangeExclusion,
  executeChangeExclusionWithAuthorization,
} from '../src/api/change-exclusion-action-client.ts';
export type { ChangeExclusionActionClientOptions } from '../src/api/change-exclusion-action-client.ts';
export { executeCreateTarget, executeCreateTargetWithAuthorization } from '../src/api/create-target-action-client.ts';
export type { CreateTargetActionClientOptions } from '../src/api/create-target-action-client.ts';
export {
  executeDeactivateFeed,
  executeDeactivateFeedWithAuthorization,
} from '../src/api/deactivate-feed-action-client.ts';
export type { DeactivateFeedActionClientOptions } from '../src/api/deactivate-feed-action-client.ts';
export {
  executeIssueRevision,
  executeIssueRevisionWithAuthorization,
} from '../src/api/issue-revision-action-client.ts';
export type { IssueRevisionActionClientOptions } from '../src/api/issue-revision-action-client.ts';
export {
  executeRecordInvalidation,
  executeRecordInvalidationWithAuthorization,
} from '../src/api/record-invalidation-action-client.ts';
export type { RecordInvalidationActionClientOptions } from '../src/api/record-invalidation-action-client.ts';
export {
  executeRecoverTarget,
  executeRecoverTargetWithAuthorization,
} from '../src/api/recover-target-action-client.ts';
export type { RecoverTargetActionClientOptions } from '../src/api/recover-target-action-client.ts';
export {
  executeRequestManualRefresh,
  executeRequestManualRefreshWithAuthorization,
} from '../src/api/request-manual-refresh-action-client.ts';
export type { RequestManualRefreshActionClientOptions } from '../src/api/request-manual-refresh-action-client.ts';
export {
  executeSetCategoryMapping,
  executeSetCategoryMappingWithAuthorization,
} from '../src/api/set-category-mapping-action-client.ts';
export type { SetCategoryMappingActionClientOptions } from '../src/api/set-category-mapping-action-client.ts';
export {
  executeSetOfferOverride,
  executeSetOfferOverrideWithAuthorization,
} from '../src/api/set-offer-override-action-client.ts';
export type { SetOfferOverrideActionClientOptions } from '../src/api/set-offer-override-action-client.ts';
export {
  executeSetRefreshInterval,
  executeSetRefreshIntervalWithAuthorization,
} from '../src/api/set-refresh-interval-action-client.ts';
export type { SetRefreshIntervalActionClientOptions } from '../src/api/set-refresh-interval-action-client.ts';
export {
  executeUpdateConfiguration,
  executeUpdateConfigurationWithAuthorization,
} from '../src/api/update-configuration-action-client.ts';
export type { UpdateConfigurationActionClientOptions } from '../src/api/update-configuration-action-client.ts';
export {
  executeWithdrawTarget,
  executeWithdrawTargetWithAuthorization,
} from '../src/api/withdraw-target-action-client.ts';
export type { WithdrawTargetActionClientOptions } from '../src/api/withdraw-target-action-client.ts';
export {
  executeAdmitOwnerRefresh,
  executeAdmitOwnerRefreshWithAuthorization,
} from '../src/api/admit-owner-refresh-action-client.ts';
export type { AdmitOwnerRefreshActionClientOptions } from '../src/api/admit-owner-refresh-action-client.ts';
// </generated-action-http-client-exports>

export class ChannelPublicationApiClient extends Context.Service<
  ChannelPublicationApiClient,
  HttpApiClient.ForApi<typeof channelPublicationApi>
>()('@app/channel-publication/shared/channel-publication-client/ChannelPublicationApiClient') {}

/** Trusted transport configuration is supplied once by the application or test composition. */
export const ChannelPublicationClientConfiguration = Context.Reference<EffectBffClientOptions>(
  '@app/channel-publication/shared/channel-publication-client/ChannelPublicationClientConfiguration',
  { defaultValue: () => ({}) },
);
export const ChannelPublicationApiClientLive = Layer.effect(
  ChannelPublicationApiClient,
  Effect.gen(function* makeChannelPublicationClient() {
    const options = yield* ChannelPublicationClientConfiguration;
    const clientOptions = yield* makeEffectBffClientOptions({
      ...options,
      defaultApiPrefix: channelPublicationApiContract.apiPrefix,
    });
    return yield* makeEffectHttpApiClient(channelPublicationApi, clientOptions);
  }),
);
export const getChannelPublicationReadiness = ChannelPublicationApiClient.pipe(
  Effect.flatMap((client) => client.foundation.readiness({})),
);
