import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import { makeCoreDatabase, DATABASE_POOLS } from '../../src/db/client.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import { ProvenMediaDisposalFinding, decodeMediaDisposalFinding } from '../../src/media/disposal-proof.ts';
import { MediaContentErased } from '../../src/media/errors.ts';
import { CATALOG_DOCUMENT_OWNER_MODULE_ID, LinkedDocumentRefSchema } from '../../src/media/linked-owner.ts';
import { ObjectStorage } from '../../src/media/object-storage.ts';
import { MediaRestoreHold } from '../../src/media/restore-hold.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { MediaStoredObjectVerificationSchema, StoredMediaObjectVerification } from '../../src/media/verification.ts';
import { changeDocumentLinkAction } from '../../src/modules/actions/change-document-link.action.ts';
import { confirmAssetAction } from '../../src/modules/actions/confirm-asset.action.ts';
import { grantPublicUseAction } from '../../src/modules/actions/grant-public-use.action.ts';
import { recordAssetDisposalOutcomeAction } from '../../src/modules/actions/record-asset-disposal-outcome.action.ts';
import { renameDisplayFilenameAction } from '../../src/modules/actions/rename-display-filename.action.ts';
import { requestAssetDisposalAction } from '../../src/modules/actions/request-asset-disposal.action.ts';
import { uploadAssetAction } from '../../src/modules/actions/upload-asset.action.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import { releasedMediaRestoreHold } from '../../src/testing/media-restore-hold.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { openActionRuntimeOptions } from '../support/action-runtime-options.ts';
import { makeTestPgClient } from '../support/database.ts';

/*
 * The copies of an asset's file names and external source reference (ADR-0042, #1558). Each is stored through the real
 * Actions under one marker, the asset is disposed of, and every column of every table of the database is searched for
 * the marker. The search before the disposal is the control: it must name the columns that hold them. A column this
 * test names afterwards is a new copy, which either the disposal clears or ADR-0042 records as kept.
 */

const CONTENT_SHA256 = 'a'.repeat(64);

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const allowedPermission = { checkActionPermission: () => Effect.succeed('allowed' as const) };

const cleanTenant = (admin: PgClient.PgClient, tenantId: string) =>
  Effect.forEach(
    [
      'core.media_asset_disposals',
      'core.media_public_grants',
      'core.media_links',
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

/** Every `schema.table.column` of any table whose value, as text, contains the marker. */
const columnsHolding = Effect.fn('CoreMediaPersonalDataTest.columnsHolding')(function* columnsHolding(
  admin: PgClient.PgClient,
  marker: string,
) {
  const tables = yield* admin.unsafe<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'm') and n.nspname not in ('pg_catalog', 'information_schema')
        and n.nspname not like 'pg\\_toast%'
      order by 1`,
  );
  const held = yield* Effect.forEach(
    tables,
    ({ name }) =>
      admin
        .unsafe<{ column_name: string }>(
          `select distinct field.key as column_name
           from ${name} as stored, lateral jsonb_each_text(to_jsonb(stored)) as field
          where field.value ilike $1`,
          [`%${marker}%`],
        )
        .pipe(Effect.map((rows) => rows.map((row) => `${name}.${row.column_name}`))),
    { concurrency: 1 },
  );
  return held.flat().toSorted();
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('core media personal data after a disposal', (suite) => {
  suite.effect('leaves no readable copy of a file name or external reference in any column', () =>
    Effect.gen(function* noCopy() {
      const crypto = yield* SecureRandom.SecureRandom;
      const connections = yield* loadDatabaseConnectionPair();
      const admin = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 3 });
      const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
      const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
      const storage = yield* makeInMemoryObjectStorage();
      // Row security would hide rows from the search without a word, so the searching role must bypass it.
      const [role] = yield* admin.unsafe<{ bypasses: boolean }>(
        `select rolsuper or rolbypassrls as bypasses from pg_roles where rolname = current_user`,
      );
      expect(role?.bypasses).toBe(true);

      const tenantId = yield* nextUuid;
      const principalId = yield* nextUuid;
      const authBindingId = yield* nextUuid;
      yield* Effect.addFinalizer(() => cleanTenant(admin, tenantId));
      yield* admin.unsafe(
        `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Disposal tenant', 'active', 'en')`,
        [tenantId, `disposal-data-${tenantId}`],
      );
      yield* admin.unsafe(
        `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values ($1, $2, 'human', 'Disposer', 'active')`,
        [principalId, tenantId],
      );
      yield* admin.unsafe(
        `insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
         values ($1, $2, $3, 'test.staff.better-auth.v1', 'better_auth', 'user', $4, 'active')`,
        [authBindingId, tenantId, principalId, `disposal-data-${authBindingId}`],
      );
      yield* writeTestTenantScopes(database.executor, { principalId, tenantId });

      const principal = {
        authBindingId,
        authContextRef: `core-media-personal-data-${principalId}`,
        authMethod: 'session' as const,
        principalId,
        tenantId,
      };
      const runtime = makeActionRuntime(
        database,
        makeActionRepository(crypto),
        allowedPermission,
        testOperationalScopeResolver,
        { ...openActionRuntimeOptions, accessDecision: makeScriptedBoundAccessGate('allowed').bound },
      );
      const request = (key: string) => ({ principal, transport: { correlationId: key, idempotencyKey: key } });
      const marker = `zqx${(yield* nextUuid).replaceAll('-', '')}`;

      const { mediaAssetRef } = yield* runtime
        .runAction({
          ...request('upload'),
          payload: {
            declaredByteSize: 10,
            declaredContentSha256: CONTENT_SHA256,
            displayFilename: `${marker}-display.png`,
            externalSourceRef: `${marker}-external`,
            ingestionSource: 'user',
            mimeType: 'image/png',
            originalFilename: `${marker}-original.png`,
          },
          registration: uploadAssetAction,
        })
        .pipe(Effect.provideService(ObjectStorage, storage.service));
      const storageKey = deriveMediaStorageKey({ mediaAssetId: mediaAssetRef.resourceId, tenantId });
      const verification = yield* Schema.decodeUnknownEffect(MediaStoredObjectVerificationSchema)({
        byteSize: 10,
        contentSha256: CONTENT_SHA256,
        outcome: 'verified',
        providerId: storage.service.providerId,
        storageKey,
      });
      yield* runtime
        .runAction({ ...request('confirm'), payload: { mediaAssetRef }, registration: confirmAssetAction })
        .pipe(Effect.provideService(StoredMediaObjectVerification, verification));
      yield* runtime
        .runAction({
          ...request('rename'),
          payload: { displayFilename: `${marker}-renamed.png`, mediaAssetRef },
          registration: renameDisplayFilenameAction,
        })
        .pipe(Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold));
      const documentRef = yield* Schema.decodeUnknownEffect(LinkedDocumentRefSchema)({
        moduleId: CATALOG_DOCUMENT_OWNER_MODULE_ID,
        resourceId: 'document-1',
        resourceType: 'commerce.catalog.document',
        tenantId,
      });
      yield* runtime
        .runAction({
          ...request('link'),
          payload: { change: 'LINK', documentRef, mediaAssetRef },
          registration: changeDocumentLinkAction,
        })
        .pipe(Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold));
      yield* runtime.runAction({
        ...request('grant'),
        payload: { mediaAssetRef },
        registration: grantPublicUseAction,
      });

      expect(yield* columnsHolding(admin, marker)).toEqual([
        'core.action_invocations.committed_reply_json',
        'core.media_assets.display_filename',
        'core.media_assets.external_source_ref',
        'core.media_assets.original_filename',
      ]);

      yield* runtime.runAction({
        ...request('dispose'),
        payload: {
          decision: {
            blockerAssessment: { assessedByRef: 'assessment-1', blockers: [] },
            decisionRef: 'privacy-decision-1',
            decisionRevision: 1,
            disposition: 'DELETE',
          },
          mediaAssetRef,
        },
        registration: requestAssetDisposalAction,
      });
      const finding = yield* decodeMediaDisposalFinding({ status: 'succeeded', storageKey });
      yield* runtime
        .runAction({ ...request('record'), payload: { mediaAssetRef }, registration: recordAssetDisposalOutcomeAction })
        .pipe(Effect.provideService(ProvenMediaDisposalFinding, finding));

      // A rename that arrives afterwards is refused, and its refusal keeps no copy of the name it carried.
      const refused = yield* Effect.flip(
        runtime
          .runAction({
            ...request('rename-after'),
            payload: { displayFilename: `${marker}-after.png`, mediaAssetRef },
            registration: renameDisplayFilenameAction,
          })
          .pipe(Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold)),
      );
      expect(Schema.is(MediaContentErased)(refused)).toBe(true);

      expect(yield* columnsHolding(admin, marker)).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
