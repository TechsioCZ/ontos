import { Layer, DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import type { OwnerAuthorizationInput } from '@app/core-runtime';
import {
  customerCartChangeOwnerFacts,
  makeCartOwnerAuthorizationOverlay,
} from '../../src/policies/cart-draft-authority.policy.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { contextRef, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import { baseOf, worldsOf } from '../support/cart-scope-worlds.ts';
import type { Worlds } from '../support/cart-scope-worlds.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const worlds = worldsOf({
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
});

/*
 * E29 #1973, #1972: the stored reply of a committed customer change is replayed only to an operation proven for the
 * Storefront the change was made in.
 */

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'never replays the stored reply of a Cart of another Storefront to an operation proven for this one (#1973, #1972)',
    () =>
      Effect.gen(function* foreignStorefrontReplay() {
        const w = yield* worlds;
        const scope = w.foreign.principalScope(principalA);
        const change = () => w.foreign.add(variant(1), '1');
        const first = yield* w.foreign.submit(principalA, scope, noCart, change());
        const payload = { base: baseOf(first), contextRef, scope };
        const facts = customerCartChangeOwnerFacts(payload, change);
        const overlay = makeCartOwnerAuthorizationOverlay({
          verify: () => Effect.succeed({ disclosure: 'CONTENT', status: 'VERIFIED' }),
        });
        const decide = (world: Worlds['trusted']) =>
          world.inTransaction(principalA, (executor, operational) => {
            const input: OwnerAuthorizationInput = {
              capabilityKey: 'commerce.cart.cart-item.add',
              operation: 'action',
              operationAt: DateTime.makeUnsafe('2026-12-21T10:00:00.000Z'),
              operationKey: 'commerce.cart.add-cart-item',
              ownerFacts: facts,
              owningModuleKey: 'commerce.cart',
              scope: operational,
              targets: [],
            };
            return overlay.authorizeReplay?.(executor, input) ?? Effect.succeed('allowed' as const);
          });
        // the Storefront the Cart was changed in may replay it; an operation proven for another one may not
        expect(yield* decide(w.foreign)).toBe('allowed');
        expect(yield* decide(w.trusted)).toBe('denied');
      }),
  );
});
