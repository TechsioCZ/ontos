/*
 * The reference Customer Context would issue to an anonymous B2C storefront request, sealed with the suite's own key,
 * for a composed proof that cannot run issuance. Resolution stays the owner's published Read.
 */
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { Clock, ConfigProvider, Context, Duration, Effect, Layer, Redacted, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { Base64 } from 'effect/encoding';

import {
  PURCHASING_CONTEXT_LIFETIME,
  purchasingContextNonce,
  sealPurchasingContextReference,
} from '../../src/services/purchasing-context-reference.service.ts';
import type { PurchasingContextFacts } from '../../src/services/purchasing-context-reference.service.ts';

export const purchasingContextAt = (now: number, keyByte: number) =>
  Effect.gen(function* buildPurchasingContext() {
    yield* TestClock.setTime(now);
    const crypto = yield* Layer.build(nodeCryptoLayer);
    return Context.add(
      crypto,
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ONTOS_PURCHASING_CONTEXT_KEY: Base64.encode(Uint8Array.from({ length: 32 }, () => keyByte)),
      }),
    );
  });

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
