import { randomUUID } from 'node:crypto';

import type { CartTransferPayload } from '@app/commerce-cart-contracts/domain/cart-transfer';
import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import {
  contextRef,
  l1bTestLive,
  marketId,
  noCart,
  otherContextRef,
  principalA,
  variant,
} from '../support/cart-l1b-harness.ts';
import {
  authorized,
  baseOf,
  foreignCart,
  foreignMarketId,
  portsWith,
  request,
  session,
  snapshot,
  worldsOf,
} from '../support/cart-scope-worlds.ts';
import type { Worlds } from '../support/cart-scope-worlds.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const worlds = worldsOf({
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
});

const payloadOf = (sides: {
  readonly guest: ReturnType<Worlds['foreign']['guestScope']>;
  readonly guestBase: CartTransferPayload['source']['base'];
  readonly retail: ReturnType<Worlds['foreign']['principalScope']>;
}): CartTransferPayload => ({
  source: { base: sides.guestBase, contextRef: otherContextRef, scope: sides.guest },
  target: { base: noCart, contextRef, scope: sides.retail },
});

/** A Customer Context that verifies the stated Market and Channel of the Cart Scope, as its owner does. */
const marketOwner: PortOverrides = {
  purchasingContext: {
    verify: ({ scope }) =>
      Effect.succeed(
        scope.marketId === marketId && scope.channelId === 'B2C'
          ? { disclosure: 'CONTENT', status: 'VERIFIED' }
          : { status: 'NOT_AUTHORIZED' },
      ),
  },
};

/*
 * E29 #1925, #1934, #1972: a Cart Scope a caller states is used only after every element of it is checked against what the
 * operation was proven for. See `cart-scope-worlds.ts` for the two Storefronts of one Tenant these tests work in.
 */

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'refuses every customer change and read that states another Storefront than the proven one, writing nothing (#1972)',
    () =>
      Effect.gen(function* foreignStorefrontChange() {
        const w = yield* worlds;
        const { ack, scope } = yield* foreignCart(w);
        const before = yield* snapshot(w.trusted);
        const base = baseOf(ack);
        const [row] = yield* w.trusted.revisionRows(ack.cartRef.resourceId);
        const heldId = row?.encoded_cart.entries[0]?.selectionId ?? '';
        const inTrusted = (change: Parameters<Worlds['trusted']['submit']>[3]) =>
          w.trusted.submit(principalA, scope, base, change);
        const refused = { code: 'cart_authority_denied' };
        // add, change, remove and set-choice
        expect(yield* Effect.flip(inTrusted(w.trusted.add(variant(3), '1')))).toMatchObject(refused);
        expect(
          yield* Effect.flip(
            inTrusted({ kind: 'CHANGE', occurrenceId: heldId, quantity: { amount: '9', unitRef: w.trusted.unit } }),
          ),
        ).toMatchObject(refused);
        expect(yield* Effect.flip(inTrusted({ kind: 'REMOVE', occurrenceId: heldId }))).toMatchObject(refused);
        expect(
          yield* Effect.flip(
            inTrusted({
              choice: { kind: 'SET_PRODUCT_VOUCHER', occurrenceId: heldId, voucherId: randomUUID() },
              kind: 'CHOICE',
            }),
          ),
        ).toMatchObject(refused);
        // confirm-price
        expect(
          yield* Effect.flip(
            w.trusted.inChange(principalA, {}, (service) =>
              service.confirmPrice({ base, contextRef, scope }, { termsRef: 'terms-1' }, randomUUID(), 'rev-1'),
            ),
          ),
        ).toMatchObject(refused);
        // current read, and the restoration and the Checkout entry that read through it
        expect(yield* Effect.flip(w.trusted.read(principalA, scope))).toMatchObject(refused);
        expect(
          (yield* w.trusted.inHandoff(principalA, { ports: portsWith(authorized) }, (service) =>
            service.checkoutEntry(request(scope), ack.revision),
          )).decision,
        ).toEqual({ kind: 'REFUSED', reason: 'AUTHORITY_DENIED' });
        expect(
          yield* Effect.flip(
            w.trusted.inHandoff(principalA, { ports: portsWith(authorized) }, (service) =>
              service.deliveryOfferInput(request(scope)),
            ),
          ),
        ).toMatchObject(refused);
        expect(yield* snapshot(w.trusted)).toEqual(before);
        // the same Cart is still read in the Storefront it lives in
        expect(yield* w.foreign.read(principalA, scope)).toMatchObject({ revision: ack.revision, state: 'OPEN_CART' });
      }),
  );

  suite.effect(
    'transfers a Guest Cart only inside the proven Storefront, and moves nothing in another one (#1934)',
    () =>
      Effect.gen(function* foreignStorefrontTransfer() {
        const w = yield* worlds;
        const guest = w.foreign.guestScope(session());
        const retail = w.foreign.principalScope(principalA);
        const guestAck = yield* w.foreign.submit(principalA, guest, noCart, w.foreign.add(variant(1), '1.5'));
        const before = yield* snapshot(w.trusted);
        const payload = payloadOf({ guest, guestBase: baseOf(guestAck), retail });
        const refused = yield* Effect.flip(
          w.trusted.inTransfer(principalA, {}, (service) => service.transfer(payload, randomUUID(), 'rev-1')),
        );
        expect(refused).toMatchObject({ code: 'cart_authority_denied' });
        // the Guest Cart is still open and no Retail Cart was created
        expect(yield* snapshot(w.trusted)).toEqual(before);
        expect(yield* w.foreign.read(principalA, guest)).toMatchObject({ state: 'OPEN_CART' });
        expect(yield* w.foreign.read(principalA, retail)).toEqual({ state: 'NO_OPEN_CART' });
        // inside the Storefront the operation is proven for, the same transfer is allowed
        const own = { guest: w.trusted.guestScope(session()), retail: w.trusted.principalScope(principalA) };
        const ownAck = yield* w.trusted.submit(principalA, own.guest, noCart, w.trusted.add(variant(1), '1'));
        const ownPayload = payloadOf({ ...own, guestBase: baseOf(ownAck) });
        const result = yield* w.trusted.inTransfer(principalA, {}, (service) =>
          service.transfer(ownPayload, randomUUID(), 'rev-1'),
        );
        expect(result).toMatchObject({ outcome: 'TRANSFERRED' });
      }),
  );

  suite.effect(
    'writes nothing for a stated Market or Channel the Customer Context owner does not verify (#1925, #1934)',
    () =>
      Effect.gen(function* foreignMarketAndChannel() {
        const w = yield* worlds;
        const h = w.trusted;
        const scope = h.principalScope(principalA);
        const foreignMarket = { ...scope, marketId: foreignMarketId };
        const foreignChannel = { ...scope, channelId: 'B2B' } as const;
        const before = yield* snapshot(h);
        const refused = { code: 'cart_authority_denied' };
        for (const stated of [foreignMarket, foreignChannel]) {
          expect(
            yield* Effect.flip(
              h.inChange(principalA, marketOwner, (service) =>
                service.submit(
                  { base: noCart, contextRef, scope: stated },
                  h.add(variant(1), '1'),
                  randomUUID(),
                  'rev-1',
                ),
              ),
            ),
          ).toMatchObject(refused);
        }
        // a transfer whose two sides state the same foreign Market is refused by the owner on the Retail side and the Guest side
        const guest = h.guestScope(session());
        const guestAck = yield* h.submit(principalA, guest, noCart, h.add(variant(1), '1'));
        const afterGuest = yield* snapshot(h);
        const foreignSides = payloadOf({
          guest: { ...guest, marketId: foreignMarketId },
          guestBase: baseOf(guestAck),
          retail: foreignMarket,
        });
        expect(
          yield* Effect.flip(
            h.inTransfer(principalA, marketOwner, (service) => service.transfer(foreignSides, randomUUID(), 'rev-1')),
          ),
        ).toMatchObject(refused);
        expect(yield* snapshot(h)).toEqual(afterGuest);
        expect(before).toEqual([]);
      }),
  );
});
