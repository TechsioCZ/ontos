import { Effect, Layer } from 'effect';
import { importJWK } from 'jose';
const prepare = Effect.fn('prepare')(function* (config) {
  return yield* Effect.promise(() => importJWK(config));
});
const shared = (config) => config.pipe(prepare, Effect.cached, Effect.flatMap((keys) => keys));
const make = Effect.fn('issuer')(function* (config) {
  return yield* shared(config);
});
export const live = (config) => Layer.effect(Issuer, make(config));
