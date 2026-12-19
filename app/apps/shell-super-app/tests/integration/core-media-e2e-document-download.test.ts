import { catalogDocumentLink } from '@app/catalog-customer-product-contracts/catalog-document-disclosure';
import {
  CatalogDocumentAssetCheck,
  fetchCatalogDocumentBytes,
} from '@app/catalog/integrations/core-media-document-bytes';
import { CATALOG_DOCUMENT_DOWNLOAD_WORKLOAD } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { sha256 } from '@noble/hashes/sha2.js';
import { ConfigProvider, Effect, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld, ShellEdge } from '../support/core-media-e2e-fixture.ts';
import { bytesOf, downloadOf, metadataOf, putBytes, refOf, reserve } from '../support/core-media-e2e-steps.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED (#1791). The two real HTTP routes of the first document owner path on the production
 * Shell: a person links one asset to a Catalog document (`POST /core/actions/change-document-link`), and the Catalog
 * deployment then fetches those bytes with its module credential (`POST /core/media/document-downloads`). The
 * credential is a real Better Auth key row verified by the production verifier; the download runs as the tenant's
 * enrolled workload over the real gate, PostgreSQL, SpiceDB and the real S3 adapter on an S3-compatible EMULATOR
 * (NOT R2).
 *
 * The bytes are also fetched by Catalog's own client over the loopback server, and the path of the link Catalog
 * prepares is opened on the content route by a permitted person, then refused to others and after a revoke.
 *
 * Substituted: the person's authentication (a header names the seeded principal), the module's identity in the
 * installed composition (a contract fixture) and the deployment's credential binding (supplied as configuration).
 * The Catalog process does not run here.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const CATALOG_BUILD = 'catalog-build';
/** Two Catalog documents that share one asset, and an id that is no document at all. */
const DOCUMENT_A = '0a000000-0000-4000-8000-00000000000a';
const DOCUMENT_B = '0b000000-0000-4000-8000-00000000000b';
const MADE_UP_DOCUMENT = '0f000000-0000-4000-8000-00000000000f';

const documentOf = (tenantId: string, resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.document-assignment',
    tenantId,
  }) as const;
const catalogContract = () => makeModuleContractFixture({ appId: 'catalog', moduleId: 'commerce.catalog' });

const person = (world: MediaE2eWorld, name: string): E2eActor => {
  const actor = world.people.get(name);
  if (actor === undefined) {
    throw new Error(`The world has no ${name}`);
  }
  return actor;
};

/** One Better Auth API key, stored as the provider stores it: only the SHA-256 of the raw key. */
const storeApiKey = (world: MediaE2eWorld, keyId: string, rawKey: string) =>
  Effect.gen(function* storeKey() {
    const userId = `user-${keyId}`;
    yield* world.admin.unsafe(
      `insert into auth."user" (id, name, email, email_verified, created_at, updated_at)
       values ($1, $1, $1 || '@example.invalid', true, now(), now())`,
      [userId],
    );
    yield* world.admin.unsafe(
      `insert into auth.apikey (id, config_id, reference_id, key, enabled, rate_limit_enabled, created_at, updated_at)
       values ($1, 'default', $2, $3, true, false, now(), now())`,
      [keyId, userId, Buffer.from(sha256(bytesOf(rawKey))).toString('base64url')],
    );
  }).pipe(Effect.orDie);

/**
 * The Core side of a module credential, as an operator's install writes it: a principal of the platform tenant and one
 * binding of the key to it. The default is the one valid shape; every option makes one look-alike that must get no bytes.
 */
interface ModuleKeyIdentity {
  readonly bindingStatus?: 'active' | 'disabled' | 'revoked';
  readonly kind?: 'human' | 'integration' | 'service' | 'system';
  readonly principalStatus?: 'active' | 'archived' | 'disabled';
  /** The tenant of the module's principal: the platform tenant, which is not the tenant of the asset, unless named. */
  readonly tenant?: { readonly id: string; readonly status: 'active' | 'archived' | 'suspended' };
}
/** A raw module key of 40 characters, named by what is wrong with its Core identity. */
const rawKeyOf = (name: string) => `e2e-${name}-key-`.padEnd(40, '0');
const PLATFORM_TENANT = '0c000000-0000-4000-8000-0000000000c1';
const SUSPENDED_TENANT = '0c000000-0000-4000-8000-0000000000c2';

const bindModuleKey = (world: MediaE2eWorld, keyId: string, options: ModuleKeyIdentity = {}) =>
  Effect.gen(function* bindKey() {
    const bindingStatus = options.bindingStatus ?? 'active';
    const tenant = options.tenant ?? { id: PLATFORM_TENANT, status: 'active' };
    yield* world.admin.unsafe(
      `insert into core.tenants (tenant_id, slug, name, status, default_locale)
       values ($1::uuid, $1, 'Module tenant', $2, 'en') on conflict do nothing`,
      [tenant.id, tenant.status],
    );
    const [created] = yield* world.admin.unsafe<{ readonly principal_id: string }>(
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
       values (gen_random_uuid(), $1::uuid, $2, $3, $4, case when $2 = 'system' then 'fixture.module-key-job' end)
       returning principal_id::text as principal_id`,
      [tenant.id, options.kind ?? 'service', `Module ${keyId}`, options.principalStatus ?? 'active'],
    );
    const principalId = created?.principal_id ?? '';
    yield* world.admin.unsafe(
      `insert into core.principal_auth_bindings
         (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status, revoked_at)
       values ($1::uuid, $2::uuid, $3, 'better_auth', 'api_key', $4, $5, case when $5 = 'revoked' then now() end)`,
      [tenant.id, principalId, STAFF_AUTHENTICATION_NAMESPACE_ID, keyId, bindingStatus],
    );
    return { principalId };
  }).pipe(Effect.orDie);

/** One API key and the Core identity an install gives it. */
const issueModuleKey = (world: MediaE2eWorld, keyId: string, rawKey: string, options?: ModuleKeyIdentity) =>
  Effect.gen(function* issueKey() {
    yield* storeApiKey(world, keyId, rawKey);
    return yield* bindModuleKey(world, keyId, options);
  });

/** The production Shell runtime, with the deployment's module bindings read when the runtime starts. */
const platformWithBindings = (bindingsOf: () => string) => ({
  ...platform,
  makeShellAuthenticationApiRuntime: (...args: Parameters<typeof makeShellAuthenticationApiRuntime>) =>
    makeShellAuthenticationApiRuntime(
      args[0],
      args[1],
      args[2],
      args[3],
      args[4],
      args[5],
      args[6],
      args[7],
      args[8],
      args[9],
      args[10],
      args[11],
      ConfigProvider.layer(ConfigProvider.fromUnknown({ ONTOS_GATEWAY_MODULE_BINDINGS: bindingsOf() })),
    ),
});

const changeLink = (
  edge: ShellEdge,
  actor: E2eActor,
  world: MediaE2eWorld,
  input: {
    readonly change: 'END' | 'LINK';
    readonly documentId?: string;
    readonly idempotencyKey: string | null;
    readonly mediaAssetId: string;
  },
) => {
  const base = { 'content-type': 'application/json', 'x-correlation-id': 'e2e-document-link' };
  const headers = input.idempotencyKey === null ? base : { ...base, 'idempotency-key': input.idempotencyKey };
  return edge.request({
    actor,
    body: JSON.stringify({
      change: input.change,
      documentRef: documentOf(world.tenantId, input.documentId ?? DOCUMENT_A),
      mediaAssetRef: refOf(world.tenantId, input.mediaAssetId),
    }),
    headers,
    method: 'POST',
    path: '/core/actions/change-document-link',
  });
};

const documentBytes = (
  edge: ShellEdge,
  input: {
    readonly apiKey?: string;
    readonly documentId?: string;
    readonly mediaAssetId: string;
    /** A reconnect of a download that began earlier names the range it wants. */
    readonly range?: string | undefined;
    readonly tenantId: string;
  },
) => {
  const base = { 'content-type': 'application/json', 'x-correlation-id': 'e2e-document-bytes' };
  const ranged = input.range === undefined ? base : { ...base, range: input.range };
  const headers = input.apiKey === undefined ? ranged : { ...ranged, 'x-api-key': input.apiKey };
  return edge.request({
    body: JSON.stringify({
      documentRef: documentOf(input.tenantId, input.documentId ?? DOCUMENT_A),
      mediaAssetRef: refOf(input.tenantId, input.mediaAssetId),
    }),
    headers,
    method: 'POST',
    path: '/core/media/document-downloads',
  });
};

/** The configuration of the Catalog deployment: its module credential and the Shell it calls. */
const catalogDeployment = (edge: ShellEdge, apiKey: string) =>
  ConfigProvider.fromUnknown({
    ONTOS_GATEWAY_MODULE_API_KEY: apiKey,
    ONTOS_SHELL_GATEWAY_BASE_URL: `${edge.origin}${shellAuthenticationApiContract.apiPrefix}`,
  });

const catalogAssetOf = (tenantId: string, mediaAssetId: string, documentId: string) => ({
  documentRef: documentOf(tenantId, documentId),
  mediaAssetRef: refOf(tenantId, mediaAssetId),
});

const catalogClientOf =
  (edge: ShellEdge, tenantId: string, apiKey: string) =>
  (mediaAssetId: string, documentId = DOCUMENT_A) =>
    fetchCatalogDocumentBytes(catalogAssetOf(tenantId, mediaAssetId, documentId), 'e2e-catalog-client').pipe(
      Effect.flatMap((stream) => Stream.runCollect(stream)),
      Effect.map((chunks) => Buffer.concat(chunks)),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(ConfigProvider.ConfigProvider, catalogDeployment(edge, apiKey)),
    );

const catalogCheckOf =
  (edge: ShellEdge, tenantId: string, apiKey: string) =>
  (mediaAssetId: string, documentId = DOCUMENT_A) =>
    Effect.gen(function* askShell() {
      const check = yield* CatalogDocumentAssetCheck;
      return yield* check(catalogAssetOf(tenantId, mediaAssetId, documentId), 'e2e-catalog-check');
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(ConfigProvider.ConfigProvider, catalogDeployment(edge, apiKey)),
    );

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: the document owner links an asset and fetches its bytes (#1791)',
  (suite) => {
    suite.effect(
      "the Catalog deployment's credential gets exactly the linked asset; no other caller, tenant or unlinked asset does",
      (ctx) => {
        let bindings = '[]';
        const configured = platformWithBindings(() => bindings);
        return withMediaE2eWorld(
          ctx,
          configured,
          (world) =>
            Effect.scoped(
              Effect.gen(function* documentOwnerRoutes() {
                const owner = person(world, 'owner');
                const uploader = person(world, 'uploader');
                const nobody = person(world, 'outsider');
                yield* world.grant(uploader, [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm]);
                yield* world.enrolSystemWorkload(CATALOG_DOCUMENT_DOWNLOAD_WORKLOAD, world.tenantId);
                const catalogKey = 'e2e-catalog-module-key-0000000000000000';
                const otherKey = 'e2e-pricing-module-key-0000000000000000';
                yield* issueModuleKey(world, 'catalog-module-key', catalogKey);
                yield* issueModuleKey(world, 'other-module-key', otherKey);
                // Catalog's own credential, still bound to a composition or a build that is no longer installed.
                const staleRevisionKey = 'e2e-stale-revision-key-00000000000000000';
                const staleBuildKey = 'e2e-stale-build-key-0000000000000000000';
                yield* issueModuleKey(world, 'stale-revision-key', staleRevisionKey);
                yield* issueModuleKey(world, 'stale-build-key', staleBuildKey);
                const staleRevision = world.compositionRevision === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
                bindings = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))([
                  {
                    compositionRevision: world.compositionRevision,
                    providerKeyId: 'catalog-module-key',
                    sourceAppId: 'catalog',
                    sourceBuildMarker: CATALOG_BUILD,
                  },
                  {
                    compositionRevision: world.compositionRevision,
                    providerKeyId: 'other-module-key',
                    sourceAppId: 'pricing',
                    sourceBuildMarker: CATALOG_BUILD,
                  },
                  {
                    compositionRevision: staleRevision,
                    providerKeyId: 'stale-revision-key',
                    sourceAppId: 'catalog',
                    sourceBuildMarker: CATALOG_BUILD,
                  },
                  {
                    compositionRevision: world.compositionRevision,
                    providerKeyId: 'stale-build-key',
                    sourceAppId: 'catalog',
                    sourceBuildMarker: 'previous-catalog-build',
                  },
                ]).pipe(Effect.orDie);
                const edge = yield* world.shell;

                const content = bytesOf('the datasheet of one product');
                const upload = Effect.fn(function* uploadReady(key: string) {
                  const { mediaAssetRef } = yield* reserve(world, uploader, content, { idempotencyKey: key });
                  expect((yield* putBytes(edge, uploader, mediaAssetRef.resourceId, content)).status).toBe(200);
                  return mediaAssetRef.resourceId;
                });
                const linked = yield* upload('linked');
                const unlinked = yield* upload('unlinked');
                const mislinked = yield* upload('mislinked');
                const bytesFor = (mediaAssetId: string, apiKey: string, tenantId = world.tenantId) =>
                  documentBytes(edge, { apiKey, mediaAssetId, tenantId });
                const bytesOfDocument = (documentId: string, mediaAssetId = linked) =>
                  documentBytes(edge, { apiKey: catalogKey, documentId, mediaAssetId, tenantId: world.tenantId });

                // Nothing is linked yet: even the right deployment gets the absent answer.
                expect((yield* bytesFor(linked, catalogKey)).status).toBe(404);

                // The Action route: key required, capability required, then the link is recorded.
                const link = { change: 'LINK' as const, idempotencyKey: 'link-1', mediaAssetId: linked };
                expect((yield* changeLink(edge, owner, world, { ...link, idempotencyKey: null })).status).toBe(428);
                expect((yield* changeLink(edge, nobody, world, link)).status).toBe(403);
                expect((yield* changeLink(edge, owner, world, link)).status).toBe(200);
                expect((yield* changeLink(edge, owner, world, link)).status).toBe(200);

                const fetched = yield* bytesFor(linked, catalogKey);
                expect(fetched.status).toBe(200);
                expect(fetched.bytes).toEqual(content);
                // Catalog's own client, with its own configuration, gets the same bytes.
                const throughCatalog = catalogClientOf(edge, world.tenantId, catalogKey);
                expect(new Uint8Array(yield* throughCatalog(linked))).toEqual(content);
                expect(yield* Effect.flip(throughCatalog(unlinked))).toMatchObject({
                  reason: 'REFUSED',
                  status: 404,
                });
                // The check Catalog asks before it approves a disclosure: its production default, over the same route.
                const readable = catalogCheckOf(edge, world.tenantId, catalogKey);
                expect(yield* readable(linked)).toBe(true);
                expect(yield* readable(unlinked)).toBe(false);
                // The link Catalog puts into a message opens only for a person who may download that exact asset now.
                const { apiPrefix } = shellAuthenticationApiContract;
                const opened = new URL(
                  catalogDocumentLink(new URL(`https://shell.example.test${apiPrefix}`), linked),
                ).pathname.slice(apiPrefix.length);
                const openAs = (actor?: E2eActor) => edge.request({ actor, method: 'GET', path: opened });
                const recipient = person(world, 'downloader');
                const recipientGrant = yield* world.grant(
                  recipient,
                  [MEDIA_CAPABILITIES.download, MEDIA_CAPABILITIES.metadata],
                  {
                    targets: [linked],
                  },
                );
                const head = () => edge.request({ actor: recipient, method: 'HEAD', path: opened });
                const refused = Effect.fn(function* refused() {
                  expect((yield* openAs(recipient)).status).toBe(404);
                  expect((yield* head()).status).toBe(404);
                  expect((yield* metadataOf(edge, recipient, linked)).status).toBe(404);
                });
                // The exact Core grants alone must not open a Catalog document, even via its bare asset URL.
                yield* refused();
                const ownerRead = yield* world.grant(recipient, ['commerce.catalog.catalog-document-current.read']);
                expect((yield* head()).status).toBe(204);
                expect((yield* metadataOf(edge, recipient, linked)).status).toBe(200);
                const read = yield* openAs(recipient);
                expect(read.status).toBe(200);
                expect(read.bytes).toEqual(content);
                expect((yield* openAs()).status).toBe(401);
                expect((yield* openAs(nobody)).status).toBe(403);
                expect((yield* downloadOf(edge, recipient, unlinked)).status).toBe(403);
                // Suspending the owner also closes the direct route without changing either grant.
                const catalogState = (state: 'active' | 'suspended') =>
                  world.admin
                    .unsafe(
                      `update core.tenant_module_states set state = $1 where tenant_id = $2::uuid and module_key = 'commerce.catalog'`,
                      [state, world.tenantId],
                    )
                    .pipe(Effect.orDie);
                yield* catalogState('suspended');
                yield* refused();
                yield* catalogState('active');
                expect((yield* openAs(recipient)).status).toBe(200);
                yield* world.revoke(ownerRead.incarnationId);
                yield* refused();
                yield* world.revoke(recipientGrant.incarnationId);
                expect((yield* openAs(recipient)).status).toBe(403);
                // Exactly the linked asset, in its own tenant.
                expect((yield* bytesFor(unlinked, catalogKey)).status).toBe(404);
                expect((yield* bytesFor(linked, catalogKey, '00000000-0000-4000-8000-0000000000aa')).status).toBe(403);
                // No credential, an unknown one, another module's one; a signed-in person is no module.
                expect((yield* documentBytes(edge, { mediaAssetId: linked, tenantId: world.tenantId })).status).toBe(
                  401,
                );
                expect((yield* bytesFor(linked, 'e2e-unknown-key-000000000000000000000000')).status).toBe(401);
                expect((yield* bytesFor(linked, otherKey)).status).toBe(403);
                expect((yield* bytesFor(linked, staleRevisionKey)).status).toBe(403);
                expect((yield* bytesFor(linked, staleBuildKey)).status).toBe(403);
                expect(
                  (yield* edge.request({
                    actor: owner,
                    body: JSON.stringify(catalogAssetOf(world.tenantId, linked, DOCUMENT_A)),
                    headers: { 'content-type': 'application/json' },
                    method: 'POST',
                    path: '/core/media/document-downloads',
                  })).status,
                ).toBe(401);

                // Document B holds the same asset: A's link is no grant for it until B has a link of its own.
                expect((yield* bytesOfDocument(DOCUMENT_B)).status).toBe(404);
                const linkB = { ...link, documentId: DOCUMENT_B, idempotencyKey: 'link-b' };
                expect((yield* changeLink(edge, owner, world, linkB)).status).toBe(200);
                // A link naming a made-up document opens the asset for no real one.
                const wrong = { ...link, documentId: MADE_UP_DOCUMENT, idempotencyKey: 'link-wrong' };
                expect((yield* changeLink(edge, owner, world, { ...wrong, mediaAssetId: mislinked })).status).toBe(200);
                expect((yield* bytesOfDocument(DOCUMENT_A, mislinked)).status).toBe(404);
                expect(yield* readable(mislinked)).toBe(false);

                // Ending A's link stops A's next fetch, while B's link still serves B alone.
                expect(
                  (yield* changeLink(edge, owner, world, { ...link, change: 'END', idempotencyKey: 'end-1' })).status,
                ).toBe(200);
                expect((yield* bytesFor(linked, catalogKey)).status).toBe(404);
                expect(yield* readable(linked)).toBe(false);
                expect((yield* bytesOfDocument(DOCUMENT_B)).bytes).toEqual(content);
                expect(new Uint8Array(yield* throughCatalog(linked, DOCUMENT_B))).toEqual(content);
                // A second current link keeps the asset governed; the last END never declassifies it.
                expect((yield* openAs(owner)).status).toBe(200);
                expect(
                  (yield* changeLink(edge, owner, world, { ...linkB, change: 'END', idempotencyKey: 'end-b' })).status,
                ).toBe(200);
                expect((yield* openAs(owner)).status).toBe(404);
                expect((yield* metadataOf(edge, owner, linked)).status).toBe(404);
              }),
            ),
          { contracts: [catalogContract()] },
        );
      },
    );
    suite.effect(
      'a Catalog credential whose Core principal, binding or tenant is no longer live gets no bytes, also on Range and reconnect',
      (ctx) => {
        let bindings = '[]';
        return withMediaE2eWorld(
          ctx,
          platformWithBindings(() => bindings),
          (world) =>
            Effect.scoped(
              Effect.gen(function* revokedCallers() {
                const owner = person(world, 'owner');
                const uploader = person(world, 'uploader');
                yield* world.grant(uploader, [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm]);
                yield* world.enrolSystemWorkload(CATALOG_DOCUMENT_DOWNLOAD_WORKLOAD, world.tenantId);

                // Every credential below is Catalog's own in the installed composition: only its Core identity differs.
                const credentials = {
                  archivedPrincipal: { principalStatus: 'archived' },
                  disabledBinding: { bindingStatus: 'disabled' },
                  disabledPrincipal: { principalStatus: 'disabled' },
                  humanPrincipal: { kind: 'human' },
                  integrationPrincipal: { kind: 'integration' },
                  revokedBinding: { bindingStatus: 'revoked' },
                  suspendedTenant: { tenant: { id: SUSPENDED_TENANT, status: 'suspended' } },
                  systemPrincipal: { kind: 'system' },
                } as const satisfies Record<string, ModuleKeyIdentity>;
                const live = yield* issueModuleKey(world, 'live-key', rawKeyOf('live'));
                yield* storeApiKey(world, 'unbound-key', rawKeyOf('unbound'));
                const names = Object.keys(credentials);
                for (const [name, identity] of Object.entries(credentials)) {
                  yield* issueModuleKey(world, `${name}-key`, rawKeyOf(name), identity);
                }
                bindings = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(
                  ['live', 'unbound', ...names].map((name) => ({
                    compositionRevision: world.compositionRevision,
                    providerKeyId: `${name}-key`,
                    sourceAppId: 'catalog',
                    sourceBuildMarker: CATALOG_BUILD,
                  })),
                ).pipe(Effect.orDie);
                const edge = yield* world.shell;

                const content = bytesOf('the datasheet of one product');
                const { mediaAssetRef } = yield* reserve(world, uploader, content, {
                  idempotencyKey: 'revoked-upload',
                });
                const assetId = mediaAssetRef.resourceId;
                expect((yield* putBytes(edge, uploader, assetId, content)).status).toBe(200);
                const link = { change: 'LINK' as const, idempotencyKey: 'revoked-link', mediaAssetId: assetId };
                expect((yield* changeLink(edge, owner, world, link)).status).toBe(200);
                const fetchWith = (name: string, range?: string) =>
                  documentBytes(edge, {
                    apiKey: rawKeyOf(name),
                    mediaAssetId: assetId,
                    range,
                    tenantId: world.tenantId,
                  });

                // The credential of a live service principal in the platform tenant, not the asset's, is served.
                const served = yield* fetchWith('live');
                expect(served.status).toBe(200);
                expect(served.bytes).toEqual(content);
                // A key with no Core principal or binding at all is not a credential of anyone.
                expect((yield* fetchWith('unbound')).status).toBe(403);
                for (const name of names) {
                  expect({ name, status: (yield* fetchWith(name)).status }).toEqual({ name, status: 403 });
                }

                // A live credential revoked at Core stops the next download, Range and reconnect; a started one is not asked again.
                const principalOf = (state: 'active' | 'disabled') =>
                  world.admin.unsafe('update core.principals set status = $2 where principal_id = $1::uuid', [
                    live.principalId,
                    state,
                  ]);
                yield* principalOf('disabled');
                expect((yield* fetchWith('live')).status).toBe(403);
                expect((yield* fetchWith('live', 'bytes=4-')).status).toBe(403);
                yield* principalOf('active');
                expect((yield* fetchWith('live', 'bytes=4-')).status).toBe(200);
                yield* world.admin.unsafe(
                  `update core.principal_auth_bindings set status = 'revoked', revoked_at = now()
                   where principal_id = $1::uuid`,
                  [live.principalId],
                );
                expect((yield* fetchWith('live')).status).toBe(403);
                expect((yield* fetchWith('live', 'bytes=4-')).status).toBe(403);
              }),
            ),
          { contracts: [catalogContract()] },
        );
      },
    );
  },
);
