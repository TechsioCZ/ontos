import { PortalAuthEndpoint } from '@app/storefront-foundation/d24';
import { PublicUrlSchema } from '@app/storefront-url-contracts';
import { Config, Effect, Layer, Option, Schema } from 'effect';

import { StorefrontStartupRefusedError } from './startup-refused-error.ts';

/**
 * The Commerce Portal Auth of Customer Context as the application's backend reaches it, for example
 * `https://host/commerce-customer-context-api/api/portal-auth`: the base the portal's session routes are under. Absent,
 * no visitor can sign in and the sign-in route answers that it is unavailable.
 */
export const PORTAL_AUTH_BASE_URL_ENV = 'ONTOS_STOREFRONT_PORTAL_AUTH_BASE_URL';

/** A public URL without a query, so that a path can be put below it. */
const BaseSchema = PublicUrlSchema.check(
  Schema.makeFilter((value) => (value.includes('?') ? 'Expected a public base URL without a query' : undefined)),
);

/** The portal's base, none when the deployment states none; any other statement refuses the start. */
export const portalAuthBase = Effect.gen(function* statedBase() {
  const stated = yield* Config.option(Config.String(PORTAL_AUTH_BASE_URL_ENV));
  if (Option.isNone(stated) || stated.value.trim() === '') {
    return Option.none<typeof BaseSchema.Type>();
  }
  return yield* Schema.decodeEffect(BaseSchema)(stated.value).pipe(
    Effect.map(Option.some),
    Effect.catchTag(
      'SchemaError',
      () =>
        new StorefrontStartupRefusedError({
          message: `The portal base ${PORTAL_AUTH_BASE_URL_ENV} is not a public base URL`,
        }),
    ),
  );
});

/** The portal the deployment states, if it states one. */
export const portalAuthEndpointLayer = Layer.effect(
  PortalAuthEndpoint,
  portalAuthBase.pipe(Effect.map((baseUrl) => ({ baseUrl }))),
);
