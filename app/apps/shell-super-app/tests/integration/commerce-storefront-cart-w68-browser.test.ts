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
import { cartWorldOptions, seedCartPopulationAuthority } from '../support/commerce-storefront-cart-fixtures.ts';
import { seedCartVoucher } from '../support/commerce-storefront-voucher.ts';
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { voucherCode } from '../support/storefront-acceptance/cart/browser-voucher.ts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { runJourneys, selectedJourneyIds } from '../support/storefront-acceptance/cart/browser-journeys.ts';
import { checkoutRevision } from '../support/storefront-acceptance/repository.ts';

/*
 * The browser journeys of the Guest voucher, quantity and expiry lane of E29 (#1957, #1949, #1950, #1977): the same
 * world, reference Storefront, BFF and D24 as `commerce-storefront-cart-browser.test.ts`, with Promotion installed beside
 * Pricing (so the storefront workload may ask it which Voucher a typed code identifies) and one published Voucher of the
 * Seller provisioned by Promotion's own persistence. Which journeys run is chosen with `ONTOS_CART_BROWSER_ONLY`; what
 * each saw is recorded in `.cache/cart-browser-w68/journeys.json` for the commit it ran on.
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
    Effect.gen(function* browserJourneys() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true, false, true));
      yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
      yield* seedCartVoucher(accessCase, {
        code: voucherCode,
        legalEntityId: world.companyA,
        marketId: world.marketId,
        tenantId: world.tenantA,
      });
      const browserWorld = yield* bootBrowserWorld(accessCase, world);
      const session = yield* signIn(world);
      const records = yield* runJourneys(browserWorld, session, 'w68');
      const fileSystem = yield* FileSystem.FileSystem;
      const sha = (yield* checkoutRevision).trim();
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-browser-w68`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-browser-w68/journeys.json`,
        JSON.stringify(
          {
            journeys: records.map((record) =>
              record.id === 'i3.guest-voucher'
                ? { ...record, calls: record.calls.map((call) => call.replace(/\/lines\/[^ ]+/u, '/lines/{line}')) }
                : record,
            ),
            sha,
          },
          undefined,
          2,
        ),
      );
      const selected = selectedJourneyIds([
        'i3.guest-price-change',
        'i3.guest-held-cart-change',
        'i3.guest-voucher',
        'i3.guest-quantity-normalization',
        'i4.guest-inactivity-30d',
        'i4.guest-session-ended',
        'i4.guest-concurrent-first-adds',
        'i4.guest-idempotency-7d',
      ]);
      expect(records.length).toBeGreaterThan(0);
      expect(
        records.map(({ firstFailingStep, id, outcome }) =>
          id === 'i3.guest-voucher' && outcome !== 'PASSED'
            ? `${id}: ${outcome}: ${firstFailingStep ?? 'no step named'}`
            : `${id}: ${outcome}`,
        ),
      ).toEqual(selected.map((id) => `${id}: PASSED`));
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed Cart browser journeys of the voucher, quantity and expiry lane',
  (suite) => {
    suite.effect(
      'drives the selected Guest journeys over the real D24 with Promotion installed and records what each saw',
      () => journeyRun,
      1_800_000,
    );
  },
);
