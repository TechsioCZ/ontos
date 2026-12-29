import { fileURLToPath } from 'node:url';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { cartWorldOptions, seedCartPopulationAuthority } from '../support/commerce-storefront-cart-fixtures.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { callsSince, GUEST_JOURNEYS } from '../support/storefront-acceptance/cart/browser-journeys-guest.ts';
import type { GuestVerdict } from '../support/storefront-acceptance/cart/browser-journeys-guest.ts';
import type { JourneyRecord } from '../support/storefront-acceptance/cart/cart-acceptance-model.mts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { JourneyFailure } from '../support/storefront-acceptance/cart/journey-failure.ts';
import { checkoutRevision } from '../support/storefront-acceptance/repository.ts';

/*
 * The Guest journeys of #1997 of E29 Cart (#1906; lane w84): two visits that reuse one external key, a second session that
 * tries to change the Cart of the first, and the add refused after the Product page showed the Display Price because the
 * Current price, or the stock, is gone. Chromium drives the reference Storefront and its real BFF over the real D24 and the
 * real owners of the composed world. What each journey saw is recorded in `.cache/cart-browser-guest/journeys.json` for the
 * commit it ran on, which the acceptance harness of the Cart reads.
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
    Effect.gen(function* guestJourneys() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
      const browserWorld = yield* bootBrowserWorld(accessCase, world);
      const records: JourneyRecord[] = [];
      for (const { id, run } of GUEST_JOURNEYS) {
        const mark = browserWorld.relay.calls().length;
        const verdict = yield* run(browserWorld).pipe(
          Effect.match({
            onFailure: (error): GuestVerdict => ({
              firstFailingStep: Schema.is(JourneyFailure)(error) ? error.step : error.message,
              observed: 'the journey did not go as expected',
              outcome: 'FAILED',
            }),
            onSuccess: (done) => done,
          }),
        );
        records.push({ calls: callsSince(browserWorld, mark), id, ...verdict });
      }
      const fileSystem = yield* FileSystem.FileSystem;
      // A tree with uncommitted source records no commit: the harness reads such a file as another commit's, never as evidence.
      const sha = (yield* checkoutRevision.pipe(Effect.orElseSucceed(() => 'uncommitted'))).trim();
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-browser-guest`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-browser-guest/journeys.json`,
        JSON.stringify({ journeys: records, sha }, undefined, 2),
      );
      // A journey fails this test only when the page or an owner does something no scenario expects; one the owner chain stops says who owes it.
      const failed = records.filter(({ outcome }) => outcome === 'FAILED');
      expect(
        failed.map(({ firstFailingStep, id }) => `${id}: ${firstFailingStep ?? ''}`),
        JSON.stringify(failed),
      ).toEqual([]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed Guest Cart browser journeys of #1997',
  (suite) => {
    suite.effect(
      'a Guest reuses an external key, a second session changes nothing of the first Cart, and an add without owner proof is refused after the Product page showed the price',
      () => journeyRun,
      1_800_000,
    );
  },
);
