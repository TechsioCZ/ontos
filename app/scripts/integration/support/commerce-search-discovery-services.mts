import { Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { discoveryOwnerActionLayer } from './commerce-search-discovery-owner-facts.mts';
import { nativeHttpPlatform } from './native-http-platform.mts';

export const discoveryServices = Layer.mergeAll(
  nativeHttpPlatform,
  discoveryOwnerActionLayer,
  Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
);
