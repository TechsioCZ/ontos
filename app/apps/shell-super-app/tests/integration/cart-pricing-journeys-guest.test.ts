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
  VariantId,
  decodeAmountsKeys,
  decodeEntry,
  decodeRead,
  sumOf,
  visitor,
} from '../support/cart-pricing-journeys-visitor.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { during, makeWorld, tax, unavailableOwner } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { seedPurchasableByActions } from '../support/owner-seeds.ts';

/*
 * The pricing journeys of E29 (#2000, #1906) through the real D24 route and the real owners, Guest: which selections the
 * Cart sums and which stay independent, a Quantity Tier that one line moves for another, Price Reconfirmation and the
 * choices a Cart holds. The production Shell, Commerce Cart, Customer Context, Catalog, Assortment, Availability, Pricing
 * and TAX run as real processes over one case database; the seeds are the owners' own Actions as the Tenant's staff.
 *
 * SUBSTITUTED (as in the world): the stock (Inventory fixture) and the Assortment rule (Assortment fixture), the staff
 * admission of Pricing's Quantity Tier Action (a second role of the seller company). Not driven: a Set (Availability
 * answers no stated meaning for a Set, #1954), a valid Pricing Quotation (Pricing's Action asks for the Cart's own
 * pricing request, which no caller can build). This world omits Promotion; the enabled path runs in i3.guest-voucher.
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

const selectionJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* selection() {
      const world = yield* makeWorld(accessCase, composed, { ...cartWorldOptions(true), seedByActions: true });
      const stocked = yield* seedPurchasableByActions(world, { amount: '100', onHand: '5' });
      const other = yield* seedSecondProduct(world, { amount: '60', onHand: '25' });
      yield* seedVariantQuantityRule(world, { after: 2, unitId: other.unitId, variantId: other.variantId });
      const bearer = yield* world.accessToken(world.storefront);
      const market = `marketId=${world.marketId}`;
      const guest = visitor(world, market, bearer);

      // The same selection added twice is summed (#1950): three and three would promise six of five in stock, and the
      // sum, not each add, is judged. A third add that stays within five goes through and the Cart holds one line of five.
      const three = yield* guest.add(stocked, '3');
      expect(three.status, three.text).toBe(200);
      const six = yield* guest.add(stocked, '3');
      expect(six.status, 'three and three of five promised').toBe(422);
      expect(problemCodeOf(six.text)).toBe('ACTION_INVALID_INPUT');
      const stillThree = yield* guest.read;
      expect(
        stillThree.lines.map(({ quantity }) => quantity.amount),
        'a refused add changes nothing',
      ).toEqual(['3']);
      const five = yield* guest.add(stocked, '2');
      expect(five.status, five.text).toBe(200);
      const merged = yield* guest.read;
      expect(merged.lines.map(({ quantity }) => quantity.amount)).toEqual(['5']);
      expect(merged.state).toBe('READY');

      // Another Variant is another selection with its own Current price (a Cart of its own: see the report on a Cart
      // that holds two lines).
      const variant = visitor(world, market, bearer);
      const priced = yield* variant.add(other, '2');
      expect(priced.status, priced.text).toBe(200);
      const variantRead = yield* variant.read;
      expect(variantRead.lines.map(({ variantId }) => variantId)).toEqual([other.variantId]);
      expect(variantRead.priced.map(({ amount }) => amount)).toEqual(['120']);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const twoLinesJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* twoLines() {
      const world = yield* makeWorld(accessCase, composed, { ...cartWorldOptions(true), seedByActions: true });
      const first = yield* seedPurchasableByActions(world, { amount: '100', onHand: '25' });
      const second = yield* seedSecondProduct(world, { amount: '60', onHand: '25' });
      yield* seedVariantQuantityRule(world, { after: 2, unitId: second.unitId, variantId: second.variantId });
      const bearer = yield* world.accessToken(world.storefront);
      const guest = visitor(world, `marketId=${world.marketId}`, bearer);

      // Two different Products in one Cart: each is priced as its own line and the total is their sum.
      const addedFirst = yield* guest.add(first, '2');
      expect(addedFirst.status, addedFirst.text).toBe(200);
      const addedSecond = yield* guest.add(second, '3');
      expect(addedSecond.status, addedSecond.text).toBe(200);
      const both = yield* guest.read;
      expect(both.lines.map(({ variantId }) => variantId).toSorted()).toEqual(
        [first.variantId, second.variantId].toSorted(),
      );
      const byVariant = new Map(both.lines.map(({ lineId, variantId }) => [variantId, lineId]));
      const amountOf = (variantId: string) =>
        both.priced.find(({ lineId }) => lineId === byVariant.get(VariantId.make(variantId)))?.amount;
      expect({ first: amountOf(first.variantId), second: amountOf(second.variantId) }).toEqual({
        first: '200',
        second: '180',
      });
      expect(both.total).toBe('380');
      expect({ blockers: both.blockers, state: both.state }).toEqual({ blockers: [], state: 'READY' });

      // One confirmation of the exact terms covers both lines: the terms the Cart read are the ones it enters with.
      const entry = yield* guest.get('carts/current/checkout-entry');
      expect(decodeEntry(entry.text)).toEqual({ entry: 'ALLOWED', termsRef: both.termsRef });

      // A second, independent occurrence of the first Product is a line of its own: three lines, each priced alone.
      const independent = yield* guest.add(first, '1', 'INDEPENDENT');
      expect(independent.status, independent.text).toBe(200);
      const three = yield* guest.read;
      expect(three.lines.map(({ variantId }) => variantId).toSorted()).toEqual(
        [first.variantId, first.variantId, second.variantId].toSorted(),
      );
      expect({ blockers: three.blockers, total: three.total }).toEqual({ blockers: [], total: '480' });
      expect(three.total).toBe(String(sumOf(three.priced.map(({ amount }) => amount))));

      // Removing the lines of the first Product leaves the other priced on its own.
      let held = three;
      for (const { lineId, variantId } of three.lines) {
        if (variantId === VariantId.make(first.variantId)) {
          const removed = yield* guest.remove(lineId, held.etag);
          expect(removed.status, removed.text).toBe(204);
          held = yield* guest.read;
        }
      }
      expect(held.lines.map(({ variantId }) => variantId)).toEqual([second.variantId]);
      expect({ priced: held.priced.map(({ amount }) => amount), total: held.total }).toEqual({
        priced: ['180'],
        total: '180',
      });
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const tierJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* tiers() {
      const world = yield* makeWorld(accessCase, composed, { ...cartWorldOptions(true), seedByActions: true });
      const line = yield* seedPurchasableByActions(world, { amount: '100', onHand: '25' });
      yield* grantTierActions(world);
      const bearer = yield* world.accessToken(world.storefront);
      const guest = visitor(world, `marketId=${world.marketId}`, bearer);

      // Three of the selection at the base price; the Cart's own adds are accepted at the price they answer.
      expect((yield* guest.add(line, '3')).status).toBe(200);
      const base = yield* guest.read;
      expect({ blockers: base.blockers, priced: base.priced.map(({ amount }) => amount), state: base.state }).toEqual({
        blockers: [],
        priced: ['300'],
        state: 'READY',
      });
      // A Tier of four a unit at 80 is not reached by three: nothing moves for the Cart.
      const defined = yield* defineTier(world, { ...line, amount: '80', threshold: '4' });
      const notReached = yield* guest.read;
      expect({ blockers: notReached.blockers, termsRef: notReached.termsRef, total: notReached.total }).toEqual({
        blockers: [],
        termsRef: base.termsRef,
        total: '300',
      });
      // One more of the same selection (the Cart's own change) reaches the Tier: all four cost 80, and the Cart took the price.
      expect((yield* guest.add(line, '1')).status).toBe(200);
      const reached = yield* guest.read;
      expect({
        blockers: reached.blockers,
        lines: reached.lines.map(({ quantity }) => quantity.amount),
        priced: reached.priced.map(({ amount }) => amount),
      }).toEqual({ blockers: [], lines: ['4'], priced: ['320'] });
      // The Tier's value rises at its owner while the Cart is held: price UP needs the exact terms confirmed.
      yield* reviseTierValue(world, defined, '95');
      const up = yield* guest.read;
      expect(up.blockers).toContain('PRICE_RECONFIRMATION');
      expect(up.priced.map(({ amount }) => amount)).toEqual(['380']);
      expect(up.termsRef).not.toBe(reached.termsRef);
      const entry = Effect.map(guest.get('carts/current/checkout-entry'), ({ text }) => decodeEntry(text));
      expect(yield* entry).toMatchObject({ entry: 'NOT_ALLOWED' });
      const confirmed = yield* guest.post('carts/current/price-confirmation', { termsRef: up.termsRef }, up.etag);
      expect(confirmed.status, confirmed.text).toBe(200);
      const afterUp = yield* guest.read;
      expect({ blockers: afterUp.blockers, state: afterUp.state, termsRef: afterUp.termsRef }).toEqual({
        blockers: [],
        state: 'READY',
        termsRef: up.termsRef,
      });
      expect(yield* entry).toEqual({ entry: 'ALLOWED', termsRef: up.termsRef });

      // A choice the Cart does not need: no Payment Term is selected and clearing it is accepted; an explicit Payment Term
      // nobody offers is refused and the Cart stays as it was.
      const before = yield* guest.read;
      const cleared = yield* guest.post(CHOICES, { kind: 'CLEAR_PAYMENT_TERM' }, before.etag);
      expect(cleared.status, cleared.text).toBe(200);
      const held = yield* guest.read;
      const invalid = yield* guest.post(CHOICES, { kind: 'SET_PAYMENT_TERM', paymentTermId: randomUUID() }, held.etag);
      expect(invalid.status, invalid.text).toBe(422);
      expect(problemCodeOf(invalid.text)).toBe('ACTION_INVALID_INPUT');
      const stays = yield* guest.read;
      expect({ etag: stays.etag, termsRef: stays.termsRef }).toEqual({ etag: held.etag, termsRef: held.termsRef });

      // Without Promotion installed the Guest cannot look up a Voucher Code (#1957, #1808).
      const code = yield* guest.post(
        CHOICES,
        { kind: 'ENTER_VOUCHER_CODE', target: { kind: 'CART' }, voucherCode: 'E29-NONE' },
        stays.etag,
      );
      expect(code.status, code.text).toBe(403);

      // Tax and total: one Pricing Result in CZK, the merchandise Tax stated from TAX and the total the sum of the lines.
      const whole = yield* guest.get('carts/current');
      const { amounts } = decodeRead(whole.text);
      expect(amounts?.total).toBe(String(sumOf((amounts?.lines ?? []).map(({ amount }) => amount))));
      expect(amounts?.tax?.kind).toBe('TAX_AMOUNT');
      expect(Number(amounts?.tax?.amount)).toBeCloseTo(Number(amounts?.total) * 0.21, 2);
      expect(decodeAmountsKeys(whole.text).amounts['currencyCode']).toBe('CZK');
      // TAX out: the Cart never states a Tax of zero for it (a valid zero is a stated amount, an outage states nothing).
      const outage = yield* during(world, unavailableOwner(tax), guest.get('carts/current'));
      expect(outage.status, outage.text).toBe(200);
      const outageView = decodeRead(outage.text);
      expect(outageView.amounts?.tax, 'no Tax is stated, not even a zero').toBeUndefined();
      expect(outageView.readiness?.state).toBe('UNVERIFIABLE');
      expect(outageView.readiness?.blockers).toContainEqual({ code: 'TAX', outcome: 'UNVERIFIABLE' });
      // A missing shipping is never shown as a zero: no shipping amount is stated at all.
      expect(
        Object.keys(decodeAmountsKeys(whole.text).amounts).filter((key) => /ship|deliver|freight/iu.test(key)),
      ).toEqual([]);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '900 seconds' })(
  'the composed pricing journeys, Guest',
  (suite) => {
    describe('Guest', () => {
      suite.effect(
        'sums one selection against its stock, refuses three and three of five, and prices another Variant on its own',
        () => selectionJourney,
        1_800_000,
      );
      suite.effect(
        'prices two lines of one Cart on their own, sums them, confirms them once and removes one',
        () => twoLinesJourney,
        1_800_000,
      );
      suite.effect(
        'moves a Quantity Tier with the sum of one selection and needs the exact terms confirmed for it, up and down',
        () => tierJourney,
        1_800_000,
      );
    });
  },
);
