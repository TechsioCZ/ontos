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
import { twoPagesChangeTheSameLine } from '../support/storefront-acceptance/cart/browser-journeys-concurrency.ts';
import type { ConcurrencyVerdict } from '../support/storefront-acceptance/cart/browser-journeys-concurrency.ts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { JourneyFailure } from '../support/storefront-acceptance/cart/journey-failure.ts';
import { checkoutRevision } from '../support/storefront-acceptance/repository.ts';

/*
 * The concurrency browser journey of E29 Cart (#1906, #2002; S9): two real pages of one visitor, through the BFF, change the
 * one line at the same instant. What it saw is recorded in `.cache/cart-browser-concurrency/journeys.json`.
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
    Effect.gen(function* concurrencyJourney() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
      const browserWorld = yield* bootBrowserWorld(accessCase, world);
      const verdict = yield* twoPagesChangeTheSameLine(browserWorld).pipe(
        Effect.match({
          onFailure: (error): ConcurrencyVerdict => ({
            firstFailingStep: Schema.is(JourneyFailure)(error) ? error.step : error.message,
            observed: 'the journey did not go as expected',
            outcome: 'FAILED',
          }),
          onSuccess: (done) => done,
        }),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const sha = (yield* checkoutRevision).trim();
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-browser-concurrency`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-browser-concurrency/journeys.json`,
        JSON.stringify({ journeys: [{ id: 'rt.two-pages-one-line', ...verdict }], sha }, undefined, 2),
      );
      expect(verdict.firstFailingStep ?? '', JSON.stringify(verdict)).toBe('');
      expect(verdict.outcome).toBe('PASSED');
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed Cart browser journey of two pages changing one line',
  (suite) => {
    suite.effect(
      'two pages of one visitor change the one line at the same instant through the BFF',
      () => journeyRun,
      1_800_000,
    );
  },
);
