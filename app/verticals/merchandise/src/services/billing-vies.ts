import type { OperationalScope } from '@app/core-runtime';
import { executeViesLookupWithAuthorization } from '@app/party-registry/api/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { DateTime, Effect, Option } from 'effect';
import { SecureRandom } from 'effect/crypto';

const unavailable = DateTime.now.pipe(Effect.map((now) => ({ checkedAt: now, status: 'UNAVAILABLE' as const })));

/** Only the owner obtains the observation. It is not a term of the shopper's request or a source of tax rates. */
export const billingVies = Effect.fn('Merchandise.billingVies')(function* billingVies(
  value: string,
  scope: OperationalScope,
) {
  const dic = value.trim().toUpperCase();
  if (!/^CZ\d{8,10}$/u.test(dic)) {
    return { checkedAt: yield* DateTime.now, status: 'INVALID' as const };
  }
  const crypto = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(crypto)) {
    return yield* unavailable;
  }
  return yield* acquireDelegatedGatewayContext(
    {
      audience: 'party-registry',
      callingAppId: 'merchandise',
      legalEntityScope: 'subject',
      requestCorrelation: scope.correlationId,
      subject: { _tag: 'Assertion', scope },
    },
    crypto.value,
  ).pipe(
    Effect.flatMap((issued) =>
      executeViesLookupWithAuthorization({ dic }, issued.authorization, scope.correlationId, {
        baseUrl: issued.apiBaseUrl,
        compositionRevision: issued.compositionRevision,
      }),
    ),
    Effect.flatMap((answer) =>
      answer.dic === dic
        ? Effect.succeed({ checkedAt: DateTime.makeUnsafe(answer.checkedAt), status: answer.status })
        : unavailable,
    ),
    Effect.timeout('10 seconds'),
    Effect.catch((error) =>
      Effect.logWarning('Party VIES read unavailable for checkout').pipe(
        Effect.annotateLogs({ reason: error._tag }),
        Effect.andThen(unavailable),
      ),
    ),
  );
});
