import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { makeEffectBffClientOptions } from '@app/shared-contracts/client-runtime';
import type { EffectBffClientOptions } from '@app/shared-contracts/client-runtime';
import { Context, Layer } from 'effect';
import type { HttpApiClient } from 'effect/http-api';
import { contentApi, contentApiContract } from './api.ts';

// <generated-action-http-client-exports>
export {
  executeChangeSelection,
  executeChangeSelectionWithAuthorization,
} from '../src/api/change-selection-action-client.ts';
export type { ChangeSelectionActionClientOptions } from '../src/api/change-selection-action-client.ts';
export {
  executeCreateContent,
  executeCreateContentWithAuthorization,
} from '../src/api/create-content-action-client.ts';
export type { CreateContentActionClientOptions } from '../src/api/create-content-action-client.ts';
export {
  executeCreateVariant,
  executeCreateVariantWithAuthorization,
} from '../src/api/create-variant-action-client.ts';
export type { CreateVariantActionClientOptions } from '../src/api/create-variant-action-client.ts';
export {
  executeRenameContent,
  executeRenameContentWithAuthorization,
} from '../src/api/rename-content-action-client.ts';
export type { RenameContentActionClientOptions } from '../src/api/rename-content-action-client.ts';
export { executeSaveRevision, executeSaveRevisionWithAuthorization } from '../src/api/save-revision-action-client.ts';
export type { SaveRevisionActionClientOptions } from '../src/api/save-revision-action-client.ts';
export {
  executePublishRevision,
  executePublishRevisionWithAuthorization,
} from '../src/api/publish-revision-action-client.ts';
export type { PublishRevisionActionClientOptions } from '../src/api/publish-revision-action-client.ts';
export {
  executeWithdrawPublication,
  executeWithdrawPublicationWithAuthorization,
} from '../src/api/withdraw-publication-action-client.ts';
export type { WithdrawPublicationActionClientOptions } from '../src/api/withdraw-publication-action-client.ts';
export {
  executeChangeExternalDomain,
  executeChangeExternalDomainWithAuthorization,
} from '../src/api/change-external-domain-action-client.ts';
export type { ChangeExternalDomainActionClientOptions } from '../src/api/change-external-domain-action-client.ts';
// </generated-action-http-client-exports>

export { executeUploadArticleImage } from '../src/api/save-revision-action-client.ts';

export class ContentApiClient extends Context.Service<ContentApiClient, HttpApiClient.ForApi<typeof contentApi>>()(
  '@app/content/shared/content-client/ContentApiClient',
) {}

/** Trusted transport configuration is supplied once by the application or test composition. */
export const ContentClientConfiguration = Context.Reference<EffectBffClientOptions>(
  '@app/content/shared/content-client/ContentClientConfiguration',
  { defaultValue: () => ({}) },
);
export const ContentApiClientLive = Layer.effect(
  ContentApiClient,
  Effect.gen(function* makeContentClient() {
    const options = yield* ContentClientConfiguration;
    const clientOptions = yield* makeEffectBffClientOptions({
      ...options,
      defaultApiPrefix: contentApiContract.apiPrefix,
    });
    return yield* makeEffectHttpApiClient(contentApi, clientOptions);
  }),
);
export const getContentReadiness = ContentApiClient.pipe(Effect.flatMap((client) => client.foundation.readiness({})));
