import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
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
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { marketChoiceJourney } from '../support/storefront-acceptance/cart/browser-journeys-market.ts';

/*
 * The Market choice journey of E29 Cart (#1930, #1931, #1975; IC-01), one journey per invocation: the world of the Cart's
 * browser journeys with a second eligible Market, and the reference Storefront served without a stated Market, so that a
 * Guest has to choose one (`browser-journeys-market.ts`). The application must be built (`pnpm build`, or
 * `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse` to serve the build output of the checkout). The run writes
 * `.cache/cart-browser/market-choice-run.json` with what the pages, D24 and the owners said.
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

const journeyRun = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* marketJourney() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
      const browserWorld = yield* bootBrowserWorld(accessCase, world, 'http');
      const record = yield* marketChoiceJourney(browserWorld).pipe(
        Effect.catch((error) =>
          Effect.succeed({
            calls: [],
            firstFailingStep: 'step' in error ? error.step : error.message,
            observed: 'the journey did not go as expected',
            outcome: 'FAILED' as const,
          }),
        ),
      );
      expect(record.outcome, record.firstFailingStep ?? '').toBe('PASSED');
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed Cart Market choice journey',
  (suite) => {
    suite.effect(
      'a Guest of a Storefront that states no Market chooses one by keyboard, holds a Cart for each and loses neither',
      () => journeyRun,
      1_800_000,
    );
  },
);
