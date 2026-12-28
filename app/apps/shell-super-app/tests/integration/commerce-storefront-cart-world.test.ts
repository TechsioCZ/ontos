import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Exit, Layer } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { cartWorldOptions } from '../support/commerce-storefront-cart-fixtures.ts';
import { seedDisplayPrices } from '../support/commerce-storefront-price.ts';
import {
  availability,
  cart,
  catalog,
  edge,
  inventory,
  makeWorld,
  paymentTermCatalog,
  pricing,
  signIn,
  tax,
} from '../support/commerce-storefront-world.ts';
import type { Unit, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * The composed world hosts the Cart (E29, #1906, #1915): the production Shell, the real edge, Customer Context, Catalog,
 * Market Catalog, Assortment, Availability and Inventory, Pricing, Payment Term Catalog, TAX and Commerce Cart as real
 * processes over one case database, with the runtime role's grants on the Cart and TAX schemas, a module credential and
 * binding for each, and the storefront's and the customer's relays to both.
 *
 * What it proves: both processes start and state the deployment marker of the release the Shell composes, and a signed-in
 * Retail customer's read of the Cart reaches Customer Context (Market, access subjects, purchasing context, the purchase
 * context for the exact candidate) and the Cart (candidate verified); the Cart accepts the customer's own session
 * assertion and answers that no Cart is open (the journeys suite drives the first add).
 * A Cart world without Pricing, Availability and Payment Terms is refused by the fixture.
 *
 * What it does not prove: a Cart read that returns an open Cart of the customer, a browser, the reference Storefront's BFF, any
 * change of a Cart, and the Cart's verification of a candidate with its owners. The Cart process also starts in a world
 * without TAX although its manifest declares the TAX call (a finding, not covered by a test).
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

const hostsTheCartAndTax = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* hosts() {
      const world: World = yield* makeWorld(accessCase, composed, cartWorldOptions(true, true));
      const hosted: readonly Unit[] = [cart, tax, pricing, availability, inventory, paymentTermCatalog, catalog, edge];
      for (const unit of hosted) {
        const process = world.processes.get(unit);
        expect(process?.origin, `${unit} is not hosted`).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
        // The process started only because its ready marker is the deployment the Shell composed (the runtime checks it).
        expect(world.markerOf(unit), `${unit} has no deployment marker`).not.toBe('');
      }
      // The customer's context is issued from the company's default Purchase Currency and Pricing's support of it.
      yield* seedDisplayPrices(accessCase, {
        currencyCode: 'CZK',
        legalEntityId: world.companyA,
        marketId: world.marketId,
        tenantId: world.tenantA,
        variants: [],
      });
      const bearer = yield* world.accessToken(world.storefront);
      const cookie = yield* signIn(world);
      const answer = yield* world.storefrontCall({
        bearer,
        cookie,
        path: `carts/current?marketId=${world.marketId}`,
      });
      // The Cart accepts the customer's own session assertion (it registers the Commerce portal namespace for its audience);
      // the read reached Customer Context, Pricing, the Market and the Cart, and no Cart is open.
      expect({ status: answer.status, text: answer.text }).toMatchObject({
        status: 200,
        text: '{"state":"NO_OPEN_CART"}',
      });
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

const refusesWithoutItsOwners = withAccessAdminCase((accessCase: AccessAdminCase) =>
  Effect.scoped(
    Effect.gen(function* refuses() {
      const exit = yield* Effect.exit(makeWorld(accessCase, composed, { cart: { tax: true } }));
      expect(Exit.isFailure(exit), 'a Cart world without Pricing, Availability and Payment Terms started').toBe(true);
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer))),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'the composed world hosts the Cart and TAX',
  (suite) => {
    describe('hosting', () => {
      suite.effect(
        'starts Commerce Cart and TAX, and a signed-in customer’s Cart read reaches the Cart and finds no open Cart',
        () => hostsTheCartAndTax,
        1_200_000,
      );
    });
    describe('refusals', () => {
      suite.effect(
        'refuses a Cart world without the owners the Cart verifies a candidate with',
        () => refusesWithoutItsOwners,
        1_200_000,
      );
    });
  },
);
