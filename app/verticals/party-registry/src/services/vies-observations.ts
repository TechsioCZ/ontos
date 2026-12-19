import { DateTime, Effect, Option } from 'effect';
import type { ViesObservation } from '../../shared/domain/vies.ts';
import { ViesCheckService } from '../integrations/vies/vies-check.service.ts';

export type ViesObservations = ReadonlyMap<string, ViesObservation>;
export const prepareVies = Effect.fn('PartyRegistry.prepareVies')(function* prepareVies(
  identifiers: readonly { readonly identifierType: string; readonly value: string }[],
) {
  const observations = new Map<string, ViesObservation>();
  const values = new Set(
    identifiers.filter((item) => item.identifierType === 'CZ_DIC').map((item) => item.value.trim().toUpperCase()),
  );
  const service = yield* Effect.serviceOption(ViesCheckService);
  yield* Effect.forEach(
    values,
    Effect.fn('PartyRegistry.checkIdentifier')(function* checkIdentifier(dic) {
      const { checkedAt, status } = Option.isSome(service)
        ? yield* service.value.check(dic)
        : { checkedAt: DateTime.formatIso(yield* DateTime.now), status: 'UNAVAILABLE' as const };
      observations.set(dic, { checkedAt, status });
    }),
    { concurrency: 1, discard: true },
  );
  return observations;
});
