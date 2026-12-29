import { randomUUID } from 'node:crypto';

import { Layer, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  buyerWorldOptions,
  declareBuyerVatStatus,
  revokeCounterpartyPermission,
  seedB2bPurchasable,
  seedB2bStorefront,
  seedBuyers,
} from '../support/commerce-storefront-cart-buyer.ts';
import { counterpartyGrantOf } from '../support/commerce-storefront-cart-fixtures.ts';
import {
  addBodyOf,
  decodeHeld,
  exerciseCart,
  expectPricedAndVerified,
  platform,
  recordingInterceptor,
  seeded,
  trail,
} from '../support/commerce-storefront-cart-journey-kit.ts';
import { assignedPortalRoles } from '../support/commerce-storefront-real-roles.ts';
import { expectBuyerRoles } from '../support/commerce-storefront-real-roles-expect.ts';
import { during, makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import type { OwnerCall } from '../support/commerce-storefront-cart-journey-kit.ts';
import type { ShellInterceptor } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The Counterparty Buyer's journey on the composed world (E29, #1906, #1933): the production Shell and edge with the B2B
 * Storefront application, the B2B Market, a Counterparty of the company with two Buyers holding `counterparty.cart.read`,
 * `counterparty.purchase.prepare` and `counterparty.profile.read`, and the Counterparty's VAT status declared through TAX's
 * own service; Cart, TAX, Customer Context, Market Catalog, Catalog, Assortment, Availability, Pricing and Payment Term
 * Catalog run as real processes over one case database.
 *
 * It runs to the end: both Buyers' empty reads, the first Buyer's add after the four owners' admission (Assortment ELIGIBLE,
 * Availability, the Price Group resolution of the Counterparty, Pricing, TAX showing NET for a declared VAT payer, the
 * Cart's verification and its own Action), the second Buyer's separation (no Cart of the first Buyer is read or changed),
 * the Checkout entry while the Cart stays OPEN, read back, same-key retry, conflict, change and removal, a NON_PAYER
 * Counterparty shown GROSS, a right revoked between the admission and the write (the write is refused), and a revoked read
 * right (that Buyer alone is refused).
 *
 * The Assortment rule of the world is bound for the B2B Channel (an earlier version bound it for B2C, so the Buyer's
 * candidate had no rule and Assortment answered INDETERMINATE: the defect was the seed, not the holder reference).
 */
const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

/** What a Buyer's add asks of the owners, answered for real, and the display mode TAX states by the declared VAT status. */
const expectBuyerAdd = (calls: readonly OwnerCall[], displayMode: 'GROSS' | 'NET') =>
  Effect.gen(function* buyerAdd() {
    expect(
      calls
        .filter(({ path }) => path.endsWith('admit-purchase-candidate'))
        .map(({ owner, status }) => `${owner}:${status}`)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(['assortment:200', 'availability:200', 'pricing:200', 'tax:200']);
    const eligibility = calls.find(({ path }) => path.endsWith('issue-purchase-eligibility'));
    expect(eligibility?.status).toBe(200);
    expect(eligibility?.body, "Assortment decides the Buyer's PURCHASE for the exact candidate").toContain(
      '"outcome":"ELIGIBLE"',
    );
    expect(calls.some(({ path }) => path.endsWith('current-availability'))).toBe(true);
    const priceGroup = calls.filter(({ path }) => path.endsWith('purchase-price-group-resolution'));
    expect(priceGroup.length > 0 && priceGroup.every(({ status }) => status === 200)).toBe(true);
    yield* expectPricedAndVerified(calls);
    expect(
      calls.find(({ path }) => path.endsWith('purchase-purpose-tax-verification'))?.body,
      "TAX's own declaration of the Counterparty's VAT status decides the display mode",
    ).toContain(`"displayMode":"${displayMode}"`);
  });

/** The Checkout entry the edge allowed and the Cart owner answered ENTER, while the Cart stays OPEN. */
const expectEntryAllowed = (entry: { readonly status: number; readonly text: string }, calls: readonly OwnerCall[]) =>
  Effect.sync(() => {
    expect({ body: entry.text.includes('"entry":"ALLOWED"'), status: entry.status }, entry.text).toEqual({
      body: true,
      status: 200,
    });
    const ownerEntry = calls.find(({ path }) => path.endsWith('reads/checkout-entry'));
    expect(ownerEntry?.status).toBe(200);
    expect(ownerEntry?.body, 'the Cart owner answered ENTER').toContain('ENTER');
  });

const buyerJourney = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* buyer() {
      const world = yield* makeWorld(accessCase, composed, buyerWorldOptions(accessCase));
      const b2b = yield* seedB2bStorefront(accessCase, world);
      const purchase = yield* seeded(accessCase, world, { additionalMarketIds: [b2b.marketId] });
      yield* seedB2bPurchasable(accessCase, world, {
        ...purchase,
        applicationId: b2b.applicationId,
        marketId: b2b.marketId,
      });
      const buyers = yield* seedBuyers(accessCase, world);
      const declared = yield* declareBuyerVatStatus(accessCase, {
        counterpartyRef: buyers.counterpartyId,
        legalEntityId: world.companyA,
        status: 'VAT_PAYER',
        tenantId: world.tenantA,
      });
      expect(declared, "TAX records the Counterparty's declared VAT status").toMatchObject({
        result: { _tag: 'RECORDED', created: true },
      });
      // Core itself assigned each Buyer's roles at the owner's grants, in the company of the Counterparty alone.
      yield* expectBuyerRoles(accessCase, world, buyers.first.principalId);
      yield* expectBuyerRoles(accessCase, world, buyers.second.principalId);
      const traced = yield* trail(world);
      const bearer = yield* world.accessToken(b2b.client ?? world.storefront);
      const market = `marketId=${b2b.marketId}&subject=${buyers.counterpartyId}`;
      const as = (cookie: string) => ({ bearer, channel: 'B2B' as const, cookie });
      const first = as(yield* signIn(world, buyers.first.email));
      const second = as(yield* signIn(world, buyers.second.email));
      const read = (caller: typeof first) => world.storefrontCall({ ...caller, path: `carts/current?${market}` });

      // 1. Both Buyers read their own, empty Cart: the Counterparty grant is the owner's own `grant_access` record.
      for (const caller of [first, second]) {
        const empty = yield* read(caller);
        expect({ status: empty.status, text: empty.text }).toMatchObject({
          status: 200,
          text: '{"state":"NO_OPEN_CART"}',
        });
      }

      // 2. The first Buyer's add: the four owners admit the Buyer's first hop, then Assortment, Availability, the Price Group
      //    resolution, Pricing, TAX (the Counterparty's declared VAT status) and the Cart's verification run for real.
      traced.reset();
      const added = { productId: purchase.productId, unitId: purchase.unitId, variantId: purchase.variantId };
      const idempotencyKey = randomUUID();
      const add = yield* world.storefrontCall({
        ...first,
        body: addBodyOf(added, '2'),
        idempotencyKey,
        path: `carts/current/lines?${market}`,
      });
      expect(add.status, add.text).toBe(200);
      yield* expectBuyerAdd(traced.calls, 'NET');
      const held = yield* decodeHeld((yield* read(first)).text);
      expect({ lines: held.lines?.length, revision: held.revision, state: held.state }).toEqual({
        lines: 1,
        revision: 1,
        state: 'OPEN_CART',
      });

      // 3. Separation of purchases: the second Buyer of the same company reads no Cart of the first Buyer and cannot change
      //    its line with the line identity or the revision the first Buyer's read states (not found, nothing disclosed).
      const firstRead = yield* read(first);
      const firstLine = held.lines?.[0]?.lineId ?? '';
      expect((yield* read(second)).text, "the second Buyer holds no Cart; the first Buyer's is not read").toBe(
        '{"state":"NO_OPEN_CART"}',
      );
      const foreign = yield* world.storefrontCall({
        ...second,
        body: { quantity: { amount: '9', unitId: purchase.unitId } },
        idempotencyKey: randomUUID(),
        ifMatch: firstRead.headers.get('etag') ?? '',
        method: 'PATCH',
        path: `carts/current/lines/${firstLine}?${market}`,
      });
      expect({ code: foreign.text.includes('CUSTOMER_DATA_NOT_FOUND'), status: foreign.status }, foreign.text).toEqual({
        code: true,
        status: 404,
      });
      const unchanged = yield* decodeHeld((yield* read(first)).text);
      expect({ amount: unchanged.lines?.[0]?.quantity.amount, revision: unchanged.revision }).toEqual({
        amount: '2',
        revision: 1,
      });

      // 4. The Checkout entry: the Cart owner answers while the Cart stays OPEN.
      traced.reset();
      const entry = yield* world.storefrontCall({ ...first, path: `carts/current/checkout-entry?${market}` });
      yield* expectEntryAllowed(entry, traced.calls);
      const afterEntry = yield* decodeHeld((yield* read(first)).text);
      expect({ revision: afterEntry.revision, state: afterEntry.state }, 'the entry leaves the Cart OPEN').toEqual({
        revision: 1,
        state: 'OPEN_CART',
      });

      // 5. Read back, retry, conflict, change, remove.
      // The shared lifecycle presents what a Guest or Retail caller presents; a Buyer also names the B2B Channel.
      const buyerWorld: typeof world = {
        ...world,
        storefrontCall: (request) => world.storefrontCall({ channel: 'B2B', ...request }),
      };
      yield* exerciseCart(buyerWorld, {
        added,
        firstSend: first,
        idempotencyKey,
        market,
        reply: add.text,
      });

      // 6. A Counterparty whose declared VAT status is NON_PAYER: its Buyer's candidate is shown GROSS by TAX.
      const other = yield* seedBuyers(accessCase, world);
      const declaredNonPayer = yield* declareBuyerVatStatus(accessCase, {
        counterpartyRef: other.counterpartyId,
        legalEntityId: world.companyA,
        status: 'NON_PAYER',
        tenantId: world.tenantA,
      });
      expect(declaredNonPayer).toMatchObject({ result: { _tag: 'RECORDED', created: true } });
      const nonPayer = as(yield* signIn(world, other.first.email));
      traced.reset();
      const grossAdd = yield* world.storefrontCall({
        ...nonPayer,
        body: addBodyOf(added, '1'),
        idempotencyKey: randomUUID(),
        path: `carts/current/lines?marketId=${b2b.marketId}&subject=${other.counterpartyId}`,
      });
      expect(grossAdd.status, grossAdd.text).toBe(200);
      yield* expectBuyerAdd(traced.calls, 'GROSS');

      // 7. The second Buyer's right to prepare a purchase is revoked between the owners' admission and the Cart's write:
      //    the write is stopped, no Cart exists, and the first Buyer's Cart is not touched.
      const prepare = yield* counterpartyGrantOf(accessCase, {
        code: 'counterparty.purchase.prepare',
        principalId: buyers.second.principalId,
        tenantId: world.tenantA,
      });
      expect(prepare?.lifecycle).toBe('ACTIVE');
      const recorded = recordingInterceptor(traced.calls);
      const revokeBeforeWrite: ShellInterceptor = (call, forward) =>
        call.pathname.endsWith('reads/verify-purchase-candidate')
          ? revokeCounterpartyPermission(accessCase, {
              administrator: buyers.administrator,
              counterpartyId: buyers.counterpartyId,
              legalEntityId: world.companyA,
              permissionCode: 'counterparty.purchase.prepare',
              principalId: buyers.second.principalId,
              tenantId: world.tenantA,
            }).pipe(Effect.andThen(recorded(call, forward)))
          : recorded(call, forward);
      traced.reset();
      const stopped = yield* during(
        world,
        revokeBeforeWrite,
        world.storefrontCall({
          ...second,
          body: addBodyOf(added, '1'),
          idempotencyKey: randomUUID(),
          path: `carts/current/lines?${market}`,
        }),
      );
      expect({ code: stopped.text.includes('ACTION_PERMISSION_DENIED'), status: stopped.status }, stopped.text).toEqual(
        {
          code: true,
          status: 403,
        },
      );
      expect(
        traced.calls.some(({ path }) => path.endsWith('actions/add-cart-item')),
        'the Cart writes nothing',
      ).toBe(false);
      expect((yield* read(second)).text, 'the stopped write left no Cart').toBe('{"state":"NO_OPEN_CART"}');

      // 8. The right to read alone is revoked for the second Buyer through the owner's own routine: that Buyer is refused,
      //    the first Buyer still reads.
      const grant = yield* counterpartyGrantOf(accessCase, {
        code: 'counterparty.cart.read',
        principalId: buyers.second.principalId,
        tenantId: world.tenantA,
      });
      expect(grant?.lifecycle).toBe('ACTIVE');
      yield* revokeCounterpartyPermission(accessCase, {
        administrator: buyers.administrator,
        counterpartyId: buyers.counterpartyId,
        legalEntityId: world.companyA,
        permissionCode: 'counterparty.cart.read',
        principalId: buyers.second.principalId,
        tenantId: world.tenantA,
      });
      const refused = yield* read(second);
      expect({ status: refused.status, text: refused.text }).toMatchObject({ status: 403 });
      expect((yield* read(first)).status).toBe(200);

      // 9. The roles follow the grant rows: one right revoked leaves the roles the other rows hold (the owner's own rule
      //    refuses by Permission), the last revoked right ends every role of that Buyer and no other Buyer's.
      expect(
        (yield* assignedPortalRoles(accessCase, buyers.second.principalId)).length,
        'one remaining grant row still holds the roles',
      ).toBeGreaterThan(0);
      yield* revokeCounterpartyPermission(accessCase, {
        administrator: buyers.administrator,
        counterpartyId: buyers.counterpartyId,
        legalEntityId: world.companyA,
        permissionCode: 'counterparty.profile.read',
        principalId: buyers.second.principalId,
        tenantId: world.tenantA,
      });
      expect(
        yield* assignedPortalRoles(accessCase, buyers.second.principalId),
        'every role of the Buyer ended',
      ).toEqual([]);
      yield* expectBuyerRoles(accessCase, world, buyers.first.principalId);
    }).pipe(Effect.orDie),
  ),
);

it.layer(Layer.merge(accessAdminTemplateLayer, platform), { excludeTestServices: true, timeout: '300 seconds' })(
  'the composed Counterparty Buyer Cart journey',
  (suite) => {
    describe('Counterparty Buyer', () => {
      suite.effect(
        'adds, reads back, retries, changes and removes a line after the four owners admitted the Buyer, separates the second Buyer, enters Checkout, shows NET and GROSS by the declared VAT status, stops a write whose right was revoked, and refuses a revoked read right to that Buyer alone',
        () => buyerJourney,
        1_200_000,
      );
    });
  },
);
