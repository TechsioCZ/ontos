import {
  AssignCatalogMediaActionConflictProblemSchema,
  AssignCatalogMediaActionForbiddenProblemSchema,
} from '@app/catalog/api/assign-catalog-media-action';
import { CatalogMediaCurrentResponseSchema } from '@app/catalog/api/catalog-media-current';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import {
  GatewayContextResponseSchema,
  GatewayDelegatedContextRequestSchema,
  shellGatewayContextContract,
} from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { Context, Layer, ConfigProvider, Deferred, Effect, Fiber, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { SymmyOwnerReceiptSchema, SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyExecutionJob, SymmyPinnedEffect } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyProductMediaIntentSchema } from '../../shared/domain/symmy-product-media.ts';
import { assignCatalogMediaOperation } from '../../src/persistence/symmy-product-media-plan.ts';
import { createProductOperation } from '../../src/persistence/symmy-product-plan.ts';
import { SymmyMediaAdapters } from '../../src/services/symmy-media-adapters.registry.ts';
import type { SymmyEffectAdapterInput } from '../../src/services/symmy-effect-adapters.service.ts';
import { SymmyImageFetch } from '../../src/services/symmy-image-fetch.service.ts';
import { SymmyImageRefused } from '../../src/services/symmy-image-refused.ts';
import { SymmyImageUnavailable } from '../../src/services/symmy-image-unavailable.ts';
import { nextSymmyGalleryCommand, SymmyMediaAdaptersLive } from '../../src/services/symmy-media-adapters.ts';
import { SymmyMediaUploads } from '../../src/services/symmy-media-upload.service.ts';
import type { SymmyMediaUpload } from '../../src/services/symmy-media-upload.service.ts';
import { galleryCompositionRevision, withGalleryWorkerClaim } from '../support/symmy-gallery-claim.fixture.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const effectId = '10000000-0000-4000-8000-000000000002';
const routeId = '10000000-0000-4000-8000-000000000003';
const productId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '10000000-0000-4000-8000-000000000009';
const source = 'https://www.akros.cz/data/';
const urls = ['a', 'b', 'c'].map((name) => `${source}${name}.jpg`);
const [urlA = '', urlB = '', urlC = ''] = urls;
const assetIds = ['a', 'b', 'c', 'd'].map((_, index) => `30000000-0000-4000-8000-00000000000${String(index + 1)}`);
const [assetA = '', assetB = '', assetC = '', assetD = ''] = assetIds;
const assetOfUrl = new Map([
  [urlA, assetA],
  [urlB, assetB],
  [urlC, assetC],
]);

const context = attestOutboxWorkerHandlerContext({
  actorPrincipalId: '10000000-0000-4000-8000-000000000006',
  attemptNumber: 1,
  claimId: 'claim:media',
  compositionRevision: galleryCompositionRevision,
  consumerModuleKey: 'integration.symmy',
  deliveryId: '10000000-0000-4000-8000-000000000010',
  domainEventId: '10000000-0000-4000-8000-000000000011',
  legalEntityScope: 'forbidden',
  messageId: '10000000-0000-4000-8000-000000000012',
  originatorInvocationId: '10000000-0000-4000-8000-000000000013',
  producerModuleKey: 'integration.symmy',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'integration.symmy.job-admitted.v1',
  workerKey: 'integration.symmy.execute-symmy-job',
});

const parent = { effectKey: 'product-create', itemKey: 'product-0' };
const effectOf = (
  operation: SymmyPinnedEffect['ref']['operation'],
  effectKey: string,
  id: string,
  intent?: typeof SymmyProductMediaIntentSchema.Encoded,
) => {
  const fields = {
    effectKey,
    itemId: '10000000-0000-4000-8000-000000000005',
    ref: {
      effectId: id,
      mappingVersion: 'mapping-1',
      occurrence: {
        occurrenceId: 'occurrence-1',
        record: {
          entityKind: 'PRODUCT',
          issuerId: 'erp',
          route: { integrationRouteId: routeId, tenantId },
          sourceNamespace: 'erp',
          sourceRecordId: 'product:sku',
        },
      },
      operation,
      routeRevision: 'route-1',
    },
  };
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)(intent === undefined ? fields : { ...fields, intent });
};
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const parentDependency: SymmyExecutionJob['effects'][number] & { readonly itemKey: string } = {
  effect: effectOf(createProductOperation, parent.effectKey, '10000000-0000-4000-8000-000000000007'),
  itemKey: parent.itemKey,
  outcome: Option.none(),
  ownerReceipt: Option.some(
    Schema.decodeUnknownSync(SymmyOwnerReceiptSchema)({
      _tag: 'ProductCreated',
      actionInvocationId: '10000000-0000-4000-8000-000000000004',
      initialVariantRef: {
        moduleId: 'commerce.catalog',
        resourceId: '20000000-0000-4000-8000-000000000002',
        resourceType: 'commerce.catalog.variant',
        tenantId,
      },
      productRef,
    }),
  ),
  state: 'settled',
  version: 1,
};

interface Assignment {
  readonly assetId: string;
  readonly assignmentId: string;
  readonly purpose: string;
}
/** The product's media assignments in their Catalog order, changed as Catalog changes them. */
interface Catalog {
  readonly commands: string[];
  forbidden: boolean;
  /** What somebody else does to the gallery right after the first command of a delivery. */
  meanwhile?: () => void;
  /** How often the gallery was read. */
  reads: number;
  revision: number;
  rows: Assignment[];
}
const catalogOf = (rows: readonly (readonly [assetId: string, purpose?: string])[] = []): Catalog => ({
  commands: [],
  forbidden: false,
  reads: 0,
  revision: rows.length,
  rows: rows.map(([assetId, purpose = 'GALLERY'], index) => ({
    assetId,
    assignmentId: `40000000-0000-4000-8000-00000000000${String(index + 1)}`,
    purpose,
  })),
});

const resourceRef = (assetId: string) => ({
  moduleId: 'core.media',
  resourceId: assetId,
  resourceType: 'core.media.asset',
  tenantId,
});
const currentOf = (catalog: Catalog) => {
  const ordered = catalog.rows.map((row, index) => ({
    assignment: {
      assignmentId: row.assignmentId,
      assignmentRevision: 1,
      order: index + 1,
      purpose: row.purpose,
      resourceRef: resourceRef(row.assetId),
      target: productRef,
    },
    ownerAvailability: 'UNVERIFIED' as const,
  }));
  return Schema.decodeUnknownSync(Schema.toType(CatalogMediaCurrentResponseSchema))({
    illustrativeFallback: false,
    main: Option.fromUndefinedOr(ordered[0]),
    ordered,
    setRevision: catalog.revision,
    source: 'PRODUCT',
    target: productRef,
  });
};

const commandBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      assignmentId: Schema.optionalKey(Schema.String.pipe(Schema.brand('CatalogMediaAssignmentId'))),
      expectedSetRevision: Schema.optionalKey(Schema.Int),
      order: Schema.optionalKey(Schema.Int),
      resourceRef: Schema.optionalKey(Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('MediaAssetId')) })),
    }),
  ),
);
const applyCommand = (catalog: Catalog, path: string, text: string): Response => {
  const { assignmentId = '', expectedSetRevision, order = 0, resourceRef: asset } = commandBody(text);
  if (expectedSetRevision !== catalog.revision) {
    const problem = AssignCatalogMediaActionConflictProblemSchema.make({
      code: 'catalog_media_conflict',
      detail: 'The gallery changed',
      status: 409,
      title: 'Conflict',
      type: 'https://ontos.dev/problems/action-conflict',
    });
    return Response.json(Schema.encodeSync(AssignCatalogMediaActionConflictProblemSchema)(problem), {
      headers: { 'content-type': 'application/problem+json' },
      status: 409,
    });
  }
  if (path.endsWith('/assign-catalog-media')) {
    catalog.commands.push(`assign ${asset?.resourceId ?? ''} at ${String(order)}`);
    catalog.rows.splice(order - 1, 0, { assetId: asset?.resourceId ?? '', assignmentId, purpose: 'GALLERY' });
  } else {
    const index = catalog.rows.findIndex((row) => row.assignmentId === assignmentId);
    const [row] = catalog.rows.splice(index, 1);
    if (path.endsWith('/remove-catalog-media')) {
      catalog.commands.push(`remove ${row?.assetId ?? ''}`);
    } else if (row !== undefined) {
      catalog.commands.push(`move ${row.assetId} to ${String(order)}`);
      catalog.rows.splice(order - 1, 0, row);
    }
  }
  catalog.revision += 1;
  const { revision: setRevision } = catalog;
  catalog.meanwhile?.();
  return Response.json({ assignmentId, setRevision });
};

const gatewayRequest = Schema.decodeUnknownSync(Schema.fromJsonString(GatewayDelegatedContextRequestSchema));
const answer = (catalog: Catalog, path: string, text: string): Response => {
  if (path === shellGatewayContextContract.issueDelegatedGatewayContextPath) {
    const request = gatewayRequest(text);
    return Response.json(
      Schema.encodeUnknownSync(GatewayContextResponseSchema)({
        apiBaseUrl: `/${request.audience}-api`,
        compositionRevision: request.compositionRevision,
        expiresAt: 1_700_000_300,
        machineContext: {
          authContextRef: 'job:integration.symmy.execute-symmy-job:run:10000000-0000-4000-8000-000000000010',
          bindingIncarnation: '10000000-0000-4000-8000-000000000008',
          principalId: '10000000-0000-4000-8000-000000000014',
        },
        token: 'media-attempt',
      }),
    );
  }
  if (path.endsWith('/catalog-media-current')) {
    catalog.reads += 1;
    return Response.json(Schema.encodeSync(CatalogMediaCurrentResponseSchema)(currentOf(catalog)));
  }
  if (catalog.forbidden) {
    const problem = AssignCatalogMediaActionForbiddenProblemSchema.make({
      code: 'action_permission_denied',
      detail: 'Not permitted',
      status: 403,
      title: 'Forbidden',
      type: 'https://ontos.dev/problems/action-permission-denied',
    });
    return Response.json(Schema.encodeSync(AssignCatalogMediaActionForbiddenProblemSchema)(problem), {
      headers: { 'content-type': 'application/problem+json' },
      status: 403,
    });
  }
  return applyCommand(catalog, path, text);
};

const configuration = ConfigProvider.fromEnvRecord({
  ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
});

interface Images {
  /** The URLs asked for, in order. */
  readonly fetched: string[];
  /** The assets Core Media can no longer serve, and those published again. */
  readonly gone: Set<string>;
  readonly mapping: Map<string, string>;
  readonly published: string[];
  readonly refused: Set<string>;
  /** The URLs whose fetch never answers, and the signal that one of them is being fetched. */
  readonly stalled: Set<string>;
  readonly stalling: Deferred.Deferred<boolean>;
  readonly unavailable: Set<string>;
  readonly uploads: SymmyMediaUpload[];
}
const imagesOf = (): Images => ({
  fetched: [],
  gone: new Set(),
  mapping: new Map(),
  published: [],
  refused: new Set(),
  stalled: new Set(),
  stalling: Deferred.makeUnsafe(),
  unavailable: new Set(),
  uploads: [],
});

const urlNamed = (name: string) => urls.find((url) => url.endsWith(`/${name}`)) ?? '';

const harness = (
  images: readonly string[],
  catalog: Catalog = catalogOf(),
  world: Images = imagesOf(),
  changes: Partial<Pick<SymmyEffectAdapterInput, 'startWorkBeforeMs'>> = {},
) => {
  const effect = effectOf(assignCatalogMediaOperation, 'product-gallery', effectId, {
    _tag: 'CatalogProductGallery',
    images,
    parent,
    sources: [source],
  });
  const input: SymmyEffectAdapterInput = {
    ...changes,
    canExecuteNewEffects: true,
    context,
    dependencies: [parentDependency],
    effect,
    legalEntityId,
    mediaAssets: {
      lookup: ({ urlDigest }) => Effect.sync(() => Option.fromUndefinedOr(world.mapping.get(urlDigest))),
      record: ({ assetId, replacedAssetId, urlDigest }) =>
        Effect.sync(() => {
          const recorded = world.mapping.get(urlDigest);
          const written = recorded === undefined || recorded === replacedAssetId ? assetId : recorded;
          world.mapping.set(urlDigest, written);
          return written;
        }),
    },
    readOriginalActionInvocation: () => Effect.succeed(Option.none()),
    recordInvocationId: () => Effect.void,
    recordOwnerReceipt: () => Effect.void,
    recordOwnerRequest: () => Effect.void,
    recordResolvedEffect: () => Effect.void,
  };
  const fetchPeer: typeof globalThis.fetch = (url, init) => {
    const request = new Request(url, init);
    return request.text().then((text) => answer(catalog, new URL(request.url).pathname, text));
  };
  const run = Effect.gen(function* executeGallery() {
    yield* holdTestModuleCredentials({ 'symmy-integration': 'internal-module-key' });
    const { adapters } = Context.get(
      yield* Layer.build(SymmyMediaAdaptersLive.pipe(Layer.provide(NodeCrypto.layer))),
      SymmyMediaAdapters,
    );
    return yield* Option.getOrThrow(Option.fromUndefinedOr(adapters[0])).execute(input);
  }).pipe(
    withGalleryWorkerClaim(context),
    Effect.provideService(SymmyImageFetch, {
      fetch: (url) => {
        world.fetched.push(url);
        if (world.stalled.has(url)) {
          return Deferred.succeed(world.stalling, true).pipe(Effect.andThen(Effect.never));
        }
        if (world.refused.has(url)) {
          return Effect.fail(new SymmyImageRefused({ reason: 'not_an_image' }));
        }
        return world.unavailable.has(url)
          ? Effect.fail(new SymmyImageUnavailable({ status: 503 }))
          : Effect.succeed({ bytes: Uint8Array.of(1), mimeType: 'image/jpeg', sha256: 'a'.repeat(64) });
      },
    }),
    Effect.provideService(SymmyMediaUploads, {
      publish: ({ assetId }) =>
        Effect.sync(() => {
          world.published.push(assetId);
          return !world.gone.has(assetId);
        }),
      store: (upload) =>
        Effect.sync(() => {
          world.uploads.push(upload);
          const known = assetOfUrl.get(urlNamed(upload.fileName)) ?? '';
          return world.gone.has(known) ? assetD : known;
        }),
    }),
    Effect.provideService(ConfigProvider.ConfigProvider, configuration),
    Effect.provideService(FetchHttpClient.Fetch, fetchPeer),
  );
  return { catalog, run, world };
};

const outcome = (status: string) => ({ effectId, owner: 'commerce.catalog', status });
const galleryOf = (catalog: Catalog) =>
  catalog.rows.filter(({ purpose }) => purpose === 'GALLERY').map(({ assetId }) => assetId);

describe('Symmy gallery commands', () => {
  it('answers none when the gallery already is the wanted one, whatever other purposes hold', () => {
    const { ordered } = currentOf(catalogOf([[assetD, 'DETAIL'], [assetA], [assetB]]));
    expect(Option.isNone(nextSymmyGalleryCommand(ordered, [assetA, assetB]))).toBe(true);
  });

  it('removes a second assignment of one image', () => {
    const { ordered } = currentOf(catalogOf([[assetA], [assetA]]));
    expect(nextSymmyGalleryCommand(ordered, [assetA])).toEqual(
      Option.some({ _tag: 'Remove', assignmentId: '40000000-0000-4000-8000-000000000002' }),
    );
  });
});

describe('Symmy gallery adapter', () => {
  it.effect('fetches, stores and assigns the images of a new product in order', () =>
    Effect.gen(function* assignsAll() {
      const h = harness(urls);
      expect(yield* h.run).toEqual(outcome('accepted_change'));
      expect(galleryOf(h.catalog)).toEqual([assetA, assetB, assetC]);
      expect(h.world.fetched).toEqual(urls);
      expect(h.world.uploads.map(({ fileName, tenantId: tenant }) => [fileName, tenant])).toEqual([
        ['a.jpg', tenantId],
        ['b.jpg', tenantId],
        ['c.jpg', tenantId],
      ]);
      expect(h.catalog.commands).toEqual([`assign ${assetA} at 1`, `assign ${assetB} at 2`, `assign ${assetC} at 3`]);
      // 4 reads before: the gallery was read again before every command and once more after the last one.
      expect(h.catalog.reads).toBe(1);
    }),
  );

  it.effect('writes nothing and fetches nothing when the same images are sent again', () =>
    Effect.gen(function* isIdempotent() {
      const world = imagesOf();
      const catalog = catalogOf();
      yield* harness(urls, catalog, world).run;
      catalog.commands.length = 0;
      world.fetched.length = 0;
      expect(yield* harness(urls, catalog, world).run).toEqual(outcome('accepted_no_change'));
      expect(catalog.commands).toEqual([]);
      expect(world.fetched).toEqual([]);
    }),
  );

  it.effect('publishes every image it already holds again, so a revoked grant is restored', () =>
    Effect.gen(function* republishes() {
      const world = imagesOf();
      const catalog = catalogOf();
      yield* harness([urlA, urlB], catalog, world).run;
      expect(world.published).toEqual([]);
      yield* harness([urlA, urlB], catalog, world).run;
      expect(world.published.toSorted()).toEqual([assetA, assetB]);
      expect(world.uploads).toHaveLength(2);
    }),
  );

  it.effect('stores an image again when its recorded asset can no longer be served', () =>
    Effect.gen(function* replaces() {
      const world = imagesOf();
      const catalog = catalogOf();
      yield* harness([urlA], catalog, world).run;
      world.gone.add(assetA);
      world.fetched.length = 0;
      expect(yield* harness([urlA], catalog, world).run).toEqual(outcome('accepted_change'));
      expect(world.fetched).toEqual([urlA]);
      expect([...world.mapping.values()]).toEqual([assetD]);
      expect(galleryOf(catalog)).toEqual([assetD]);
      // Its own attempt: under the first key Core Media would answer the asset being replaced.
      const [first, second] = world.uploads;
      expect(second?.idempotencyKey).not.toBe(first?.idempotencyKey);
    }),
  );

  it.effect('cuts a fetch off when the delivery ends, before its claim lease can lapse', () =>
    Effect.gen(function* boundsFetch() {
      const world = imagesOf();
      world.stalled.add(urlA);
      // The delivery ends ten seconds after it stops starting work.
      const h = harness([urlA], catalogOf(), world, { startWorkBeforeMs: 2000 });
      const fiber = yield* h.run.pipe(Effect.flip, Effect.forkChild);
      // The clock may move only once the fetch is under way.
      yield* Deferred.await(world.stalling);
      yield* TestClock.adjust('11999 millis');
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust('1 millis');
      expect(yield* Fiber.join(fiber)).toMatchObject({ code: 'symmy_job_worker_unavailable' });
      expect(h.catalog.commands).toEqual([]);
    }),
  );

  it.effect('spends no retry on a fetch cut off because the delivery started it late', () =>
    Effect.gen(function* continuesLate() {
      const world = imagesOf();
      world.stalled.add(urlA);
      yield* TestClock.adjust('5 seconds');
      const h = harness([urlA], catalogOf(), world, { startWorkBeforeMs: 0 });
      const fiber = yield* h.run.pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(world.stalling);
      yield* TestClock.adjust('5 seconds');
      expect(yield* Fiber.join(fiber)).toMatchObject({ code: 'symmy_job_worker_continued' });
      // Past the end of the delivery nothing is started at all.
      world.fetched.length = 0;
      expect(yield* h.run.pipe(Effect.flip)).toMatchObject({ code: 'symmy_job_worker_continued' });
      expect(world.fetched).toEqual([]);
    }),
  );

  it.effect('sends one gallery command after the delivery is over, then continues', () =>
    Effect.gen(function* boundsWrites() {
      const world = imagesOf();
      yield* harness([urlA], catalogOf(), world).run;
      yield* TestClock.adjust('11 seconds');
      const h = harness([urlA], catalogOf([[assetB], [assetC]]), world, { startWorkBeforeMs: 0 });
      expect(yield* h.run.pipe(Effect.flip)).toMatchObject({ code: 'symmy_job_worker_continued' });
      expect(h.catalog.commands).toEqual([`remove ${assetB}`]);
    }),
  );

  it.effect('removes, adds and reorders gallery images only', () =>
    Effect.gen(function* converges() {
      const h = harness([urlC, urlA, urlB], catalogOf([[assetA], [assetD], [assetD, 'DETAIL'], [assetB]]));
      expect(yield* h.run).toEqual(outcome('accepted_change'));
      expect(galleryOf(h.catalog)).toEqual([assetC, assetA, assetB]);
      expect(h.catalog.rows.filter(({ purpose }) => purpose === 'DETAIL').map(({ assetId }) => assetId)).toEqual([
        assetD,
      ]);
      expect(h.catalog.commands).toEqual([`remove ${assetD}`, `assign ${assetC} at 4`, `move ${assetC} to 1`]);
      expect(h.catalog.reads).toBe(1);
    }),
  );

  it.effect('stops at a gallery somebody else changed in between, and reads it again on the retry', () =>
    Effect.gen(function* meetsStaffChange() {
      const catalog = catalogOf([[assetD]]);
      catalog.meanwhile = () => {
        delete catalog.meanwhile;
        catalog.rows.unshift({
          assetId: assetB,
          assignmentId: '40000000-0000-4000-8000-000000000009',
          purpose: 'DETAIL',
        });
        catalog.revision += 1;
      };
      const h = harness([urlA, urlC], catalog);
      expect(yield* h.run.pipe(Effect.flip)).toMatchObject({ code: 'symmy_job_worker_unavailable' });
      expect(catalog.commands).toEqual([`remove ${assetD}`]);
      expect(yield* harness([urlA, urlC], catalog, h.world).run).toEqual(outcome('accepted_change'));
      expect(catalog.reads).toBe(2);
      expect(catalog.rows.map(({ assetId }) => assetId).toSorted()).toEqual([assetA, assetB, assetC]);
      expect(galleryOf(catalog)).toEqual([assetA, assetC]);
    }),
  );

  it.effect('empties the gallery for an empty list', () =>
    Effect.gen(function* empties() {
      const h = harness([], catalogOf([[assetA], [assetD, 'DETAIL']]));
      expect(yield* h.run).toEqual(outcome('accepted_change'));
      expect(h.catalog.commands).toEqual([`remove ${assetA}`]);
    }),
  );

  it.effect('leaves out an image that may never be stored and answers invalid', () =>
    Effect.gen(function* leavesOut() {
      const h = harness(urls, catalogOf());
      h.world.refused.add(urlB);
      expect(yield* h.run).toEqual(outcome('invalid'));
      expect(galleryOf(h.catalog)).toEqual([assetA, assetC]);
    }),
  );

  it.effect('leaves the gallery alone when none of the named images may be stored', () =>
    Effect.gen(function* keepsGallery() {
      const h = harness([urlB], catalogOf([[assetD]]));
      h.world.refused.add(urlB);
      expect(yield* h.run).toEqual(outcome('invalid'));
      expect(h.catalog.commands).toEqual([]);
    }),
  );

  it.effect('writes no gallery while an image cannot be fetched, and keeps what it stored for the retry', () =>
    Effect.gen(function* retries() {
      const h = harness(urls, catalogOf([[assetD]]));
      h.world.unavailable.add(urlB);
      expect(yield* h.run.pipe(Effect.flip)).toMatchObject({ code: 'symmy_job_worker_unavailable' });
      expect(h.catalog.commands).toEqual([]);
      h.world.unavailable.clear();
      h.world.fetched.length = 0;
      expect(yield* harness(urls, h.catalog, h.world).run).toEqual(outcome('accepted_change'));
      expect(h.world.fetched).toEqual([urlB, urlC]);
    }),
  );

  it.effect('continues in another delivery once the time to start more work is over', () =>
    Effect.gen(function* continues() {
      const h = harness(urls, catalogOf(), imagesOf(), { startWorkBeforeMs: 0 });
      expect(yield* h.run.pipe(Effect.flip)).toMatchObject({ code: 'symmy_job_worker_continued' });
      expect(h.world.fetched).toEqual([urlA]);
      expect(h.catalog.commands).toEqual([]);
    }),
  );

  it.effect('answers a command the owner refuses as denied', () =>
    Effect.gen(function* answersRefusal() {
      const catalog = catalogOf();
      catalog.forbidden = true;
      expect(yield* harness([urlA], catalog).run).toEqual(outcome('denied'));
    }),
  );
});
