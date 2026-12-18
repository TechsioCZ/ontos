import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

const composition = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

/** The workload an operator binds to a consumer's service Principal; without it Registry tells it nothing. */
const consumerWorkload = 'commerce.storefront-registry.storefront-consumer';
const ProblemSchema = Schema.fromJsonString(Schema.Struct({ error: Schema.String }));

const requestAssertion = (
  world: World,
  client: { readonly principalId: string; readonly secret: string },
  storefrontApplicationId: string,
) =>
  Effect.promise(async () => {
    const basic = Buffer.from(`${client.principalId}:${client.secret}`).toString('base64');
    const response = await fetch(`${world.shellOrigin}${shellAuthenticationApiContract.apiPrefix}/auth/oauth2/token`, {
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        scope: 'storefront-addresses:search',
        storefront_application_id: storefrontApplicationId,
      }).toString(),
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '203.0.113.9',
      },
      method: 'POST',
    });
    return { status: response.status, text: await response.text() };
  });

const enrollConsumer = (world: World, principalId: string) =>
  world.sql(
    `insert into core.access_workload_bindings (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
     values ('${globalThis.crypto.randomUUID()}', '${globalThis.crypto.randomUUID()}', '${world.tenantA}',
             '${principalId}', '${consumerWorkload}', 'active')`,
  );

const expectRefused = (answer: { readonly status: number; readonly text: string }) => {
  expect(answer.status, answer.text).toBe(400);
  expect(Schema.decodeUnknownSync(ProblemSchema)(answer.text).error).toBe('invalid_scope');
};

const refusesConsumerAssertion = Effect.fn('StorefrontConsumerToken.issues')(function* refusesConsumerAssertion(
  accessCase: AccessAdminCase,
) {
  const world = yield* makeWorld(accessCase, composition);
  // A service Principal of the Tenant with an API key, no module credential and no Storefront Client.
  const consumer = world.revalidator;
  yield* enrollConsumer(world, consumer.principalId);

  expectRefused(yield* requestAssertion(world, consumer, world.applicationId));
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '900 seconds' })(
  'the composed address consumer token',
  (suite) => {
    suite.effect(
      'rejects the retired assertion scope even for an enrolled workload',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            refusesConsumerAssertion(accessCase).pipe(
              Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
              Effect.orDie,
            ),
          ),
        ),
      900_000,
    );
  },
);
