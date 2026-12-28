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
import { makeWorld, signIn } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { runJourneys, selectedJourneyIds } from '../support/storefront-acceptance/cart/browser-journeys.ts';
import { checkoutRevision } from '../support/storefront-acceptance/repository.ts';

/*
 * The browser journeys of E29 Cart (#1906, #1915): the reference Storefront Application, served by its own `modern serve`
 * with its real BFF, reads and writes the Cart of the real D24 of the composed world, and Chromium drives it as a visitor:
 * a Guest or a signed-in Retail customer. What each journey saw is recorded in
 * `.cache/cart-browser/journeys.json` for the commit it ran on, which the acceptance harness of the Cart reads. A journey
 * fails this test only when the page or the owners do something no scenario expects; where the owner chain stops, the
 * journey asserts the exact words on the page and the typed refusal, and records who owes the missing piece.
 *
 * The application must be built (`pnpm build`, or `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=build`); `reuse` serves the build
 * output of the checkout.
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
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      // The Tenant's Cart population authority, installed by the Cart's own routine: without it every add answers 503.
      yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
      const browserWorld = yield* bootBrowserWorld(accessCase, world);
      const session = yield* signIn(world);
      const records = yield* runJourneys(browserWorld, session, 'base');
      const fileSystem = yield* FileSystem.FileSystem;
      const sha = (yield* checkoutRevision).trim();
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-browser`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-browser/journeys.json`,
        JSON.stringify({ journeys: records, sha }, undefined, 2),
      );
      const failed = records.filter(({ outcome }) => outcome === 'FAILED');
      expect(
        failed.map(({ firstFailingStep, id }) => `${id}: ${firstFailingStep ?? ''}`),
        JSON.stringify(failed),
      ).toEqual([]);
      expect(records.length).toBeGreaterThan(0);
      expect(records.map(({ id }) => id)).toEqual(
        selectedJourneyIds([
          'i1.browse',
          'i1.first-add',
          'i1.guest-path',
          'i1.guest-recap',
          'i1.refused-add',
          'i1.change-reload-remove',
          'i1.second-session',
          'i1.session-lost',
          'i4.stale-revision',
          'i2.signin-add-read',
          'i2.retail-lifecycle',
          'i2.revoked',
          'i4.lost-reply',
          'i4.owner-outage',
          'i4.parallel',
        ]),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed Cart browser journeys',
  (suite) => {
    suite.effect(
      'drives the reference Storefront and its BFF over the real D24 as a Guest, a Retail customer and a Buyer, and records what each journey saw',
      () => journeyRun,
      1_800_000,
    );
  },
);
