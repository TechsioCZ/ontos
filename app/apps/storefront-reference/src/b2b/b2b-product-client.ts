import { Effect, Option, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { b2bProductBffPath } from './b2b-bff-paths.ts';
import { B2bProductWireSchema } from './b2b-wire.ts';
import type { B2bProductWire } from './b2b-wire.ts';

const OK = 200;
const NOT_FOUND = 404;
const ASK_TIMEOUT = '10 seconds';

const decodeWire = Schema.decodeUnknownOption(B2bProductWireSchema);

/** What the page learned of its Product: it is there, the owner does not disclose it, or it could not be read now. */
export type B2bProductLoad =
  | { readonly kind: 'FOUND'; readonly wire: B2bProductWire }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'UNAVAILABLE' };

const UNAVAILABLE: B2bProductLoad = { kind: 'UNAVAILABLE' };
const NOT_DISCLOSED: B2bProductLoad = { kind: 'NOT_FOUND' };

/** The loader of the B2B product page: one request of the application's own backend, which makes the three B2B reads. */
export const loadB2bProduct = (productId: string, language: string, variantId?: string) =>
  Effect.gen(function* load() {
    const client = yield* HttpClient.HttpClient;
    const address = new URL(b2bProductBffPath(productId), globalThis.location.origin);
    address.searchParams.set('language', language);
    if (variantId !== undefined) {
      address.searchParams.set('variant', variantId);
    }
    const response = yield* client.execute(HttpClientRequest.get(address.href));
    if (response.status === NOT_FOUND) {
      return NOT_DISCLOSED;
    }
    if (response.status !== OK) {
      return UNAVAILABLE;
    }
    return Option.match(decodeWire(yield* response.json), {
      onNone: () => UNAVAILABLE,
      onSome: (wire): B2bProductLoad => ({ kind: 'FOUND', wire }),
    });
  }).pipe(
    Effect.timeout(ASK_TIMEOUT),
    Effect.orElseSucceed(() => UNAVAILABLE),
  );
