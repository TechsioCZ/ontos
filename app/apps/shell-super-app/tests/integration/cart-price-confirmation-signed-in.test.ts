import { randomUUID } from 'node:crypto';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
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
  seedB2bPurchasable,
  seedB2bStorefront,
  seedBuyers,
} from '../support/commerce-storefront-cart-buyer.ts';
import {
  addBodyOf,
  decodeAcknowledgement,
  problemCodeOf,
  seedPurchasableVariant,
} from '../support/cart-visibility-world.ts';
import { revisePriceNow } from '../support/commerce-storefront-price-revision.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { seeded } from '../support/commerce-storefront-cart-journey-kit.ts';
import { expectBuyerRoles, expectRetailRoles } from '../support/commerce-storefront-real-roles-expect.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * E29 Price Reconfirmation of a Cart for a signed-in Retail Customer and for a Counterparty Buyer, through the real D24
 * route `POST /carts/current/price-confirmation` (#2000, #1972, #1955, #898; #1906): the same proof the Guest has, with the
 * holder the Cart is held for being the verified customer. The production Shell, the real D24 edge, Commerce Cart, Customer
 * Context, Assortment, Availability, Pricing, TAX and Payment Terms run as real processes over one case database.
 *
 * Real: every call (Shell, D24, owners, PostgreSQL, SpiceDB) and Pricing's own write of each price revision.
 * SUBSTITUTED: the owner seeds (SQL), the staff admission of the price revision (a job scope, as `revisePriceNow`
 * documents), the customer's and the Buyers' portal capabilities (granted through the test role access, not assigned by the
 * role Action, owner gap #1932, #2113), and the customer's portal sign-in (the realm's own route).
 * Not driven here: a valid Pricing Quotation (its issuance is a staff-admitted Action; GUARANTEED_TERMS_RETAINED is proven
 * by Pricing's and the Cart's own suites against PostgreSQL).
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

const platform = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer);

const ReadSchema = Schema.Struct({
  amounts: Schema.optionalKey(Schema.Struct({ termsRef: Schema.String, total: Schema.String })),
  readiness: Schema.optionalKey(
    Schema.Struct({
      blockers: Schema.Array(Schema.Struct({ code: Schema.String })),
      state: Schema.String,
    }),
  ),
  state: Schema.String,
});
const decodeRead = Schema.decodeUnknownSync(Schema.fromJsonString(ReadSchema));
const ProblemSchema = Schema.Struct({ code: Schema.String, refusal: Schema.optionalKey(Schema.String) });
const decodeProblem = Schema.decodeUnknownSync(Schema.fromJsonString(ProblemSchema));
const EntrySchema = Schema.Struct({ entry: Schema.String, termsRef: Schema.optionalKey(Schema.String) });
const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(EntrySchema));

/** What a signed-in holder presents on each call, and the Cart's own query. */
interface Holder {
  readonly bearer: string;
  readonly channel?: 'B2B';
  readonly cookie: string;
  readonly market: string;
  readonly variantId: string;
  readonly world: World;
}

const callOf = (holder: Holder) => ({
  bearer: holder.bearer,
  cookie: holder.cookie,
  ...(holder.channel === undefined ? undefined : { channel: holder.channel }),
});

const readFor = (holder: Holder) =>
  Effect.gen(function* read() {
    const answer = yield* holder.world.storefrontCall({ ...callOf(holder), path: `carts/current?${holder.market}` });
    expect(answer.status, answer.text).toBe(200);
    const view = decodeRead(answer.text);
    return {
      codes: (view.readiness?.blockers ?? []).map(({ code }) => code),
      etag: answer.headers.get('etag') ?? '',
      state: view.readiness?.state ?? '',
      termsRef: view.amounts?.termsRef ?? '',
      total: view.amounts?.total ?? '',
    };
  });

const confirmFor = (holder: Holder, termsRef: string, etag: string, key: string = randomUUID()) =>
  holder.world.storefrontCall({
    ...callOf(holder),
    body: { termsRef },
    idempotencyKey: key,
    ifMatch: etag,
    method: 'POST',
    path: `carts/current/price-confirmation?${holder.market}`,
  });

const entryFor = (holder: Holder) =>
  Effect.gen(function* entry() {
    const answer = yield* holder.world.storefrontCall({
      ...callOf(holder),
      path: `carts/current/checkout-entry?${holder.market}`,
    });
    expect(answer.status, answer.text).toBe(200);
    return decodeEntry(answer.text);
  });

const confirmationRows = (world: World, cartId: string) =>
  world.accessCase.admin
    .unsafe<{ readonly terms_ref: string }>(
      `select terms ->> 'termsRef' as terms_ref from commerce_cart.cart_price_confirmations
        where tenant_id = '${world.tenantA}' and cart_id = '${cartId}' order by ordinal`,
    )
    .pipe(
      Effect.map((rows) => rows.map(({ terms_ref: ref }) => ref)),
      Effect.orDie,
    );

const priceIs = (holder: Holder, amount: string) =>
  revisePriceNow(holder.world.accessCase, {
    amount,
    legalEntityId: holder.world.companyA,
    tenantId: holder.world.tenantA,
    variantId: holder.variantId,
  });

/**
 * The reconfirmation journey of one holder with its own Cart, and of a second holder whose Cart is never confirmed: an
 * unchanged price needs nothing, a price UP and DOWN are held back until the exact terms are confirmed, a stale terms
 * reference is the typed 412 PRICE_TERMS_CHANGED, and every confirmation is kept.
 */
const reconfirmation = (
  holder: Holder,
  purchase: { readonly productId: string; readonly unitId: string; readonly variantId: string },
) =>
  Effect.gen(function* journey() {
    const { world } = holder;
    const add = yield* world.storefrontCall({
      ...callOf(holder),
      body: addBodyOf(purchase, '2'),
      idempotencyKey: randomUUID(),
      path: `carts/current/lines?${holder.market}`,
    });
    expect(add.status, add.text).toBe(200);
    const { cartId } = decodeAcknowledgement(add.text);

    const first = yield* readFor(holder);
    expect({ codes: first.codes, state: first.state }, 'an unchanged price needs no confirmation').toEqual({
      codes: [],
      state: 'READY',
    });
    expect((yield* entryFor(holder)).entry).toBe('ALLOWED');

    // Price UP.
    yield* priceIs(holder, '120');
    const up = yield* readFor(holder);
    expect(up.codes).toContain('PRICE_RECONFIRMATION');
    expect(up.state).not.toBe('READY');
    expect(up.termsRef).not.toBe(first.termsRef);
    expect((yield* entryFor(holder)).entry, 'no Checkout entry on an unconfirmed price').toBe('NOT_ALLOWED');
    const rowsAtStart = yield* confirmationRows(world, cartId);

    // Terms nobody proposed are refused as the typed 412: nothing is recorded.
    const invented = yield* confirmFor(holder, 'pricing:terms:never-proposed', up.etag);
    expect(invented.status, invented.text).toBe(412);
    expect(decodeProblem(invented.text)).toMatchObject({
      code: 'ACTION_REVISION_CONFLICT',
      refusal: 'PRICE_TERMS_CHANGED',
    });
    expect(invented.text).not.toContain('cart_price_terms_changed');
    expect(yield* confirmationRows(world, cartId)).toEqual(rowsAtStart);

    // The exact proposed terms are accepted.
    const accepted = yield* confirmFor(holder, up.termsRef, up.etag);
    expect(accepted.status, `price UP confirmation: ${accepted.text}`).toBe(200);
    const afterUp = yield* readFor(holder);
    expect({ codes: afterUp.codes, state: afterUp.state, termsRef: afterUp.termsRef }).toEqual({
      codes: [],
      state: 'READY',
      termsRef: up.termsRef,
    });
    expect(yield* entryFor(holder)).toEqual({ entry: 'ALLOWED', termsRef: up.termsRef });
    const rowsAfterUp = yield* confirmationRows(world, cartId);
    expect(rowsAfterUp).toEqual([...rowsAtStart, up.termsRef]);

    // Price DOWN needs a new confirmation; the price moves again before it arrives, so the shown terms are stale.
    yield* priceIs(holder, '90');
    const down = yield* readFor(holder);
    expect(down.codes).toContain('PRICE_RECONFIRMATION');
    expect(down.termsRef).not.toBe(up.termsRef);
    yield* priceIs(holder, '95');
    const stale = yield* confirmFor(holder, down.termsRef, down.etag);
    expect(stale.status, stale.text).toBe(412);
    expect(problemCodeOf(stale.text)).toBe('ACTION_REVISION_CONFLICT');
    expect(yield* confirmationRows(world, cartId)).toEqual(rowsAfterUp);
    const moved = yield* readFor(holder);
    const acceptedDown = yield* confirmFor(holder, moved.termsRef, moved.etag);
    expect(acceptedDown.status, `price DOWN confirmation: ${acceptedDown.text}`).toBe(200);
    const afterDown = yield* readFor(holder);
    expect({ codes: afterDown.codes, state: afterDown.state, termsRef: afterDown.termsRef }).toEqual({
      codes: [],
      state: 'READY',
      termsRef: moved.termsRef,
    });
    expect(yield* confirmationRows(world, cartId)).toEqual([...rowsAfterUp, moved.termsRef]);
  });

const retail = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* retailCustomer() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const purchase = yield* seedPurchasableVariant(accessCase, world);
      // Core itself assigned the customer's roles at the binding: nothing is granted to the customer by the test.
      yield* expectRetailRoles(accessCase, world);
      const holder: Holder = {
        bearer: yield* world.accessToken(world.storefront),
        cookie: yield* signIn(world),
        market: `marketId=${world.marketId}`,
        variantId: purchase.variantId,
        world,
      };
      yield* reconfirmation(holder, purchase);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

const buyer = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* counterpartyBuyer() {
      const world = yield* makeWorld(accessCase, composed, buyerWorldOptions(accessCase));
      const b2b = yield* seedB2bStorefront(accessCase, world);
      const purchase = yield* seeded(accessCase, world, { additionalMarketIds: [b2b.marketId] });
      yield* seedB2bPurchasable(accessCase, world, {
        ...purchase,
        applicationId: b2b.applicationId,
        marketId: b2b.marketId,
      });
      const buyers = yield* seedBuyers(accessCase, world);
      yield* declareBuyerVatStatus(accessCase, {
        counterpartyRef: buyers.counterpartyId,
        legalEntityId: world.companyA,
        status: 'VAT_PAYER',
        tenantId: world.tenantA,
      });
      // Core itself assigned the Buyer's roles at the owner's grant.
      yield* expectBuyerRoles(accessCase, world, buyers.first.principalId);
      const holder: Holder = {
        bearer: yield* world.accessToken(b2b.client ?? world.storefront),
        channel: 'B2B',
        cookie: yield* signIn(world, buyers.first.email),
        market: `marketId=${b2b.marketId}&subject=${buyers.counterpartyId}`,
        variantId: purchase.variantId,
        world,
      };
      yield* reconfirmation(holder, purchase);
    }).pipe(Effect.provide(platform), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'the composed Price Reconfirmation proofs, signed-in holders',
  (suite) => {
    describe('Retail Customer', () => {
      suite.effect(
        'holds a changed price back until the exact terms are confirmed, up and down, and refuses stale terms as the typed 412',
        () => retail,
        1_800_000,
      );
    });
    describe('Counterparty Buyer', () => {
      suite.effect(
        'holds a changed price back until the exact terms are confirmed, up and down, and refuses stale terms as the typed 412',
        () => buyer,
        1_800_000,
      );
    });
  },
);
