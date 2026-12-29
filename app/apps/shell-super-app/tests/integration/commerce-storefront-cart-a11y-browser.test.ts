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
import { cartPagesAreAccessible } from '../support/storefront-acceptance/cart/browser-journeys-a11y.ts';
import type { A11yVerdict } from '../support/storefront-acceptance/cart/browser-journeys-a11y.ts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { JourneyFailure } from '../support/storefront-acceptance/cart/journey-failure.ts';
import { checkoutRevision } from '../support/storefront-acceptance/repository.ts';

/*
 * The accessibility browser journey of E29 Cart (#1906, #2004 B1): five states of the reference Storefront's pages audited with
 * Playwright's accessibility snapshot and DOM rules. What it saw is recorded in `.cache/cart-browser-a11y/journeys.json`.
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
      const verdict = yield* cartPagesAreAccessible(browserWorld).pipe(
        Effect.match({
          onFailure: (error): A11yVerdict => ({
            firstFailingStep: Schema.is(JourneyFailure)(error) ? error.step : error.message,
            observed: 'the journey did not go as expected',
            outcome: 'FAILED',
          }),
          onSuccess: (done) => done,
        }),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const sha = (yield* checkoutRevision).trim();
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-browser-a11y`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-browser-a11y/journeys.json`,
        JSON.stringify({ journeys: [{ calls: [], id: 'i5.a11y-states', ...verdict }], sha }, undefined, 2),
      );
      expect(verdict.firstFailingStep ?? '', JSON.stringify(verdict)).toBe('');
      expect(verdict.outcome).toBe('PASSED');
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed Cart browser journey of the accessibility of its pages',
  (suite) => {
    suite.effect(
      'the sign-in, Product and Cart pages name their controls, state their language and landmarks and announce the outcome of an add',
      () => journeyRun,
      1_800_000,
    );
  },
);
