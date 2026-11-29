import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { ConfigProvider, Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { NetAddress } from 'effect/net';
import { describe, expect, it } from 'effect-rstest';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

import { makeContentApiRuntime } from '../../api/index.ts';
import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  RenameContentResultSchema,
  SaveRevisionResultSchema,
} from '../../shared/action-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { publishComposition } from '../support/production-composition.fixture.ts';

/*
 * Every Content Action over the module's production HTTP assembly: Shell-shaped signed assertions, durable redemption,
 * the production access decision against real SpiceDB and native PostgreSQL. The Shell issuing the assertion is not
 * run; the test signs with a key the runtime is configured to trust.
 */

const ORIGIN = 'http://content.production-http.test';
const ISSUER = 'https://shell.content-production-http.test';
const KEY_ID = 'content-production-http';
const AUTHORING_KEYS = [
  'commerce.content.content.create',
  'commerce.content.content.rename',
  'commerce.content.variant.create',
  'commerce.content.revision.save',
  'commerce.content.selection.change',
];

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const base64url = (value: string) => Buffer.from(value).toString('base64url');
const nativeServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

interface Principal {
  readonly authBindingId: string;
  readonly authContextRef: string;
  readonly authMethod: string;
  readonly principalId: string;
  readonly tenantId: string;
}

const serveComposition = Effect.fnUntraced(function* serveComposition(document: string) {
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.succeed(
        request.url === '/active'
          ? HttpServerResponse.text(document, {
              contentType: 'application/json',
              headers: { 'cache-control': 'no-store' },
            })
          : HttpServerResponse.empty({ status: 404 }),
      ),
    ),
  );
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The composition source must bind one loopback TCP server');
  }
  return `http://127.0.0.1:${server.address.port}/active`;
});

/** The production assembly over this environment's database and SpiceDB, trusting the test gateway key. */
const mountContent = Effect.fnUntraced(function* mountContent() {
  const { document, revision } = yield* publishComposition();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const spiceDb = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
  const assembled = makeContentApiRuntime(
    ConfigProvider.fromUnknown({
      DATABASE_URL: connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: yield* serveComposition(document),
      ONTOS_GATEWAY_ISSUER: ISSUER,
      ONTOS_GATEWAY_PUBLIC_JWKS: encodeJson({
        keys: [{ ...publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid: KEY_ID, use: 'sig' }],
      }),
      SPICEDB_CA_CERT: yield* Effect.fromOption(Option.fromUndefinedOr(spiceDb.caCertificate)),
      SPICEDB_ENDPOINT: spiceDb.endpoint,
      SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
    }),
  );
  const runtime = yield* Effect.acquireRelease(
    Effect.sync(() => assembled.createHandler()),
    (handler) => Effect.promise(() => handler.dispose()).pipe(Effect.orDie),
  );

  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      adminConnectionString: Redacted.make(connections.admin.connectionString),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: revision,
      moduleKeys: ['commerce.content'],
      runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );

  /** A fresh single-use assertion for exactly this principal, then one request under it. */
  const post = Effect.fnUntraced(function* post(
    principal: Principal,
    action: string,
    body: Schema.Json,
    idempotencyKey: string | null = randomUUID(),
  ) {
    const issuedAt = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000);
    const { authBindingId, authContextRef, authMethod, principalId, tenantId } = principal;
    const signed = [
      { alg: 'EdDSA', kid: KEY_ID, typ: 'JWT' },
      {
        aud: 'content',
        compositionRevision: revision,
        exp: issuedAt + GATEWAY_ASSERTION_TTL_SECONDS,
        iat: issuedAt,
        iss: ISSUER,
        jti: randomUUID(),
        principal: {
          authBindingId,
          authContextRef,
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authMethod,
          principalId,
          tenantId,
        },
        sub: principalId,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      },
    ]
      .map((part) => base64url(encodeJson(part)))
      .join('.');
    const token = `${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`;
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      origin: ORIGIN,
      'x-correlation-id': `content-production-http-${randomUUID()}`,
    });
    if (idempotencyKey !== null) {
      headers.set('idempotency-key', idempotencyKey);
    }
    const response = yield* Effect.promise(() =>
      runtime.handler(
        new Request(`${ORIGIN}/content/actions/${action}`, { body: encodeJson(body), headers, method: 'POST' }),
      ),
    );
    const text = yield* Effect.promise(() => response.text());
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text);
    return { body: decoded, status: response.status, text };
  });
  return { fixture, post };
});

describe('Content Actions over the production HTTP assembly', () => {
  it.live(
    'serves every authoring and selection Action to a granted editor and no other',
    () =>
      Effect.gen(function* journey() {
        const { fixture, post } = yield* mountContent();
        const { manager, reader, tenantId } = fixture;
        yield* grantTestTenantRoleAccess({
          ...(yield* environmentTestAccessTarget),
          holders: [
            { capabilityKeys: AUTHORING_KEYS, principalId: manager.principalId },
            { capabilityKeys: ['commerce.content.content.create'], principalId: reader.principalId },
          ],
          legalEntityIds: [fixture.legalEntityId],
          tenantId,
        });
        const accepted = <Result extends Schema.ConstraintDecoder<unknown>>(
          result: Result,
          response: Effect.Success<ReturnType<typeof post>>,
        ) => {
          expect(response.status, response.text).toBe(200);
          return Schema.decodeUnknownEffect(result)(response.body);
        };

        const key = randomUUID();
        const newPage = { internalName: 'About us', kind: 'PAGE' };
        const created = yield* accepted(
          CreateContentResultSchema,
          yield* post(manager, 'create-content', newPage, key),
        );
        expect((yield* post(manager, 'create-content', newPage, key)).body).toEqual(created);
        const { contentId } = created;
        yield* accepted(
          RenameContentResultSchema,
          yield* post(manager, 'rename-content', { contentId, expectedVersion: 1, internalName: 'Our story' }),
        );
        const { variantId } = yield* accepted(
          CreateVariantResultSchema,
          yield* post(manager, 'create-variant', { contentId, language: 'cs', scope: { kind: 'TENANT' } }),
        );
        const draft = { contentId, document: { blocks: [], title: 'Tajný nadpis' }, variantId };
        const saved = yield* post(manager, 'save-revision', draft);
        yield* accepted(SaveRevisionResultSchema, saved);
        expect(saved.text).not.toContain('Tajný');
        const stale = yield* post(manager, 'save-revision', draft);
        expect([stale.status, stale.body]).toEqual([409, expect.objectContaining({ code: 'stale_revision' })]);
        expect(stale.text).not.toContain('Tajný');

        const selection = { expectedVersion: 0, language: 'cs', use: { useKey: 'about-us' } };
        expect(
          yield* accepted(
            ChangeSelectionResultSchema,
            yield* post(manager, 'change-selection', {
              ...selection,
              choice: 'VARIANT',
              target: { kind: 'TENANT' },
              variantId,
            }),
          ),
        ).toEqual({ changePosition: 1, version: 1 });

        // D23-G13: the production assembly confirms no Storefront, and removing needs no confirmation.
        const storefront = { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' };
        const blocked = yield* post(manager, 'change-selection', { ...selection, choice: 'NONE', target: storefront });
        expect([blocked.status, blocked.body]).toEqual([
          503,
          expect.objectContaining({ code: 'storefront_context_unavailable', retryable: true }),
        ]);
        expect(
          yield* accepted(
            ChangeSelectionResultSchema,
            yield* post(manager, 'change-selection', { ...selection, choice: 'UNSET', target: storefront }),
          ),
        ).toEqual({ version: 0 });

        // A Market, hostname or any other unknown member is refused, not ignored.
        const excess = yield* post(manager, 'create-variant', {
          contentId,
          language: 'de',
          scope: { kind: 'TENANT', market: 'cz' },
        });
        expect(excess.status, excess.text).toBe(400);
        expect((yield* post(manager, 'create-content', newPage, null)).status).toBe(428);

        // Holding one capability grants no other.
        yield* accepted(CreateContentResultSchema, yield* post(reader, 'create-content', newPage));
        const refused = yield* Effect.forEach(
          [
            ['rename-content', { contentId, expectedVersion: 2, internalName: 'Taken over' }],
            ['create-variant', { contentId, language: 'de', scope: { kind: 'TENANT' } }],
            ['save-revision', draft],
            ['change-selection', { ...selection, choice: 'NONE', expectedVersion: 1, target: { kind: 'TENANT' } }],
          ] as const,
          ([action, body]) => post(reader, action, body),
          { concurrency: 1 },
        );
        expect(refused.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );
});
