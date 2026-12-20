import { coreMediaDelivery } from '@app/storefront-foundation/render';
import { PublicUrlSchema } from '@app/storefront-url-contracts';
import { Config, Effect, Layer, Option, Schema } from 'effect';

import { StorefrontStartupRefusedError } from './startup-refused-error.ts';

/**
 * The API base of the Shell as a visitor's browser reaches it, for example `https://host/shell-super-app-api`: the one
 * Channel Publication states too. Absent, the storefront shows no Media bytes.
 */
export const CORE_MEDIA_PUBLIC_BASE_URL_ENV = 'ONTOS_CORE_MEDIA_PUBLIC_BASE_URL';

/** A public URL without a query, so that a path can be put below it. */
const BaseSchema = PublicUrlSchema.check(
  Schema.makeFilter((value) => (value.includes('?') ? 'Expected a public base URL without a query' : undefined)),
);

/** The stated public base of Core Media, none when the deployment states none; any other statement refuses the start. */
export const coreMediaPublicBase = Effect.gen(function* statedBase() {
  const stated = yield* Config.option(Config.String(CORE_MEDIA_PUBLIC_BASE_URL_ENV));
  if (Option.isNone(stated) || stated.value.trim() === '') {
    return Option.none<typeof BaseSchema.Type>();
  }
  return yield* Schema.decodeEffect(BaseSchema)(stated.value).pipe(
    Effect.map(Option.some),
    Effect.catchTag(
      'SchemaError',
      () =>
        new StorefrontStartupRefusedError({
          message: `The Media base ${CORE_MEDIA_PUBLIC_BASE_URL_ENV} is not a public base URL`,
        }),
    ),
  );
});

export const storefrontMediaDelivery = Layer.unwrap(coreMediaPublicBase.pipe(Effect.map(coreMediaDelivery)));
