import { fileURLToPath } from 'node:url';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import {
  B2B_APP,
  buyerWorldOptions,
  declareBuyerVatStatus,
  seedB2bPurchasable,
  seedB2bStorefront,
  seedBuyers,
} from '../support/commerce-storefront-cart-buyer.ts';
import { revokeBuyerRight, seedBuyerMatrix } from '../support/commerce-storefront-cart-buyer-matrix.ts';
import { seedCartPopulationAuthority } from '../support/commerce-storefront-cart-fixtures.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import type { BuyerKit } from '../support/storefront-acceptance/cart/browser-journeys-buyer.ts';
import { startBuyerDeployment } from '../support/storefront-acceptance/cart/browser-b2b.ts';
import { runJourneys, selectedJourneyIds } from '../support/storefront-acceptance/cart/browser-journeys.ts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { checkoutRevision } from '../support/storefront-acceptance/repository.ts';

/*
 * The Counterparty Buyers' browser journeys of E29 Cart (#1906, #1998; S10): the world of the other browser journeys over
 * https, plus the B2B application, its Market, the Buyers and the Counterparty's VAT status the Buyer composed world seeds,
 * and a second deployment of the reference Storefront for Channel B2B on `https://b2b.ontos.test` that the Buyer's browser
 * visits. `ONTOS_CART_BROWSER_ONLY=i2.buyer` selects the Buyer journeys; each verdict is recorded in
 * `.cache/cart-browser-buyer/journeys.json`, and every selected journey has to pass.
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

const appRoot = fileURLToPath(new URL('../../../../', import.meta.url));

const journeyRun = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* buyerBrowserJourneys() {
      const world = yield* makeWorld(accessCase, composed, buyerWorldOptions(accessCase));
      yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
      const b2b = yield* seedB2bStorefront(accessCase, world);
      const browserWorld = yield* bootBrowserWorld(accessCase, world, 'https', { additionalMarketIds: [b2b.marketId] });
      const { purchasable } = browserWorld.products;
      yield* seedB2bPurchasable(accessCase, world, {
        applicationId: b2b.applicationId,
        marketId: b2b.marketId,
        productId: purchasable.productId,
        unitId: purchasable.unitId,
        variantId: purchasable.variantId,
      });
      const buyers = yield* seedBuyers(accessCase, world);
      yield* declareBuyerVatStatus(accessCase, {
        counterpartyRef: buyers.counterpartyId,
        legalEntityId: world.companyA,
        status: 'VAT_PAYER',
        tenantId: world.tenantA,
      });
      const matrix = yield* seedBuyerMatrix(accessCase, world, buyers);
      const principals = {
        first: buyers.first.principalId,
        neither: matrix.neither.principalId,
        otherFirm: matrix.otherFirm.principalId,
        prepareOnly: matrix.prepareOnly.principalId,
        readOnly: matrix.readOnly.principalId,
        retail: world.customer.principalId,
        revokeAdd: matrix.revokeAdd.principalId,
        revokeChange: matrix.revokeChange.principalId,
        revokeRead: matrix.revokeRead.principalId,
        second: buyers.second.principalId,
        third: matrix.third.principalId,
      };
      // The sessions of every Buyer come from one helper, so that the portal's own sign-in replaces it in one place.
      const sessionOf = (email: string) => signIn(world, email).pipe(Effect.map(decodeURIComponent));
      const kit: BuyerKit = {
        revoke: (who, right) => revokeBuyerRight(accessCase, world, buyers, principals[who], right),
        sessions: {
          first: yield* sessionOf(buyers.first.email),
          neither: yield* sessionOf(matrix.neither.email),
          otherFirm: yield* sessionOf(matrix.otherFirm.email),
          prepareOnly: yield* sessionOf(matrix.prepareOnly.email),
          readOnly: yield* sessionOf(matrix.readOnly.email),
          retail: yield* sessionOf(world.customer.email),
          revokeAdd: yield* sessionOf(matrix.revokeAdd.email),
          revokeChange: yield* sessionOf(matrix.revokeChange.email),
          revokeRead: yield* sessionOf(matrix.revokeRead.email),
          second: yield* sessionOf(buyers.second.email),
          third: yield* sessionOf(matrix.third.email),
        },
      };
      const client = b2b.client ?? world.storefront;
      const withBuyer = yield* startBuyerDeployment(browserWorld, {
        appId: B2B_APP,
        applicationUuid: b2b.applicationId,
        client,
        kit,
        marketId: b2b.marketId,
        session: yield* signIn(world, buyers.first.email),
      });
      const records = yield* runJourneys(withBuyer, yield* signIn(world), 'buyer');
      const fileSystem = yield* FileSystem.FileSystem;
      const sha = (yield* checkoutRevision).trim();
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-browser-buyer`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-browser-buyer/journeys.json`,
        JSON.stringify({ journeys: records, sha }, undefined, 2),
      );
      // The records are written first, for the plan that reads them; then every selected journey has to have passed. A
      // blocked journey is not a passed one, and a failing step names steps, statuses and codes, never page content.
      const selected = selectedJourneyIds([
        'i2.buyer',
        'i2.buyer-pair',
        'i2.buyer-foreign',
        'i2.buyer-rights',
        'i2.buyer-revoke',
      ]);
      expect(records.length).toBeGreaterThan(0);
      expect(
        records.map(({ firstFailingStep, id, outcome }) =>
          outcome === 'PASSED' ? `${id}: PASSED` : `${id}: ${outcome}: ${firstFailingStep ?? 'no step named'}`,
        ),
      ).toEqual(selected.map((id) => `${id}: PASSED`));
      expect(
        withBuyer.relay.calls().some(({ request }) => request.path.includes('/b2b-products/')),
        'D24 was asked the B2B Product read',
      ).toBe(true);
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed Cart browser journey of the Counterparty Buyer',
  (suite) => {
    suite.effect(
      'drives the B2B deployment of the reference Storefront as a Buyer over the real D24',
      () => journeyRun,
      1_800_000,
    );
  },
);
