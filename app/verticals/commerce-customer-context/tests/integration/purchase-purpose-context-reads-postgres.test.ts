import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { ContextAccessLive, makeActiveApplicationCompositionService } from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { grantTestTenantOwnerAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeChildProcessSpawner, NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Context, Effect, Layer, Option, Redacted, Schema, Stream } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { ChildProcess } from 'effect/process';
import { HttpServer, HttpServerResponse } from 'effect/http';
import { Base64 } from 'effect/encoding';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { guestSessionRefOf } from '../../shared/domain/guest-session.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import { guestSessionPersistenceForTransaction } from '../../src/persistence/guest-session-persistence.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../../src/persistence/owner-authorization-overlay.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(NodeCrypto.layer),
);
const appRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const ReceiverMarkerSchema = Schema.Struct({
  appId: Schema.Literal('commerce-customer-context'),
  buildMarker: Schema.String,
});
const ReceiverReadySchema = Schema.Struct({
  marker: ReceiverMarkerSchema,
  port: Schema.Number,
  type: Schema.Literal('ready'),
});
const KEY = Base64.encode(Uint8Array.from({ length: 32 }, () => 9));
const STOREFRONT = '40000000-0000-4000-8000-0000000000e2';
const MARKET = '50000000-0000-4000-8000-0000000000e2';

/**
 * #1930 through the real production receiver (the same signed Gateway assertion harness as the purchase-resolution
 * plan): the two purchase-purpose Reads are reachable for the authorized caller and refused for any other, and with
 * no production Market eligibility adapter every answer that needs it is UNAVAILABLE, never verified.
 */
const purchasePurposeReads = Effect.gen(function* purchasePurposeReadsEffect() {
  const artifact = fileURLToPath(
    new URL(`../../node_modules/.cache/ontos-e29-l2-purpose/${randomUUID()}.mjs`, import.meta.url),
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => rm(artifact, { force: true })));
  const bundle = yield* ChildProcess.make(
    'mise',
    [
      'exec',
      '--',
      'pnpm',
      'exec',
      'esbuild',
      'verticals/commerce-customer-context/tests/support/purchase-resolution-permission-plan-receiver.fixture.ts',
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--packages=external',
      `--outfile=${artifact}`,
    ],
    { cwd: appRoot, stderr: 'pipe', stdout: 'pipe' },
  );
  const [bundleExit] = yield* Effect.all(
    [bundle.exitCode, Stream.runDrain(bundle.stdout), Stream.runDrain(bundle.stderr)],
    { concurrency: 3 },
  );
  expect(bundleExit).toBe(0);
  const description = yield* ChildProcess.make(process.execPath, [artifact, '--describe'], {
    cwd: appRoot,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [markerLines, descriptionExit] = yield* Effect.all(
    [
      description.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runCollect),
      description.exitCode,
      Stream.runDrain(description.stderr),
    ],
    { concurrency: 3 },
  );
  expect(descriptionExit).toBe(0);
  const marker = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ReceiverMarkerSchema))(markerLines[0]);
  const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(marker.buildMarker, []);
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'stabilization-1268-address-plan',
  });
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionKeys: [],
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      allowedAudiences: ['commerce-customer-context'],
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: snapshot.composition.revision,
      expectedDeployment: { ...ultramodernApiMarker, buildMarker: marker.buildMarker },
      moduleKeys: ['commerce.customer-context'],
      ownerRegistration: commerceCustomerContextRegistration,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (resource) => resource.close().pipe(Effect.orDie),
  );
  yield* grantTestTenantOwnerAccess({
    adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
    legalEntityIds: [fixture.legalEntityId],
    memberPrincipalIds: [fixture.legalEntityOnly.principalId],
    owner: fixture.manager,
    spiceDb: yield* liveFixtureSpiceDb(fixture.permissionEnvironment),
    writerConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
  });
  const adminContext = yield* Layer.build(
    PgClient.layerFrom(PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) })).pipe(
      Layer.provideMerge(Reactivity.layer),
    ),
  );
  const admin = yield* makeWithDefaults({ relations: commerceCustomerContextRelations }).pipe(
    Effect.provideService(PgClient.PgClient, Context.get(adminContext, PgClient.PgClient)),
  );
  const [identity] = yield* admin.execute<{ readonly database: string }>(
    sql`select current_database() as database`,
    'objects',
  );
  expect(identity?.database).toBe(isolated.connections.runtime.database);
  const ownerLayer = commerceCustomerContextOwnerAuthorizationOverlayLive.pipe(Layer.provide(ContextAccessLive));
  const context = yield* Layer.build(fixture.layer.pipe(Layer.provide(ownerLayer)));
  // A real Guest session of the trusted Storefront, recorded by the owner's own routine under the Core scope.
  const session = yield* fixture
    .prepareOwner(
      (transaction) =>
        Effect.gen(function* recordGuestSession() {
          const [clock] = yield* transaction
            .select({
              expiresAt: sql<string>`to_char((transaction_timestamp() + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
              issuedAt: sql<string>`to_char(transaction_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
            })
            .from(sql`(select 1) as native_clock`);
          if (clock === undefined) {
            return yield* Effect.die('No native Guest session clock');
          }
          const recorded = yield* guestSessionPersistenceForTransaction(transaction).issue({
            actionInvocationId: randomUUID(),
            actorPrincipalId: fixture.manager.principalId,
            expiresAt: clock.expiresAt,
            issuedAt: clock.issuedAt,
            storefrontAppId: STOREFRONT,
          });
          return Option.getOrThrow(recorded);
        }),
      'required',
    )
    .pipe(Effect.provideContext(context));
  const principal = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
  const pair = yield* Effect.promise(() => generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }));
  const publicJwk = yield* Effect.promise(() => exportJWK(pair.publicKey));
  const issuer = 'https://native-purchase-purpose.ontos.test';
  const source = yield* HttpServer.HttpServer;
  const snapshotDocument = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(snapshot);
  yield* source.serve(Effect.succeed(HttpServerResponse.text(snapshotDocument, { contentType: 'application/json' })));
  if (!Schema.is(Schema.Struct({ port: Schema.Number }))(source.address)) {
    return yield* Effect.die('No composition TCP address');
  }
  const environment = {
    ...fixture.permissionEnvironment,
    APP_ENV_PATH: '/dev/null',
    DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
    DATABASE_URL: isolated.connections.runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `http://127.0.0.1:${source.address.port}/active-composition`,
    ONTOS_GATEWAY_ISSUER: issuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({
      keys: [{ ...publicJwk, alg: 'EdDSA', kid: 'purchase-purpose', use: 'sig' }],
    }),
    ONTOS_PURCHASING_CONTEXT_KEY: KEY,
    SPICEDB_PRESHARED_KEY: Redacted.value(fixture.permissionEnvironment.SPICEDB_PRESHARED_KEY),
  };
  const child = yield* ChildProcess.make(process.execPath, [artifact], {
    cwd: appRoot,
    env: environment,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  yield* Stream.runDrain(child.stderr).pipe(Effect.forkScoped);
  const firstLine = yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
  if (Option.isNone(firstLine)) {
    return yield* Effect.die('Default purchase receiver did not start');
  }
  const ready = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ReceiverReadySchema))(firstLine.value);
  expect(ready.marker).toEqual(marker);
  const baseUrl = `http://127.0.0.1:${ready.port}`;
  const freshAssertion = (actor: { readonly principalId: string }, trustedStorefrontId: string | null = STOREFRONT) =>
    Effect.gen(function* issueFreshAssertion() {
      const [clock] = yield* admin.execute<{ readonly epoch: number }>(
        sql`select floor(extract(epoch from clock_timestamp()))::integer as epoch`,
        'objects',
      );
      if (clock === undefined) {
        return yield* Effect.die('No native gateway clock');
      }
      return yield* Effect.promise(() =>
        new SignJWT({
          compositionRevision: snapshot.composition.revision,
          principal: trustedStorefrontId === null ? actor : { ...actor, trustedStorefrontId },
          targetBuildMarker: marker.buildMarker,
          ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'purchase-purpose', typ: 'JWT' })
          .setAudience('commerce-customer-context')
          .setIssuer(issuer)
          .setSubject(actor.principalId)
          .setIssuedAt(clock.epoch)
          .setExpirationTime(clock.epoch + GATEWAY_ASSERTION_TTL_SECONDS)
          .setJti(randomUUID())
          .sign(pair.privateKey),
      );
    });
  const invoke = (
    route: string,
    input: Readonly<object>,
    actor: { readonly principalId: string } = principal,
    trustedStorefrontId: string | null = STOREFRONT,
  ) =>
    Effect.gen(function* invokeRead() {
      const assertion = yield* freshAssertion(actor, trustedStorefrontId);
      const response = yield* Effect.promise(() =>
        fetch(`${baseUrl}/reads/${route}`, {
          body: JSON.stringify(input),
          headers: {
            authorization: `Bearer ${assertion}`,
            'content-type': 'application/json',
            'x-correlation-id': randomUUID(),
          },
          method: 'POST',
        }),
      );
      return { body: yield* Effect.promise(() => response.json()), status: response.status };
    });
  const sessionId = session.guestSessionId;
  const request = {
    candidateDigest: 'c'.repeat(64),
    operation: 'PREPARE' as const,
    purpose: 'PURCHASE' as const,
    scope: {
      channelId: 'B2C' as const,
      holder: {
        continuity: {
          guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
          guestSessionRef: guestSessionRefOf(sessionId),
        },
        kind: 'GUEST' as const,
      },
      marketId: MARKET,
      sellingLegalEntityId: fixture.legalEntityId,
      storefrontId: STOREFRONT,
      tenantId: fixture.tenantId,
    },
  };
  const unavailable = { _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: 'MARKET_UNVERIFIABLE', retryable: true };

  const [now] = yield* admin.execute<{ readonly millis: number }>(
    sql`select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::double precision as millis`,
    'objects',
  );
  if (now === undefined) {
    return yield* Effect.die('No native sealing clock');
  }
  // A context the owner would issue were Market eligibility available: sealed with the receiver's key.
  const sealed = yield* purchasePurposeContextAuthority(
    {
      market: { verify: () => Effect.succeed('ELIGIBLE') },
      rights: {
        counterparty: () => Effect.succeed('PERMISSION_NOT_HELD'),
        guestSession: () =>
          Effect.succeed(
            Option.some({
              expiresAt: now.millis + 3_600_000,
              issuedAt: now.millis - 1000,
              revision: 1,
              revoked: false,
            }),
          ),
        retail: () => Effect.succeed('PERMISSION_NOT_HELD'),
      },
    },
    {
      legalEntityId: fixture.legalEntityId,
      principalId: principal.principalId,
      relayedShopCustomer: false,
      storefrontId: STOREFRONT,
      tenantId: fixture.tenantId,
    },
  )
    .issue(request)
    .pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_PURCHASING_CONTEXT_KEY: KEY }),
      ),
      Effect.provideContext(yield* Layer.build(NodeCrypto.layer)),
    );
  const contextRef = 'contextRef' in sealed ? sealed.contextRef : '';
  expect(contextRef.startsWith('ccc:purchase:')).toBe(true);

  // The authorized caller reaches both Reads through the real runtime; the answer is UNAVAILABLE in production wiring.
  const issued = yield* invoke('issue-purchase-purpose-context', request);
  expect(issued).toMatchObject({ body: unavailable, status: 200 });
  const verified = yield* invoke('verify-purchase-purpose-context', { contextRef, request });
  expect(verified).toMatchObject({ body: unavailable, status: 200 });
  // Not even a context the owner itself sealed verifies while the eligibility of the Market cannot be proven.
  expect(JSON.stringify([issued.body, verified.body])).not.toContain('PURCHASE_CONTEXT_VERIFIED');
  expect(JSON.stringify([issued.body, verified.body])).not.toContain('PURCHASE_CONTEXT_ISSUED');

  const claimed = (route: string, scope: Readonly<object>) =>
    route.startsWith('issue')
      ? { ...request, scope: { ...request.scope, ...scope } }
      : { contextRef, request: { ...request, scope: { ...request.scope, ...scope } } };
  for (const route of ['issue-purchase-purpose-context', 'verify-purchase-purpose-context']) {
    const input = route.startsWith('issue') ? request : { contextRef, request };
    // A caller the Tenant does not know is refused before any claim is looked at.
    const stranger = { ...principal, principalId: randomUUID() };
    expect(yield* invoke(route, input, stranger)).toMatchObject({ status: 403 });
    expect(JSON.stringify((yield* invoke(route, input, stranger)).body)).not.toContain('PURCHASE_CONTEXT');
    // No trusted Storefront in the assertion: the Read has no scope to act in and states nothing about a context.
    const noStorefront = yield* invoke(route, input, principal, null);
    expect(noStorefront.status).not.toBe(200);
    expect(JSON.stringify(noStorefront.body)).not.toContain('PURCHASE_CONTEXT');
    // A claim for another Storefront, company or Tenant than the trusted scope is a typed mismatch, never an answer.
    for (const forged of [
      { storefrontId: randomUUID() },
      { sellingLegalEntityId: randomUUID() },
      { tenantId: randomUUID() },
    ]) {
      expect(yield* invoke(route, claimed(route, forged))).toMatchObject({
        body: { _tag: 'PURCHASE_CONTEXT_MISMATCH', reason: 'SCOPE_MISMATCH' },
        status: 200,
      });
    }
    // A malformed claim is invalid, never an outcome.
    expect((yield* invoke(route, { ...request, candidateDigest: 'x' })).status).toBe(400);
  }
  // A signed assertion is single-use.
  const replayToken = yield* freshAssertion(principal);
  const replayRequest = () =>
    new Request(`${baseUrl}/reads/issue-purchase-purpose-context`, {
      body: JSON.stringify(request),
      headers: {
        authorization: `Bearer ${replayToken}`,
        'content-type': 'application/json',
        'x-correlation-id': randomUUID(),
      },
      method: 'POST',
    });
  expect((yield* Effect.promise(() => fetch(replayRequest()))).status).toBe(200);
  expect((yield* Effect.promise(() => fetch(replayRequest()))).status).toBe(401);
  return yield* Effect.void;
});

it.layer(Layer.merge(nativeServices, standInDatabaseClock), { excludeTestServices: true })(
  'native purchase-purpose Reads',
  (suite) => {
    suite.effect(
      'reaches both Reads for the authorized caller, refuses any other, and is UNAVAILABLE without a Market adapter',
      () => purchasePurposeReads,
      120_000,
    );
  },
);
