import { STOREFRONT_CLIENT_ID_ENV, STOREFRONT_CLIENT_SECRET_ENV } from '@app/storefront-foundation/host';
import { Config, Effect } from 'effect';

export const deploymentSecrets = Effect.gen(function* readSecrets() {
  const clientId = yield* Config.Redacted(STOREFRONT_CLIENT_ID_ENV);
  const clientSecret = yield* Config.Redacted(STOREFRONT_CLIENT_SECRET_ENV);
  return [clientId, clientSecret];
});
