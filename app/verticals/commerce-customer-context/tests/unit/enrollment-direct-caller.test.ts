import { randomUUID } from 'node:crypto';

import {
  ActiveApplicationCompositionService,
  GatewayAssertionRedemptionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { DELEGATED_GATEWAY_ASSERTION_VERSION, EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { Layer, Clock, ConfigProvider, Effect, Redacted, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import {
  authenticateStorefrontRealmCaller,
  verifyStorefrontRealmCallerWithoutRedemption,
} from '../../api/auth/action-principal.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from '../../src/enrollment/orchestration/owner-transition-production.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

/*
 * The enrollment routes read a gateway assertion themselves instead of dispatching only through Core's gate, so they
 * state their own `accessActor`: the Storefront client itself, or the Storefront API edge relaying it (ADR-0039).
 */

const ISSUER = 'https://shell.ontos.test';
const KEY_ID = 'enrollment-direct-caller';
const PRIVACY_BUILD = 'privacy-fixture-release';
const EDGE_BUILD = 'storefront-api-fixture-release';
const composition = makeApplicationCompositionSnapshotFixture(
  [ultramodernApiMarker.appId, 'privacy', 'commerce-storefront-api'],
  {
    'commerce-storefront-api': EDGE_BUILD,
    privacy: PRIVACY_BUILD,
    [ultramodernApiMarker.appId]: ultramodernApiMarker.buildMarker,
  },
);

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
const edgeActor = { appId: 'commerce-storefront-api', buildMarker: EDGE_BUILD, principalId: randomUUID() };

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
  const sign = (claims: { readonly act?: typeof edgeActor | typeof privacyActor; readonly ver: number }) =>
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
    direct: yield* sign({ ver: EXTERNAL_GATEWAY_ASSERTION_VERSION }),
    edge: yield* sign({ act: edgeActor, ver: DELEGATED_GATEWAY_ASSERTION_VERSION }),
    environment: { ONTOS_GATEWAY_ISSUER: ISSUER, ONTOS_GATEWAY_PUBLIC_JWKS: jwks },
    otherModule: yield* sign({ act: privacyActor, ver: DELEGATED_GATEWAY_ASSERTION_VERSION }),
  };
});

const problems = { authentication: () => 'refused' as const, unavailable: () => 'unavailable' as const };
const bearer = (token: string) => Redacted.make(`Bearer ${token}`);
const answer = <Success, Requirements>(route: Effect.Effect<Success, string, Requirements>) =>
  route.pipe(Effect.match({ onFailure: (problem) => problem, onSuccess: () => 'admitted' }));

it.live('admits the Storefront client and the Storefront API edge relaying it, never another module', () =>
  Effect.gen(function* edgeCallerOnly() {
    const { direct, edge, environment, otherModule } = yield* fixture;
    const consumed: string[] = [];
    let databaseSeconds = (yield* Clock.currentTimeMillis) / 1000;
    const outcomes = Effect.gen(function* askEveryGate() {
      return {
        directGate: yield* answer(verifyStorefrontRealmCallerWithoutRedemption(bearer(direct), problems)),
        directRoute: yield* answer(authenticateStorefrontRealmCaller(bearer(direct), problems)),
        edgeGate: yield* answer(verifyStorefrontRealmCallerWithoutRedemption(bearer(edge), problems)),
        edgeRoute: yield* answer(authenticateStorefrontRealmCaller(bearer(edge), problems)),
        otherModuleGate: yield* answer(verifyStorefrontRealmCallerWithoutRedemption(bearer(otherModule), problems)),
        otherModuleRoute: yield* answer(authenticateStorefrontRealmCaller(bearer(otherModule), problems)),
        // Nothing redeems it here, so this gate itself refuses it once the database says it ended.
        ...(yield* Effect.suspend(() => {
          databaseSeconds += 331;
          return answer(verifyStorefrontRealmCallerWithoutRedemption(bearer(direct), problems));
        }).pipe(Effect.map((endedGate) => ({ endedGate })))),
      };
    });
    const result = yield* Effect.flatMap(
      Layer.build(makeGatewayPrincipalVerifierLayer(ConfigProvider.fromUnknown(environment))),
      (context) => Effect.provideContext(outcomes, context),
    ).pipe(
      Effect.provideService(ActiveApplicationCompositionService, makeActiveApplicationCompositionService(composition)),
      Effect.provideService(CommerceEnrollmentOwnerTransactionRunner, {
        run: () => Effect.die('No Tenant phase runs while a caller is authenticated'),
        runWorker: (operation) => operation(() => Effect.sync(() => [{ database_seconds: databaseSeconds }])),
      }),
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
      directGate: 'admitted',
      directRoute: 'admitted',
      edgeGate: 'admitted',
      edgeRoute: 'admitted',
      endedGate: 'refused',
      otherModuleGate: 'refused',
      otherModuleRoute: 'refused',
    });
    // Only the admitted assertions were spent: a refused one is refused before redemption.
    expect(consumed).toHaveLength(2);
  }),
);
