import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { SqlError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import { makeCoreDatabase, DATABASE_POOLS } from '../../src/db/client.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import type { MediaDisposalDecision, MediaDisposalStatus } from '../../src/media/disposal-contract.ts';
import { ProvenMediaDisposalFinding, decodeMediaDisposalFinding } from '../../src/media/disposal-proof.ts';
import { MediaAssetIdSchema, MediaTenantIdSchema, mediaAssetRefFor } from '../../src/media/identity.ts';
import { ProvenMediaIntegrityFinding } from '../../src/media/integrity-contract.ts';
import { MediaRestoreHold } from '../../src/media/restore-hold.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { MediaStoredObjectVerificationSchema, StoredMediaObjectVerification } from '../../src/media/verification.ts';
import { MediaIntegrityFindingSchema } from '../../src/media/verified-read.ts';
import { confirmAssetAction } from '../../src/modules/actions/confirm-asset.action.ts';
import { grantPublicUseAction } from '../../src/modules/actions/grant-public-use.action.ts';
import { recordAssetDisposalOutcomeAction } from '../../src/modules/actions/record-asset-disposal-outcome.action.ts';
import { recordAssetIntegrityFailureAction } from '../../src/modules/actions/record-asset-integrity-failure.action.ts';
import { renameDisplayFilenameAction } from '../../src/modules/actions/rename-display-filename.action.ts';
import { requestAssetDisposalAction } from '../../src/modules/actions/request-asset-disposal.action.ts';
import { makeScriptedBoundAccessGate } from '../../src/testing/access-gate.ts';
import type { TestAccessOutcome } from '../../src/testing/access-gate.ts';
import { releasedMediaRestoreHold } from '../../src/testing/media-restore-hold.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { openActionRuntimeOptions } from '../support/action-runtime-options.ts';
import { makeTestPgClient } from '../support/database.ts';

/*
 * The disposal request (ADR-0042, #1558) on real PostgreSQL through the real Action runtime. Authorization is scripted
 * here; the SpiceDB matrix proves who may run it. What is proven: one accepted request withholds, clears, revokes and
 * records in one transaction; a refused one writes nothing; the same decision again changes nothing; no file name or
 * external reference reaches the evidence; and the database refuses what the Action never writes.
 */

const DISPOSE = 'core.media.asset.dispose';
const RECORD = 'core.media.asset.disposal.record';
const GRANT = 'core.media.public-use.grant';
const RENAME = 'core.media.display-filename.rename';
const CONFIRM = 'core.media.asset.confirm';
const INTEGRITY = 'core.media.asset-integrity.fail';
const SENTINEL = 'sentinel-personal-name';

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const allowedPermission = { checkActionPermission: () => Effect.succeed('allowed' as const) };

const decisionOf = (overrides: Partial<MediaDisposalDecision> = {}): MediaDisposalDecision => ({
  blockerAssessment: { assessedByRef: 'assessment-1', blockers: [] },
  decisionRef: 'privacy-decision-1',
  decisionRevision: 1,
  disposition: 'DELETE',
  ...overrides,
});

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

/** What arrives over a wire: the assessment may be missing, and the runtime decodes the payload itself. */
type SentDecision = Omit<MediaDisposalDecision, 'blockerAssessment'> &
  Partial<Pick<MediaDisposalDecision, 'blockerAssessment'>>;

/** The tag a write ended in, so writes of different Actions can be judged alike. */
const outcomeOf = <Value, Failure, Requirements>(write: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.exit(write).pipe(Effect.map(failureTagOf));

interface AssetRow {
  readonly content_disposal_requested_at: Date | null;
  readonly display_filename: string;
  readonly external_source_ref: string | null;
  readonly original_filename: string | null;
  readonly processing_status: string;
}

interface DisposalRow {
  readonly blocker_assessed_by_ref: string;
  readonly decision_ref: string;
  readonly decision_revision: number;
  readonly executed_at: Date | null;
  readonly requested_at: Date;
  readonly requested_by_principal_id: string;
  readonly status: string;
  readonly updated_at: Date;
}

const openWorld = Effect.fn('CoreMediaDisposalTest.world')(function* openWorld() {
  const crypto = yield* SecureRandom.SecureRandom;
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 3 });
  const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
  const database = yield* makeCoreDatabase(configuration, DATABASE_POOLS.ownerRequest);
  const tenantId = yield* nextUuid;
  const principalId = yield* nextUuid;
  const authBindingId = yield* nextUuid;
  yield* Effect.addFinalizer(() => cleanTenant(admin, tenantId));
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Disposal tenant', 'active', 'en')`,
    [tenantId, `disposal-${tenantId}`],
  );
  yield* admin.unsafe(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values ($1, $2, 'human', 'Disposer', 'active')`,
    [principalId, tenantId],
  );
  yield* admin.unsafe(
    `insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
     values ($1, $2, $3, 'test.staff.better-auth.v1', 'better_auth', 'user', $4, 'active')`,
    [authBindingId, tenantId, principalId, `disposal-${authBindingId}`],
  );
  yield* writeTestTenantScopes(database.executor, { principalId, tenantId });
  const principal = {
    authBindingId,
    authContextRef: `core-media-disposal-${principalId}`,
    authMethod: 'session' as const,
    principalId,
    tenantId,
  };

  const seed = Effect.fn('CoreMediaDisposalTest.seed')(function* seed(status: 'failed' | 'ready' | 'uploaded') {
    const id = yield* nextUuid;
    const mediaAssetId = yield* Schema.decodeUnknownEffect(MediaAssetIdSchema)(id);
    yield* admin.unsafe(
      `insert into core.media_assets (media_asset_id, tenant_id, ingestion_source, external_source_ref, storage_provider, storage_key,
         original_filename, display_filename, mime_type, byte_size, content_sha256, sealed_at, processing_status)
       values ($1, $2, 'integration', $3, 'in-memory-test-double', $4, $5, $6, 'image/png', 10, $7, $8, $9)`,
      [
        id,
        tenantId,
        `${SENTINEL}-external`,
        deriveMediaStorageKey({ mediaAssetId, tenantId }),
        `${SENTINEL}-original.png`,
        `${SENTINEL}-display.png`,
        'b'.repeat(64),
        status === 'uploaded' ? null : DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-19T10:00:00Z')),
        status,
      ],
    );
    return mediaAssetRefFor({
      mediaAssetId,
      tenantId: yield* Schema.decodeUnknownEffect(MediaTenantIdSchema)(tenantId),
    });
  });

  const repository = makeActionRepository(crypto);
  const runtime = (access: Readonly<Record<string, TestAccessOutcome>>, actions: typeof repository = repository) =>
    makeActionRuntime(database, actions, allowedPermission, testOperationalScopeResolver, {
      ...openActionRuntimeOptions,
      accessDecision: makeScriptedBoundAccessGate(access).bound,
    });
  const everything = {
    [CONFIRM]: 'allowed',
    [DISPOSE]: 'allowed',
    [GRANT]: 'allowed',
    [INTEGRITY]: 'allowed',
    [RECORD]: 'allowed',
    [RENAME]: 'allowed',
  } as const;
  const allowed = runtime(everything);
  /**
   * A runtime whose confirm has run its handler and stays uncommitted: `reached` opens once it is there, and it commits
   * when `release` opens.
   */
  const pausedConfirm = (reached: Deferred.Deferred<true>, release: Deferred.Deferred<true>) =>
    runtime(everything, {
      ...repository,
      flushSuccess: (transaction, input) =>
        Deferred.succeed(reached, true).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(repository.flushSuccess(transaction, input)),
        ),
    });
  /** The confirm of an asset with what the byte edge reports when it could not erase its own late write. */
  const reportLateWrite = (
    mediaAssetRef: ReturnType<typeof mediaAssetRefFor>,
    key: string,
    status: MediaDisposalStatus,
    options: { readonly provenFor?: string } = {},
  ) =>
    outcomeOf(
      Schema.decodeUnknownEffect(MediaStoredObjectVerificationSchema)({
        outcome: 'late_write_left',
        providerId: 'in-memory-test-double',
        status,
        storageKey: deriveMediaStorageKey({ mediaAssetId: options.provenFor ?? mediaAssetRef.resourceId, tenantId }),
      }).pipe(
        Effect.flatMap((verification) =>
          allowed
            .runAction({
              payload: { mediaAssetRef },
              principal,
              registration: confirmAssetAction,
              transport: { correlationId: key, idempotencyKey: key },
            })
            .pipe(Effect.provideService(StoredMediaObjectVerification, verification)),
        ),
      ),
    );
  /** A confirm of the seeded content, the answer of a committed key included. */
  const confirm = (mediaAssetRef: ReturnType<typeof mediaAssetRefFor>, key: string, runner: typeof allowed = allowed) =>
    Schema.decodeUnknownEffect(MediaStoredObjectVerificationSchema)({
      byteSize: 10,
      contentSha256: 'b'.repeat(64),
      outcome: 'verified',
      providerId: 'in-memory-test-double',
      storageKey: deriveMediaStorageKey({ mediaAssetId: mediaAssetRef.resourceId, tenantId }),
    }).pipe(
      Effect.flatMap((verification) =>
        runner
          .runAction({
            payload: { mediaAssetRef },
            principal,
            registration: confirmAssetAction,
            savedReply: 'answer',
            transport: { correlationId: key, idempotencyKey: key },
          })
          .pipe(Effect.provideService(StoredMediaObjectVerification, verification)),
      ),
    );
  /** The outcome Action with the finding a host would prove, of the asset's own key unless another asset is named. */
  const record = (
    mediaAssetRef: ReturnType<typeof mediaAssetRefFor>,
    key: string,
    status: MediaDisposalStatus,
    options: {
      readonly provenFor?: string;
      readonly runtime?: ReturnType<typeof runtime>;
      readonly storeNotReached?: true;
    } = {},
  ) => {
    const storageKey = deriveMediaStorageKey({
      mediaAssetId: options.provenFor ?? mediaAssetRef.resourceId,
      tenantId,
    });
    const proven = { status, storageKey };
    return decodeMediaDisposalFinding(
      options.storeNotReached === true ? { ...proven, storeNotReached: true } : proven,
    ).pipe(
      Effect.flatMap((finding) =>
        (options.runtime ?? allowed)
          .runAction({
            payload: { mediaAssetRef },
            principal,
            registration: recordAssetDisposalOutcomeAction,
            transport: { correlationId: key, idempotencyKey: key },
          })
          .pipe(Effect.provideService(ProvenMediaDisposalFinding, finding)),
      ),
    );
  };
  const dispose = (
    mediaAssetRef: ReturnType<typeof mediaAssetRefFor>,
    key: string,
    options: {
      readonly decision?: SentDecision;
      readonly runtime?: typeof allowed;
      readonly savedReply?: 'answer';
    } = {},
  ) => {
    const request = {
      payload: { decision: options.decision ?? decisionOf(), mediaAssetRef },
      principal,
      registration: requestAssetDisposalAction,
      transport: { correlationId: key, idempotencyKey: key },
    };
    return (options.runtime ?? allowed).runAction(
      options.savedReply === undefined ? request : { ...request, savedReply: options.savedReply },
    );
  };
  const publish = (mediaAssetRef: ReturnType<typeof mediaAssetRefFor>, key: string, storefrontApplicationId?: string) =>
    allowed.runAction({
      payload: storefrontApplicationId === undefined ? { mediaAssetRef } : { mediaAssetRef, storefrontApplicationId },
      principal,
      registration: grantPublicUseAction,
      transport: { correlationId: key, idempotencyKey: key },
    });

  /**
   * Every other write against one asset, each with what would let it through on an asset that is not disposed: a
   * verification of the reserved bytes for the confirm, a finding of the confirmed identity for the integrity record.
   */
  const otherWrites = (mediaAssetRef: ReturnType<typeof mediaAssetRefFor>, key: string) => {
    const identity = {
      providerId: 'in-memory-test-double',
      storageKey: deriveMediaStorageKey({ mediaAssetId: mediaAssetRef.resourceId, tenantId }),
    };
    const bytes = { byteSize: 10, contentSha256: 'b'.repeat(64) };
    const request = { principal, transport: { correlationId: key, idempotencyKey: key } };
    return {
      confirm: outcomeOf(
        Schema.decodeUnknownEffect(MediaStoredObjectVerificationSchema)({
          ...identity,
          ...bytes,
          outcome: 'verified',
        }).pipe(
          Effect.flatMap((verification) =>
            allowed
              .runAction({ ...request, payload: { mediaAssetRef }, registration: confirmAssetAction })
              .pipe(Effect.provideService(StoredMediaObjectVerification, verification)),
          ),
        ),
      ),
      integrity: outcomeOf(
        Schema.decodeUnknownEffect(MediaIntegrityFindingSchema)({
          ...identity,
          observed: { ...bytes, contentSha256: 'c'.repeat(64) },
          recorded: bytes,
        }).pipe(
          Effect.flatMap((finding) =>
            allowed
              .runAction({ ...request, payload: { mediaAssetRef }, registration: recordAssetIntegrityFailureAction })
              .pipe(Effect.provideService(ProvenMediaIntegrityFinding, finding)),
          ),
        ),
      ),
      publish: outcomeOf(publish(mediaAssetRef, key)),
      rename: outcomeOf(
        allowed
          .runAction({
            ...request,
            payload: { displayFilename: `${SENTINEL}-renamed.png`, mediaAssetRef },
            registration: renameDisplayFilenameAction,
          })
          .pipe(Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold)),
      ),
    };
  };

  const assetOf = (ref: ReturnType<typeof mediaAssetRefFor>) =>
    admin
      .unsafe<AssetRow>(
        `select content_disposal_requested_at, display_filename, external_source_ref, original_filename, processing_status
           from core.media_assets where tenant_id = $1 and media_asset_id = $2`,
        [tenantId, ref.resourceId],
      )
      .pipe(Effect.map((rows) => rows[0]));
  const disposalsOf = (ref: ReturnType<typeof mediaAssetRefFor>) =>
    admin.unsafe<DisposalRow>(
      `select blocker_assessed_by_ref, decision_ref, decision_revision, executed_at, requested_at,
              requested_by_principal_id, status, updated_at
         from core.media_asset_disposals where tenant_id = $1 and media_asset_id = $2`,
      [tenantId, ref.resourceId],
    );
  const waitingOnAssets = () =>
    admin
      .unsafe<{ count: string }>(
        `select count(*)::text as count from pg_stat_activity, pg_sleep(0.02)
          where datname = current_database() and wait_event_type = 'Lock' and query ilike '%media_assets%'`,
      )
      .pipe(Effect.map((rows) => Number(rows[0]?.count ?? '0')));
  /** Whether that many statements on asset rows are seen waiting. PostgreSQL paces the poll, `attempts` bounds it. */
  const areBlocked = (statements: number, attempts = 250): Effect.Effect<boolean, SqlError> =>
    waitingOnAssets().pipe(
      Effect.flatMap((waiting) =>
        waiting >= statements || attempts === 0
          ? Effect.succeed(waiting >= statements)
          : areBlocked(statements, attempts - 1),
      ),
    );
  const currentGrants = (ref: ReturnType<typeof mediaAssetRefFor>) =>
    admin
      .unsafe<{ count: string }>(
        `select count(*)::text as count from core.media_public_grants
          where tenant_id = $1 and media_asset_id = $2 and revoked_at is null`,
        [tenantId, ref.resourceId],
      )
      .pipe(Effect.map((rows) => Number(rows[0]?.count ?? '0')));
  /** Everything Core wrote about requests of this tenant: invocations, audit and access evidence, and disposals. */
  const evidence = admin
    .unsafe<{ text: string }>(
      `select to_jsonb(a)::text as text from core.audit_events a where tenant_id = $1
       union all select to_jsonb(i)::text from core.action_invocations i where tenant_id = $1
       union all select to_jsonb(d)::text from core.data_access_events d where tenant_id = $1
       union all select to_jsonb(m)::text from core.media_asset_disposals m where tenant_id = $1`,
      [tenantId],
    )
    .pipe(Effect.map((rows) => rows.map((row) => row.text).join('\n')));
  /** The audit evidence the confirm Action wrote, apart from every other Action's and from the disposal row. */
  const lateWriteAudit = admin
    .unsafe<{ text: string }>(
      `select a.evidence_json::text as text from core.audit_events a
         join core.action_invocations i on i.tenant_id = a.tenant_id and i.action_invocation_id = a.action_invocation_id
        where a.tenant_id = $1 and i.action_key = 'core.media.confirm-asset'`,
      [tenantId],
    )
    .pipe(Effect.map((rows) => rows.map((row) => row.text).join('\n')));
  return {
    admin,
    areBlocked,
    assetOf,
    confirm,
    currentGrants,
    disposalsOf,
    dispose,
    evidence,
    lateWriteAudit,
    otherWrites,
    pausedConfirm,
    principalId,
    publish,
    record,
    reportLateWrite,
    runtime,
    seed,
    tenantId,
  };
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('core media disposal request on PostgreSQL', (suite) => {
  suite.effect('withholds, clears, revokes every public grant and records the decision in one request', () =>
    Effect.gen(function* accepted() {
      const world = yield* openWorld();
      const asset = yield* world.seed('ready');
      const other = yield* world.seed('ready');
      yield* world.publish(asset, 'publish-all');
      yield* world.publish(asset, 'publish-one', yield* nextUuid);
      yield* world.publish(other, 'publish-other');
      expect(yield* world.currentGrants(asset)).toBe(2);

      expect(yield* world.dispose(asset, 'dispose-1')).toEqual({
        copies: 'not_covered',
        mediaAssetRef: asset,
        status: 'requested',
      });

      const row = yield* world.assetOf(asset);
      expect(row).toMatchObject({
        display_filename: 'erased',
        external_source_ref: null,
        original_filename: null,
        processing_status: 'ready',
      });
      expect(row?.content_disposal_requested_at).not.toBeNull();
      expect(yield* world.disposalsOf(asset)).toEqual([
        expect.objectContaining({
          blocker_assessed_by_ref: 'assessment-1',
          decision_ref: 'privacy-decision-1',
          decision_revision: 1,
          executed_at: null,
          requested_at: row?.content_disposal_requested_at,
          requested_by_principal_id: world.principalId,
          status: 'requested',
        }),
      ]);
      expect(yield* world.currentGrants(asset)).toBe(0);
      // Another asset keeps its name and its grant.
      expect(yield* world.currentGrants(other)).toBe(1);
      expect((yield* world.assetOf(other))?.display_filename).toBe(`${SENTINEL}-display.png`);

      const written = yield* world.evidence;
      expect(written).toContain('privacy-decision-1');
      expect(written).toContain('assessment-1');
      expect(written).not.toContain(SENTINEL);
    }).pipe(Effect.scoped),
  );

  suite.effect('disposes an unconfirmed reservation and a failed asset alike, keeping their status', () =>
    Effect.gen(function* everyStatus() {
      const world = yield* openWorld();
      for (const status of ['uploaded', 'failed'] as const) {
        const asset = yield* world.seed(status);
        expect((yield* world.dispose(asset, `dispose-${status}`)).status).toBe('requested');
        expect(yield* world.assetOf(asset)).toMatchObject({ display_filename: 'erased', processing_status: status });
      }
    }).pipe(Effect.scoped),
  );

  suite.effect('writes nothing for a blocked request, a request without assessment and a refused caller', () =>
    Effect.gen(function* refused() {
      const world = yield* openWorld();
      const asset = yield* world.seed('ready');
      yield* world.publish(asset, 'publish');
      const before = yield* world.assetOf(asset);

      for (const kind of ['LEGAL_HOLD', 'RETENTION_OBLIGATION'] as const) {
        const blockerAssessment = { assessedByRef: 'assessment-1', blockers: [{ blockerRef: 'blocker-1', kind }] };
        const blocked = world.dispose(asset, `blocked-${kind}`, { decision: decisionOf({ blockerAssessment }) });
        expect(failureTagOf(yield* Effect.exit(blocked))).toBe('MediaDisposalBlocked');
      }
      const { blockerAssessment, ...unassessed } = decisionOf();
      expect(blockerAssessment.blockers).toEqual([]);
      const invalid = yield* Effect.exit(world.dispose(asset, 'unassessed', { decision: unassessed }));
      expect(failureTagOf(invalid)).toBe('ActionPayloadValidationError');
      for (const outcome of ['denied', 'needs_approval', 'unavailable'] as const) {
        const gated = world.dispose(asset, `gate-${outcome}`, { runtime: world.runtime({ [DISPOSE]: outcome }) });
        expect(Exit.isFailure(yield* Effect.exit(gated))).toBe(true);
      }
      // A caller who may request but not record the outcome: what a request does cannot be undone, so it does nothing.
      for (const [outcome, tag] of [
        ['denied', 'MediaForbidden'],
        ['needs_approval', 'MediaForbidden'],
        ['unavailable', 'MediaUnavailable'],
      ] as const) {
        const unrecordable = world.dispose(asset, `record-gate-${outcome}`, {
          runtime: world.runtime({ [DISPOSE]: 'allowed', [RECORD]: outcome }),
        });
        expect(failureTagOf(yield* Effect.exit(unrecordable)), outcome).toBe(tag);
      }

      expect(yield* world.assetOf(asset)).toEqual(before);
      expect(yield* world.disposalsOf(asset)).toEqual([]);
      expect(yield* world.currentGrants(asset)).toBe(1);
    }).pipe(Effect.scoped),
  );

  suite.effect('answers the same decision with where the disposal stands and another one with a conflict', () =>
    Effect.gen(function* replay() {
      const world = yield* openWorld();
      const asset = yield* world.seed('ready');
      const first = yield* world.dispose(asset, 'dispose-1');

      // The reply was lost after the commit: the same key gets the saved reply, and nothing runs again.
      expect(failureTagOf(yield* Effect.exit(world.dispose(asset, 'dispose-1')))).toBe('ActionAlreadyCommitted');
      expect(yield* world.dispose(asset, 'dispose-1', { savedReply: 'answer' })).toEqual(first);
      const changed = world.dispose(asset, 'dispose-1', {
        decision: decisionOf({ decisionRevision: 2 }),
        savedReply: 'answer',
      });
      expect(failureTagOf(yield* Effect.exit(changed))).toBe('ActionRequestHashConflict');

      // What the executor recorded in between is what a repeat answers, and nothing of the record is rewritten.
      yield* world.admin.unsafe(`update core.media_asset_disposals set status = 'partial' where tenant_id = $1`, [
        world.tenantId,
      ]);
      const [recorded] = yield* world.disposalsOf(asset);
      const tombstone = yield* world.assetOf(asset);
      const reassessed = { assessedByRef: 'assessment-2', blockers: [] };
      expect(
        (yield* world.dispose(asset, 'dispose-again', {
          decision: decisionOf({ blockerAssessment: reassessed }),
        })).status,
      ).toBe('partial');
      expect(yield* world.disposalsOf(asset)).toEqual([recorded]);
      expect(yield* world.assetOf(asset)).toEqual(tombstone);

      // A blocker that appeared since stops the retry it would authorize.
      const held = { assessedByRef: 'assessment-3', blockers: [{ blockerRef: 'hold-1', kind: 'LEGAL_HOLD' as const }] };
      const blocked = world.dispose(asset, 'dispose-held', { decision: decisionOf({ blockerAssessment: held }) });
      expect(failureTagOf(yield* Effect.exit(blocked))).toBe('MediaDisposalBlocked');

      for (const [key, decision] of [
        ['other-ref', decisionOf({ decisionRef: 'privacy-decision-2' })],
        ['other-revision', decisionOf({ decisionRevision: 2 })],
      ] as const) {
        const conflicting = world.dispose(asset, key, { decision });
        expect(failureTagOf(yield* Effect.exit(conflicting))).toBe('MediaContentConflict');
      }
      expect(yield* world.disposalsOf(asset)).toEqual([recorded]);
    }).pipe(Effect.scoped),
  );

  suite.effect('answers a foreign tenant ref exactly like an unknown id', () =>
    Effect.gen(function* foreign() {
      const world = yield* openWorld();
      const stranger = yield* openWorld();
      const theirs = yield* stranger.seed('ready');
      // The asset's id under the caller's own tenant, and an id no tenant holds.
      const [ownTenant, unknownId] = [
        yield* Schema.decodeUnknownEffect(MediaTenantIdSchema)(world.tenantId),
        yield* Schema.decodeUnknownEffect(MediaAssetIdSchema)(yield* nextUuid),
      ];
      const borrowed = mediaAssetRefFor({
        mediaAssetId: yield* Schema.decodeUnknownEffect(MediaAssetIdSchema)(theirs.resourceId),
        tenantId: ownTenant,
      });

      for (const [key, ref] of [
        ['foreign-ref', theirs],
        ['foreign-id', borrowed],
        ['unknown-id', mediaAssetRefFor({ mediaAssetId: unknownId, tenantId: ownTenant })],
      ] as const) {
        expect(failureTagOf(yield* Effect.exit(world.dispose(ref, key)))).toBe('MediaAssetNotFound');
      }
      expect((yield* stranger.assetOf(theirs))?.content_disposal_requested_at).toBeNull();
      expect(yield* stranger.disposalsOf(theirs)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  suite.effect('keeps one record under concurrent requests, whether they agree or not', () =>
    Effect.gen(function* concurrent() {
      const world = yield* openWorld();
      const agreed = yield* world.seed('ready');
      const same = yield* Effect.all([world.dispose(agreed, 'agree-1'), world.dispose(agreed, 'agree-2')], {
        concurrency: 2,
      });
      expect(same.map(({ status }) => status)).toEqual(['requested', 'requested']);
      expect(yield* world.disposalsOf(agreed)).toHaveLength(1);

      const contested = yield* world.seed('ready');
      const exits = yield* Effect.all(
        [
          Effect.exit(world.dispose(contested, 'contest-1')),
          Effect.exit(
            world.dispose(contested, 'contest-2', { decision: decisionOf({ decisionRef: 'privacy-decision-2' }) }),
          ),
        ],
        { concurrency: 2 },
      );
      expect(exits.map((exit) => failureTagOf(exit) ?? 'accepted').toSorted()).toEqual([
        'MediaContentConflict',
        'accepted',
      ]);
      expect(yield* world.disposalsOf(contested)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  suite.effect('waits for a public grant that is being written and revokes it too', () =>
    Effect.gen(function* grantInFlight() {
      const world = yield* openWorld();
      const asset = yield* world.seed('ready');
      const inserted = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      const grant = yield* world.admin
        .withTransaction(
          world.admin
            .unsafe(`insert into core.media_public_grants (public_id, tenant_id, media_asset_id) values ($1, $2, $3)`, [
              yield* nextUuid,
              world.tenantId,
              asset.resourceId,
            ])
            .pipe(Effect.andThen(Deferred.succeed(inserted, true)), Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(inserted);

      const disposal = yield* world.dispose(asset, 'dispose-behind-grant').pipe(Effect.forkScoped);
      expect(yield* world.areBlocked(1)).toBe(true);
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(grant);
      yield* Fiber.join(disposal);

      expect(yield* world.currentGrants(asset)).toBe(0);
    }).pipe(Effect.scoped),
  );

  suite.effect('refuses every other write against a disposed asset as erased and changes nothing', () =>
    Effect.gen(function* laterWrites() {
      const world = yield* openWorld();
      for (const status of ['ready', 'uploaded', 'failed'] as const) {
        const asset = yield* world.seed(status);
        yield* world.dispose(asset, `dispose-${status}`);
        const tombstone = yield* world.assetOf(asset);
        for (const [name, write] of Object.entries(world.otherWrites(asset, `late-${status}`))) {
          expect(yield* write, `${name} of a ${status} asset`).toBe('MediaContentErased');
        }
        expect(yield* world.assetOf(asset)).toEqual(tombstone);
        expect(yield* world.currentGrants(asset)).toBe(0);
      }
    }).pipe(Effect.scoped),
  );

  suite.effect('refuses a write that read the asset before the disposal committed', () =>
    Effect.gen(function* writesInFlight() {
      const world = yield* openWorld();
      const reserved = yield* world.seed('uploaded');
      const sealed = yield* world.seed('ready');
      const locked = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      // A disposal that holds both rows and has not committed: every writer still reads an asset that is not disposed.
      const disposal = yield* world.admin
        .withTransaction(
          world.admin
            .unsafe(
              `update core.media_assets set content_disposal_requested_at = now(), display_filename = 'erased'
                where tenant_id = $1`,
              [world.tenantId],
            )
            .pipe(Effect.andThen(Deferred.succeed(locked, true)), Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(locked);

      const onReserved = world.otherWrites(reserved, 'racing-reserved');
      const onSealed = world.otherWrites(sealed, 'racing-sealed');
      const writes = yield* Effect.all(
        [onReserved.confirm, onReserved.rename, onSealed.integrity, onSealed.publish].map((write) =>
          write.pipe(Effect.forkScoped),
        ),
      );
      expect(yield* world.areBlocked(writes.length)).toBe(true);
      yield* Deferred.succeed(release, true);
      yield* Fiber.join(disposal);

      for (const write of writes) {
        expect(yield* Fiber.join(write)).toBe('MediaContentErased');
      }
      expect(yield* world.assetOf(reserved)).toMatchObject({
        display_filename: 'erased',
        processing_status: 'uploaded',
      });
      expect(yield* world.assetOf(sealed)).toMatchObject({ display_filename: 'erased', processing_status: 'ready' });
      expect(yield* world.currentGrants(sealed)).toBe(0);
    }).pipe(Effect.scoped),
  );

  suite.effect('records only what a host proved of a disposed asset, and keeps a proof nothing contradicted', () =>
    Effect.gen(function* outcomes() {
      const world = yield* openWorld();
      const asset = yield* world.seed('ready');
      const other = yield* world.seed('ready');
      // Nothing is recorded of an asset whose disposal nobody requested.
      expect(failureTagOf(yield* Effect.exit(world.record(asset, 'early', 'succeeded')))).toBe('MediaContentConflict');
      yield* world.dispose(asset, 'dispose-1');
      const [accepted] = yield* world.disposalsOf(asset);

      // The admission before an erasure answers where the disposal stands and rewrites nothing.
      expect(yield* world.record(asset, 'admit', 'requested')).toEqual({
        copies: 'not_covered',
        mediaAssetRef: asset,
        status: 'requested',
        storageProvider: 'in-memory-test-double',
      });
      // A proof of another asset's content, a refused caller and an undecided one record nothing.
      const foreignProof = world.record(asset, 'foreign-proof', 'succeeded', { provenFor: other.resourceId });
      expect(failureTagOf(yield* Effect.exit(foreignProof))).toBe('MediaContentConflict');
      for (const outcome of ['denied', 'unavailable'] as const) {
        const gated = world.record(asset, `record-${outcome}`, 'succeeded', {
          runtime: world.runtime({ [RECORD]: outcome }),
        });
        expect(Exit.isFailure(yield* Effect.exit(gated))).toBe(true);
      }
      expect(yield* world.disposalsOf(asset)).toEqual([accepted]);

      expect((yield* world.record(asset, 'first', 'partial')).status).toBe('partial');
      expect((yield* world.record(asset, 'second', 'succeeded')).status).toBe('succeeded');
      const [recorded] = yield* world.disposalsOf(asset);
      expect(recorded).toMatchObject({ decision_ref: 'privacy-decision-1', status: 'succeeded' });
      expect(recorded?.executed_at).not.toBeNull();
      expect((yield* world.dispose(asset, 'dispose-after')).status).toBe('succeeded');

      // An attempt that learned nothing about the content is answered as it was and leaves the proof standing.
      expect((yield* world.record(asset, 'down', 'technical_failed')).status).toBe('technical_failed');
      const unreached = world.record(asset, 'other-host', 'blocked', { storeNotReached: true });
      expect((yield* unreached).status).toBe('blocked');
      expect(yield* world.disposalsOf(asset)).toEqual([recorded]);
      // A refusal of the provider saw the content, so it replaces the proof.
      expect((yield* world.record(asset, 'refused', 'blocked')).status).toBe('blocked');
      expect(yield* world.disposalsOf(asset)).toMatchObject([{ status: 'blocked' }]);

      const written = yield* world.evidence;
      expect(written).toContain('not_covered');
      expect(written).not.toContain(SENTINEL);
    }).pipe(Effect.scoped),
  );

  suite.effect('lowers the record when the byte edge could not erase its own late write, and only then', () =>
    Effect.gen(function* lateWrites() {
      const world = yield* openWorld();
      const asset = yield* world.seed('uploaded');
      // Without an accepted disposal the finding decides nothing and changes nothing.
      expect(yield* world.reportLateWrite(asset, 'late-early', 'blocked')).toBe('MediaIngestUncertain');
      expect((yield* world.assetOf(asset))?.processing_status).toBe('uploaded');
      yield* world.dispose(asset, 'dispose-1');

      // From `requested`, and from a `succeeded` that a later commit of the provider made untrue.
      expect(yield* world.reportLateWrite(asset, 'late-requested', 'technical_failed')).toBe('MediaContentErased');
      expect((yield* world.disposalsOf(asset))[0]?.status).toBe('technical_failed');
      for (const status of ['partial', 'blocked', 'technical_failed', 'indeterminate'] as const) {
        yield* world.record(asset, `succeeded-before-${status}`, 'succeeded');
        expect(yield* world.reportLateWrite(asset, `late-${status}`, status)).toBe('MediaContentErased');
        expect((yield* world.disposalsOf(asset))[0]).toMatchObject({ status });
      }
      // The lowering confirm leaves its own audit event: the disposal row alone would not say who lowered it.
      expect(yield* world.lateWriteAudit).toContain('indeterminate');

      // A finding of another asset's object, and one that claims the content gone, record nothing.
      yield* world.record(asset, 'succeeded-again', 'succeeded');
      const [recorded] = yield* world.disposalsOf(asset);
      const other = yield* world.seed('uploaded');
      expect(yield* world.reportLateWrite(asset, 'late-foreign', 'blocked', { provenFor: other.resourceId })).toBe(
        'MediaContentConflict',
      );
      for (const status of ['succeeded', 'requested'] as const) {
        expect(yield* world.reportLateWrite(asset, `late-${status}`, status)).toBe('SchemaError');
      }
      expect(yield* world.disposalsOf(asset)).toEqual([recorded]);
      expect(yield* world.assetOf(asset)).toMatchObject({ processing_status: 'uploaded' });
      expect(yield* world.evidence).not.toContain(SENTINEL);
    }).pipe(Effect.scoped),
  );

  suite.effect('leaves no saved confirm reply behind when a disposal races the confirm', () =>
    Effect.gen(function* confirmRace() {
      const world = yield* openWorld();
      const asset = yield* world.seed('ready');
      const reached = yield* Deferred.make<true>();
      const release = yield* Deferred.make<true>();
      // The confirm has read the sealed row and has its answer, and has not committed.
      const confirm = yield* world
        .confirm(asset, 'racing-confirm', world.pausedConfirm(reached, release))
        .pipe(Effect.forkScoped);
      yield* Deferred.await(reached);
      const disposal = yield* world.dispose(asset, 'dispose-racing').pipe(Effect.forkScoped);
      // The disposal waits for the confirm's row, so its clearing of saved replies comes after the confirm's commit.
      const waited = yield* world.areBlocked(1);
      yield* Deferred.succeed(release, true);
      expect(yield* Fiber.join(confirm)).toMatchObject({ byteSize: 10, contentSha256: 'b'.repeat(64) });
      yield* Fiber.join(disposal);

      // A replay is the 409 of a committed request without a reply, never the size and digest.
      expect(yield* outcomeOf(world.confirm(asset, 'racing-confirm'))).toBe('ActionAlreadyCommitted');
      expect(waited).toBe(true);
    }).pipe(Effect.scoped),
  );

  suite.effect('keeps one record per asset, a closed status and the asset row behind it, in the database itself', () =>
    Effect.gen(function* constraints() {
      const world = yield* openWorld();
      const asset = yield* world.seed('ready');
      yield* world.dispose(asset, 'dispose-1');
      const tenant = [world.tenantId];

      for (const statement of [
        `update core.media_asset_disposals set status = 'done' where tenant_id = $1`,
        `update core.media_asset_disposals set decision_revision = 0 where tenant_id = $1`,
        `update core.media_asset_disposals set media_asset_id = gen_random_uuid() where tenant_id = $1`,
        `insert into core.media_asset_disposals select * from core.media_asset_disposals where tenant_id = $1`,
        `delete from core.media_assets where tenant_id = $1`,
      ]) {
        expect(Exit.isFailure(yield* Effect.exit(world.admin.unsafe(statement, tenant)))).toBe(true);
      }
    }).pipe(Effect.scoped),
  );
});
