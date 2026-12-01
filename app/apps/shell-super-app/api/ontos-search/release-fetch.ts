import { moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import { Context, Layer } from 'effect';

/** The only test seam is the outbound request to the exact approved independent release. */
export class OntosSearchReleaseFetch extends Context.Service<
  OntosSearchReleaseFetch,
  { readonly fetch: typeof moduleReleaseFetch }
>()('@app/shell-super-app/api/ontos-search/release-fetch/OntosSearchReleaseFetch') {}

export const OntosSearchReleaseFetchLive = Layer.succeed(OntosSearchReleaseFetch, {
  fetch: moduleReleaseFetch,
});
