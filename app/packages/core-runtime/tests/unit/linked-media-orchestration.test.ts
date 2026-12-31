import { NodeCrypto } from '@effect/platform-node';
import { sha256 } from '@noble/hashes/sha2.js';
import { Cause, Context, DateTime, Effect, Exit, Layer, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { Base64, Hex } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { defineAction } from '../../src/actions/definition.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  insideDatabaseTransaction,
  IoInsideDatabaseTransaction,
  OpenDatabaseTransaction,
} from '../../src/db/transaction-io-guard.ts';
import { MediaImageUploadSchema } from '../../src/media/media-image-contract.ts';
import {
  finishLinkedMediaRendition,
  prepareLinkedMediaImage,
  selectLinkedMediaRendition,
} from '../../src/media/media-image-store.ts';
import type { PreparedLinkedMediaImage, SelectedLinkedMediaRendition } from '../../src/media/media-image-store.ts';
import { MediaStoreUnavailable } from '../../src/media/media-store-unavailable.ts';
import { MediaUploadRejected } from '../../src/media/media-upload-rejected.ts';
import { ObjectStorage } from '../../src/media/object-storage.ts';
import { makeMediaRestoreHold, MediaRestoreHold } from '../../src/media/restore-hold.ts';
import { makeS3ObjectStorage } from '../../src/media/s3-object-storage.ts';
import type { MediaStageWrite } from '../../src/media/stage-admission.ts';
import { MediaStageAdmission } from '../../src/media/stage-admission.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { withoutModuleOperationExecution } from '../../src/modules/module-operation-execution.ts';
import type { ReadFinishContext, ReadLoadContext } from '../../src/reads/context.ts';
import { defineRead } from '../../src/reads/definition.ts';
import { ReadHandlerUnavailable } from '../../src/reads/errors.ts';
import { makeActionTestHarness } from '../../src/testing/actions.ts';
import { testCoreDatabase } from '../../src/testing/owner-evidence.ts';
import { scriptedPgClientLayer, testSqlConnection } from '../../src/testing/scripted-pg-client.ts';
import { makeReadTestHarness } from '../../src/testing/reads.ts';
import { fixtureActionAccess, fixtureReadAccess } from '../support/access-declaration-fixtures.ts';
import { makeTestOperationOwner } from '../support/action-runtime-options.ts';

const moduleKey = 'test.linked-media';
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:linked-media',
  authMethod: 'session',
  principalId: '40000000-0000-4000-8000-000000000002',
  tenantId: '40000000-0000-4000-8000-000000000003',
});
const target = {
  linkKind: 'image',
  moduleKey,
  resourceId: '40000000-0000-4000-8000-000000000005',
  resourceType: `${moduleKey}.record`,
  tenantOnly: true,
} as const;
const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
const contentSha256 = Hex.encode(sha256(bytes));
const contentBase64 = Base64.encode(bytes);
const providerId = 'r2-image:0123456789abcdef';
const transport = { correlationId: 'linked-image', idempotencyKey: 'one-image' };
const mediaAssetId = '40000000-0000-4000-8000-000000000004';
const key = deriveMediaStorageKey({ mediaAssetId, tenantId: principal.tenantId });
const RecordedKeys = Context.Reference<string[]>('test.linked-media/RecordedKeys', { defaultValue: () => [] });
const operationTime = DateTime.toDateUtc(DateTime.makeUnsafe(0));

const imageUrl = (input: Request | URL | string) => {
  if (Predicate.isString(input)) {
    return input;
  }
  return Schema.is(Schema.instanceOf(Request))(input) ? input.url : input.href;
};

// Real S3 adapter, replaced Fetch only. A second conditional PUT must verify rather than overwrite.
const provider = Effect.fn('LinkedMediaTest.provider')(function* provider(fault?: 'first-read') {
  const storage = yield* makeS3ObjectStorage({
    accessKeyId: Redacted.make('fixture'),
    addressingStyle: 'path',
    bucket: 'unit-bucket',
    conditionalCreate: 'supported',
    endpoint: new URL('https://storage.example.test'),
    fingerprint: '0123456789abcdef',
    partSizeBytes: Option.none(),
    providerId,
    region: 'auto',
    requestTimeoutMillis: Option.none(),
    secretAccessKey: Redacted.make('fixture'),
  });
  const calls: string[] = [];
  const writes: string[] = [];
  const reservations: string[] = [];
  let rejectRead = fault === 'first-read';
  const fetch: typeof globalThis.fetch = (input, init) => {
    const method = init?.method ?? 'GET';
    const url = imageUrl(input);
    calls.push(method);
    if (url.includes('/disposed/')) {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    if (method === 'PUT') {
      expect(reservations.some((reserved) => url.endsWith(reserved))).toBe(true);
      expect(new Headers(init?.headers).get('if-none-match')).toBe('*');
      writes.push(url);
      if (writes.length > 1) {
        return Promise.resolve(new Response(null, { status: 412 }));
      }
    }
    if (method === 'GET' && rejectRead) {
      rejectRead = false;
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    return Promise.resolve(
      new Response(method === 'GET' ? bytes : null, { headers: { 'content-length': String(bytes.length) } }),
    );
  };
  return {
    calls,
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(RecordedKeys, reservations),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provideService(ObjectStorage, storage),
        Effect.provideService(MediaRestoreHold, makeMediaRestoreHold()),
      ),
    reservations,
    storage,
    writes,
  };
});

// Keep the real Core reservation and admission transaction. The Action harness rejects owner SQL,
// so only its INSERT driver is scripted. PostgreSQL constraints and the link are integration checks.
const scriptedReservation = (
  image: Parameters<typeof deriveMediaStorageKey>[0],
  reservations: string[],
  fail: boolean,
) => {
  const keyToReserve = deriveMediaStorageKey(image);
  let inserted = false;
  const connection = testSqlConnection((sql, params) =>
    Effect.gen(function* insert() {
      expect(Option.isSome(yield* OpenDatabaseTransaction)).toBe(true);
      expect(sql).toMatch(/^insert into "core"\."media_assets" /u);
      expect(params).toEqual(
        expect.arrayContaining([image.tenantId, image.mediaAssetId, keyToReserve, providerId, contentSha256]),
      );
      expect(params).not.toContain(contentBase64);
      inserted = !fail;
      return inserted ? [{ mediaAssetId: image.mediaAssetId }] : [];
    }),
  );
  const driver = scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer));
  const withDriver =
    (write: MediaStageWrite): MediaStageWrite =>
    ({ scope }, invocationId) =>
      Effect.gen(function* reserve() {
        expect(scope.tenantId).toBe(image.tenantId);
        expect(invocationId).toBe(image.mediaAssetId);
        const db = yield* testCoreDatabase.pipe(Effect.provide(yield* Layer.build(driver)));
        return yield* write({ insert: db.insert.bind(db), scope }, invocationId);
      }).pipe(Effect.scoped);
  const committed = Effect.sync(() => {
    expect(inserted).toBe(true);
    reservations.push(keyToReserve);
  });
  return (admission: typeof MediaStageAdmission.Service): typeof MediaStageAdmission.Service => ({
    allows: admission.allows,
    record: (write) => admission.record(withDriver(write)).pipe(Effect.andThen(committed)),
  });
};

const actionFor = (mode: 'missing' | 'unattested' | 'tenant' | 'record' | 'allowed' | 'reservation-failed') =>
  defineAction(
    {
      accessDeclaration: { ...fixtureActionAccess(moduleKey), selectors: ['all'] },
      accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${moduleKey}.write.evidence` },
      accessTarget: () => ({ moduleKey, recordKey: target.resourceId }),
      actionKey: `${moduleKey}.write`,
      auditProfile: 'standard',
      domainErrorSchema: Schema.Union([MediaStoreUnavailable, MediaUploadRejected]),
      domainEvents: {},
      entrypoint: defineTenantModuleEntrypoint({
        access: 'write',
        authorization: { kind: 'protected' },
        entrypointKey: `${moduleKey}.write`,
        moduleKey,
        role: 'action',
      }),
      idempotency: 'required',
      legalEntityScope: 'forbidden',
      owningModuleKey: moduleKey,
      payloadSchema: MediaImageUploadSchema,
      policies: [],
      resultSchema: Schema.String,
      schemaVersion: '1',
    },
    (_payload, context) =>
      Effect.gen(function* link() {
        expect(Option.isSome(yield* OpenDatabaseTransaction)).toBe(true);
        expect(context.services.prepared).toBeDefined();
        return context.actionInvocationId;
      }),
    (): Effect.Effect<{ readonly prepared: PreparedLinkedMediaImage }> => Effect.die('Missing preflight'),
    {
      prepareServices: Effect.fn('LinkedMediaTest.prepare')(function* prepare(upload, context) {
        if (context.authorizeMediaStage === undefined) {
          return yield* Effect.die('Missing admission');
        }
        if (mode !== 'missing') {
          yield* context.authorizeMediaStage;
        }
        const image = {
          legalEntityId: context.scope.legalEntityId,
          mediaAssetId: context.actionInvocationId,
          target: mode === 'record' ? { ...target, resourceId: mediaAssetId } : target,
          tenantId: mode === 'tenant' ? mediaAssetId : context.scope.tenantId,
          upload,
        };
        const reservations = yield* RecordedKeys;
        const stage = prepareLinkedMediaImage(image).pipe(
          Effect.updateService(
            MediaStageAdmission,
            scriptedReservation(image, reservations, mode === 'reservation-failed'),
          ),
        );
        const prepared = yield* mode === 'unattested' ? withoutModuleOperationExecution(stage) : stage;
        return () => Effect.succeed({ prepared });
      }),
    },
  );
const action = actionFor('allowed');
const request = {
  payload: { filename: 'fixture.jpg', full: { contentBase64 } },
  principal,
  registration: action,
  savedReply: 'answer',
  transport,
} as const;
const unavailable = () => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Image unavailable' });
type Selection = Option.Option<SelectedLinkedMediaRendition>;
const read = defineRead(
  {
    accessDeclaration: fixtureReadAccess(moduleKey),
    accessKind: 'detail',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: `${moduleKey}.read`,
      moduleKey,
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'metadata_only', policyKey: `${moduleKey}.read.evidence` },
    inputSchema: Schema.Struct({}),
    legalEntityScope: 'forbidden',
    owningModuleKey: moduleKey,
    policies: [],
    readKey: `${moduleKey}.read`,
    resultSchema: Schema.Array(Schema.String),
    schemaVersion: '1',
  },
  {
    finish: (_input, context: ReadFinishContext<undefined, Selection>) =>
      finishLinkedMediaRendition(context.loaded).pipe(
        Effect.mapError(unavailable),
        Effect.map((image) => ({
          evidence: { resultCount: Option.isSome(image) ? 1 : 0 },
          result: Option.isSome(image) ? [image.value.contentBase64] : [],
        })),
      ),
    load: (_input, context: ReadLoadContext<{ readonly select: Effect.Effect<Selection, ReadHandlerUnavailable> }>) =>
      context.services.select,
  },
  (transaction) =>
    Effect.succeed({
      select: selectLinkedMediaRendition(transaction, { mediaAssetId, rendition: 'full', target }).pipe(
        Effect.mapError(unavailable),
      ),
    }),
);
const { ownerRegistration } = makeTestOperationOwner({ actions: [action], moduleId: moduleKey, reads: [read] });

it.layer(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer))('guarded linked media', (suite) => {
  suite.effect('refuses the same provider inside the transaction, before Fetch sees a request', () =>
    Effect.gen(function* refused() {
      const remote = yield* provider();
      const exit = yield* remote.storage
        .stat(key)
        .pipe(insideDatabaseTransaction('test.linked-media'), remote.provide, Effect.exit);
      expect(
        Exit.isFailure(exit) ? exit.cause.pipe(Cause.findDefect, Result.getOrUndefined) : undefined,
      ).toBeInstanceOf(IoInsideDatabaseTransaction);
      expect(remote.calls).toEqual([]);
    }),
  );
  suite.effect('requires a live admitted preparation with the same tenant and authorized record before I/O', () =>
    Effect.gen(function* missingAdmission() {
      const remote = yield* provider();
      const outside = yield* prepareLinkedMediaImage({
        legalEntityId: principal.legalEntityId,
        mediaAssetId,
        target,
        tenantId: principal.tenantId,
        upload: request.payload,
      }).pipe(remote.provide, Effect.flip);
      expect(Schema.is(MediaStoreUnavailable)(outside)).toBe(true);
      for (const mode of ['missing', 'unattested', 'record', 'tenant', 'reservation-failed'] as const) {
        const registration = actionFor(mode);
        const owner = makeTestOperationOwner({ actions: [registration], moduleId: moduleKey });
        const harness = yield* makeActionTestHarness({
          access: 'allowed',
          onOwnerAuthorization: () => 'allowed',
          ownerRegistration: owner.ownerRegistration,
        });
        const failure = yield* harness.runtime
          .runAction({ ...request, registration })
          .pipe(remote.provide, Effect.flip);
        expect(Schema.is(MediaStoreUnavailable)(failure)).toBe(true);
        expect(harness.snapshot().committed).toEqual([]);
      }
      expect(remote.reservations).toEqual([]);
      expect(remote.calls).toEqual([]);
    }),
  );
  suite.effect('rejects gate and owner refusals before any staging or commit', () =>
    Effect.gen(function* denied() {
      const remote = yield* provider();
      for (const access of ['denied', 'allowed'] as const) {
        const harness = yield* makeActionTestHarness({
          access,
          onOwnerAuthorization: () => 'denied',
          ownerRegistration,
        });
        const failure = yield* harness.runtime.runAction(request).pipe(remote.provide, Effect.flip);
        expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
        expect(harness.snapshot().permissionDenials).toHaveLength(1);
        expect(harness.snapshot().committed).toEqual([]);
      }
      expect(remote.reservations).toEqual([]);
      expect(remote.calls).toEqual([]);
    }),
  );
  suite.effect('does not reserve or contact the provider if authority changes before intent commit', () =>
    Effect.gen(function* revokedBeforeIntent() {
      const remote = yield* provider();
      let checks = 0;
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        onOwnerAuthorization: () => {
          checks += 1;
          return checks === 1 ? 'allowed' : 'denied';
        },
        ownerRegistration,
      });
      const failure = yield* harness.runtime.runAction(request).pipe(remote.provide, Effect.flip);
      expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
      expect(harness.snapshot().committed).toEqual([]);
      expect(remote.reservations).toEqual([]);
      expect(remote.calls).toEqual([]);
    }),
  );
  suite.effect('rechecks authority after staging and never deletes an object a concurrent link could own', () =>
    Effect.gen(function* revoked() {
      const remote = yield* provider();
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        onOwnerAuthorization: () => (remote.writes.length === 0 ? 'allowed' : 'denied'),
        ownerRegistration,
      });
      const failure = yield* harness.runtime.runAction(request).pipe(remote.provide, Effect.flip);
      expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
      expect(harness.snapshot().committed).toEqual([]);
      expect(remote.writes).toHaveLength(1);
      expect(remote.reservations).toHaveLength(1);
      expect(remote.writes[0]?.endsWith(remote.reservations[0] ?? 'missing')).toBe(true);
      expect(remote.calls).not.toContain('DELETE');
    }),
  );
  suite.effect(
    'keeps failed verification uncommitted, retries the same immutable object and skips I/O on saved replay',
    () =>
      Effect.gen(function* retry() {
        const remote = yield* provider('first-read');
        const harness = yield* makeActionTestHarness({
          access: 'allowed',
          onOwnerAuthorization: () => 'allowed',
          ownerRegistration,
        });
        const run = harness.runtime.runAction(request).pipe(remote.provide);
        expect(Schema.is(MediaStoreUnavailable)(yield* Effect.flip(run))).toBe(true);
        expect(harness.snapshot().committed).toEqual([]);
        const answer = yield* run;
        expect(remote.writes).toHaveLength(2);
        expect(remote.writes[0]).toBe(remote.writes[1]);
        // Two reservation attempts, then one authorized completion check for the reused key.
        expect(remote.reservations).toHaveLength(3);
        expect(new Set(remote.reservations).size).toBe(1);
        expect(remote.calls.filter((call) => call === 'GET')).toHaveLength(2);
        const before = [...remote.calls];
        expect(yield* run).toEqual(answer);
        expect(remote.reservations).toHaveLength(3);
        expect(remote.calls).toEqual(before);
        expect(harness.snapshot().committed).toHaveLength(1);
      }),
  );
  suite.effect('rechecks the requester after a retry reuses an existing image and before issuing a receipt', () =>
    Effect.gen(function* revokedRetry() {
      const remote = yield* provider('first-read');
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        onOwnerAuthorization: () => (remote.writes.length === 2 ? 'denied' : 'allowed'),
        ownerRegistration,
      });
      const run = harness.runtime.runAction(request).pipe(remote.provide);
      expect(Schema.is(MediaStoreUnavailable)(yield* Effect.flip(run))).toBe(true);
      expect(Predicate.isTagged(yield* Effect.flip(run), 'ActionPermissionDenied')).toBe(true);
      expect(remote.reservations).toHaveLength(2);
      expect(remote.calls.filter((call) => call === 'GET')).toHaveLength(2);
      expect(harness.snapshot().committed).toEqual([]);
      expect(remote.calls).not.toContain('DELETE');
    }),
  );
  suite.effect('does not erase or restage after a lost commit acknowledgement', () =>
    Effect.gen(function* indeterminate() {
      const remote = yield* provider();
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        commitAcknowledgement: 'indeterminate-once',
        onOwnerAuthorization: () => 'allowed',
        ownerRegistration,
      });
      const run = harness.runtime.runAction(request).pipe(remote.provide);
      expect(Predicate.isTagged(yield* Effect.flip(run), 'ActionCommitIndeterminate')).toBe(true);
      const before = [...remote.calls];
      yield* run;
      expect(remote.calls).toEqual(before);
      expect(remote.calls).not.toContain('DELETE');
      expect(remote.writes).toHaveLength(1);
      expect(harness.snapshot().committed).toHaveLength(1);
    }),
  );
  suite.effect(
    'does not fetch an absent or refused link, and verifies a selected image after transaction release',
    () =>
      Effect.gen(function* delivery() {
        const remote = yield* provider();
        for (const scenario of ['denied', 'missing', 'linked']) {
          const harness = yield* makeReadTestHarness({
            access: 'allowed',
            executeOwnerQuery: () =>
              Effect.gen(function* select() {
                expect(Option.isSome(yield* OpenDatabaseTransaction)).toBe(true);
                expect(remote.calls).toEqual([]);
                return scenario === 'linked'
                  ? [
                      {
                        assetDigest: contentSha256,
                        assetKey: key,
                        assetProvider: providerId,
                        assetSize: BigInt(bytes.length),
                        byteSize: bytes.length,
                        contentBase64: null,
                        contentSha256,
                        mimeType: 'image/jpeg',
                        rendition: 'full',
                        sealedAt: operationTime,
                        storageKey: key,
                        storageProvider: providerId,
                      },
                    ]
                  : [];
              }),
            operationTime,
            ownerAuthorizationDecision: scenario === 'denied' ? 'denied' : 'allowed',
            ownerRegistration,
            scope: { ...principal, correlationId: transport.correlationId },
          });
          const run = harness.runtime
            .runRead({
              input: {},
              principal,
              registration: read,
              transport: { correlationId: transport.correlationId },
            })
            .pipe(remote.provide);
          if (scenario === 'denied') {
            expect(Predicate.isTagged(yield* Effect.flip(run), 'ReadPermissionDenied')).toBe(true);
          } else {
            expect(yield* run).toEqual(scenario === 'linked' ? [contentBase64] : []);
          }
          if (scenario !== 'linked') {
            expect(remote.calls).toEqual([]);
          }
        }
        expect(remote.calls.filter((call) => call === 'GET')).toHaveLength(1);
        expect(remote.writes).toEqual([]);
      }),
  );
});
