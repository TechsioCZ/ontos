import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { edge, expectProblem, makeWorld, productRequests, uuid } from '../support/commerce-storefront-world.ts';
import type { Unit, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * What the composed Commerce Storefront API answers when its own deployment settings are missing (#1425 D1 "odlišit
 * chybějící konfiguraci", ERR-12 / AC-09). A missing or unusable setting is the configuration, never an unavailable
 * authority; a missing limit of one route fails that route only.
 */

const CONFIGURATION = 'STOREFRONT_CONFIGURATION_UNAVAILABLE';
const RouteLimitsSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

type Environment = Readonly<Record<string, string>>;
type EdgeEnvironment = (environment: Environment) => Environment;
/** How the edge's deployment is broken: a setting of its environment, or the module key its host never handed over. */
interface EdgeDeployment {
  readonly environment?: EdgeEnvironment;
  readonly withheldModuleKey?: true;
}

const withoutSetting = (name: string): EdgeDeployment => ({
  environment: (environment) => Object.fromEntries(Object.entries(environment).filter(([key]) => key !== name)),
});

// The host hands each owner its module key through the hosted credential slot, never through an environment setting.
const withoutModuleKey: EdgeDeployment = { withheldModuleKey: true };

const withoutRouteLimits = (routeKey: string): EdgeDeployment => ({
  environment: (environment) => {
    const limits = Schema.decodeUnknownSync(RouteLimitsSchema)(environment['ONTOS_STOREFRONT_ROUTE_LIMITS'] ?? '');
    expect(Object.keys(limits)).toContain(routeKey);
    return {
      ...environment,
      ONTOS_STOREFRONT_ROUTE_LIMITS: Schema.encodeSync(RouteLimitsSchema)(
        Object.fromEntries(Object.entries(limits).filter(([key]) => key !== routeKey)),
      ),
    };
  },
});

const inWorld = <Answer>(edgeDeployment: EdgeDeployment, proof: (world: World) => Effect.Effect<Answer, unknown>) =>
  withAccessAdminCase((accessCase) =>
    Effect.scoped(
      Effect.gen(function* configured() {
        const world = yield* makeWorld(
          accessCase,
          {
            makeAuthDatabase,
            makeAuthenticationServiceDouble,
            makeCompositionSnapshot,
            makeExternalIdentityProviderDeployment,
            makeGatewayIssuerLayer,
            makeInstalledModuleCatalogLoader,
            makeShellAuthenticationApiRuntime,
          },
          {
            routeDeadlineMillis: 60_000,
            unitEnvironment: (unit: Unit, environment) =>
              unit === edge ? (edgeDeployment.environment?.(environment) ?? environment) : environment,
            withheldModuleKeys: edgeDeployment.withheldModuleKey === true ? [edge] : [],
          },
        );
        return yield* proof(world);
      }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
    ),
  );

const refusesEveryReadAsConfiguration = Effect.fn(function* refusesEveryReadAsConfiguration(world: World) {
  const bearer = yield* world.accessToken(world.storefront);
  const products = productRequests(world, bearer);
  for (const answer of [yield* world.context(bearer), yield* products.list(), yield* products.detail(yield* uuid)]) {
    yield* expectProblem(world, answer, 503, CONFIGURATION);
    expect(answer.text).not.toContain('AUTHORIZATION_UNAVAILABLE');
  }
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'configuration of the composed Commerce Storefront API',
  (suite) => {
    suite.effect(
      'fails only the route whose limits are missing and serves the others, Product reads included',
      () =>
        inWorld(withoutRouteLimits('me.read'), (world) =>
          Effect.gen(function* oneRouteMissing() {
            const bearer = yield* world.accessToken(world.storefront);
            yield* expectProblem(world, yield* world.storefrontCall({ bearer, path: 'me' }), 503, CONFIGURATION);
            expect((yield* world.context(bearer)).status).toBe(200);
            // The Product routes run: this world holds no Assortment data, so they answer the owner's own refusal.
            const products = productRequests(world, bearer);
            const list = yield* products.list();
            const detail = yield* products.detail(yield* uuid);
            expect(list.text).toContain('ASSORTMENT_VERIFICATION_UNAVAILABLE');
            expect(detail.text).not.toContain(CONFIGURATION);
          }),
        ),
      1_200_000,
    );

    suite.effect(
      'answers a missing module key as the configuration on every route',
      () => inWorld(withoutModuleKey, refusesEveryReadAsConfiguration),
      1_200_000,
    );

    suite.effect(
      'answers a missing Shell URL as the configuration on every route',
      () => inWorld(withoutSetting('ONTOS_SHELL_GATEWAY_BASE_URL'), refusesEveryReadAsConfiguration),
      1_200_000,
    );
  },
);
