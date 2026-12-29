import { Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { issueGatewayContextAssertion, makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeConsumerSigningKeys } from '../support/consumer-signing-keys.ts';
import { scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';

const issuer = 'https://shell.example.test';
const now = 1_700_000_000;
const principalId = '40000000-0000-4000-8000-000000000001';
const tenantId = '50000000-0000-4000-8000-000000000001';
const jti = '60000000-0000-4000-8000-000000000001';
it.effect('is never signed by the gateway issuer, even when a composition lists the audience', () =>
  Effect.gen(function* general() {
    const { configuration } = yield* makeConsumerSigningKeys(issuer);
    const layer = makeGatewayIssuerLayer({
      currentTimeSeconds: Effect.succeed(now),
      generateJti: Effect.succeed(jti),
      loadAdmission: Effect.succeed({
        audiences: new Map([['storefront-address-consumer', 'consumer-build']]),
        revision: 'a'.repeat(64),
      }),
      loadConfig: Effect.succeed(configuration),
    }).pipe(Layer.provide(scopeGrantRegistrarLayer()));
    const failure = yield* Effect.flip(
      issueGatewayContextAssertion({
        audience: 'storefront-address-consumer',
        compositionRevision: 'a'.repeat(64),
        principal: {
          authBindingId: '10000000-0000-4000-8000-000000000001',
          authContextRef: 'better-auth-api-key:key',
          authMethod: 'api_key',
          principalId,
          tenantId,
        },
      }).pipe(Effect.provideContext(yield* Layer.build(layer))),
    );
    expect(failure).toMatchObject({ code: 'gateway_audience_invalid', stage: 'audience' });
  }),
);
