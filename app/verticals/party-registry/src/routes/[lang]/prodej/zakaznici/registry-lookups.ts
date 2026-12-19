import { Effect, Random, Schema } from 'effect';
import { executeViesLookup } from '../../../../api/vies-lookup-client.ts';
import { executeAresLookup } from '../../../../api/ares-lookup-client.ts';
import { AresLookupRequestSchema } from '../../../../../shared/apis/ares-lookup.ts';

export const correlation = (operation: string) =>
  Effect.map(
    Effect.all([Random.nextInt, Random.nextInt], { concurrency: 1 }),
    ([first, second]) => `party-registry:${operation}:${first}:${second}`,
  );

export const lookupVies = Effect.fn('CustomersData.lookupVies')(function* lookupVies(dic: string) {
  return yield* executeViesLookup({ dic }, yield* correlation('vies-lookup'));
});

export const lookupAres = Effect.fn('CustomersData.lookupAres')(function* lookupAresEffect(ico: string) {
  const payload = yield* Schema.decodeEffect(AresLookupRequestSchema)({ ico });
  const requestCorrelation = yield* correlation('ares-lookup');
  return yield* executeAresLookup(payload, requestCorrelation);
});
