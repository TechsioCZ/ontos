import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { l1bTestLive, principalA } from '../support/cart-l1b-harness.ts';
import { authorized, foreignCart, portsWith, request, worldsOf } from '../support/cart-scope-worlds.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const worlds = worldsOf({
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
});

/*
 * E29 #1993, #1996: the stored revisions of a Cart are handed over only to an operation proven for the Storefront of the
 * Cart Scope the asker states.
 */

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'hands no stored revision of a Cart of another Storefront to the Delivery or Order side (#1993, #1996)',
    () =>
      Effect.gen(function* foreignStorefrontHandoff() {
        const w = yield* worlds;
        const { ack, scope } = yield* foreignCart(w);
        yield* w.foreign.closeCart(principalA, scope, ack.cartRef, ack.revision);
        yield* w.foreign.recordFinalSubmission({
          buyer: principalA,
          cartId: ack.cartRef.resourceId,
          closingRevision: 3,
          sourceRevision: 2,
          time: '2026-12-21T10:00:00.000Z',
        });
        const output = { cartRef: ack.cartRef, closingRevision: 3, sourceRevision: 2 };
        const commitment = { cartRef: ack.cartRef, revision: 2, submissionRef: 'submission-1' };
        const setup = { ports: portsWith(authorized) };
        // where the Cart lives, both are answered
        expect(
          (yield* w.foreign.inHandoff(principalA, setup, (service) => service.directPathOutput(request(scope), output)))
            .kind,
        ).toBe('OUTPUT');
        expect(
          (yield* w.foreign.inHandoff(principalA, setup, (service) =>
            service.commitmentContext(request(scope), commitment),
          )).kind,
        ).toBe('CONTEXT');
        // an operation proven for another Storefront is refused, not answered and not told "not found"
        expect(
          yield* Effect.flip(
            w.trusted.inHandoff(principalA, setup, (service) => service.directPathOutput(request(scope), output)),
          ),
        ).toMatchObject({ code: 'cart_authority_denied' });
        expect(
          yield* Effect.flip(
            w.trusted.inHandoff(principalA, setup, (service) => service.commitmentContext(request(scope), commitment)),
          ),
        ).toMatchObject({ code: 'cart_authority_denied' });
      }),
  );
});
