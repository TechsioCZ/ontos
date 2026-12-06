/*
 * The reference Customer Context would issue to an anonymous B2C storefront request, sealed with the suite's own key,
 * for a composed proof that cannot run issuance. Resolution stays the owner's published Read.
 */
import { Clock, Duration, Effect, Redacted, Result } from 'effect';
import { Base64 } from 'effect/encoding';

import {
  PURCHASING_CONTEXT_LIFETIME,
  purchasingContextNonce,
  sealPurchasingContextReference,
} from '../../src/services/purchasing-context-reference.service.ts';
import type { PurchasingContextFacts } from '../../src/services/purchasing-context-reference.service.ts';

export const sealGuestPurchasingContext = Effect.fn(function* sealGuestPurchasingContext(input: {
  readonly keyBase64: string;
  readonly marketId: string;
  readonly principalId: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}) {
  const key = Redacted.make(Result.getOrThrow(Base64.decode(input.keyBase64)));
  const issuedAt = yield* Clock.currentTimeMillis;
  const { marketId, principalId, sellingLegalEntityId, storefrontAppId, tenantId } = input;
  // SAFETY: the owner's seal encodes these facts through its own schema and dies on any invalid field.
  const facts = {
    audience: 'GUEST',
    channel: 'B2C',
    currencyCode: 'CZK',
    expiresAt: issuedAt + Duration.toMillis(PURCHASING_CONTEXT_LIFETIME),
    issuedAt,
    marketId,
    nonce: yield* purchasingContextNonce,
    principalId,
  } as PurchasingContextFacts;
  return yield* sealPurchasingContextReference(key, { sellingLegalEntityId, storefrontAppId, tenantId }, facts);
});
