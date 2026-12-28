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
import { ownerProcessOutage } from '../support/storefront-acceptance/cart/browser-journeys-faults.ts';
import type { FaultVerdict } from '../support/storefront-acceptance/cart/browser-journeys-faults.ts';
import { JourneyFailure } from '../support/storefront-acceptance/cart/journey-failure.ts';
import { bootBrowserWorld } from '../support/storefront-acceptance/cart/browser-world.ts';
import { checkoutRevision } from '../support/storefront-acceptance/repository.ts';

/*
 * The owner-process fault journeys of E29 Cart (#1906, #2002 F6; S7): the world of the other browser journeys over
 * https, where an outage is a REAL owner process killed and started again. `ONTOS_CART_FAULT_ONLY` names the owners
 * (the world's unit names); what the journey saw is recorded in `.cache/cart-browser-faults/journeys.json`.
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
    Effect.gen(function* faultJourneys() {
      const world = yield* makeWorld(accessCase, composed, cartWorldOptions(true));
      yield* seedCartPopulationAuthority(accessCase, { tenantId: world.tenantA });
      const browserWorld = yield* bootBrowserWorld(accessCase, world);
      const only = (process.getBuiltinModule('node:process').env['ONTOS_CART_FAULT_ONLY'] ?? '')
        .split(',')
        .filter((unit) => unit !== '');
      const verdict = yield* ownerProcessOutage(browserWorld, only).pipe(
        Effect.match({
          onFailure: (error): FaultVerdict => ({
            firstFailingStep: Schema.is(JourneyFailure)(error) ? error.step : error.message,
            observed: 'the journey did not go as expected',
            outcome: 'FAILED',
          }),
          onSuccess: (done) => done,
        }),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const sha = (yield* checkoutRevision).trim();
      yield* fileSystem.makeDirectory(`${appRoot}.cache/cart-browser-faults`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${appRoot}.cache/cart-browser-faults/journeys.json`,
        JSON.stringify({ journeys: [{ id: 'rt.owner-process-outage', ...verdict }], sha }, undefined, 2),
      );
      expect(verdict.firstFailingStep ?? '', JSON.stringify(verdict)).toBe('');
      expect(verdict.outcome).toBe('PASSED');
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed Cart browser journeys of the owner process faults',
  (suite) => {
    suite.effect(
      'a killed and restarted owner process is met by the visitor as an outage and then recovers',
      () => journeyRun,
      1_800_000,
    );
  },
);
