import { DatabaseIdentityEnrollmentContext, SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { sha256 } from '@noble/hashes/sha2.js';
import { Cause, DateTime, Effect, Exit, Layer, Option, Predicate, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { assetPublicUseRead } from '../../src/generated-reads/asset-public-use.ts';
import { MediaAssetIdSchema, MediaTenantIdSchema, mediaAssetRefFor } from '../../src/media/identity.ts';
import { ObjectStorage } from '../../src/media/object-storage.ts';
import { checkPublicMedia, openPublicMedia } from '../../src/media/public-serving.ts';
import { makeMediaRestoreHold, MediaRestoreHold, parseRestoreHold } from '../../src/media/restore-hold.ts';
import { releasedMediaRestoreHold } from '../../src/testing/media-restore-hold.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { grantPublicUseAction } from '../../src/modules/actions/grant-public-use.action.ts';
import { renameDisplayFilenameAction } from '../../src/modules/actions/rename-display-filename.action.ts';
import { requestAssetDisposalAction } from '../../src/modules/actions/request-asset-disposal.action.ts';
import { revokePublicUseAction } from '../../src/modules/actions/revoke-public-use.action.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import type { TestAccessOutcome } from '../../src/testing/access-gate.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { openActionRuntimeOptions } from '../support/action-runtime-options.ts';
import { makeTestPgClient } from '../support/database.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';

/*
 * Public use of a Media Asset (D27, #1722, #1730) on real PostgreSQL through the real Action and Read runtimes and the
 * anonymous openers the public route calls. Authorization of the two Actions is scripted per capability key; the object
 * store is the in-memory double. What is proven: only a ready raster image can be published, the address is stable
 * while the grant is current, the bytes are served without a principal, and a revocation takes them away at once.
 */

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const allowedPermission = { checkActionPermission: () => Effect.succeed('allowed' as const) };
const noContextAccess = {
  legalEntities: () => Effect.succeed([]),
  modules: () => Effect.succeed([]),
  resources: () => Effect.succeed([]),
  tenants: () => Effect.succeed([]),
};
const GRANT = 'core.media.public-use.grant';
const REVOKE = 'core.media.public-use.revoke';
const DISPOSE = 'core.media.asset.dispose';
const RECORD_DISPOSAL = 'core.media.asset.disposal.record';
const RENAME = 'core.media.display-filename.rename';
const bytes = new TextEncoder().encode('the bytes of one published image');
const digest = Hex.encode(sha256(bytes));

const cleanTenant = (admin: PgClient.PgClient, tenantId: string) =>
  Effect.forEach(
    [
      'core.media_asset_disposals',
      'core.media_public_grants',
      'core.media_assets',
      'core.data_access_events',
      'core.audit_events',
      'core.action_invocations',
      'core.principal_auth_bindings',
      'core.principals',
    ],
    (table) => admin.unsafe(`delete from ${table} where tenant_id = $1`, [tenantId]),
    { discard: true },
  ).pipe(Effect.orDie);

const failureTagOf = <Value, Failure>(exit: Exit.Exit<Value, Failure>): string | undefined => {
  const failure = Exit.isFailure(exit) ? exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined) : undefined;
  return Predicate.hasProperty(failure, '_tag') && Predicate.isString(failure._tag) ? failure._tag : undefined;
};

const transportOf = (idempotencyKey: string) => ({ correlationId: idempotencyKey, idempotencyKey });

const grantPayload = (ref: ReturnType<typeof mediaAssetRefFor>, storefrontApplicationId: string | undefined) =>
  storefrontApplicationId === undefined ? { mediaAssetRef: ref } : { mediaAssetRef: ref, storefrontApplicationId };

const openWorld = Effect.fn('CoreMediaPublicUseTest.world')(function* openWorld() {
  const crypto = yield* SecureRandom.SecureRandom;
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeTestPgClient(connections.admin.connectionString);
  const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
  const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
  const storage = yield* makeInMemoryObjectStorage();
  const tenantId = yield* nextUuid;
  const principalId = yield* nextUuid;
  const authBindingId = yield* nextUuid;
  yield* Effect.addFinalizer(() => cleanTenant(admin, tenantId));
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Public media tenant', 'active', 'en')`,
    [tenantId, `public-media-${tenantId}`],
  );
  yield* admin.unsafe(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values ($1, $2, 'human', 'Publisher', 'active')`,
    [principalId, tenantId],
  );
  yield* admin.unsafe(
    `insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
     values ($1, $2, $3, 'test.staff.better-auth.v1', 'better_auth', 'user', $4, 'active')`,
    [authBindingId, tenantId, principalId, `public-media-${authBindingId}`],
  );
  yield* writeTestTenantScopes(database.executor, { principalId, tenantId });
  const principal = {
    authBindingId,
    authContextRef: `core-media-public-${principalId}`,
    authMethod: 'session' as const,
    principalId,
    tenantId,
  };

  const seed = Effect.fn('CoreMediaPublicUseTest.seed')(function* seed(mimeType: string, status: 'ready' | 'uploaded') {
    const id = yield* nextUuid;
    const mediaAssetId = yield* Schema.decodeUnknownEffect(MediaAssetIdSchema)(id);
    const key = deriveMediaStorageKey({ mediaAssetId, tenantId });
    yield* storage.service.put({ body: Stream.make(bytes), contentType: mimeType, key });
    yield* admin.unsafe(
      `insert into core.media_assets (media_asset_id, tenant_id, ingestion_source, storage_provider, storage_key, display_filename, mime_type, byte_size, content_sha256, sealed_at, processing_status)
       values ($1, $2, 'integration', 'in-memory-test-double', $3, 'photo', $4, $5, $6, $7, $8)`,
      [
        id,
        tenantId,
        key,
        mimeType,
        bytes.byteLength,
        digest,
        status === 'ready' ? DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-19T10:00:00Z')) : null,
        status,
      ],
    );
    return mediaAssetRefFor({
      mediaAssetId,
      tenantId: yield* Schema.decodeUnknownEffect(MediaTenantIdSchema)(tenantId),
    });
  });

  const actionRuntime = (access: Readonly<Record<string, TestAccessOutcome>>) =>
    makeActionRuntime(database, makeActionRepository(crypto), allowedPermission, testOperationalScopeResolver, {
      ...openActionRuntimeOptions,
      accessDecision: makeScriptedBoundAccessGate(access).bound,
    });
  const allowed = actionRuntime({
    [DISPOSE]: 'allowed',
    [GRANT]: 'allowed',
    [RECORD_DISPOSAL]: 'allowed',
    [RENAME]: 'allowed',
    [REVOKE]: 'allowed',
  });
  const grant = (
    ref: ReturnType<typeof mediaAssetRefFor>,
    key: string,
    runtime = allowed,
    storefrontApplicationId?: string,
  ) =>
    runtime.runAction({
      payload: grantPayload(ref, storefrontApplicationId),
      principal,
      registration: grantPublicUseAction,
      transport: transportOf(key),
    });
  const revoke = (ref: ReturnType<typeof mediaAssetRefFor>, key: string, storefrontApplicationId?: string) =>
    allowed.runAction({
      payload: grantPayload(ref, storefrontApplicationId),
      principal,
      registration: revokePublicUseAction,
      transport: transportOf(key),
    });
  const reads = makeReadRuntime(database, openModuleEntrypointGateway, testOperationalScopeResolver, noContextAccess, {
    accessDecision: makeScriptedBoundAccessGate({}).bound,
    databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
  });
  const published = (
    mediaAssetRefs: readonly ReturnType<typeof mediaAssetRefFor>[],
    storefrontApplicationId?: string,
  ) =>
    reads.runRead({
      input: storefrontApplicationId === undefined ? { mediaAssetRefs } : { mediaAssetRefs, storefrontApplicationId },
      principal,
      registration: assetPublicUseRead,
      transport: { correlationId: 'public-use-read' },
    });
  const anonymous = <Value, Failure>(
    effect: Effect.Effect<Value, Failure, CoreDatabase | MediaRestoreHold | ObjectStorage>,
    restoreHold = releasedMediaRestoreHold,
  ): Effect.Effect<Value, Failure> =>
    effect.pipe(
      Effect.provideService(CoreDatabase, database),
      Effect.provideService(MediaRestoreHold, restoreHold),
      Effect.provideService(ObjectStorage, storage.service),
    );
  const tenantStatus = (status: 'active' | 'archived' | 'suspended') =>
    admin.unsafe('update core.tenants set status = $2 where tenant_id = $1', [tenantId, status]).pipe(Effect.orDie);
  const dispose = (mediaAssetRef: ReturnType<typeof mediaAssetRefFor>, key: string) =>
    allowed.runAction({
      payload: {
        decision: {
          blockerAssessment: { assessedByRef: 'assessment-1', blockers: [] },
          decisionRef: 'privacy-decision-1',
          decisionRevision: 1,
          disposition: 'DELETE',
        },
        mediaAssetRef,
      },
      principal,
      registration: requestAssetDisposalAction,
      transport: transportOf(key),
    });
  /** An Action the restore hold refuses, to show what a hold given to the runtime reaches. */
  const rename = (mediaAssetRef: ReturnType<typeof mediaAssetRefFor>, key: string) =>
    allowed.runAction({
      payload: { displayFilename: 'renamed', mediaAssetRef },
      principal,
      registration: renameDisplayFilenameAction,
      transport: transportOf(key),
    });
  /** What a restored or hand-edited row would look like: the revoked grant of the asset is current again. */
  const unrevoke = (publicId: string) =>
    admin
      .unsafe(
        'update core.media_public_grants set revoked_at = null, revoked_by_principal_id = null where public_id = $1',
        [publicId],
      )
      .pipe(Effect.orDie);
  return {
    actionRuntime,
    allowed,
    anonymous,
    dispose,
    grant,
    published,
    rename,
    revoke,
    seed,
    storage,
    tenantStatus,
    unrevoke,
  };
});

it.layer(
  Layer.merge(NodeCrypto.layer, Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT)),
  { excludeTestServices: true },
)('core media public use on PostgreSQL', (suite) => {
  suite.effect('publishes a ready image at one stable address and takes it back at once', () =>
    Effect.gen(function* publishAndRevoke() {
      const world = yield* openWorld();
      const image = yield* world.seed('image/png', 'ready');
      const other = yield* world.seed('image/png', 'ready');

      // The revision, asked without a ref, moves with every grant and revocation and with nothing else (#1730).
      const revision = world.published([]).pipe(Effect.map((answer) => answer.revision));
      const ungranted = yield* revision;
      const granted = yield* world.grant(image, 'grant-1');
      const published = yield* revision;
      expect(published).not.toBe(ungranted);
      expect((yield* world.grant(image, 'grant-2')).publicId).toBe(granted.publicId);
      expect(yield* revision).toBe(published);
      expect((yield* world.published([image, other])).entries).toEqual([
        { publicId: granted.publicId, resourceRef: image },
        { resourceRef: other },
      ]);

      const head = yield* world.anonymous(checkPublicMedia(granted.publicId));
      expect(head.headers).toMatchObject({ 'content-length': String(bytes.byteLength), 'content-type': 'image/png' });
      const opened = yield* world.anonymous(openPublicMedia(granted.publicId));
      const chunks = yield* world.anonymous(Stream.runCollect(opened.body));
      expect(Buffer.concat(chunks).equals(Buffer.from(bytes))).toBe(true);

      yield* world.revoke(image, 'revoke-1');
      expect([ungranted, published]).not.toContain(yield* revision);
      expect(failureTagOf(yield* Effect.exit(world.anonymous(openPublicMedia(granted.publicId))))).toBe(
        'MediaAssetNotFound',
      );
      expect(failureTagOf(yield* Effect.exit(world.anonymous(checkPublicMedia(granted.publicId))))).toBe(
        'MediaAssetNotFound',
      );
      expect((yield* world.published([image])).entries).toEqual([{ resourceRef: image }]);

      // A new grant is a new address: the revoked one never answers again.
      const again = yield* world.grant(image, 'grant-3');
      expect(again.publicId).not.toBe(granted.publicId);
      expect(failureTagOf(yield* Effect.exit(world.anonymous(openPublicMedia(granted.publicId))))).toBe(
        'MediaAssetNotFound',
      );
    }).pipe(Effect.scoped),
  );

  suite.effect('takes a disposed image away at once, and a grant that came back for it still answers nothing', () =>
    Effect.gen(function* disposed() {
      const world = yield* openWorld();
      const image = yield* world.seed('image/png', 'ready');
      const granted = yield* world.grant(image, 'grant-1');
      yield* world.dispose(image, 'dispose-1');
      const calls = (yield* world.storage.calls).length;
      const refused = Effect.fn('CoreMediaPublicUseTest.refused')(function* refused() {
        for (const served of [openPublicMedia(granted.publicId), checkPublicMedia(granted.publicId)]) {
          expect(failureTagOf(yield* Effect.exit(world.anonymous(served)))).toBe('MediaAssetNotFound');
        }
        expect((yield* world.published([image])).entries).toEqual([{ resourceRef: image }]);
      });

      yield* refused();
      // The reads themselves withhold the asset; they do not rest on the revocation alone.
      yield* world.unrevoke(granted.publicId);
      yield* refused();
      expect(failureTagOf(yield* Effect.exit(world.grant(image, 'grant-2')))).toBe('MediaContentErased');
      expect((yield* world.storage.calls).length).toBe(calls);
    }).pipe(Effect.scoped),
  );

  suite.effect('publishes an image for one Storefront Application apart from another (#1730)', () =>
    Effect.gen(function* perApplication() {
      const world = yield* openWorld();
      const image = yield* world.seed('image/png', 'ready');
      const [first, second] = [yield* nextUuid, yield* nextUuid];
      const publicIdFor = (storefrontApplicationId?: string) =>
        world.published([image], storefrontApplicationId).pipe(Effect.map(({ entries }) => entries[0]?.publicId));

      const one = yield* world.grant(image, 'first', world.allowed, first);
      const other = yield* world.grant(image, 'second', world.allowed, second);
      expect(other.publicId).not.toBe(one.publicId);
      expect(yield* publicIdFor(first)).toBe(one.publicId);
      expect(yield* publicIdFor(second)).toBe(other.publicId);
      // A grant for one application is none for another, nor for a caller that names none.
      expect(yield* publicIdFor(yield* nextUuid)).toBeUndefined();
      expect(yield* publicIdFor()).toBeUndefined();

      // Taken back for the first application, its address ends and the other application keeps its own.
      yield* world.revoke(image, 'revoke-first', first);
      expect(yield* publicIdFor(first)).toBeUndefined();
      expect(yield* publicIdFor(second)).toBe(other.publicId);
      expect(failureTagOf(yield* Effect.exit(world.anonymous(openPublicMedia(one.publicId))))).toBe(
        'MediaAssetNotFound',
      );

      // A grant for every application answers one that has none of its own, and a revocation naming none ends all.
      const everyone = yield* world.grant(image, 'everyone');
      expect(yield* publicIdFor(first)).toBe(everyone.publicId);
      expect(yield* publicIdFor(second)).toBe(other.publicId);
      yield* world.revoke(image, 'revoke-all');
      expect(yield* publicIdFor(first)).toBeUndefined();
      expect(yield* publicIdFor(second)).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  suite.effect('serves no image of a suspended or archived Tenant', () =>
    Effect.gen(function* inactiveTenant() {
      const world = yield* openWorld();
      const granted = yield* world.grant(yield* world.seed('image/png', 'ready'), 'grant-1');

      for (const status of ['suspended', 'archived'] as const) {
        yield* world.tenantStatus(status);
        for (const served of [openPublicMedia(granted.publicId), checkPublicMedia(granted.publicId)]) {
          expect(failureTagOf(yield* Effect.exit(world.anonymous(served)))).toBe('MediaAssetNotFound');
        }
      }
      yield* world.tenantStatus('active');
      expect((yield* world.anonymous(checkPublicMedia(granted.publicId))).headers['content-type']).toBe('image/png');
    }).pipe(Effect.scoped),
  );

  suite.effect('withholds the image of a Tenant held after a restore', () =>
    Effect.gen(function* restoreHeld() {
      const world = yield* openWorld();
      const granted = yield* world.grant(yield* world.seed('image/png', 'ready'), 'grant-1');
      const held = makeMediaRestoreHold(parseRestoreHold('[{"tenantId":"*"}]'));

      for (const served of [openPublicMedia(granted.publicId), checkPublicMedia(granted.publicId)]) {
        expect(failureTagOf(yield* Effect.exit(world.anonymous(served, held)))).toBe('MediaUnavailable');
      }
    }).pipe(Effect.scoped),
  );

  suite.effect('lets a grant a restore brought back be revoked while the Tenant is still held', () =>
    Effect.gen(function* revokedUnderHold() {
      const world = yield* openWorld();
      const image = yield* world.seed('image/png', 'ready');
      const granted = yield* world.grant(image, 'grant-1');
      yield* world.revoke(image, 'revoke-before-the-restore');
      yield* world.unrevoke(granted.publicId);
      // The restore brought the address back: it serves again until the hold or a second revocation stops it.
      expect((yield* world.anonymous(checkPublicMedia(granted.publicId))).headers['content-type']).toBe('image/png');
      const held = makeMediaRestoreHold(parseRestoreHold('[{"tenantId":"*"}]'));
      const whileHeld = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
        effect.pipe(Effect.provideService(MediaRestoreHold, held));

      expect(failureTagOf(yield* world.rename(image, 'rename-held').pipe(whileHeld, Effect.exit))).toBe(
        'MediaUnavailable',
      );
      yield* whileHeld(world.revoke(image, 'revoke-under-hold'));

      // Lifting the hold serves nothing: the grant is gone again.
      expect(failureTagOf(yield* Effect.exit(world.anonymous(openPublicMedia(granted.publicId))))).toBe(
        'MediaAssetNotFound',
      );
      expect((yield* world.published([image])).entries).toEqual([{ resourceRef: image }]);
    }).pipe(Effect.scoped),
  );

  suite.effect('refuses what is not a ready image, a caller without the capability and an unknown address', () =>
    Effect.gen(function* refusals() {
      const world = yield* openWorld();
      const document = yield* world.seed('application/pdf', 'ready');
      const vector = yield* world.seed('image/svg+xml', 'ready');
      const unfinished = yield* world.seed('image/png', 'uploaded');
      const image = yield* world.seed('image/png', 'ready');

      expect(failureTagOf(yield* Effect.exit(world.grant(document, 'pdf')))).toBe('MediaTypeNotPublic');
      expect(failureTagOf(yield* Effect.exit(world.grant(vector, 'svg')))).toBe('MediaTypeNotPublic');
      expect(failureTagOf(yield* Effect.exit(world.grant(unfinished, 'uploaded')))).toBe('MediaNotReady');
      const refused = yield* Effect.exit(world.grant(image, 'denied', world.actionRuntime({ [GRANT]: 'denied' })));
      expect(Exit.isFailure(refused)).toBe(true);
      expect((yield* world.published([document, vector, unfinished, image])).entries).toEqual(
        [document, vector, unfinished, image].map((resourceRef) => ({ resourceRef })),
      );
      for (const unknown of [yield* nextUuid, 'not-an-id', image.resourceId]) {
        expect(failureTagOf(yield* Effect.exit(world.anonymous(openPublicMedia(unknown))))).toBe('MediaAssetNotFound');
      }
    }).pipe(Effect.scoped),
  );
});
