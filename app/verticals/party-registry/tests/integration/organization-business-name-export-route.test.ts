// @effect-diagnostics nodeBuiltinImport:off -- Test-owned Ed25519 Assertion signing; expires: 2027-06-30.
// @effect-diagnostics strictEffectProvide:off -- Test-owned application root layers; expires: 2027-06-30.
import { generateKeyPairSync, sign } from 'node:crypto';

import {
  GatewayAssertionRedemptionService,
  OwnerAuthorizationOverlay,
  failClosedOwnerAuthorizationOverlay,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { publishTestApplicationCompositionAuthority, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { Clock, ConfigProvider, Context, Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { organizationBusinessNameExportReadApiLive } from '../../api/organization-business-name-export-read-server.ts';
import { partyRegistryApi } from '../../shared/api.ts';
import { OrganizationBusinessNameExportRequestSchema } from '../../shared/apis/organization-business-name-export.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { executeOrganizationBusinessNameExportWithAuthorization } from '../../src/api/organization-business-name-export-client.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';

/*
 * The public export route over its generated client, gateway assertion verification, the Core Read runtime and
 * PostgreSQL (PRIV-02-T07). The access gate, the assertion redemption and the signing key are test-owned, and
 * no Privacy owner takes part: the allowed control stops at the missing source enrollment.
 */
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const emptyContext = Context.makeUnsafe<unknown>(new Map());
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const EXPORT_CAPABILITY = 'party.registry.organization-business-name-export.read';

it.live('discloses nothing over HTTP to a caller who may not export the organization name', () =>
  Effect.gen(function* publicExportDenial() {
    const clock = yield* Clock.Clock;
    const composition = yield* makeApplicationCompositionSnapshotFixture(
      [ultramodernApiMarker.appId],
      ultramodernApiMarker.buildMarker,
    );
    const connections = yield* loadDatabaseConnectionPair();
    const adminContext = yield* Layer.build(
      PgClient.layer({ url: Redacted.make(connections.admin.connectionString) }).pipe(
        Layer.provideMerge(Reactivity.layer),
      ),
    );
    const coreAdmin = yield* testCoreDatabase.pipe(Effect.provide(adminContext));
    yield* publishTestApplicationCompositionAuthority(coreAdmin, composition);
    const fixture = yield* Effect.acquireRelease(
      makeLiveOperationFixture({
        access: 'allowed',
        allowedAudiences: ['party-registry'],
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        compositionRevision: composition.composition.revision,
        moduleAccess: 'configured-modules',
        moduleKeys: ['party.registry'],
        ownerRegistration: partyRegistryBackendRegistration,
        runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
      }),
      (value) => value.close().pipe(Effect.orDie),
    );
    const revoked = new Set<string>();
    const accessLayer = fixture.layer.pipe(
      Layer.provide(
        Layer.succeed(OwnerAuthorizationOverlay, {
          authorize: (transaction, input) =>
            revoked.has(input.capabilityKey)
              ? Effect.succeed('denied' as const)
              : failClosedOwnerAuthorizationOverlay.authorize(transaction, input),
        }),
      ),
    );

    const issuer = 'https://disposable-shell.ontos.test';
    const kid = 'party-business-name-export-route';
    const trusted = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
    const forged = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
    const jwks = yield* encodeJson({
      keys: [{ ...trusted.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
    });
    const authorization = Effect.fn('BusinessNameExportRoute.authorization')(function* authorization(
      key: typeof trusted.privateKey,
    ) {
      const now = Math.floor((yield* clock.currentTimeMillis) / 1000);
      const header = Base64Url.encode(yield* encodeJson({ alg: 'EdDSA', kid, typ: 'JWT' }));
      const claims = Base64Url.encode(
        yield* encodeJson({
          aud: 'party-registry',
          compositionRevision: composition.composition.revision,
          exp: now + GATEWAY_ASSERTION_TTL_SECONDS,
          iat: now,
          iss: issuer,
          jti: yield* nextId,
          principal: fixture.manager,
          sub: fixture.manager.principalId,
          targetBuildMarker: ultramodernApiMarker.buildMarker,
          ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
        }),
      );
      const content = `${header}.${claims}`;
      return `Bearer ${content}.${Base64Url.encode(sign(null, new TextEncoder().encode(content), key))}`;
    });

    const api = HttpApi.make('PartyRegistryApi').add(partyRegistryApi.groups.organizationBusinessNameExport);
    const handlers = organizationBusinessNameExportReadApiLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          ActionPrincipalVerifierLive,
          makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
        ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
      ),
      Layer.provide(Layer.succeed(GatewayAssertionRedemptionService, { consume: () => Effect.void })),
      Layer.provide(accessLayer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ ONTOS_GATEWAY_ISSUER: issuer, ONTOS_GATEWAY_PUBLIC_JWKS: jwks }),
        ),
      ),
    );
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(api).pipe(
            Layer.provide(handlers),
            Layer.provideMerge(accessLayer),
            Layer.provide(HttpServer.layerServices),
            Layer.provide(NodeCrypto.layer),
          ),
          { disableLogger: true },
        ),
      ),
      (value) => Effect.promise(value.dispose.bind(value)).pipe(Effect.orDie),
    );
    const nativeFetch: typeof fetch = (input, init) => app.handler(new Request(input, init), emptyContext);
    const payload = yield* Schema.decodeEffect(OrganizationBusinessNameExportRequestSchema)({
      partyRef: {
        moduleId: 'party.registry',
        resourceId: yield* nextId,
        resourceType: 'party.registry.party',
        tenantId: fixture.tenantId,
      },
      sourceReference: {
        occurrenceId: 'occurrence',
        recordId: 'record',
        source: { issuer: 'fixture', namespace: 'customers', recordType: 'organization', routeRef: 'route' },
      },
    });
    const exportName = Effect.fn('BusinessNameExportRoute.export')(function* exportName(
      key: typeof trusted.privateKey,
    ) {
      return yield* executeOrganizationBusinessNameExportWithAuthorization(
        payload,
        yield* authorization(key),
        yield* nextId,
        { baseUrl: 'https://party.ontos.test', compositionRevision: composition.composition.revision },
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch), Effect.flip);
    });

    // Control: an allowed caller reaches the owner, which still discloses nothing without a source enrollment.
    expect(yield* exportName(trusted.privateKey)).toMatchObject({ status: 503 });
    // An assertion the Shell did not sign is not a caller.
    expect(yield* exportName(forged.privateKey)).toMatchObject({ status: 401 });
    // The same caller, once the capability is withdrawn, is refused before the owner.
    revoked.add(EXPORT_CAPABILITY);
    expect(yield* exportName(trusted.privateKey)).toMatchObject({ status: 403 });
    return yield* Effect.void;
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);
