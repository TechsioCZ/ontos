import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { defineScopedRoutine, ReadHandlerUnavailable, ReadHandlerNotFound, trustedNow } from '@app/core-runtime';
import { PriceIdentityKeySchema } from '@app/pricing-contracts/domain/price-definition';
import { DateTime, Effect, Schema } from 'effect';
import { CurrentPricesByIdentityResponseSchema } from '../../shared/apis/current-prices-by-identity.ts';
import type { CurrentPricesByIdentityRequest } from '../../shared/apis/current-prices-by-identity.ts';

const routine = defineScopedRoutine({
  name: 'read_current_prices_by_identity_v1',
  ownerModuleKey: 'commerce.pricing',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ payload: Schema.Unknown }),
  routineKey: 'pricing.read-current-prices-by-identity-v1',
  schema: 'pricing',
});
type Transaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
const sameIdentity = Schema.toEquivalence(PriceIdentityKeySchema);
const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Current Pricing facts cannot be read safely',
    }),
    'cause',
    { value: cause },
  );

export const currentPricesByIdentityPersistenceForScope = (
  transaction: Pick<Transaction, 'invoke'>,
  scope: OperationalScope,
) =>
  Effect.succeed({
    read: Effect.fn('CurrentPricesByIdentityPersistence.read')(function* read(input: CurrentPricesByIdentityRequest) {
      const outsideScope = input.keys.some(
        ({ catalogSelection, commercialScope }) =>
          catalogSelection.productRef.tenantId !== scope.tenantId ||
          commercialScope.sellingLegalEntityId !== scope.legalEntityId,
      );
      if (outsideScope) {
        return yield* new ReadHandlerNotFound({
          code: 'read_handler_not_found',
          reason: 'The requested Pricing scope does not exist',
        });
      }
      const trustedOperationAt = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));
      const rows = yield* transaction
        .invoke(routine, [{ keys: input.keys, trustedOperationAt }])
        .pipe(Effect.mapError(unavailable));
      if (rows.length !== 1) {
        return yield* unavailable();
      }
      const response = yield* Schema.decodeUnknownEffect(CurrentPricesByIdentityResponseSchema)(rows[0]?.payload).pipe(
        Effect.mapError(unavailable),
      );
      const bound =
        response.results.length === input.keys.length &&
        response.results.every((result, index) => {
          const key = input.keys[index];
          return (
            key !== undefined &&
            sameIdentity(result.identityKey, key) &&
            (result.outcome === 'ABSENT' || result.priceRef.tenantId === scope.tenantId)
          );
        });
      return bound ? response : yield* unavailable();
    }),
  });
