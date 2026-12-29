import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeAuthenticationService } from '../../api/auth/service.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { problemCodeOf } from '../support/cart-visibility-world.ts';
import {
  defineTier,
  grantTierActions,
  reviseTierValue,
  seedSecondProduct,
  seedVariantQuantityRule,
} from '../support/cart-pricing-journeys-world.ts';
import {
  CHOICES,
  decodeAmountsKeys,
  decodeEntry,
  decodeRead,
  visitor,
} from '../support/cart-pricing-journeys-visitor.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import {
  cart,
  customerContext,
  during,
  isOwnerCall,
  makeWorld,
  unavailableOwner,
} from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { seedPurchasableByActions } from '../support/owner-seeds.ts';

/*
 * The second set of pricing journeys of E29 (#2000, #1906), Guest, through the real D24 route and the real owners: a line
 * that moves the price of another line, opposite price changes with the same sum, the permission to change a Cart held
 * back by a changed price, a valid Tax zero, a Cart without any shipping charge and a confirmed absence of an offer
 * against a missing basis. The seeds are the owners' own Actions as the Tenant's staff.
 *
 * SUBSTITUTED (as in the world): the stock (Inventory fixture), the Assortment rule (Assortment fixture), the staff
 * admission of Pricing's Quantity Tier Action (a second role of the seller company). Not driven, and why: a configuration
 * or package selection (the D24 add takes an exact Variant only), a Set (#1954), a valid Pricing Quotation (its Action asks
 * for the Cart's own pricing request with Customer Context's Guest evidence, which no caller can build), a Voucher for a
 * Guest (403, #1957/#1808), an unsupported currency (the D24 route takes no currency), CALLER_SUPPLIED_UNVERIFIED (the
 * purchase-purpose evaluation of TAX stamps OWNER_VERIFIED on every family; only the generic read can carry it).
 */

const composed = {
  makeAuthDatabase,
  makeAuthenticationService,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};
const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

const amountsOf = (read: { readonly priced: readonly { readonly amount: string }[] }) =>
  read.priced.map(({ amount }) => amount);

const movesJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* moves() {
      const world = yield* makeWorld(accessCase, composed, { ...cartWorldOptions(true), seedByActions: true });
      const first = yield* seedPurchasableByActions(world, { amount: '100', onHand: '25' });
      const second = yield* seedSecondProduct(world, { amount: '60', onHand: '25' });
      yield* seedVariantQuantityRule(world, { after: 2, unitId: second.unitId, variantId: second.variantId });
      yield* grantTierActions(world);
      const bearer = yield* world.accessToken(world.storefront);
      const guest = visitor(world, `marketId=${world.marketId}`, bearer);

      // One line moves the price of another: a Tier of four of the first selection at 80 is not reached by a line of
      // three; an independent line of one more is another line, and together the two occurrences reach the Tier.
      const tierFirst = yield* defineTier(world, { ...first, amount: '80', threshold: '4' });
      expect((yield* guest.add(first, '3')).status).toBe(200);
      const alone = yield* guest.read;
      expect({ priced: amountsOf(alone), total: alone.total }).toEqual({ priced: ['300'], total: '300' });
      const independent = yield* guest.add(first, '1', 'INDEPENDENT');
      expect(independent.status, independent.text).toBe(200);
      const moved = yield* guest.read;
      expect(moved.lines.map(({ quantity }) => quantity.amount)).toEqual(['3', '1']);
      expect(amountsOf(moved), 'the second occurrence moved the price of the first').toEqual(['240', '80']);
      // The first line's own price moved (300 to 240) without the customer touching it: the exact terms are asked again.
      expect({ blockers: moved.blockers, total: moved.total }).toEqual({
        blockers: ['PRICE_RECONFIRMATION'],
        total: '320',
      });
      const accepted = yield* guest.post('carts/current/price-confirmation', { termsRef: moved.termsRef }, moved.etag);
      expect(accepted.status, accepted.text).toBe(200);
      expect((yield* guest.read).blockers).toEqual([]);

      // Opposite changes with the same sum: the first selection's Tier rises by 40 for its four, the second selection's
      // Tier falls by 40 for its two. The total does not move, yet the Cart held a lower price for a line: the exact
      // terms are asked to be confirmed again.
      const tierSecond = yield* defineTier(world, { ...second, amount: '50', threshold: '2' });
      expect((yield* guest.add(second, '2')).status).toBe(200);
      const before = yield* guest.read;
      expect({ blockers: before.blockers, total: before.total }).toEqual({ blockers: [], total: '420' });
      yield* reviseTierValue(world, tierFirst, '90');
      yield* reviseTierValue(world, tierSecond, '30');
      const opposite = yield* guest.read;
      expect(opposite.total, 'the sum did not move').toBe(before.total);
      expect(amountsOf(opposite).toSorted()).not.toEqual(amountsOf(before).toSorted());
      expect(opposite.blockers).toContain('PRICE_RECONFIRMATION');
      expect(opposite.termsRef).not.toBe(before.termsRef);
      const entry = Effect.map(guest.get('carts/current/checkout-entry'), ({ text }) => decodeEntry(text));
      expect(yield* entry).toMatchObject({ entry: 'NOT_ALLOWED' });

      // The Cart held back by the changed price is still the customer's to change: an own change is accepted, but it does
      // not accept the price a customer never saw for the other lines: the Cart stays held back until the exact terms are
      // confirmed.
      const changed = yield* guest.add(second, '1');
      expect(changed.status, changed.text).toBe(200);
      const after = yield* guest.read;
      expect(after.lines.map(({ quantity }) => quantity.amount)).toEqual(['3', '1', '3']);
      expect({ blockers: after.blockers, state: after.state }).toEqual({
        blockers: ['PRICE_RECONFIRMATION'],
        state: 'NOT_READY',
      });
      expect(yield* entry).toMatchObject({ entry: 'NOT_ALLOWED' });
      const confirmed = yield* guest.post('carts/current/price-confirmation', { termsRef: after.termsRef }, after.etag);
      expect(confirmed.status, confirmed.text).toBe(200);
      const ready = yield* guest.read;
      expect({ blockers: ready.blockers, state: ready.state }).toEqual({ blockers: [], state: 'READY' });
      expect(yield* entry).toEqual({ entry: 'ALLOWED', termsRef: ready.termsRef });
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const statesJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* states() {
      const world = yield* makeWorld(accessCase, composed, { ...cartWorldOptions(true), seedByActions: true });
      yield* seedPurchasableByActions(world, { amount: '100', onHand: '25' });
      const cheap = yield* seedSecondProduct(world, { amount: '0.01', onHand: '25' });
      yield* seedVariantQuantityRule(world, { after: 2, unitId: cheap.unitId, variantId: cheap.variantId });
      const bearer = yield* world.accessToken(world.storefront);
      const guest = visitor(world, `marketId=${world.marketId}`, bearer);

      // A Tax that rounds to zero is a stated amount, never an absent one: the Cart states TAX_AMOUNT of zero.
      expect((yield* guest.add(cheap, '1')).status).toBe(200);
      const whole = yield* guest.get('carts/current');
      expect(whole.status, whole.text).toBe(200);
      const view = decodeRead(whole.text);
      expect(view.amounts?.total).toBe('0.01');
      expect(view.amounts?.tax?.kind).toBe('TAX_AMOUNT');
      expect(Number(view.amounts?.tax?.amount)).toBe(0);
      expect(view.readiness?.state).toBe('READY');
      // No owner publishes a shipping charge: the Cart states none, is not blocked by one, and its total is the lines.
      const keys = Object.keys(decodeAmountsKeys(whole.text).amounts);
      expect(keys.filter((key) => /ship|deliver|freight/iu.test(key))).toEqual([]);
      expect(
        (view.readiness?.blockers ?? []).map(({ code }) => code).filter((code) => /SHIP|DELIVER/iu.test(code)),
      ).toEqual([]);
      expect(view.amounts?.total).toBe(
        String((view.amounts?.lines ?? []).reduce((sum, { amount }) => sum + Number(amount), 0)),
      );

      // A Payment Term nobody offers is a confirmed absence: refused as an invalid input. The same choice while the
      // owner of the offers cannot be asked is a missing basis: nothing is decided and nothing is called invalid. The Guest
      // session is verified first and by the same owner, so no Cart Action is sent: an outage, not an unconfirmed commit.
      const read = yield* guest.read;
      const absent = yield* guest.post(CHOICES, { kind: 'SET_PAYMENT_TERM', paymentTermId: randomUUID() }, read.etag);
      expect(absent.status, absent.text).toBe(422);
      expect(problemCodeOf(absent.text)).toBe('ACTION_INVALID_INPUT');
      const actions: string[] = [];
      const outage = unavailableOwner(customerContext);
      const basis = yield* during(
        world,
        (call, forward) => {
          const { pathname } = call;
          if (
            pathname.includes('/actions/') &&
            (isOwnerCall(pathname, customerContext) || isOwnerCall(pathname, cart))
          ) {
            actions.push(pathname.replace(/^.*\/actions\//u, ''));
          }
          return outage(call, forward);
        },
        guest.post(CHOICES, { kind: 'SET_PAYMENT_TERM', paymentTermId: randomUUID() }, read.etag),
      );
      expect(basis.status, basis.text).toBe(503);
      expect(problemCodeOf(basis.text)).toBe('ACTION_SERVICE_UNAVAILABLE');
      expect(actions, 'only the Guest session was asked for; the Cart was sent no change').toEqual([
        'issue-guest-session',
      ]);
      const stays = yield* guest.read;
      expect({ etag: stays.etag, termsRef: stays.termsRef }).toEqual({ etag: read.etag, termsRef: read.termsRef });
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '900 seconds' })(
  'the composed pricing journeys, Guest, lines and states',
  (suite) => {
    describe('Guest', () => {
      suite.effect(
        'moves the price of one line with another, changes opposite prices to the same sum, and lets the customer change a Cart held back',
        () => movesJourney,
        1_800_000,
      );
      suite.effect(
        'states a Tax that rounds to zero, no shipping charge, and tells a confirmed absence of an offer from a missing basis',
        () => statesJourney,
        1_800_000,
      );
    });
  },
);
