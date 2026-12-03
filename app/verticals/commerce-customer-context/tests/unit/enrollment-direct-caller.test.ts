import { randomUUID } from 'node:crypto';

import {
  ActiveApplicationCompositionService,
  GatewayAssertionRedemptionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { DELEGATED_GATEWAY_ASSERTION_VERSION, EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { Clock, ConfigProvider, Effect, Redacted, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import {
  authenticateDirectOperationPrincipal,
  verifyOperationPrincipalWithoutRedemption,
} from '../../api/auth/action-principal.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

/*
 * The enrollment routes read a gateway assertion themselves instead of dispatching only through Core's gate, so they
 * apply Core's rule for an entrypoint that declares no `accessActor`: no calling module may ask them (ADR-0035).
 */

const ISSUER = 'https://shell.ontos.test';
const KEY_ID = 'enrollment-direct-caller';
const PRIVACY_BUILD = 'privacy-fixture-release';
const composition = makeApplicationCompositionSnapshotFixture([ultramodernApiMarker.appId, 'privacy'], {
  privacy: PRIVACY_BUILD,
  [ultramodernApiMarker.appId]: ultramodernApiMarker.buildMarker,
});

const customer = {
  authBindingId: randomUUID(),
  authContextRef: `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:session-01`,
  authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session' as const,
  legalEntityId: randomUUID(),
  principalId: randomUUID(),
  tenantId: randomUUID(),
  trustedStorefrontId: 'storefront-fixture',
};

const privacyActor = { appId: 'privacy', buildMarker: PRIVACY_BUILD, principalId: randomUUID() };

const fixture = Effect.gen(function* signingFixture() {
  const snapshot = yield* composition;
  const { privateKey, publicKey } = yield* Effect.promise(async () => await generateKeyPair('Ed25519'));
  const publicJwk = {
    ...(yield* Effect.promise(async () => await exportJWK(publicKey))),
    alg: 'EdDSA',
    kid: KEY_ID,
    use: 'sig',
  };
  const jwks = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ keys: [publicJwk] });
  const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const sign = (claims: { readonly act?: typeof privacyActor; readonly ver: number }) =>
    Effect.promise(
      async () =>
        await new SignJWT({
          ...claims,
          compositionRevision: snapshot.composition.revision,
          principal: customer,
          targetBuildMarker: ultramodernApiMarker.buildMarker,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID, typ: 'JWT' })
          .setIssuer(ISSUER)
          .setAudience(ultramodernApiMarker.appId)
          .setSubject(customer.principalId)
          .setIssuedAt(issuedAt)
          .setExpirationTime(issuedAt + 300)
          .setJti(randomUUID())
          .sign(privateKey),
    );
  return {
    delegated: yield* sign({ act: privacyActor, ver: DELEGATED_GATEWAY_ASSERTION_VERSION }),
    direct: yield* sign({ ver: EXTERNAL_GATEWAY_ASSERTION_VERSION }),
    environment: { ONTOS_GATEWAY_ISSUER: ISSUER, ONTOS_GATEWAY_PUBLIC_JWKS: jwks },
  };
});

const problems = { authentication: () => 'refused' as const, unavailable: () => 'unavailable' as const };
const bearer = (token: string) => Redacted.make(`Bearer ${token}`);
const answer = <Success, Requirements>(route: Effect.Effect<Success, string, Requirements>) =>
  route.pipe(Effect.match({ onFailure: (problem) => problem, onSuccess: () => 'admitted' }));

it.live('admits the customer own assertion and refuses the same customer relayed by a module', () =>
  Effect.gen(function* directCallerOnly() {
    const { delegated, direct, environment } = yield* fixture;
    const consumed: string[] = [];
    const outcomes = Effect.gen(function* askEveryGate() {
      return {
        delegatedGate: yield* answer(verifyOperationPrincipalWithoutRedemption(bearer(delegated), problems)),
        delegatedRoute: yield* answer(authenticateDirectOperationPrincipal(bearer(delegated), problems)),
        directGate: yield* answer(verifyOperationPrincipalWithoutRedemption(bearer(direct), problems)),
        directRoute: yield* answer(authenticateDirectOperationPrincipal(bearer(direct), problems)),
      };
    });
    const result = yield* outcomes.pipe(
      Effect.provide(makeGatewayPrincipalVerifierLayer(ConfigProvider.fromUnknown(environment))),
      Effect.provideService(ActiveApplicationCompositionService, makeActiveApplicationCompositionService(composition)),
      Effect.provideService(GatewayAssertionRedemptionService, {
        consume: ({ jti }) =>
          Effect.sync(() => {
            consumed.push(jti);
          }),
      }),
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request('https://commerce.example.test/api/portal-auth/enrollment')),
      ),
    );

    expect(result).toStrictEqual({
      delegatedGate: 'refused',
      delegatedRoute: 'refused',
      directGate: 'admitted',
      directRoute: 'admitted',
    });
    // Only the direct assertion was spent: a refused one is refused before redemption.
    expect(consumed).toHaveLength(1);
  }),
);
