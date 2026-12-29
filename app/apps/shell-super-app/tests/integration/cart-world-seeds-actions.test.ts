import { randomUUID } from 'node:crypto';

import { StorefrontCartReadResponseSchema } from '@app/commerce-storefront-api-contracts/carts';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeAuthenticationService } from '../../api/auth/service.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { problemCodeOf } from '../support/cart-visibility-world.ts';
import type { AddedLine } from '../support/commerce-storefront-cart-journey-kit.ts';
import { addBodyOf, decodeAdded, exerciseCart, platform } from '../support/commerce-storefront-cart-journey-kit.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import {
  diagnostics,
  during,
  expectProblem,
  makeWorld,
  productRequests,
  promotion,
  tax,
  unavailableOwner,
} from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { seedSecondMarket } from '../support/commerce-storefront-second-market.ts';
import { customerConfigurationId } from '../support/commerce-storefront-availability.ts';
import { assortmentPolicyOf } from '../support/commerce-storefront-products.ts';
import { seedInventoryStockByActions, shareStockBySql } from '../support/inventory-seeds-actions.ts';
import {
  definePrices,
  initializeCartPopulationAuthority,
  seedCartVoucherByActions,
  seedCatalogProductByActions,
  seedCommerceQuantityRuleByActions,
  seedPurchasableByActions,
  seedPurchaseCurrencyByActions,
  seedSupportedCurrency,
  seedTaxStateByActions,
  staffOf,
} from '../support/owner-seeds.ts';

/*
 * First milestone of the owner-Action seeds (E29 #1906, lane B): a Product a Guest can buy, whose Storefront application,
 * client binding, Market, TAX state, Cart population authority, Pricing currency and Current price and the Catalog tax
 * category the world wrote by calling its owners' own Actions through the Shell as the Tenant's staff (12 Actions, recorded by
 * Core as the staff Principal's invocations). NOT yet SQL-free: three groups have no usable public Action and stay the
 * owners' own fixtures (Assortment's PURCHASE Rule and its Binding, Customer Context currency and Quantity rule, Inventory stock);
 * see `owner-seeds.ts` for each gap. The proof is the Guest's own add and read through the real edge.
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

const guestBuysAProductSeededByActions = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* guest() {
      const world = yield* makeWorld(accessCase, composed, { ...cartWorldOptions(true), seedByActions: true });
      const purchase = yield* seedPurchasableByActions(world);
      const bearer = yield* world.accessToken(world.storefront);
      const market = `marketId=${world.marketId}`;

      const empty = yield* world.storefrontCall({ bearer, path: `carts/current?${market}` });
      expect({ status: empty.status, text: empty.text }).toMatchObject({
        status: 200,
        text: '{"state":"NO_OPEN_CART"}',
      });

      const added = { productId: purchase.productId, unitId: purchase.unitId, variantId: purchase.variantId };
      const idempotencyKey = randomUUID();
      const add = yield* world.storefrontCall({
        bearer,
        body: addBodyOf(added, '2'),
        idempotencyKey,
        path: `carts/current/lines?${market}`,
      });
      expect(add.status, add.text).toBe(200);
      // The visitor reads the line back, a same-key retry answers the stored reply, another intent under the key is
      // refused, the Quantity changes and the line is removed.
      yield* exerciseCart(world, { added, firstSend: { bearer }, idempotencyKey, market, reply: add.text });

      // The staff's Actions are recorded by Core as the staff Principal's own invocations.
      const staffPrincipalId = (yield* accessCase.scopeFor('member')).principalId;
      const [recorded] = yield* accessCase.admin
        .unsafe<{ readonly total: number }>(
          `select count(*)::int as total from core.action_invocations where principal_id = '${staffPrincipalId}'`,
        )
        .pipe(Effect.orDie);
      expect(recorded?.total ?? 0).toBeGreaterThanOrEqual(12);
      // The Product itself is Catalog's: its Type, Variant axis, confirmed Variant, Unit, Category and activation were
      // written by Catalog's own Actions, not by a SQL fixture.
      const [catalogActions] = yield* accessCase.admin
        .unsafe<{ readonly total: number }>(
          `select count(distinct action_key)::int as total from core.action_invocations
           where principal_id = '${staffPrincipalId}' and action_key like 'commerce.catalog.%'`,
        )
        .pipe(Effect.orDie);
      expect(catalogActions?.total ?? 0).toBeGreaterThanOrEqual(15);
      // The company's currency policy and Quantity rule are Customer Context's own revisions, written by its Actions.
      const [policyActions] = yield* accessCase.admin
        .unsafe<{ readonly total: number }>(
          `select count(distinct action_key)::int as total from core.action_invocations
           where principal_id = '${staffPrincipalId}' and action_key like 'commerce.customer-context.administer-%'`,
        )
        .pipe(Effect.orDie);
      expect(policyActions?.total ?? 0).toBe(2);
      // The Product's VISIBILITY Rule is Assortment's own Action as the API key, and its Binding to the Market and the
      // Storefront application is Assortment's own Action as the staff member's signed-in SESSION (Storefront Registry proves
      // a staff member's proposed Binding for a session alone).
      const assortmentActions = yield* accessCase.admin
        .unsafe<{ readonly action_key: string; readonly auth_method: string | null; readonly status: string }>(
          `select action_key, auth_method, status from core.action_invocations
           where principal_id = '${staffPrincipalId}' and action_key like 'commerce.assortment.%' order by action_key`,
        )
        .pipe(Effect.orDie);
      expect(assortmentActions).toEqual([
        { action_key: 'commerce.assortment.create-applicability-binding', auth_method: 'session', status: 'succeeded' },
        { action_key: 'commerce.assortment.create-rule', auth_method: 'api_key', status: 'succeeded' },
      ]);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const decodeCart = Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontCartReadResponseSchema));
const heldCart = (text: string) =>
  decodeCart(text).pipe(
    Effect.flatMap((cart) =>
      cart.state === 'OPEN_CART'
        ? Effect.succeed(cart)
        : Effect.die('The Guest lost the Cart after applying the Voucher'),
    ),
  );

// A lost answer is not another discount. Neither a stale change nor an unverifiable read may overwrite the choice.
const exerciseVoucher = Effect.fn('OwnerSeeds.exerciseVoucher')(function* exerciseVoucher(
  world: World,
  bearer: string,
  purchase: AddedLine,
  voucher: { readonly code: string; readonly voucherId: string },
) {
  const market = `marketId=${world.marketId}`;
  const added = yield* world.storefrontCall({
    bearer,
    body: addBodyOf(purchase, '2'),
    idempotencyKey: randomUUID(),
    path: `carts/current/lines?${market}`,
  });
  expect(added.status, 'add before applying the Voucher').toBe(200);
  const first = yield* decodeAdded(added.text);
  expect(first.guest).toBeDefined();
  const holder = { bearer, guestSession: first.guest?.guestSessionRef };
  const choice = {
    ...holder,
    body: { kind: 'ENTER_VOUCHER_CODE', target: { kind: 'CART' }, voucherCode: voucher.code },
    idempotencyKey: randomUUID(),
    ifMatch: added.headers.get('etag') ?? '',
    path: `carts/current/choices?${market}`,
  };
  expect(choice.ifMatch).toBe('"1"');
  for (const step of ['apply', 'retry after a lost reply']) {
    const reply = yield* world.storefrontCall(choice);
    expect({ code: problemCodeOf(reply.text), status: reply.status }, step).toEqual({ code: '', status: 200 });
    const { cartId, outcome, revision } = yield* decodeAdded(reply.text);
    expect({ outcome, revision, sameCart: cartId === first.cartId }, step).toEqual({
      outcome: 'UPDATED',
      revision: 2,
      sameCart: true,
    });
    expect(reply.headers.get('etag'), step).toBe('"2"');
    expect(reply.text.includes(voucher.code)).toBe(false);
  }
  const clear = { ...choice, body: { kind: 'CLEAR_CART_VOUCHER' } };
  const conflict = yield* world.storefrontCall(clear);
  expect(conflict.status).toBe(422);
  expect(problemCodeOf(conflict.text)).toBe('ACTION_IDEMPOTENCY_CONFLICT');
  const stale = yield* world.storefrontCall({ ...clear, idempotencyKey: randomUUID() });
  expect(stale.status).toBe(412);
  expect(problemCodeOf(stale.text)).toBe('ACTION_REVISION_CONFLICT');

  const read = world.storefrontCall({ ...holder, path: `carts/current?${market}` });
  for (const owner of [promotion, tax, undefined] as const) {
    const reply = yield* owner === undefined ? read : during(world, unavailableOwner(owner), read);
    expect(reply.status, owner ?? 'recovery').toBe(200);
    expect(reply.headers.get('etag')).toBe('"2"');
    expect(reply.text.includes(voucher.code)).toBe(false);
    const cart = yield* heldCart(reply.text);
    expect(cart.revision).toBe(2);
    expect(cart.choices?.vouchers?.cartVoucherId).toBe(voucher.voucherId);
    if (owner === undefined) {
      expect(cart.readiness.state).toBe('READY');
      expect(cart.amounts?.total).toBe('180');
      expect(cart.amounts?.tax).toEqual({
        amount: expect.stringMatching(/^37\.80*$/u),
        currencyCode: 'CZK',
        kind: 'TAX_AMOUNT',
      });
      expect(cart.amounts?.voucher).toEqual({
        discount: { amount: '24.2', amountBasis: 'GROSS', currencyCode: 'CZK' },
        kind: 'APPLIED',
      });
    } else {
      expect(cart.readiness.state, owner).toBe('UNVERIFIABLE');
      expect(cart.amounts, owner).toBeUndefined();
    }
  }
});

const anotherMarketAndAVoucherSeededByActions = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* choice() {
      const world = yield* makeWorld(accessCase, composed, {
        ...cartWorldOptions(true, false, true),
        seedByActions: true,
      });
      const purchase = yield* seedPurchasableByActions(world);
      const staff = yield* staffOf(world);
      const code = 'E29-WORLD-10';
      const { voucherId } = yield* seedCartVoucherByActions(staff, {
        code,
        legalEntityId: world.companyA,
        marketId: world.marketId,
      });
      const bearer = yield* world.accessToken(world.storefront);
      yield* exerciseVoucher(world, bearer, purchase, { code, voucherId });
      const second = yield* seedSecondMarket(accessCase, {
        businessCode: 'E29_SECOND',
        sellingLegalEntityId: world.companyA,
        staff,
        storefrontAppId: world.storefrontAppId,
        tenantId: world.tenantA,
      });
      // With two eligible Markets the visitor must choose one: the Market Catalog Action made the second one eligible.
      expect(second.marketId).not.toBe(world.marketId);
      const chosen = yield* productRequests(world, bearer).price(
        purchase.productId,
        purchase.variantId,
        `locale=en&quantity=2&unitId=${purchase.unitId}`,
      );
      yield* expectProblem(world, chosen, 409, 'MARKET_SELECTION_REQUIRED');
      const staffPrincipalId = (yield* accessCase.scopeFor('member')).principalId;
      const [recorded] = yield* accessCase.admin
        .unsafe<{ readonly total: number }>(
          `select count(distinct action_key)::int as total from core.action_invocations
           where principal_id = '${staffPrincipalId}'
             and action_key in ('commerce.promotion.create-promotion-draft', 'commerce.promotion.publish-promotion',
                                'commerce.promotion.provision-voucher', 'commerce.promotion.set-cart-ranking')
             and status = 'succeeded'`,
        )
        .pipe(Effect.orDie);
      expect(recorded?.total ?? 0).toBe(4);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

/*
 * The Inventory stock written by Inventory's own Actions (E29 #1906, lane w95): the same purchasable Product as above, but its stock
 * is no SQL fixture. The world's other facts are called exactly as `seedPurchasableByActions` does, minus its SQL stock,
 * and `seedInventoryStockByActions` selects OntOS WMS, registers the Stock Item, binds it to the Variant, creates
 * the Location and Position, and records the warehouse opening count. Availability reads Inventory's applied count.
 */
const guestBuysAProductWhoseStockInventoryActionsWrote = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* guest() {
      const world = yield* makeWorld(accessCase, composed, { ...cartWorldOptions(true), seedByActions: true });
      const staff = yield* staffOf(world);
      const { companyA: legalEntityId, marketId, tenantA: tenantId } = world;
      const authority = yield* initializeCartPopulationAuthority(staff);
      yield* seedTaxStateByActions(staff, { nonPayerCompanyId: world.siblingCompany, payerCompanyId: legalEntityId });
      const { productId, unitId, variantId } = yield* seedCatalogProductByActions(staff, {
        cartPopulationGeneration: authority.generation,
        taxCategory: 'cz-standard-goods',
        tenantId,
      });
      yield* seedSupportedCurrency(staff, { currencyCode: 'CZK' });
      yield* seedPurchaseCurrencyByActions(staff, { currencyCode: 'CZK', legalEntityId });
      const bind = yield* assortmentPolicyOf(accessCase, {
        legalEntityId,
        marketId,
        storefrontApplicationId: world.applicationId,
        tenantId,
      });
      yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
      yield* bind({ effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);
      yield* definePrices(staff, {
        currencyCode: 'CZK',
        legalEntityId,
        marketId,
        tenantId,
        variants: [{ amount: '100', productId, unitId, variantId }],
      });
      yield* seedCommerceQuantityRuleByActions(staff, { legalEntityId, marketIds: [marketId], tenantId, unitId });
      const stock = yield* seedInventoryStockByActions(world, {
        customerConfigurationId,
        tenantId,
        unitId,
        variants: [{ onHand: '5', productId, variantId }],
      });
      expect(stock.positionIds).toHaveLength(1);
      // The one relation Inventory's Action cannot yet write (no Commerce scope validator): see `shareStockBySql`.
      yield* shareStockBySql(accessCase, {
        configurationId: stock.configurationId,
        customerConfigurationId,
        legalEntityId,
        marketId,
        positionIds: stock.positionIds,
        storefrontAppId: world.storefrontAppId,
        tenantId,
      });

      const bearer = yield* world.accessToken(world.storefront);
      const market = `marketId=${world.marketId}`;
      const added = { productId, unitId, variantId };
      // 5 units are on hand: Availability, asking Inventory through its public read, supports 2 and refuses 9.
      const add = yield* world.storefrontCall({
        bearer,
        body: addBodyOf(added, '2'),
        idempotencyKey: randomUUID(),
        path: `carts/current/lines?${market}`,
      });
      expect(add.status, add.status === 200 ? '' : `${add.text}\n${yield* diagnostics(world)}`).toBe(200);
      const tooMany = yield* world.storefrontCall({
        bearer,
        body: addBodyOf(added, '9'),
        idempotencyKey: randomUUID(),
        path: `carts/current/lines?${market}`,
      });
      expect(tooMany.status, tooMany.text).toBe(422);

      // Every Inventory fact but the sharing relation is Inventory's own Action invocation of the staff Principal, and no
      // Reservation was made by the Availability decision.
      const staffPrincipalId = (yield* accessCase.scopeFor('member')).principalId;
      const actions = yield* accessCase.admin
        .unsafe<{ readonly action_key: string }>(
          `select action_key from core.action_invocations
           where principal_id = '${staffPrincipalId}' and action_key like 'commerce.inventory.%' and status = 'succeeded'
           order by action_key`,
        )
        .pipe(Effect.orDie);
      expect(actions.map(({ action_key }) => action_key)).toEqual([
        'commerce.inventory.create-stock-location',
        'commerce.inventory.establish-catalog-to-stock-binding',
        'commerce.inventory.establish-stock-position',
        'commerce.inventory.record-opening-count',
        'commerce.inventory.register-stock-item',
        'commerce.inventory.select-inventory-backend',
      ]);
      // Inventory has applied the warehouse count to the Position, not just recorded evidence.
      const [position] = yield* accessCase.admin
        .unsafe<{ readonly amount: string; readonly state: string }>(
          `select on_hand_state as state, trim_scale(on_hand_amount)::text as amount from inventory.stock_positions`,
        )
        .pipe(Effect.orDie);
      expect(position).toEqual({ amount: '5', state: 'CURRENT' });
      const [rows] = yield* accessCase.admin
        .unsafe<{ readonly eligibilities: number; readonly reservations: number }>(
          `select (select count(*) from inventory.stock_sharing_eligibilities)::int as eligibilities,
                  (select count(*) from inventory.reservation_create_effects)::int as reservations`,
        )
        .pipe(Effect.orDie);
      expect(rows).toEqual({ eligibilities: 1, reservations: 0 });
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'the composed world seeded by the owners own Actions',
  (suite) => {
    suite.effect(
      'lets a Guest add a Product, whose every owner fact (price, stock, Assortment, tax category, Quantity rule) was written by an owner Action',
      () => guestBuysAProductSeededByActions,
      1_200_000,
    );
    suite.effect(
      'offers the visitor a Market choice once a second Market was created by Market Catalog Actions, and holds a Voucher Promotion published by its own Actions',
      () => anotherMarketAndAVoucherSeededByActions,
      1_200_000,
    );
    suite.effect(
      'lets a Guest add a Product whose stock (backend, Stock Item, binding, Location, Position, ON_HAND) was written by Inventory Actions',
      () => guestBuysAProductWhoseStockInventoryActionsWrote,
      1_200_000,
    );
  },
);
