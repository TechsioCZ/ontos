import { randomUUID } from 'node:crypto';

import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { unavailableAnswer } from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { l1bHarness, l1bTestLive, noCart, principalA, principalB, variant } from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1973 on a real PostgreSQL: after the Action runtime's seven-day answer window has passed, Core answers a retry
 * with ACTION_ALREADY_COMMITTED and no body. The Cart's own record of the effect, found by the same invocation, is what
 * then names the original result: it does not expire with the window, it is not recomputed from today's Cart, and it is
 * still re-authorized for the holder.
 */

const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};
const allUnavailable: PortOverrides = {
  assortment: { decide: unavailableAnswer },
  availability: { assess: unavailableAnswer },
  pricing: { evaluate: unavailableAnswer },
  quantityResolution: { resolve: unavailableAnswer },
};

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('finds the original result of an invocation eight days after it, not today’s Cart (#1973)', () =>
    Effect.gen(function* recoveryAfterWindow() {
      const h = yield* l1bHarness(services);
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const invocation = randomUUID();
      const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'), {}, invocation);
      // A later intent of the customer moves the Cart on, so that today's Cart is no longer the effect of the first one.
      const later = yield* h.submit(
        principalA,
        scope,
        { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
        h.add(variant(2), '1'),
      );
      expect(later.revision).toBe(first.revision + 1);
      // Both revisions are now older than the seven-day window of the Action runtime.
      yield* h.ageRevision(first.cartRef.resourceId, 1, 8);
      yield* h.ageRevision(first.cartRef.resourceId, 2, 8);
      const before = yield* h.counts;
      // The retry of the lost response carries the original base. It is answered from what the first invocation
      // recorded, with every other owner down, and does not become revision three or the later revision's result.
      const retried = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'), allUnavailable, invocation);
      expect(retried).toEqual(first);
      expect(retried.revision).toBe(first.revision);
      expect(yield* h.counts).toEqual(before);
      // An invocation that recorded nothing is not inferred from today's Cart: its stale base is a conflict.
      const unknown = yield* Effect.flip(h.submit(principalA, scope, noCart, h.add(variant(1), '1'), {}, randomUUID()));
      expect(unknown).toMatchObject({ code: 'cart_revision_conflict' });
      // The record is still shown only to the holder that wrote it.
      const foreign = yield* Effect.flip(
        h.submit(principalB, h.principalScope(principalB), noCart, h.add(variant(1), '1'), {}, invocation),
      );
      expect(foreign).toMatchObject({ code: 'cart_authority_denied' });
      expect(yield* h.counts).toEqual(before);
    }),
  );
});
