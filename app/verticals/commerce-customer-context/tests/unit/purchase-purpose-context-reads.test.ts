import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { ConfigProvider, Effect, Layer, Option, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { IssuePurchasePurposeContextResponseSchema } from '@app/commerce-customer-context-contracts/issue-purchase-purpose-context';
import { VerifyPurchasePurposeContextResponseSchema } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import {
  handleIssuePurchasePurposeContext,
  issuePurchasePurposeContextRead,
} from '../../src/api/issue-purchase-purpose-context.read.ts';
import {
  handleVerifyPurchasePurposeContext,
  verifyPurchasePurposeContextRead,
} from '../../src/api/verify-purchase-purpose-context.read.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const labelOf = (outcome: { readonly _tag: string }): string =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const NOW = 1_800_000_000_000;
const tenantId = '20000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '30000000-0000-4000-8000-000000000001';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const principalId = '60000000-0000-4000-8000-000000000001';
const sessionId = '70000000-0000-4000-8000-000000000001';
const platform = Layer.mergeAll(
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      ONTOS_PURCHASING_CONTEXT_KEY: Base64.encode(Uint8Array.from({ length: 32 }, () => 8)),
    }),
  ),
  nodeCryptoLayer,
);
const request = {
  candidateDigest: 'c'.repeat(64),
  operation: 'PREPARE' as const,
  purpose: 'PURCHASE' as const,
  scope: {
    channelId: 'B2C' as const,
    holder: {
      continuity: {
        guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
        guestSessionRef: `ccc:guest-session:${sessionId}`,
      },
      kind: 'GUEST' as const,
    },
    marketId,
    sellingLegalEntityId,
    storefrontId,
    tenantId,
  },
};
const authority = (market: 'ELIGIBLE' | 'NOT_ELIGIBLE') =>
  purchasePurposeContextAuthority(
    {
      market: { verify: () => Effect.succeed(market) },
      rights: {
        counterparty: () => Effect.succeed('PERMISSION_NOT_HELD'),
        guestSession: () =>
          Effect.succeed(
            Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: false }),
          ),
        retail: () => Effect.succeed('PERMISSION_NOT_HELD'),
      },
    },
    { legalEntityId: sellingLegalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );
it('registers two protected, tenant-scoped Reads with distinct keys', () => {
  expect(issuePurchasePurposeContextRead.descriptor.entrypoint.entrypointKey).toBe(
    'commerce.customer-context.api.issue-purchase-purpose-context',
  );
  expect(verifyPurchasePurposeContextRead.descriptor.entrypoint.entrypointKey).toBe(
    'commerce.customer-context.api.verify-purchase-purpose-context',
  );
});

it.effect('issues a context and verifies it again through the Reads, and states a refusal as an answer', () =>
  Effect.flatMap(Layer.build(platform), (environment) =>
    Effect.gen(function* roundTrip() {
      yield* TestClock.setTime(NOW);
      const issued = yield* handleIssuePurchasePurposeContext(request, authority('ELIGIBLE'));
      expect(Schema.is(IssuePurchasePurposeContextResponseSchema)(issued.result)).toBe(true);
      const contextRef = 'contextRef' in issued.result ? issued.result.contextRef : '';
      expect(contextRef).not.toBe('');
      const verified = yield* handleVerifyPurchasePurposeContext({ contextRef, request }, authority('ELIGIBLE'));
      expect(Schema.is(VerifyPurchasePurposeContextResponseSchema)(verified.result)).toBe(true);
      expect(labelOf(verified.result)).toBe('PURCHASE_CONTEXT_VERIFIED');
      const other = yield* handleVerifyPurchasePurposeContext(
        { contextRef, request: { ...request, candidateDigest: 'd'.repeat(64) } },
        authority('ELIGIBLE'),
      );
      expect(labelOf(other.result)).toBe('PURCHASE_CONTEXT_MISMATCH:CANDIDATE_MISMATCH');
      expect(other.evidence.resultCount).toBe(0);
      const ineligible = yield* handleIssuePurchasePurposeContext(request, authority('NOT_ELIGIBLE'));
      expect(labelOf(ineligible.result)).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:MARKET_NOT_ELIGIBLE');
    }).pipe(Effect.provideContext(environment)),
  ).pipe(withStandInDatabaseClock),
);
