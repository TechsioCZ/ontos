import { NodeCrypto } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Layer, Option, Predicate, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { Base64 } from 'effect/encoding';

import { ActorContextSchema, AuthorityWitnessSchema } from '../../src/access/model.ts';
import { computeCanonicalValueHash } from '../../src/actions/canonical-value-hash.ts';
import { findPostgresFailure } from '../../src/database/postgres-failure.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConfig, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../src/db/database-identities.ts';
import {
  accessFrozenCommands,
  accessProposals,
  accessScopes,
  actionInvocations,
  legalEntities,
  mediaAssetRenditions,
  mediaAssets,
  mediaLinks,
  mediaProposalImages,
  principals,
  tenants,
} from '../../src/db/schema.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import type { ScopedTransactionExecutor } from '../../src/db/scoped-transaction.ts';
import {
  readLinkedMediaDocument,
  finishLinkedMediaRendition,
  inspectLinkedMediaImage,
  prepareLinkedMediaImage,
  selectLinkedMediaRendition,
  relinkMediaToResource,
  storeLinkedMediaDocument,
  storeLinkedMediaImage,
  unlinkMediaFromResource,
} from '../../src/media/media-image-store.ts';
import { insideDatabaseTransaction } from '../../src/db/transaction-io-guard.ts';
import { makeMediaRestoreHold, MediaRestoreHold, parseRestoreHold } from '../../src/media/restore-hold.ts';
import { ObjectStorage, ObjectStorageObjectExists } from '../../src/media/object-storage.ts';
import { imageStageOwner } from '../../src/media/image-stage.ts';
import type { ProposalImageBinding } from '../../src/media/proposal-image.ts';
import { protectClaim, reserveClaim, settleWriterClaim } from '../../src/media/proposal-image-holds.ts';
import { releaseIdleProposalImage } from '../../src/media/proposal-image-terminal.ts';
import { MediaStageAdmission } from '../../src/media/stage-admission.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import { MediaStoreUnavailable, mediaStoreUnavailable } from '../../src/media/media-store-unavailable.ts';
import { MediaUploadRejected } from '../../src/media/media-upload-rejected.ts';
import { purgeFixtureRows } from '../support/fixture-cleanup.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

// The smallest real PNG (1×1 px) and JPEG signatures: Core accepts content by signature, not by name.
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49,
  0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

const sha256 = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.promise(() => globalThis.crypto.subtle.digest('SHA-256', bytes)).pipe(
    Effect.map((digest) => Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')),
  );

const mediaFixture = Effect.gen(function* mediaFixtureEffect() {
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  const legalEntityId = yield* crypto.uuidV4();
  const otherLegalEntityId = yield* crypto.uuidV4();
  const principalId = yield* crypto.uuidV4();
  const actionInvocationId = yield* crypto.uuidV4();
  const configuration = yield* loadDatabaseConfig({ identity: SHARED_RUNTIME_IDENTITY });
  const database = yield* makeCoreDatabase(configuration, { ...DATABASE_POOLS.ownerRequest, maxConnections: 1 });
  const { admin } = yield* loadDatabaseConnectionPair();
  const { executor: cleanupExecutor } = yield* makeCoreDatabase(admin, DATABASE_POOLS.operator);
  const { executor } = database;
  yield* Effect.addFinalizer(() =>
    purgeFixtureRows([
      executor.delete(mediaLinks).where(eq(mediaLinks.tenantId, tenantId)),
      executor.delete(mediaAssetRenditions).where(eq(mediaAssetRenditions.tenantId, tenantId)),
      executor.delete(mediaAssets).where(eq(mediaAssets.tenantId, tenantId)),
      cleanupExecutor.delete(actionInvocations).where(eq(actionInvocations.tenantId, tenantId)),
      executor.delete(principals).where(eq(principals.tenantId, tenantId)),
      executor.delete(legalEntities).where(eq(legalEntities.tenantId, tenantId)),
      executor.delete(tenants).where(eq(tenants.tenantId, tenantId)),
    ]).pipe(Effect.orDie),
  );
  yield* executor
    .insert(tenants)
    .values({ defaultLocale: 'cs', name: 'Media tenant', slug: `media-${tenantId}`, status: 'active', tenantId });
  yield* executor.insert(legalEntities).values(
    [legalEntityId, otherLegalEntityId].map((id, index) => ({
      legalEntityId: id,
      legalName: `Media company ${index}`,
      registrationCountry: 'CZ',
      registrationNumber: `MEDIA-${index}-${tenantId}`,
      status: 'active' as const,
      tenantId,
    })),
  );
  yield* executor
    .insert(principals)
    .values({ displayName: 'Media person', kind: 'human', principalId, status: 'active', tenantId });
  yield* executor.insert(actionInvocations).values({
    actionInvocationId,
    actionKey: 'merchandise.apply-command',
    authMethod: 'session',
    legalEntityId,
    principalId,
    requestHash: 'media-store',
    status: 'received',
    tenantId,
  });
  /** One transaction of the given company with the Action's operational scope installed. */
  const inCompany = <A, E>(company: string, run: (transaction: ScopedTransactionExecutor) => Effect.Effect<A, E>) =>
    executor.transaction((transaction) =>
      installOperationalScope(
        transaction,
        {
          authContextRef: 'better-auth-session:media-store',
          authMethod: 'session',
          correlationId: 'media-store',
          legalEntityId: company,
          principalId,
          tenantId,
        },
        FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      ).pipe(Effect.flatMap(run), insideDatabaseTransaction('core.media.image-store-test')),
    );
  return { actionInvocationId, inCompany, legalEntityId, otherLegalEntityId, principalId, tenantId };
});

const product = { linkKind: 'gallery', moduleKey: 'merchandise', resourceId: 'product-1', resourceType: 'product' };

const imageUpload = { filename: 'photo.png', full: { contentBase64: Base64.encode(PNG), height: 1, width: 1 } };
const imageScenario = Effect.gen(function* imageScenario() {
  const fixture = yield* mediaFixture;
  const { actionInvocationId, inCompany, legalEntityId, principalId, tenantId } = fixture;
  const storage = yield* makeInMemoryObjectStorage({
    attestsSha256: true,
    providerId: 'r2-image:0123456789abcdef',
    versionRefs: 'content',
  });
  const service = { ...storage.service, conditionalCreate: true as const };
  // Only this direct primitive fixture supplies admission. Owner integration uses the registered ActionRuntime.
  const admit = Effect.provideService(MediaStageAdmission, {
    allows: () => Effect.succeed(true),
    record: (write) =>
      inCompany(legalEntityId, (tx) => write(tx, actionInvocationId)).pipe(Effect.mapError(mediaStoreUnavailable)),
  });
  const key = deriveMediaStorageKey({ mediaAssetId: actionInvocationId, tenantId });
  const store = (mediaAssetId = actionInvocationId) =>
    Effect.gen(function* uploadImage() {
      const image = { mediaAssetId, target: product, upload: imageUpload };
      const prepared = yield* prepareLinkedMediaImage({ ...image, legalEntityId, tenantId }).pipe(admit);
      return yield* inCompany(legalEntityId, (transaction) =>
        storeLinkedMediaImage(transaction, {
          ...image,
          actionInvocationId,
          ingestionSource: 'user',
          prepared,
          principalId,
        }),
      );
    });
  const read = inCompany(legalEntityId, (transaction) =>
    selectLinkedMediaRendition(transaction, { mediaAssetId: actionInvocationId, rendition: 'full', target: product }),
  ).pipe(Effect.flatMap(finishLinkedMediaRendition));
  const assets = inCompany(legalEntityId, (transaction) =>
    transaction
      .select({ sealed: mediaAssets.sealedAt, status: mediaAssets.processingStatus })
      .from(mediaAssets)
      .where(eq(mediaAssets.tenantId, tenantId)),
  );
  const renditionRows = inCompany(legalEntityId, (transaction) =>
    transaction.select().from(mediaAssetRenditions).where(eq(mediaAssetRenditions.tenantId, tenantId)),
  );
  const links = inCompany(legalEntityId, (transaction) =>
    transaction.select().from(mediaLinks).where(eq(mediaLinks.tenantId, tenantId)),
  );
  const pendingOnly = Effect.gen(function* pendingOnlyCheck() {
    expect(yield* assets).toEqual([{ sealed: null, status: 'uploaded' }]);
    expect(yield* renditionRows).toEqual([]);
    expect(yield* links).toEqual([]);
    expect(Option.isNone(yield* read)).toBe(true);
  });
  return { ...fixture, admit, assets, key, pendingOnly, read, service, storage, store };
});

const storePhoto = (
  fixture: Effect.Success<typeof imageScenario>,
  image: { readonly mediaAssetId: string; readonly target: typeof product; readonly upload: typeof imageUpload },
) =>
  Effect.gen(function* prepareAndStorePhoto() {
    const existing = yield* fixture.inCompany(fixture.legalEntityId, (tx) => inspectLinkedMediaImage(tx, image));
    const prepared = Option.isSome(existing)
      ? existing.value
      : yield* prepareLinkedMediaImage({
          ...image,
          legalEntityId: fixture.legalEntityId,
          tenantId: fixture.tenantId,
        });
    return yield* fixture.inCompany(fixture.legalEntityId, (tx) =>
      storeLinkedMediaImage(tx, {
        ...image,
        actionInvocationId: fixture.actionInvocationId,
        ingestionSource: 'user',
        prepared,
        principalId: fixture.principalId,
      }),
    );
  }).pipe(fixture.admit, Effect.provideService(ObjectStorage, fixture.service));

const claimViolation = Effect.fn('MediaStore.claimViolation')(function* claimViolation(
  fixture: Effect.Success<typeof mediaFixture>,
  input: typeof mediaProposalImages.$inferInsert,
) {
  const failure = yield* fixture
    .inCompany(fixture.legalEntityId, (tx) =>
      tx
        .insert(mediaProposalImages)
        .values(input)
        .pipe(Effect.andThen(Effect.fail('unexpected insert'))),
    )
    .pipe(Effect.flip);
  return Option.getOrThrow(findPostgresFailure(failure, ({ constraint }) => constraint !== undefined));
});

const imageServices = Layer.merge(NodeCrypto.layer, Layer.succeed(MediaRestoreHold, makeMediaRestoreHold()));
it.layer(imageServices, { excludeTestServices: true })('Core Media image store', (suite) => {
  suite.effect('stores, serves, unlinks and relinks an uploaded image only for its company and resource', () =>
    Effect.scoped(
      Effect.gen(function* mediaStoreIntegration() {
        const fixture = yield* imageScenario;
        const { service, storage } = fixture;
        const mediaAssetId = fixture.actionInvocationId;
        const image = {
          mediaAssetId,
          target: product,
          upload: {
            filename: String.raw`C:\fotky\šroub.png`,
            full: imageUpload.full,
            thumbnail: { contentBase64: Base64.encode(JPEG) },
          },
        };
        const store = () => storePhoto(fixture, image);
        const read = (company: string, rendition: 'full' | 'thumbnail', target = product) =>
          fixture
            .inCompany(company, (transaction) =>
              selectLinkedMediaRendition(transaction, { mediaAssetId, rendition, target }),
            )
            .pipe(Effect.flatMap(finishLinkedMediaRendition), Effect.provideService(ObjectStorage, service));

        const stored = yield* store();
        expect(stored).toEqual({
          byteSize: PNG.byteLength,
          contentSha256: yield* sha256(PNG),
          mediaAssetId,
          mimeType: 'image/png',
        });
        // Storing the same asset again (a seed rerun) links nothing twice and rewrites nothing.
        const puts = (yield* storage.calls).filter(({ operation }) => operation === 'put');
        expect(puts).toHaveLength(2);
        yield* store();
        expect((yield* storage.calls).filter(({ operation }) => operation === 'put')).toEqual(puts);
        const asset = yield* fixture.inCompany(fixture.legalEntityId, (transaction) =>
          transaction
            .select({
              displayFilename: mediaAssets.displayFilename,
              storageKey: mediaAssets.storageKey,
              storageProvider: mediaAssets.storageProvider,
            })
            .from(mediaAssets)
            .where(eq(mediaAssets.mediaAssetId, mediaAssetId)),
        );
        expect(asset).toEqual([
          { displayFilename: 'šroub.png', storageKey: fixture.key, storageProvider: service.providerId },
        ]);
        const renditions = yield* fixture.inCompany(fixture.legalEntityId, (transaction) =>
          transaction
            .select({
              bytes: mediaAssetRenditions.bytes,
              provider: mediaAssetRenditions.storageProvider,
              rendition: mediaAssetRenditions.rendition,
              storageKey: mediaAssetRenditions.storageKey,
            })
            .from(mediaAssetRenditions)
            .where(eq(mediaAssetRenditions.mediaAssetId, mediaAssetId))
            .orderBy(mediaAssetRenditions.rendition),
        );
        const thumbKey = puts.find(({ key }) => key !== fixture.key)?.key;
        expect(thumbKey).toBeDefined();
        expect(renditions).toEqual([
          { bytes: null, provider: service.providerId, rendition: 'full', storageKey: fixture.key },
          { bytes: null, provider: service.providerId, rendition: 'thumbnail', storageKey: thumbKey },
        ]);
        expect(Option.getOrThrow(yield* storage.peek(fixture.key))).toEqual(PNG);
        const links = yield* fixture.inCompany(fixture.legalEntityId, (transaction) =>
          transaction
            .select({ id: mediaLinks.mediaLinkId })
            .from(mediaLinks)
            .where(eq(mediaLinks.mediaAssetId, mediaAssetId)),
        );
        expect(links).toHaveLength(1);

        const full = Option.getOrThrow(yield* read(fixture.legalEntityId, 'full'));
        expect(full).toMatchObject({ contentSha256: yield* sha256(PNG), mimeType: 'image/png', rendition: 'full' });
        expect(full.contentBase64).toBe(Base64.encode(PNG));
        const thumbnail = Option.getOrThrow(yield* read(fixture.legalEntityId, 'thumbnail'));
        expect(thumbnail).toMatchObject({ contentSha256: yield* sha256(JPEG), mimeType: 'image/jpeg' });

        expect(thumbnail.contentBase64).toBe(Base64.encode(JPEG));
        const beforeDeniedReads = yield* storage.calls;
        // Delivery never serves an asset by identity alone: another company or resource sees nothing.
        expect(Option.isNone(yield* read(fixture.otherLegalEntityId, 'full'))).toBe(true);
        expect(Option.isNone(yield* read(fixture.legalEntityId, 'full', { ...product, resourceId: 'product-2' }))).toBe(
          true,
        );

        const unlinked = yield* fixture.inCompany(fixture.legalEntityId, (transaction) =>
          unlinkMediaFromResource(transaction, { mediaAssetIds: [mediaAssetId], target: product }),
        );
        expect(unlinked).toBe(1);
        expect(Option.isNone(yield* read(fixture.legalEntityId, 'full'))).toBe(true);

        expect(yield* storage.calls).toEqual(beforeDeniedReads);
        const relinked = yield* fixture.inCompany(fixture.legalEntityId, (transaction) =>
          relinkMediaToResource(transaction, {
            actionInvocationId: fixture.actionInvocationId,
            mediaAssetId,
            principalId: fixture.principalId,
            target: product,
          }),
        );
        expect(relinked).toBe(true);
        expect(Option.isSome(yield* read(fixture.legalEntityId, 'full'))).toBe(true);
        // Another company cannot claim the asset by its identity.
        const foreignRelink = yield* fixture.inCompany(fixture.otherLegalEntityId, (transaction) =>
          relinkMediaToResource(transaction, {
            actionInvocationId: fixture.actionInvocationId,
            mediaAssetId,
            principalId: fixture.principalId,
            target: product,
          }),
        );
        expect(foreignRelink).toBe(false);
      }),
    ),
  );

  suite.effect('rejects proposal images with a foreign tenant, missing frozen command or unproven release', () =>
    Effect.scoped(
      Effect.gen(function* proposalConstraints() {
        const local = yield* imageScenario;
        const foreign = yield* mediaFixture;
        yield* local.store().pipe(Effect.provideService(ObjectStorage, local.service));
        const row = {
          bindingHash: yield* sha256(PNG),
          mediaAssetId: local.actionInvocationId,
          proposalInvocationId: local.actionInvocationId,
          tenantId: local.tenantId,
          writerId: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
        };
        const crossTenant = { ...row, proposalInvocationId: foreign.actionInvocationId };
        expect(yield* claimViolation(local, crossTenant)).toEqual({
          code: '23503',
          constraint: 'core_media_proposal_images_invocation_fk',
        });
        expect(yield* claimViolation(foreign, { ...crossTenant, tenantId: foreign.tenantId })).toEqual({
          code: '23503',
          constraint: 'core_media_proposal_images_asset_fk',
        });
        expect(yield* claimViolation(local, { ...row, proposalId: row.writerId })).toEqual({
          code: '23503',
          constraint: 'core_media_proposal_images_frozen_fk',
        });
        expect(yield* claimViolation(local, { ...row, protectionHash: row.bindingHash })).toEqual({
          code: '23514',
          constraint: 'core_media_proposal_images_protection_ck',
        });
        expect(yield* claimViolation(local, { ...row, releasedAt: yield* DateTime.nowAsDate })).toEqual({
          code: '23514',
          constraint: 'core_media_proposal_images_lifecycle_ck',
        });
      }),
    ),
  );

  suite.effect('settles only the exact writer and retains a protected proposal image until its verified end', () =>
    Effect.scoped(
      Effect.gen(function* proposalLifecycle() {
        const { actionInvocationId, inCompany, legalEntityId, principalId, service, tenantId } = yield* imageScenario;
        const crypto = yield* SecureRandom.SecureRandom;
        const writer = yield* crypto.uuidV4();
        const retry = yield* crypto.uuidV4();
        const proposalId = yield* crypto.uuidV4();
        const scopeId = yield* crypto.uuidV4();
        const capabilityKey = 'merchandise.product.image';
        const requesterJson = yield* Schema.decodeUnknownEffect(ActorContextSchema)({ _tag: 'Principal', principalId });
        const witness = yield* Schema.decodeUnknownEffect(AuthorityWitnessSchema)({
          assignmentIncarnationId: yield* crypto.uuidV4(),
          capabilityKey,
          grantIncarnationId: yield* crypto.uuidV4(),
          holderId: requesterJson,
          mode: 'propose',
          purpose: 'requester',
          scopeId,
        });
        const binding: ProposalImageBinding = {
          actionKey: 'merchandise.apply-command',
          full: { byteSize: PNG.length, mimeType: 'image/png', sha256: yield* sha256(PNG) },
          legalEntityId,
          mediaAssetId: actionInvocationId,
          originalRequestHash: 'media-store',
          ownerTargetHash: imageStageOwner(product),
          proposalInvocationId: actionInvocationId,
          provider: service.providerId,
          requesterPrincipalId: principalId,
          tenantId,
        };
        const commandJson = { capabilityKey, payload: { binding } };
        const commandDigest = computeCanonicalValueHash(commandJson);
        const command = { capabilityKey, commandDigest, proposalId, scopeId, tenantId };
        const expiresAt = (yield* DateTime.now).pipe(DateTime.add({ hours: 24 }), DateTime.toDateUtc);
        const identity = {
          commandDigest,
          expiresAt,
          proposalId,
          proposalInvocationId: actionInvocationId,
          requesterPrincipalId: principalId,
          tenantId,
        };
        // Scope, proposal and frozen command are append-only. Roll back the entire synthetic lifecycle.
        const outcome = yield* inCompany(legalEntityId, (tx) =>
          Effect.gen(function* exerciseClaims() {
            const ownClaim = eq(mediaProposalImages.tenantId, tenantId);
            const claim = tx.select().from(mediaProposalImages).where(ownClaim);
            expect(yield* reserveClaim(tx, binding, writer)).toEqual({ readOnly: false, sealedAt: null });
            expect(yield* settleWriterClaim(tx, binding, retry, null).pipe(Effect.flip)).toBeInstanceOf(
              MediaStoreUnavailable,
            );
            expect(yield* reserveClaim(tx, binding, retry).pipe(Effect.flip)).toBeInstanceOf(MediaStoreUnavailable);
            yield* settleWriterClaim(tx, binding, writer, null);
            expect(yield* claim).toMatchObject([
              {
                proposalId: null,
                releasedAt: expect.any(Date),
                settledWriterHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
                writerId: writer,
              },
            ]);
            expect(yield* reserveClaim(tx, binding, retry)).toEqual({ readOnly: true, sealedAt: null });
            expect(yield* settleWriterClaim(tx, binding, writer, null).pipe(Effect.flip)).toBeInstanceOf(
              MediaStoreUnavailable,
            );

            yield* tx.insert(accessScopes).values({ legalEntityId, scopeId, tenantId });
            yield* tx.insert(accessProposals).values({
              ...command,
              actionInvocationId,
              expiresAt,
              requesterAuthorityJson: [witness],
              requesterJson,
              requesterPrincipalId: principalId,
              status: 'pending',
            });
            yield* tx.insert(accessFrozenCommands).values({ ...command, actionKey: binding.actionKey, commandJson });
            yield* protectClaim(tx, { binding, ...identity }, retry, true, false);
            yield* tx
              .update(actionInvocations)
              .set({ completedAt: sql`now()`, status: 'proposed' })
              .where(eq(actionInvocations.actionInvocationId, actionInvocationId));
            const protectedRows = yield* claim;
            expect(protectedRows).toMatchObject([
              {
                proposalId,
                protectionHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
                releasedAt: null,
                settledWriterHash: null,
                writerId: retry,
              },
            ]);
            const end = { ...identity, status: 'lapsed' as const };
            expect(yield* releaseIdleProposalImage(tx, end)).toBe(false);
            yield* tx
              .update(accessProposals)
              .set({ endedAt: sql`now()`, status: end.status })
              .where(eq(accessProposals.proposalId, proposalId));
            // A terminal decision alone cannot free a claim whose persisted seal is no longer trustworthy.
            const seal = Option.getOrThrow(Option.fromNullishOr(protectedRows[0]?.protectionHash));
            yield* tx.update(mediaProposalImages).set({ protectionHash: binding.full.sha256 }).where(ownClaim);
            expect(yield* releaseIdleProposalImage(tx, end)).toBe(false);
            yield* tx.update(mediaProposalImages).set({ protectionHash: seal }).where(ownClaim);
            expect(yield* releaseIdleProposalImage(tx, end)).toBe(true);
            expect(yield* claim).toMatchObject([{ proposalId, releasedAt: expect.any(Date) }]);
            expect(yield* releaseIdleProposalImage(tx, end)).toBe(false);
            return yield* Effect.fail('rollback');
          }),
        ).pipe(Effect.flip);
        expect(outcome).toBe('rollback');
      }),
    ),
  );

  suite.effect('a restore hold blocks uploads and downloads before any provider I/O', () =>
    Effect.scoped(
      Effect.gen(function* heldImages() {
        const { read, service, storage, store, tenantId } = yield* imageScenario;
        const held = makeMediaRestoreHold(
          parseRestoreHold(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))([{ tenantId }])),
        );
        const upload = store().pipe(Effect.provideService(ObjectStorage, service));
        expect(yield* upload.pipe(Effect.provideService(MediaRestoreHold, held), Effect.flip)).toBeInstanceOf(
          MediaStoreUnavailable,
        );
        expect(yield* storage.calls).toEqual([]);
        yield* upload;
        const before = yield* storage.calls;
        expect(
          yield* read.pipe(
            Effect.provideService(ObjectStorage, service),
            Effect.provideService(MediaRestoreHold, held),
            Effect.flip,
          ),
        ).toBeInstanceOf(MediaStoreUnavailable);
        expect(yield* storage.calls).toEqual(before);
      }),
    ),
  );

  suite.effect('requires create-only storage and verifies even a successful PUT before committing', () =>
    Effect.scoped(
      Effect.gen(function* failedWrites() {
        const { pendingOnly, service, storage, store } = yield* imageScenario;
        expect(yield* store().pipe(Effect.flip)).toBeInstanceOf(MediaStoreUnavailable);
        expect(yield* store().pipe(Effect.provideService(ObjectStorage, storage.service), Effect.flip)).toBeInstanceOf(
          MediaStoreUnavailable,
        );
        expect(yield* storage.calls).toEqual([]);
        // A provider can report success and even the right length while returning different content.
        const corrupt = {
          ...service,
          get: (key: Parameters<typeof service.get>[0]) =>
            service.get(key).pipe(Effect.map(({ stat }) => ({ body: Stream.make(new Uint8Array(PNG.length)), stat }))),
        };
        expect(yield* store().pipe(Effect.provideService(ObjectStorage, corrupt), Effect.flip)).toBeInstanceOf(
          MediaStoreUnavailable,
        );
        expect((yield* storage.calls).map(({ operation }) => operation)).toContain('get');
        yield* pendingOnly;
      }),
    ),
  );

  suite.effect('accepts a create-only conflict only for identical bytes; reads also verify the object', () =>
    Effect.scoped(
      Effect.gen(function* uncertainWrite() {
        const { assets, key, pendingOnly, read, service, storage, store } = yield* imageScenario;
        // Model an object left by a previous attempt whose SQL transaction did not commit.
        const seed = (bytes: Uint8Array) =>
          storage.service.put({ body: Stream.make(bytes), contentType: 'image/png', key });
        let attempts = 0;
        const conflict = {
          ...service,
          put: () => {
            attempts += 1;
            return Effect.fail(new ObjectStorageObjectExists({ code: 'object_storage_object_exists', reason: '412' }));
          },
        };
        const attempt = store().pipe(Effect.provideService(ObjectStorage, conflict));
        const other = new Uint8Array(PNG);
        other[PNG.length - 1] = 0;
        yield* seed(other);
        expect(yield* attempt.pipe(Effect.flip)).toBeInstanceOf(MediaStoreUnavailable);
        yield* pendingOnly;
        yield* seed(PNG);
        yield* attempt;
        expect(attempts).toBe(2);
        expect(yield* assets).toHaveLength(1);
        const served = read.pipe(Effect.provideService(ObjectStorage, service));
        expect(Option.getOrThrow(yield* served).contentBase64).toBe(imageUpload.full.contentBase64);
        yield* seed(other);
        expect(yield* served.pipe(Effect.flip)).toBeInstanceOf(MediaStoreUnavailable);
        expect(yield* read.pipe(Effect.flip)).toBeInstanceOf(MediaStoreUnavailable);
      }),
    ),
  );

  suite.effect('keeps equal images on distinct assets independently addressable', () =>
    Effect.scoped(
      Effect.gen(function* twoAssets() {
        const { key, service, storage, store, tenantId } = yield* imageScenario;
        const second = yield* (yield* SecureRandom.SecureRandom).uuidV4();
        yield* store().pipe(Effect.provideService(ObjectStorage, service));
        yield* store(second).pipe(Effect.provideService(ObjectStorage, service));
        const secondKey = deriveMediaStorageKey({ mediaAssetId: second, tenantId });
        expect(secondKey).not.toBe(key);
        expect(Option.getOrThrow(yield* storage.peek(key))).toEqual(PNG);
        expect(Option.getOrThrow(yield* storage.peek(secondKey))).toEqual(PNG);
      }),
    ),
  );

  suite.effect('serves an unmigrated image through its active link without an object store', () =>
    Effect.scoped(
      Effect.gen(function* legacyRead() {
        const { actionInvocationId, inCompany, legalEntityId, principalId, tenantId } = yield* mediaFixture;
        const mediaAssetId = actionInvocationId;
        const contentSha256 = yield* sha256(PNG);
        yield* inCompany(legalEntityId, (transaction) =>
          Effect.gen(function* beforeMigration() {
            yield* transaction.insert(mediaAssets).values({
              byteSize: BigInt(PNG.length),
              contentSha256,
              displayFilename: 'photo.png',
              ingestionSource: 'user',
              legalEntityId,
              mediaAssetId,
              mimeType: 'image/png',
              processingStatus: 'ready',
              sealedAt: sql`now()`,
              storageKey: `media-asset/${mediaAssetId}`,
              storageProvider: 'database',
              tenantId,
            });
            yield* transaction.insert(mediaAssetRenditions).values({
              bytes: sql`decode(${imageUpload.full.contentBase64}, 'base64')`,
              byteSize: PNG.length,
              contentSha256,
              mediaAssetId,
              mimeType: 'image/png',
              rendition: 'full',
              tenantId,
            });
            yield* relinkMediaToResource(transaction, {
              actionInvocationId,
              mediaAssetId,
              principalId,
              target: product,
            });
          }),
        );
        const result = yield* inCompany(legalEntityId, (transaction) =>
          selectLinkedMediaRendition(transaction, { mediaAssetId, rendition: 'thumbnail', target: product }),
        ).pipe(Effect.flatMap(finishLinkedMediaRendition));
        expect(Option.getOrThrow(result)).toMatchObject({
          contentBase64: imageUpload.full.contentBase64,
          contentSha256,
          rendition: 'full',
        });
      }),
    ),
  );

  suite.effect('refuses content that is not an accepted image whatever its filename says', () =>
    Effect.scoped(
      Effect.gen(function* mediaRejectionIntegration() {
        const fixture = yield* imageScenario;
        const failure = yield* prepareLinkedMediaImage({
          legalEntityId: fixture.legalEntityId,
          mediaAssetId: fixture.actionInvocationId,
          target: product,
          tenantId: fixture.tenantId,
          upload: {
            filename: 'faktura.png',
            full: { contentBase64: Base64.encode(new TextEncoder().encode('%PDF-1.7 not an image')) },
          },
        }).pipe(fixture.admit, Effect.provideService(ObjectStorage, fixture.service), Effect.flip);
        expect(yield* fixture.storage.calls).toEqual([]);
        expect(Predicate.isTagged(failure, 'MediaUploadRejected')).toBe(true);
        expect(failure).toBeInstanceOf(MediaUploadRejected);
        const assets = yield* fixture.inCompany(fixture.legalEntityId, (transaction) =>
          transaction
            .select({ id: mediaAssets.mediaAssetId })
            .from(mediaAssets)
            .where(eq(mediaAssets.legalEntityId, fixture.legalEntityId)),
        );
        expect(assets).toEqual([]);
      }),
    ),
  );

  suite.effect('stores one PDF per content on its resource and serves it only there', () =>
    Effect.scoped(
      Effect.gen(function* mediaDocumentIntegration() {
        const fixture = yield* mediaFixture;
        const order = {
          linkKind: 'erp-document',
          moduleKey: 'merchandise',
          resourceId: 'order-1',
          resourceType: 'order',
        };
        const pdf = new TextEncoder().encode('%PDF-1.7\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n');
        const store = (mediaAssetId: string, contentBase64 = Base64.encode(pdf)) =>
          fixture.inCompany(fixture.legalEntityId, (transaction) =>
            storeLinkedMediaDocument(transaction, {
              actionInvocationId: fixture.actionInvocationId,
              ingestionSource: 'integration',
              mediaAssetId,
              principalId: fixture.principalId,
              target: order,
              upload: { contentBase64, filename: 'faktury/FV-2026-0001.pdf' },
            }),
          );
        const stored = yield* store(fixture.actionInvocationId);
        expect(stored).toEqual({
          byteSize: pdf.byteLength,
          contentSha256: yield* sha256(pdf),
          filename: 'FV-2026-0001.pdf',
          mediaAssetId: fixture.actionInvocationId,
          mimeType: 'application/pdf',
        });
        // The same file delivered again under another invocation is the stored asset.
        const crypto = yield* SecureRandom.SecureRandom;
        expect((yield* store(yield* crypto.uuidV4())).mediaAssetId).toBe(fixture.actionInvocationId);

        const read = (company: string, target = order) =>
          fixture.inCompany(company, (transaction) =>
            readLinkedMediaDocument(transaction, { mediaAssetId: fixture.actionInvocationId, target }),
          );
        const served = Option.getOrThrow(yield* read(fixture.legalEntityId));
        expect(served).toMatchObject({ filename: 'FV-2026-0001.pdf', mimeType: 'application/pdf' });
        expect(served.contentBase64).toBe(Base64.encode(pdf));
        expect(Option.isNone(yield* read(fixture.otherLegalEntityId))).toBe(true);
        expect(Option.isNone(yield* read(fixture.legalEntityId, { ...order, resourceId: 'order-2' }))).toBe(true);
        // An image is never served as a document.
        expect(
          Option.isNone(
            yield* fixture.inCompany(fixture.legalEntityId, (transaction) =>
              selectLinkedMediaRendition(transaction, {
                mediaAssetId: fixture.actionInvocationId,
                rendition: 'full',
                target: order,
              }),
            ),
          ),
        ).toBe(true);

        const refused = yield* store(yield* crypto.uuidV4(), Base64.encode(PNG)).pipe(Effect.flip);
        expect(refused).toMatchObject({ code: 'media_type_unsupported' });
      }),
    ),
  );
});
