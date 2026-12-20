import type { SecurityHeaderOptions } from '@app/storefront-foundation/bff';
import { Config, Context, Duration, Effect, Layer, Option } from 'effect';

import { coreMediaPublicBase } from './core-media-public.ts';

/** The environment variable that turns off `includeSubDomains` of the HSTS policy, for a host whose subdomains are not all HTTPS. */
export const HSTS_INCLUDE_SUBDOMAINS_ENV = 'ONTOS_STOREFRONT_HSTS_INCLUDE_SUBDOMAINS';

/**
 * The environment variable that states the soonest an absent page is answered, as a duration (`2 seconds`). It belongs
 * above the slowest read of a hidden target in the deployment.
 */
export const NOT_FOUND_FLOOR_ENV = 'ONTOS_STOREFRONT_NOT_FOUND_FLOOR';

const DEFAULT_NOT_FOUND_FLOOR = Duration.seconds(2);

/** How this deployment makes its responses: their headers and how soon an absent page leaves; stated once at start. */
export class StorefrontSecurity extends Context.Service<
  StorefrontSecurity,
  SecurityHeaderOptions & { readonly notFoundFloor?: Duration.Duration }
>()('@app/storefront-reference/bff/storefront-security/StorefrontSecurity') {
  static readonly layer = Layer.effect(
    StorefrontSecurity,
    Effect.gen(function* readSecurity() {
      const hstsIncludeSubDomains = yield* Config.Boolean(HSTS_INCLUDE_SUBDOMAINS_ENV).pipe(Config.withDefault(true));
      const notFoundFloor = yield* Config.Duration(NOT_FOUND_FLOOR_ENV).pipe(
        Config.withDefault(DEFAULT_NOT_FOUND_FLOOR),
      );
      const mediaBase = yield* coreMediaPublicBase;
      const imageSources = mediaBase.pipe(
        Option.map((base) => new URL(base).origin),
        Option.toArray,
      );
      return { hstsIncludeSubDomains, imageSources, notFoundFloor };
    }),
  );
}
