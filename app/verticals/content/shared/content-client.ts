import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { makeEffectBffClientOptions } from '@app/shared-contracts/client-runtime';
import type { EffectBffClientOptions } from '@app/shared-contracts/client-runtime';
import { Context, Layer } from 'effect';
import type { HttpApiClient } from 'effect/http-api';
import { contentApi, contentApiContract } from './api.ts';

// <generated-action-http-client-exports>
// </generated-action-http-client-exports>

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
