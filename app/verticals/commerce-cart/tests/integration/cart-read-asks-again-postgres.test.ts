import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { answered, approvingPorts, verdict } from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1971 (decision recorded here and in `cartCustomerChangeService.read`): a read asks every owner again, whether or
 * not anything changed. The Cart keeps no cache of owner answers and reuses none: its F1 scope excludes a new cache
 * system, and a held result only holds "for the exact purpose and the current candidate", which the owner alone can say.
 * What the Cart does hold, the accepted Pricing terms, it hands back to Pricing as `previousTerms` so that Pricing
 * decides whether they still stand. A change asks again about the changed candidate, and the revision never moves.
 */

const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};

const counting = () => {
  const approving = approvingPorts();
  const asked = { assortment: 0, availability: 0, pricing: 0 };
  const overrides: PortOverrides = {
    assortment: {
      decide: (request) => {
        asked.assortment += 1;
        return approving.assortment.decide(request);
      },
    },
    availability: {
      assess: (request) => {
        asked.availability += 1;
        return approving.availability.assess(request);
      },
    },
    pricing: {
      evaluate: (request) => {
        asked.pricing += 1;
        return approving.pricing.evaluate(request);
      },
    },
  };
  return { asked, overrides };
};

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'asks every owner again on each read, also when nothing changed, and never moves the revision (#1971)',
    () =>
      Effect.gen(function* readAsksAgain() {
        const h = yield* l1bHarness(services);
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'));
        const { asked, overrides } = counting();
        const one = yield* h.read(principalA, scope, overrides);
        expect(asked).toMatchObject({ assortment: 1, availability: 1, pricing: 1 });
        // The same Cart, the same revision, an evidence that is still valid: every owner is asked once more.
        const two = yield* h.read(principalA, scope, overrides);
        expect(asked).toMatchObject({ assortment: 2, availability: 2, pricing: 2 });
        expect(two).toMatchObject({ revision: first.revision, state: 'OPEN_CART' });
        expect(one).toMatchObject({ revision: first.revision, state: 'OPEN_CART' });
        expect((yield* h.revisionRows(first.cartRef.resourceId)).length).toBe(1);
        // After a change the owners are asked about the changed candidate; the read itself wrote nothing.
        const changed = yield* h.submit(
          principalA,
          scope,
          { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
          h.add(variant(2), '1'),
        );
        const before = { ...asked };
        const three = yield* h.read(principalA, scope, overrides);
        expect(asked.pricing).toBe(before.pricing + 1);
        expect(asked.availability).toBe(before.availability + 1);
        expect(three).toMatchObject({ revision: changed.revision });
        expect(three.state === 'OPEN_CART' ? three.occurrences.length : 0).toBe(2);
        expect((yield* h.revisionRows(first.cartRef.resourceId)).length).toBe(2);
      }),
  );

  suite.effect(
    'shows an owner rule that changed after the add on the next read, and changes nothing it holds (#1952)',
    () =>
      Effect.gen(function* ruleChangedAfterAdd() {
        const h = yield* l1bHarness(services);
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const added = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'));
        const first = yield* h.read(principalA, scope, approvingPorts());
        expect(first).toMatchObject({ readiness: { state: 'READY' }, revision: added.revision, state: 'OPEN_CART' });
        // The Assortment rule for the held selection now refuses it: the very next read states the refusal.
        const refusing: PortOverrides = {
          assortment: {
            decide: (request) =>
              Effect.succeed(
                answered(
                  request.occurrences.map(({ occurrenceId: id }) =>
                    verdict('ASSORTMENT', id, 'REJECTED', 'NOT_PURCHASABLE'),
                  ),
                ),
              ),
          },
        };
        const refused = yield* h.read(principalA, scope, refusing);
        expect(refused).toMatchObject({
          readiness: {
            blockers: [
              { code: 'PURCHASE_ELIGIBILITY', outcome: 'REJECTED', owner: 'ASSORTMENT', reason: 'NOT_PURCHASABLE' },
            ],
            state: 'NOT_READY',
          },
          revision: added.revision,
          state: 'OPEN_CART',
        });
        // Nothing was removed or rewritten: the same occurrence, the same single revision.
        expect(refused.state === 'OPEN_CART' ? refused.occurrences.length : 0).toBe(1);
        expect((yield* h.revisionRows(added.cartRef.resourceId)).length).toBe(1);
        // The refusal is not remembered: once the owner states it again as allowed, the Cart is ready again.
        expect(yield* h.read(principalA, scope, approvingPorts())).toMatchObject({ readiness: { state: 'READY' } });
      }),
  );
});
