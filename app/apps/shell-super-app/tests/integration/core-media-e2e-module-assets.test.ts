import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { sha256 } from '@noble/hashes/sha2.js';
import { ConfigProvider, Effect, Option, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { makeSymmyGalleryAgainstShell } from '../../../../verticals/symmy-integration/tests/support/symmy-gallery-shell.fixture.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer } from '../support/access-admin-real-gate-fixture.ts';
import { observeContent, observeOutcome } from '../../../../scripts/integration/support/core-media-observations.mts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { MediaE2eWorld, ShellEdge } from '../support/core-media-e2e-fixture.ts';
import { parseJson, putBytes, reserve } from '../support/core-media-e2e-steps.ts';
import { startNativeHttpServer } from '../support/native-http-server.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED. `PUT /core/media/module-assets` and its re-publication on the production Shell, under
 * a real Better Auth key row, the tenant's enrolled ingest workload, PostgreSQL, SpiceDB and the S3 emulator. The
 * second case runs the Symmy gallery adapter and its real upload client against that Shell, with the mapping routines
 * of the integration database.
 *
 * Substituted in the second case: the image host (a loopback server the image client is pointed at, because the fetch
 * refuses loopback addresses by design), Catalog and the delegated gateway issuance.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const INGEST_WORKLOAD = 'core.media.module-ingest';
const SYMMY_KEY = 'e2e-symmy-module-key-00000000000000000000';
const OTHER_KEY = 'e2e-catalog-module-key-000000000000000000';
const MODULE_ASSETS = '/core/media/module-assets';
const { apiPrefix } = shellAuthenticationApiContract;
const digestOf = (bytes: Uint8Array) => Hex.encode(sha256(bytes));
const pngOf = (length: number) => {
  const bytes = new Uint8Array(length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([length % 251], length - 1);
  return bytes;
};

const PublishedSchema = Schema.Struct({
  mediaAssetRef: Schema.Struct({
    resourceId: Schema.String.pipe(Schema.brand('MediaAssetId')),
    tenantId: Schema.String.pipe(Schema.brand('TenantId')),
  }),
  publicId: Schema.String.pipe(Schema.brand('PublicMediaId')),
});
const publishedOf = (bytes: Uint8Array) => Schema.decodeUnknownSync(PublishedSchema)(parseJson(bytes));

/** A module key as an install writes it: a service principal of the platform tenant and one binding of the key. */
const issueModuleKey = (world: MediaE2eWorld, keyId: string, rawKey: string) =>
  Effect.gen(function* issueKey() {
    const platformTenant = '0c000000-0000-4000-8000-0000000000c1';
    yield* world.admin.unsafe(
      `insert into auth."user" (id, name, email, email_verified, created_at, updated_at)
       values ($1, $1, $1 || '@example.invalid', true, now(), now())`,
      [`user-${keyId}`],
    );
    yield* world.admin.unsafe(
      `insert into auth.apikey (id, config_id, reference_id, key, enabled, rate_limit_enabled, created_at, updated_at)
       values ($1, 'default', $2, $3, true, false, now(), now())`,
      [keyId, `user-${keyId}`, Buffer.from(sha256(new TextEncoder().encode(rawKey))).toString('base64url')],
    );
    yield* world.admin.unsafe(
      `insert into core.tenants (tenant_id, slug, name, status, default_locale)
       values ($1::uuid, $1, 'Module tenant', 'active', 'en') on conflict do nothing`,
      [platformTenant],
    );
    const [created] = yield* world.admin.unsafe<{ readonly principal_id: string }>(
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
       values (gen_random_uuid(), $1::uuid, 'service', $2, 'active') returning principal_id::text as principal_id`,
      [platformTenant, `Module ${keyId}`],
    );
    yield* world.admin.unsafe(
      `insert into core.principal_auth_bindings
         (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
       values ($1::uuid, $2::uuid, $3, 'better_auth', 'api_key', $4, 'active')`,
      [platformTenant, created?.principal_id ?? '', STAFF_AUTHENTICATION_NAMESPACE_ID, keyId],
    );
  }).pipe(Effect.orDie);

/** The two module credentials, each bound to its deployment in the installed composition. */
const moduleBindings = (compositionRevision: string) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(
    [
      ['symmy-module-key', 'symmy-integration'],
      ['catalog-module-key', 'catalog'],
    ].map(([providerKeyId = '', sourceAppId = '']) => ({
      compositionRevision,
      providerKeyId,
      sourceAppId,
      sourceBuildMarker: `${sourceAppId}-build`,
    })),
  ).pipe(Effect.orDie);

interface ModuleShell {
  readonly edge: ShellEdge;
  readonly world: MediaE2eWorld;
}

/** The Shell with the Symmy and another module's credential bound, and the world's Tenant enrolled for ingest. */
const withModuleShell = <Value, Failure, Requirements>(
  ctx: { readonly skip: (note?: string) => void },
  run: (shell: ModuleShell) => Effect.Effect<Value, Failure, Requirements>,
) => {
  let bindings = '[]';
  const configured = {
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
        ConfigProvider.layer(ConfigProvider.fromUnknown({ ONTOS_GATEWAY_MODULE_BINDINGS: bindings })),
      ),
  };
  return Effect.flatMap(Effect.context<Requirements>(), (context) =>
    withMediaE2eWorld(
      ctx,
      configured,
      (world) =>
        Effect.scoped(
          Effect.gen(function* moduleShell() {
            yield* world.enrolSystemWorkload(INGEST_WORKLOAD, world.tenantId);
            yield* issueModuleKey(world, 'symmy-module-key', SYMMY_KEY);
            yield* issueModuleKey(world, 'catalog-module-key', OTHER_KEY);
            bindings = yield* moduleBindings(world.compositionRevision);
            const edge = yield* world.shell;
            return yield* run({ edge, world }).pipe(Effect.provide(context));
          }),
        ),
      {
        contracts: [
          makeModuleContractFixture({ appId: 'symmy-integration', moduleId: 'integration.symmy' }),
          makeModuleContractFixture({ appId: 'catalog', moduleId: 'commerce.catalog' }),
        ],
      },
    ),
  );
};

interface Upload {
  /** `null` sends no credential at all. */
  readonly apiKey?: string | null;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly contentSha256?: string;
  readonly idempotencyKey?: string;
  readonly mimeType?: string;
  readonly tenantId?: string;
}

const upload = ({ edge, world }: ModuleShell, input: Upload) => {
  const headers = {
    'content-type': input.mimeType ?? 'image/png',
    'idempotency-key': input.idempotencyKey ?? 'module-upload',
    'x-media-content-sha256': input.contentSha256 ?? digestOf(input.bytes),
    'x-media-file-name': encodeURIComponent('produkt č.1.png'),
    'x-media-tenant-id': input.tenantId ?? world.tenantId,
  };
  const apiKey = input.apiKey === null ? undefined : (input.apiKey ?? SYMMY_KEY);
  return edge.request({
    body: input.bytes,
    headers: apiKey === undefined ? headers : { ...headers, 'x-api-key': apiKey },
    method: 'PUT',
    path: MODULE_ASSETS,
  });
};

const publish = ({ edge, world }: ModuleShell, assetId: string, apiKey = SYMMY_KEY, tenantId = world.tenantId) =>
  edge.request({
    headers: { 'x-api-key': apiKey, 'x-media-tenant-id': tenantId },
    method: 'PUT',
    path: `${MODULE_ASSETS}/${assetId}/public-use`,
  });

const publicRead = ({ edge }: ModuleShell, publicId: string) =>
  edge.request({ method: 'GET', path: `/core/media/public/${publicId}` });

const assetCount = (world: MediaE2eWorld) =>
  world.admin
    .unsafe<{ readonly count: string }>('select count(*)::text as count from core.media_assets')
    .pipe(Effect.map(([row]) => Number(row?.count)));

const revokeByHand = (world: MediaE2eWorld, publicId: string) =>
  world.admin.unsafe(
    `update core.media_public_grants set revoked_at = now(), revoked_by_principal_id = granted_by_principal_id
     where public_id = $1::uuid`,
    [publicId],
  );

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: a module stores and publishes its own images',
  (suite) => {
    suite.effect('stores, publishes and republishes for the Symmy credential and refuses everything else', (ctx) =>
      withModuleShell(ctx, (shell) =>
        Effect.gen(function* moduleRoute() {
          const { edge, world } = shell;
          const content = pngOf(2048);

          const stored = yield* upload(shell, { bytes: content });
          observeOutcome(ctx, 'module upload is stored and published', 200, stored.status);
          const { mediaAssetRef, publicId } = publishedOf(stored.bytes);
          expect(mediaAssetRef.tenantId).toBe(world.tenantId);
          const served = yield* publicRead(shell, publicId);
          expect(served.status).toBe(200);
          expect(served.headers.get('content-type')).toBe('image/png');
          observeContent(ctx, 'module image served publicly', content, served.bytes);

          const replayed = yield* upload(shell, { bytes: content });
          expect(replayed.status).toBe(200);
          expect(publishedOf(replayed.bytes)).toEqual({ mediaAssetRef, publicId });
          expect(yield* assetCount(world)).toBe(1);
          // The same key with other bytes is a conflict, not a second asset.
          const conflicting = yield* upload(shell, { bytes: pngOf(2049) });
          observeOutcome(ctx, 'same key with other bytes', 409, conflicting.status);

          // No credential, an unknown one and another module's one.
          expect((yield* upload(shell, { apiKey: null, bytes: content })).status).toBe(401);
          expect((yield* upload(shell, { apiKey: `${SYMMY_KEY}x`, bytes: content })).status).toBe(401);
          expect((yield* upload(shell, { apiKey: OTHER_KEY, bytes: content })).status).toBe(403);
          // A Tenant that did not enrol the ingest workload, the neighbouring one included.
          const foreign = [...world.foreign.values()][0]?.tenantId ?? '';
          expect((yield* upload(shell, { bytes: content, tenantId: foreign })).status).toBe(403);
          expect((yield* upload(shell, { bytes: content, tenantId: crypto.randomUUID() })).status).toBe(403);

          const refused = (input: Upload) => upload(shell, { idempotencyKey: 'refused', ...input });
          expect((yield* refused({ bytes: pngOf(10 * 1024 * 1024 + 1) })).status).toBe(422);
          for (const mimeType of ['text/html', 'image/svg+xml', 'application/pdf']) {
            expect((yield* refused({ bytes: content, mimeType })).status).toBe(422);
          }
          // The declared type is not what the bytes are, and the digest is not theirs.
          expect((yield* refused({ bytes: content, mimeType: 'image/jpeg' })).status).toBe(422);
          expect((yield* refused({ bytes: new TextEncoder().encode('<html></html>') })).status).toBe(422);
          expect((yield* refused({ bytes: content, contentSha256: 'a'.repeat(64) })).status).toBe(422);
          // Nothing refused left an asset behind.
          expect(yield* assetCount(world)).toBe(1);

          // A grant revoked by hand is restored, under a new public address.
          yield* revokeByHand(world, publicId);
          expect((yield* publicRead(shell, publicId)).status).toBe(404);
          const restored = yield* publish(shell, mediaAssetRef.resourceId);
          expect(restored.status).toBe(200);
          const again = publishedOf(restored.bytes);
          expect(again.publicId).not.toBe(publicId);
          expect((yield* publicRead(shell, again.publicId)).bytes).toEqual(content);
          expect(publishedOf((yield* publish(shell, mediaAssetRef.resourceId)).bytes).publicId).toBe(again.publicId);

          expect((yield* publish(shell, mediaAssetRef.resourceId, OTHER_KEY)).status).toBe(403);
          expect((yield* publish(shell, mediaAssetRef.resourceId, SYMMY_KEY, foreign)).status).toBe(403);
          expect((yield* publish(shell, crypto.randomUUID())).status).toBe(404);

          // A person's image of the same Tenant is not the module's to publish.
          const uploader = Option.getOrThrow(Option.fromUndefinedOr(world.people.get('uploader')));
          yield* world.grant(uploader, [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm]);
          const personal = pngOf(64);
          const reserved = yield* reserve(world, uploader, personal, {
            idempotencyKey: 'personal',
            mimeType: 'image/png',
          });
          expect((yield* putBytes(edge, uploader, reserved.mediaAssetRef.resourceId, personal)).status).toBe(200);
          expect((yield* publish(shell, reserved.mediaAssetRef.resourceId)).status).toBe(404);

          // An asset closed as failed is gone for the module.
          yield* world.admin.unsafe(
            `update core.media_assets set processing_status = 'failed' where media_asset_id = $1::uuid`,
            [mediaAssetRef.resourceId],
          );
          expect((yield* publish(shell, mediaAssetRef.resourceId)).status).toBe(404);
        }),
      ),
    );

    suite.effect('the Symmy gallery adapter stores, restores and replaces the image of a product through it', (ctx) =>
      withModuleShell(ctx, (shell) =>
        Effect.scoped(
          Effect.gen(function* galleryThroughShell() {
            const { world } = shell;
            const content = pngOf(4096);
            let imageRequests = 0;
            const host = yield* startNativeHttpServer(async () => {
              imageRequests += 1;
              return new Response(content, { headers: { 'content-type': 'image/png' } });
            });
            const gallery = makeSymmyGalleryAgainstShell({
              imageOrigin: host.origin,
              moduleApiKey: SYMMY_KEY,
              routeId: crypto.randomUUID(),
              shellBaseUrl: `${shell.edge.origin}${apiPrefix}`,
              tenantId: world.tenantId,
            });
            const mapped = gallery.mapped.pipe(Effect.map(Option.getOrThrow));
            const grants = (assetId: string) =>
              world.admin.unsafe<{ readonly public_id: string }>(
                `select public_id::text as public_id from core.media_public_grants
                 where media_asset_id = $1::uuid and revoked_at is null`,
                [assetId],
              );

            expect(yield* gallery.run).toMatchObject({ status: 'accepted_change' });
            const assetId = yield* mapped;
            expect(gallery.assets()).toEqual([assetId]);
            const [grant] = yield* grants(assetId);
            observeContent(
              ctx,
              'gallery image served',
              content,
              (yield* publicRead(shell, grant?.public_id ?? '')).bytes,
            );

            yield* revokeByHand(world, grant?.public_id ?? '');
            expect(yield* gallery.run).toMatchObject({ status: 'accepted_no_change' });
            expect(yield* grants(assetId)).toHaveLength(1);
            expect(imageRequests).toBe(1);

            yield* world.admin.unsafe(
              `update core.media_assets set processing_status = 'failed' where media_asset_id = $1::uuid`,
              [assetId],
            );
            expect(yield* gallery.run).toMatchObject({ status: 'accepted_change' });
            const replacement = yield* mapped;
            expect(replacement).not.toBe(assetId);
            expect(gallery.assets()).toEqual([replacement]);
            const [regranted] = yield* grants(replacement);
            observeContent(
              ctx,
              'replacement gallery image served',
              content,
              (yield* publicRead(shell, regranted?.public_id ?? '')).bytes,
            );
            observeOutcome(ctx, 'image fetches from the source', 2, imageRequests);
          }),
        ),
      ),
    );
  },
);
