import { Effect, Schema } from 'effect';

import { dispatchModuleApiRequest } from '../../../src/module-api/transport.ts';

/** The relay reaches the Registry release only through the issuer's URL and these two Reads. */
export class StorefrontRegistryReleaseRefused extends Schema.TaggedError<StorefrontRegistryReleaseRefused>()(
  'StorefrontRegistryReleaseRefused',
  {},
) {}

const registryOwner = 'storefront-registry';
const relayOrigin = 'https://storefront-registry-owner-relay.invalid';
const shellApiMount = '/shell-super-app-api';
const releasePath = /^\/module-api\/storefront-registry\/[^/?#\\]+\/storefront-registry-api$/u;
/** Only the Storefront Client binding belongs to the token exchange. */
const operations: ReadonlySet<string> = new Set(['reads/resolve-storefront-client-binding']);

/** Maps the issuer's Registry release URL onto the in-process relay origin; anything else is refused. */
export const resolveStorefrontRegistryReleaseBase = Effect.fn('StorefrontRegistryRelay.resolve')(function* resolve(
  path: string,
) {
  const relative = path.slice(shellApiMount.length);
  if (!path.startsWith(shellApiMount) || !releasePath.test(relative)) {
    return yield* new StorefrontRegistryReleaseRefused();
  }
  const url = new URL(relative, relayOrigin);
  return url.pathname === relative ? url : yield* new StorefrontRegistryReleaseRefused();
});

/** Fetch edge of the generated Registry clients: one exact POST Read of the approved Registry release. */
export const forwardStorefrontRegistryRelease = Effect.fn('StorefrontRegistryRelay.forward')(function* forward(
  input: RequestInfo | URL,
  init?: RequestInit,
) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const segments = url.pathname.split('/');
  if (
    url.origin !== relayOrigin ||
    !releasePath.test(segments.slice(0, 5).join('/')) ||
    segments[2] !== registryOwner ||
    !operations.has(segments.slice(5).join('/')) ||
    url.search !== '' ||
    request.method !== 'POST'
  ) {
    return yield* new StorefrontRegistryReleaseRefused();
  }
  return yield* dispatchModuleApiRequest(request);
});
