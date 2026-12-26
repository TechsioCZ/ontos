import { CURRENT_AVAILABILITY_SET_MAXIMUM } from '@app/availability-contracts/current-availability-set';
import { STOREFRONT_STOCK_MAXIMUM } from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { Clock, DateTime, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { channelRouteOwnerAttempts } from '../../api/ingress/channel-routes.ts';
import { client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

const marketId = '11111111-1111-4111-8111-111111111111';
const productId = '22222222-2222-4222-8222-222222222222';
const unitId = '33333333-3333-4333-8333-333333333333';
const first = { productId, unitId, variantId: '44444444-4444-4444-8444-444444444444' };
const second = { productId, unitId, variantId: '55555555-5555-4555-8555-555555555555' };
const hidden = {
  productId: '66666666-6666-4666-8666-666666666666',
  unitId,
  variantId: '77777777-7777-4777-8777-777777777777',
};
const request: Sent = {
  body: { items: [first, hidden, second], marketId },
  channel: 'B2C',
  method: 'POST',
  path: '/catalog-reads/stock',
};
const { sellingLegalEntityId, storefrontAppId, tenantId } = client;
const ref = (kind: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${kind}`,
  tenantId,
});
const unitRef = ref('product-unit', unitId);
const questions = [first, second].map(({ variantId }) => ({
  selection: { productRef: ref('product', productId), variantRef: ref('variant', variantId) },
  unitRef,
}));
const contextRef = 'market';
const guest = {
  guestEvidenceRef: 'ccc:display-only:no-owner-evidence:nonce',
  guestSessionRef: 'ccc:display-only:no-guest-session:nonce',
  kind: 'GUEST',
};
const context = (now: DateTime.Utc) => ({
  channelId: 'B2C',
  currencyCode: 'CZK',
  marketContextRef: contextRef,
  marketId,
  operationTime: DateTime.formatIso(now),
  outcome: 'ISSUED',
  purchasingContext: {
    accessDecision: { decisionRef: 'ccc:display-only:access:anonymous-not-owner-verified', decisionRevision: 'nonce' },
    actor: guest,
    commercialSettingsDecision: {
      decisionRef: 'ccc:display-only:commercial-settings:not-an-owner-decision',
      decisionRevision: 'nonce',
    },
    contextRef,
    contextRevision: '1',
    currencyResolution: {
      currencyCode: 'CZK',
      resolutionRef: 'ccc:display-only:currency:decided-when-issued',
      resolutionRevision: '1',
    },
    subject: guest,
  },
  sellingLegalEntityId,
  validUntil: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
});
const visible = { channel: 'B2C', disclosableProductIds: [productId], marketId, outcome: 'EVALUATED' };
const stock = (now: DateTime.Utc) => ({
  evaluatedAt: DateTime.formatIso(now),
  items: questions.map((question, index) => ({
    ...question,
    available: { amount: index === 0 ? '3.25' : '0', unitRef },
    state: index === 0 ? 'IN_STOCK' : 'OUT_OF_STOCK',
  })),
  purchasingContext: {
    contextRef,
    contextRevision: '1',
    dimensions: { ownerRef: contextRef, ownerRevisionRef: '1', storefrontRef: storefrontAppId },
    scope: { channelId: 'B2C', legalEntityId: sellingLegalEntityId, marketId, tenantId },
    verificationRef: 'ccc:display-only:verification:nonce',
  },
});
const ownersAt =
  (clock: Clock.Clock): Owners =>
  ({ pathname }) => {
    const now = DateTime.makeUnsafe(clock.currentTimeMillisUnsafe());
    if (pathname.endsWith('/reads/storefront-product-listing')) {
      return json(200, visible);
    }
    if (pathname.endsWith('/reads/storefront-purchasing-context')) {
      return json(200, context(now));
    }
    return pathname.endsWith('/reads/current-availability-set') ? json(200, stock(now)) : undefined;
  };
const unknown = { items: [first, hidden, second].map((item) => ({ ...item, state: 'UNKNOWN' })), marketId };

describe('exact Catalog stock through the Storefront API', () => {
  it.live('RD-05 asks once for only visible selections of the trusted tenant and restores request order', () =>
    Effect.gen(function* exact() {
      expect(STOREFRONT_STOCK_MAXIMUM).toBe(CURRENT_AVAILABILITY_SET_MAXIMUM);
      expect(channelRouteOwnerAttempts('storefront-catalog-reads.stock')).toBe(4);
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ownersAt(yield* Clock.Clock));
      const answer = yield* wire.send(request);
      expect(answer.status).toBe(200);
      expect(wire.calls.map(({ body }) => body)).toStrictEqual([
        { marketId, productIds: [productId, hidden.productId] },
        { channel: 'B2C', marketId },
        { contextResolutionRef: contextRef, items: questions },
      ]);
      expect(decodeJson(answer.text)).toStrictEqual({
        items: [
          { ...first, amount: '3.25', state: 'IN_STOCK' },
          { ...hidden, state: 'UNKNOWN' },
          { ...second, amount: '0', state: 'OUT_OF_STOCK' },
        ],
        marketId,
      });
    }),
  );
  it.live('RD-08 asks nothing about hidden or absent products and refuses an unrelated market', () =>
    Effect.gen(function* undisclosed() {
      let answer: typeof visible = { ...visible, disclosableProductIds: [] };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, () => json(200, answer));
      expect(decodeJson((yield* wire.send(request)).text)).toStrictEqual(unknown);
      expect(wire.calls).toHaveLength(1);
      answer = { ...visible, marketId: hidden.productId };
      expect(decodeJson((yield* wire.send(request)).text)).toMatchObject({
        code: 'ASSORTMENT_VERIFICATION_UNAVAILABLE',
      });
      expect(wire.calls).toHaveLength(2);
    }),
  );
  it.live('RD-08 drops every amount on a substituted selection or a missing purchasing context', () =>
    Effect.gen(function* substituted() {
      const clock = yield* Clock.Clock;
      const owners = ownersAt(clock);
      let issued = true;
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) => {
        if (call.pathname.endsWith('/reads/current-availability-set')) {
          const answer = stock(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe()));
          return json(200, { ...answer, items: answer.items.toReversed() });
        }
        if (!issued && call.pathname.endsWith('/reads/storefront-purchasing-context')) {
          return json(200, { outcome: 'CURRENCY_UNAVAILABLE' });
        }
        return owners(call);
      });
      expect(decodeJson((yield* wire.send(request)).text)).toStrictEqual(unknown);
      issued = false;
      expect(decodeJson((yield* wire.send(request)).text)).toStrictEqual(unknown);
      expect(wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/current-availability-set'))).toHaveLength(1);
    }),
  );
  it.live('ID-03 refuses B2B and duplicate variants before owner reads', () =>
    Effect.gen(function* refused() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ownersAt(yield* Clock.Clock));
      expect(decodeJson((yield* wire.send({ ...request, channel: 'B2B' })).text)).toMatchObject({
        code: 'STOREFRONT_CHANNEL_FORBIDDEN',
      });
      const duplicate = yield* wire.send({ ...request, body: { items: [first, first], marketId } });
      expect(duplicate.status).toBe(400);
      expect(wire.calls).toHaveLength(0);
    }),
  );
});
