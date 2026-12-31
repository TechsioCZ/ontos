import { loadModule, parseSync } from 'libpg-query';
import type { Node } from 'libpg-query';
import { createHash, randomUUID } from 'node:crypto';
import {
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  prepareLinkedMediaImage,
} from '@app/core-runtime';
import type { ActionServicePreparationContext, OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Exit, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { PRODUCT_IMAGE_LINK } from '@app/merchandise-storefront-contracts/product-images';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { decodeActionCommandV2 } from '../../../../packages/core-runtime/src/access/approvals/action-command-v2.ts';
import {
  readProposalImageReference,
  rebindFrozenAction,
} from '../../../../packages/core-runtime/src/actions/proposal-image-reference.ts';
import { getRegisteredActionCommandReader } from '../../../../packages/core-runtime/src/actions/definition.ts';
import { ObjectStorage } from '../../../../packages/core-runtime/src/media/object-storage.ts';
import { imageStageOwner } from '../../../../packages/core-runtime/src/media/image-stage.ts';
import { MediaStageAdmission } from '../../../../packages/core-runtime/src/media/stage-admission.ts';
import { makeInMemoryObjectStorage } from '../../../../packages/core-runtime/src/testing/media-object-storage.ts';
import { MediaRestoreHold } from '../../../../packages/core-runtime/src/media/restore-hold.ts';
import { releasedMediaRestoreHold } from '../../../../packages/core-runtime/src/testing/media-restore-hold.ts';
import { changeProductImagesAction } from '../../src/actions/change-product-images.action.ts';
import { importSourceCatalogAction } from '../../src/actions/import-source-catalog.action.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import { MerchandiseNotFound } from '../../shared/errors/merchandise-not-found.ts';
import { MerchandiseRevisionConflict } from '../../shared/errors/merchandise-revision-conflict.ts';
import { PLAYGROUND_COMPANY, PLAYGROUND_TENANT } from '../../shared/domain/playground-catalog-bootstrap.ts';
import { merchandiseRelations } from '../../src/database/schema.ts';
import { assertMerchandiseSearchPublished } from '../../src/services/catalog-publication.ts';
import { storefrontProducts } from '../../src/services/merchandise-queries.ts';
import { EMPTY_CATALOG_HEAD, lockHeadForWrite, loadProducts } from '../../src/services/merchandise-store.ts';
import { galleryAfterChange, prepareProductImage } from '../../src/services/product-media.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { TEST_FETCHED_TAX } from '../support/tax-fixtures.ts';

/*
 * A company whose catalog head row was never written. Real Drizzle SQL runs against a scripted connection holding
 * the company's head in memory, so each case shows exactly which head statements a read and a first write issue.
 */

const installsScope = (targets: readonly Node[]) =>
  targets.filter((target) => {
    const value = 'ResTarget' in target ? target.ResTarget.val : undefined;
    const name = value && 'FuncCall' in value ? value.FuncCall.funcname?.at(-1) : undefined;
    return name !== undefined && 'String' in name && name.String.sval === 'set_config';
  }).length === 2;

const readsTable = (stmt: Node, table: string) =>
  'SelectStmt' in stmt &&
  (stmt.SelectStmt.fromClause ?? []).some(
    (source) =>
      'RangeVar' in source && source.RangeVar.schemaname === 'demo_merchandise' && source.RangeVar.relname === table,
  );
const probesRole = (targets: readonly Node[]) => {
  const [first] = targets;
  return targets.length === 1 && first !== undefined && 'ResTarget' in first && first.ResTarget.name === 'role';
};

const readsJoinedPage = (statement: Node) =>
  'SelectStmt' in statement && (statement.SelectStmt.fromClause ?? []).some((source) => 'JoinExpr' in source);

/** The one-row probe for prices stored without their gross; this company stores none. */
const probesMissingGross = (statement: Node) =>
  'SelectStmt' in statement &&
  (statement.SelectStmt.fromClause ?? []).some(
    (source) => 'RangeSubselect' in source && source.RangeSubselect.alias?.aliasname === 'missing_gross_probe',
  );

interface StoredHead {
  readonly checkpoint: { readonly status: string } | null;
  readonly revision: number;
}

const galleryRows = (statement: Node, imageProduct = false) => {
  if (!imageProduct || !readsTable(statement, 'products')) {
    return [];
  }
  const at = '2026-10-19T08:00:00.000Z';
  const document = {
    active: true,
    category: 'Hardware',
    createdAt: at,
    currentPriceMinor: 100,
    id: 'product-1',
    lowStockThreshold: 0,
    name: 'Screw',
    priceHistory: [],
    sku: 'P1',
    taxClassificationCode: 'cz.vat.standard',
    unit: 'ks',
    updatedAt: at,
  };
  return [{ document, grossPriceMinor: null, id: document.id, stockOnHand: 0 }];
};

/** `concurrentWinner` is a first write that commits between this transaction's locked read and its insert. */
const harness = (
  options: {
    readonly concurrentWinner?: boolean;
    readonly imageProduct?: boolean;
    readonly initial?: StoredHead;
    readonly media?: Parameters<typeof testSqlConnection>[0];
  } = {},
) =>
  Effect.gen(function* makeHarness() {
    const media = options.media ?? ((sql: string) => Effect.die(`Unexpected SQL: ${sql}`));
    let head = options.initial;
    yield* Effect.promise(() => loadModule());
    const statements: Node[] = [];
    let scope = { legalEntityId: '', tenantId: '' };
    const services = yield* Layer.build(
      scriptedPgClientLayer(
        Effect.succeed(
          testSqlConnection((sql, params) => {
            const statement = parseSync(sql).stmts?.[0]?.stmt;
            if (!statement) {
              return Effect.die('Missing statement');
            }
            statements.push(statement);
            if ('TransactionStmt' in statement) {
              return Effect.succeed([]);
            }
            const targets = 'SelectStmt' in statement ? (statement.SelectStmt.targetList ?? []) : [];
            if (probesRole(targets)) {
              return Effect.succeed([{ role: 'ontos_runtime' }]);
            }
            if (installsScope(targets)) {
              scope = { legalEntityId: String(params[1]), tenantId: String(params[0]) };
              return Effect.succeed([
                { legal_entity_id: scope.legalEntityId, role: 'ontos_runtime', tenant_id: scope.tenantId },
              ]);
            }
            if (
              'InsertStmt' in statement &&
              statement.InsertStmt.relation?.schemaname === 'demo_merchandise' &&
              statement.InsertStmt.relation.relname === 'catalog_heads'
            ) {
              if (options.concurrentWinner === true) {
                head = { checkpoint: null, revision: 1 };
              }
              head ??= { checkpoint: null, revision: 0 };
              return Effect.succeed([]);
            }
            if (readsJoinedPage(statement)) {
              // Empty storefront page with count and head in its own snapshot. The relation arrays of its missing product
              // are empty, not null, as PostgreSQL aggregates them.
              return Effect.succeed([
                {
                  head: { homepageFeaturedProductIds: [], revision: 0 },
                  ...Object.fromEntries(
                    targets
                      .slice(1, -2)
                      .map((target, i) => [
                        `column${i}`,
                        'ResTarget' in target && ['tier_rows', 'variant_rows'].includes(target.ResTarget.name ?? '')
                          ? []
                          : null,
                      ]),
                  ),
                  taxRates: null,
                  total: 0,
                },
              ]);
            }
            if (readsTable(statement, 'catalog_heads')) {
              // Values mode follows SELECT order: aiChanges, bootstrapCheckpoint, homepageFeaturedProductIds, revision,
              // storefrontCatalogSettings, taxRates.
              return Effect.succeed(
                head === undefined
                  ? []
                  : [
                      {
                        aiChanges: null,
                        bootstrapCheckpoint: head.checkpoint,
                        homepageFeaturedProductIds: [],
                        revision: head.revision,
                        storefrontCatalogSettings: {},
                        taxRates: null,
                      },
                    ],
              );
            }
            if (probesMissingGross(statement)) {
              return Effect.succeed([{ tiered: false, untiered: false }]);
            }
            if (['products', 'product_variants', 'price_tiers'].some((table) => readsTable(statement, table))) {
              return Effect.succeed(galleryRows(statement, options.imageProduct));
            }
            return media(sql, params);
          }),
        ),
      ).pipe(Layer.provide(Reactivity.layer)),
    );
    const db = yield* makeWithDefaults({ relations: merchandiseRelations }).pipe(
      Effect.provideService(PgClient.PgClient, Context.get(services, PgClient.PgClient)),
    );
    return { db, head: () => head, statements };
  });

const store = { legalEntityId: randomUUID(), tenantId: randomUUID() };
const headInserts = (statements: readonly Node[]) =>
  statements.flatMap((stmt) =>
    'InsertStmt' in stmt && stmt.InsertStmt.relation?.relname === 'catalog_heads' ? [stmt.InsertStmt] : [],
  );
const lockedReads = (statements: readonly Node[]) =>
  statements.filter(
    (stmt) =>
      readsTable(stmt, 'catalog_heads') &&
      'SelectStmt' in stmt &&
      (stmt.SelectStmt.lockingClause ?? []).some(
        (clause) => 'LockingClause' in clause && clause.LockingClause.strength === 'LCS_FORUPDATE',
      ),
  );

it.effect('a search reads the head, page and its leaf evidence in one nonlocking statement', () =>
  Effect.gen(function* searchSnapshot() {
    for (const q of ['needle', '   ']) {
      const { db, statements } = yield* harness();
      const page = yield* db.transaction((tx) => storefrontProducts(tx, store, { query: { fields: 'card', q } }));
      expect(page.total).toBe(0);
      const reads = statements.filter((stmt) => 'SelectStmt' in stmt);
      expect(reads).toHaveLength(1);
      expect(reads[0]?.SelectStmt.lockingClause).toBeUndefined();
      expect(JSON.stringify(reads[0]).includes('originalPriceMinor')).toBe(q === 'needle');
      expect(headInserts(statements)).toHaveLength(0);
    }
  }),
);

it.effect('creates a missing head at revision 0 inside the write, then holds its lock', () =>
  Effect.gen(function* firstWrite() {
    const { db, head, statements } = yield* harness();
    const locked = yield* db.transaction((tx) => lockHeadForWrite(tx, store));
    expect(locked).toEqual(EMPTY_CATALOG_HEAD);
    expect(head()).toEqual({ checkpoint: null, revision: 0 });
    expect(headInserts(statements)).toHaveLength(1);
    expect(headInserts(statements)[0]?.onConflictClause).toMatchObject({
      action: 'ONCONFLICT_NOTHING',
      infer: { indexElems: [{ IndexElem: { name: 'tenant_id' } }, { IndexElem: { name: 'legal_entity_id' } }] },
    });
    expect(lockedReads(statements)).toHaveLength(2);
  }),
);

it.effect('locks an existing head exactly as before, without an insert', () =>
  Effect.gen(function* existingHead() {
    const { db, statements } = yield* harness({ initial: { checkpoint: null, revision: 7 } });
    const locked = yield* db.transaction((tx) => lockHeadForWrite(tx, store));
    expect(locked.revision).toBe(7);
    expect(headInserts(statements)).toEqual([]);
    expect(lockedReads(statements)).toHaveLength(1);
  }),
);

it.effect('answers the concurrent winner when another first write committed in between', () =>
  Effect.gen(function* lostRace() {
    const { db } = yield* harness({ concurrentWinner: true });
    const locked = yield* db.transaction((tx) => lockHeadForWrite(tx, store));
    expect(locked.revision).toBe(1);
  }),
);

it.effect('never treats an unfinished import as empty and never inserts over it', () =>
  Effect.gen(function* unverified() {
    const { db, statements } = yield* harness({ initial: { checkpoint: { status: 'IMPORTING' }, revision: 0 } });
    const exit = yield* db.transaction((tx) => lockHeadForWrite(tx, store)).pipe(Effect.exit);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(headInserts(statements)).toEqual([]);
  }),
);

it.effect('lets search consult the index for a company without a head, but not for an unfinished import', () =>
  Effect.gen(function* searchPublication() {
    const scope: OperationalScope = {
      ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
        authBindingId: randomUUID(),
        authContextRef: 'session:absent-head-search',
        authMethod: 'session',
        ...store,
        principalId: randomUUID(),
      })),
      correlationId: 'absent-head-search',
    };
    const absent = yield* harness();
    expect(Exit.isSuccess(yield* assertMerchandiseSearchPublished(absent.db, scope).pipe(Effect.exit))).toBe(true);
    const importing = yield* harness({ initial: { checkpoint: { status: 'IMPORTING' }, revision: 0 } });
    expect(Exit.isFailure(yield* assertMerchandiseSearchPublished(importing.db, scope).pipe(Effect.exit))).toBe(true);
    expect(absent.head()).toBeUndefined();
  }),
);

const createCategoryAt = (expectedRevision: number) =>
  Schema.decodeSync(MerchandiseCommandPayloadSchema)({
    command: { _tag: 'CreateCategory', id: 'nova', name: 'Nová kategorie', parentId: null, slug: 'nova' },
    expectedRevision,
  });

/** One owner write transaction in `company`, stopping at the head: the scripted catalog holds nothing else. */
const writeOnHead = (
  db: Effect.Success<ReturnType<typeof harness>>['db'],
  company: { readonly legalEntityId: string; readonly tenantId: string },
  expectedRevision: number,
) =>
  db.transaction((tx) =>
    Effect.gen(function* ownerWrite() {
      const scope: OperationalScope = {
        ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
          authBindingId: randomUUID(),
          authContextRef: 'session:absent-head-write',
          authMethod: 'session',
          ...company,
          principalId: randomUUID(),
        })),
        correlationId: 'absent-head-write',
      };
      const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
      const resourceId = randomUUID();
      const payload = createCategoryAt(expectedRevision);
      const services = yield* persistenceService(scoped, {
        prepared: { actionInvocationId: resourceId, payload, tax: { fetched: TEST_FETCHED_TAX, refused: false } },
        scope,
      });
      return yield* services.apply(payload.command, expectedRevision, resourceId);
    }),
  );

it.effect('refuses the losing first write with the revision conflict problem, not an unavailable error', () =>
  Effect.gen(function* conflictProblem() {
    const { db } = yield* harness({ concurrentWinner: true });
    const failure = yield* writeOnHead(db, store, 0).pipe(Effect.flip);
    expect(Schema.is(MerchandiseRevisionConflict)(failure)).toBe(true);
  }),
);

it.effect('keeps the playground import in charge of creating its own head', () =>
  Effect.gen(function* playground() {
    const { db, head, statements } = yield* harness();
    const exit = yield* writeOnHead(db, { legalEntityId: PLAYGROUND_COMPANY, tenantId: PLAYGROUND_TENANT }, 0).pipe(
      Effect.exit,
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(headInserts(statements)).toEqual([]);
    expect(head()).toBeUndefined();
  }),
);

const uploadOnHead = (
  db: Effect.Success<ReturnType<typeof harness>>['db'],
  authMethod: 'api_key' | 'session',
  expectedRevision: number,
) =>
  db.transaction((tx) =>
    Effect.gen(function* uploadWrite() {
      const scope: OperationalScope = {
        ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
          authBindingId: randomUUID(),
          authContextRef: `${authMethod}:source-gallery-revision`,
          authMethod,
          ...store,
          principalId: randomUUID(),
        })),
        correlationId: 'source-gallery-revision',
      };
      const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
      const resourceId = randomUUID();
      const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({
        command: {
          _tag: 'ChangeProductImages',
          change: {
            _tag: 'Upload',
            image: { filename: 'proof.png', full: { contentBase64: 'iVBORw0KGgo=' } },
          },
          id: 'product-1',
        },
        expectedRevision,
      });
      const services = yield* persistenceService(scoped, {
        prepared: {
          actionInvocationId: resourceId,
          payload,
          tax: { fetched: Option.getOrUndefined(Option.none()), refused: false },
        },
        scope,
      });
      return yield* services.apply(payload.command, expectedRevision, resourceId);
    }),
  );

it.effect('rejects a source Upload at the locked head before any gallery read or asset write', () =>
  Effect.gen(function* staleSourceUpload() {
    const { db, statements } = yield* harness({ initial: { checkpoint: null, revision: 7 } });
    // A new invocation id cannot turn the same stale source write into another asset.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failure = yield* uploadOnHead(db, 'api_key', 6).pipe(Effect.flip);
      expect(Schema.is(MerchandiseRevisionConflict)(failure)).toBe(true);
    }
    expect(lockedReads(statements)).toHaveLength(2);
    expect(statements.some((stmt) => readsTable(stmt, 'products'))).toBe(false);
    expect(statements.some((stmt) => 'InsertStmt' in stmt || 'UpdateStmt' in stmt || 'DeleteStmt' in stmt)).toBe(false);
  }),
);

for (const [authMethod, expectedRevision] of [
  ['api_key', 7],
  ['session', 6],
] as const) {
  it.effect(`${authMethod} Upload at revision ${expectedRevision} reaches the current product gallery`, () =>
    Effect.gen(function* allowedGalleryRead() {
      const { db, statements } = yield* harness({ initial: { checkpoint: null, revision: 7 } });
      const failure = yield* uploadOnHead(db, authMethod, expectedRevision).pipe(Effect.flip);
      // The empty scripted catalog has no product: matching source revisions and stale staff uploads still reach it.
      expect(Schema.is(MerchandiseNotFound)(failure)).toBe(true);
      expect(lockedReads(statements)).toHaveLength(1);
      expect(statements.some((stmt) => readsTable(stmt, 'products'))).toBe(true);
    }),
  );
}

it.effect('a known stale gallery edit never reaches object preparation, even with a matching catalog head', () =>
  Effect.gen(function* staleImage() {
    const { db, statements } = yield* harness({ imageProduct: true, initial: { checkpoint: null, revision: 7 } });
    const scope: OperationalScope = {
      ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
        authBindingId: randomUUID(),
        authContextRef: 'session:gallery-revision',
        authMethod: 'session',
        ...store,
        principalId: randomUUID(),
      })),
      correlationId: 'gallery-revision',
    };
    for (const tag of ['Stage', 'Upload'] as const) {
      const failure = yield* db
        .transaction((tx) =>
          Effect.gen(function* ownerSnapshot() {
            const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
            return yield* prepareProductImage(
              {
                actionInvocationId: randomUUID(),
                authorizeMediaStage: Effect.void,
                compositionRevision: 'a'.repeat(64),
                scope,
                transaction: (read) => read(scoped),
              },
              { _tag: tag, image: { filename: 'proof.png', full: { contentBase64: 'iVBORw0KGgo=' } } },
              {
                expectedRevision: 7,
                expectedUpdatedAt: DateTime.makeUnsafe('2026-10-18T08:00:00.000Z'),
                productId: 'product-1',
              },
            );
          }),
        )
        .pipe(Effect.flip);
      expect(Schema.is(MerchandiseRevisionConflict)(failure)).toBe(true);
    }
    expect(statements.filter((stmt) => readsTable(stmt, 'products'))).toHaveLength(2);
    expect(statements.some((stmt) => 'InsertStmt' in stmt || 'UpdateStmt' in stmt || 'DeleteStmt' in stmt)).toBe(false);
  }),
);

const proposalPhoto = {
  filename: 'proof.jpg',
  full: { contentBase64: '/9j/AQ==' },
  thumbnail: { contentBase64: '/9j/Ag==' },
};
const imageScope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: randomUUID(),
    authContextRef: 'session:gallery-proposal',
    authMethod: 'session',
    ...store,
    principalId: randomUUID(),
  }),
  correlationId: 'gallery-proposal',
};

it.effect('only the registered gallery and import uploads select a proposal asset and both renditions', () =>
  Effect.gen(function* selectImage() {
    const gallery = Option.getOrThrow(
      Option.fromUndefinedOr(getRegisteredActionCommandReader(changeProductImagesAction)?.proposalImage),
    );
    const source = Option.getOrThrow(
      Option.fromUndefinedOr(getRegisteredActionCommandReader(importSourceCatalogAction)?.proposalImage),
    );
    const proposalId = randomUUID();
    const command = { _tag: 'ChangeProductImages', id: 'product-1' };
    const expected = {
      mediaAssetId: proposalId,
      target: { ...PRODUCT_IMAGE_LINK, resourceId: command.id },
      upload: proposalPhoto,
    };
    for (const reader of [gallery, source]) {
      expect(reader.path).toEqual(['command', 'change', 'image']);
    }
    for (const tag of ['Stage', 'Upload']) {
      const payload = { command: { ...command, change: { _tag: tag, image: proposalPhoto } }, expectedRevision: 7 };
      yield* gallery.preflight(payload, imageScope);
      expect(Option.getOrThrow(yield* gallery.select(payload, proposalId))).toEqual(expected);
      const sourcePayload = { ...payload, sourceRequestDigest: 'a'.repeat(64) };
      if (tag === 'Upload') {
        yield* source.preflight(sourcePayload, imageScope);
        expect(Option.getOrThrow(yield* source.select(sourcePayload, proposalId))).toEqual(expected);
      } else {
        expect(yield* Effect.isFailure(source.select(sourcePayload, proposalId))).toBe(true);
      }
    }
    const set = { command: { ...command, change: { _tag: 'Set', images: [] } }, expectedRevision: 7 };
    expect(Option.isNone(yield* gallery.select(set, proposalId))).toBe(true);
  }),
);

for (const registration of [changeProductImagesAction, importSourceCatalogAction]) {
  const { descriptor } = registration;
  it.effect(`${descriptor.actionKey} validates the exact frozen gallery operation and original asset`, () =>
    Effect.gen(function* frozenProduct() {
      const proposalId = randomUUID();
      const target = { ...PRODUCT_IMAGE_LINK, resourceId: 'product-1' };
      const binding = {
        ...store,
        actionKey: descriptor.actionKey,
        full: { byteSize: 4, mimeType: 'image/jpeg', sha256: 'a'.repeat(64) },
        mediaAssetId: proposalId,
        originalRequestHash: 'b'.repeat(64),
        ownerTargetHash: imageStageOwner(target),
        proposalInvocationId: proposalId,
        provider: 'r2-image:0123456789abcdef',
        requesterPrincipalId: imageScope.principalId,
      };
      const image = { binding, filename: 'proof.jpg', format: 'core.image-proposal/1', target };
      const source = registration === importSourceCatalogAction;
      const gallery = { _tag: 'ChangeProductImages', change: { _tag: 'Upload', image }, id: target.resourceId };
      const outer = source ? { expectedRevision: 7, sourceRequestDigest: 'a'.repeat(64) } : { expectedRevision: 7 };
      const command = yield* decodeActionCommandV2({
        actionKey: descriptor.actionKey,
        declaration: descriptor.accessDeclaration,
        fieldGroups: [],
        format: 'core.action/2',
        legalEntityScope: descriptor.legalEntityScope,
        owningModuleKey: descriptor.owningModuleKey,
        payload: { ...outer, command: gallery },
        schemaVersion: descriptor.schemaVersion,
        scope: store,
        targetBinding: 'scope',
        targets: [],
        targetSetHash: computeCanonicalValueHash({ ...store, targets: [] }),
      });
      const read = (payload: Schema.Json) =>
        readProposalImageReference({ command: { ...command, payload }, registration, scope: imageScope });
      expect((yield* read(command.payload)).binding.mediaAssetId).toBe(proposalId);
      const reader = Option.getOrThrow(
        Option.fromUndefinedOr(getRegisteredActionCommandReader(registration)?.proposalImage),
      );
      expect(yield* Effect.isFailure(reader.select(command.payload, proposalId))).toBe(true);
      for (const invalid of [
        { ...outer, command: { ...gallery, id: 'other-product' } },
        { ...outer, command: { ...gallery, id: '' } },
        { ...outer, command: { ...gallery, change: { _tag: 'Restore', image } } },
        {
          ...outer,
          command: {
            ...gallery,
            change: { _tag: 'Upload', image: { ...image, binding: { ...binding, mediaAssetId: randomUUID() } } },
          },
        },
        { ...outer, command: { ...gallery, change: { ...gallery.change, extra: true } } },
        { ...outer, command: { ...gallery, expectedUpdatedAt: '2026-10-19T10:00:00+02:00' } },
        { ...outer, command: gallery, expectedRevision: -1 },
        { ...outer, command: gallery, sourceRequestDigest: 'invalid' },
      ]) {
        expect(yield* Effect.isFailure(read(invalid))).toBe(true);
      }
      if (!source) {
        // Remove and Restore use the same path for a string, not an uploaded photo.
        const existing = `media:${proposalId}`;
        for (const change of [
          { _tag: 'Remove', image: existing },
          { _tag: 'Restore', image: existing, position: 0 },
        ]) {
          const payload = { command: { ...gallery, change }, expectedRevision: 7 };
          const rebound = yield* rebindFrozenAction({
            command: { ...command, payload },
            registration,
            scope: imageScope,
          });
          expect(Option.isNone(rebound)).toBe(true);
        }
      }
      const stage = { ...outer, command: { ...gallery, change: { _tag: 'Stage', image } } };
      const dated = { ...outer, command: { ...gallery, expectedUpdatedAt: '2026-10-19T08:00:00.000Z' } };
      expect(yield* Effect.isSuccess(read(stage))).toBe(!source);
      expect(yield* Effect.isSuccess(read(dated))).toBe(!source);
      expect(yield* Effect.isSuccess(read({ command: gallery, expectedRevision: 7 }))).toBe(!source);
    }),
  );
}

const digest = (body: string) => createHash('sha256').update(body, 'base64').digest('hex');
for (const tag of ['Stage', 'Upload'] as const) {
  it.effect(
    `${tag} rechecks the owner and links the proposal asset under the executing invocation, without re-upload`,
    () =>
      Effect.gen(function* approvedGallery() {
        const proposalId = randomUUID();
        const executionId = randomUUID();
        const providerId = 'r2-image:0123456789abcdef';
        const target = { ...PRODUCT_IMAGE_LINK, resourceId: 'product-1' };
        const storage = yield* makeInMemoryObjectStorage({ providerId });
        const prepared = yield* prepareLinkedMediaImage({
          ...store,
          mediaAssetId: proposalId,
          target,
          upload: proposalPhoto,
        }).pipe(
          Effect.provideService(MediaStageAdmission, { allows: () => Effect.succeed(true), record: () => Effect.void }),
          Effect.provideService(ObjectStorage, { ...storage.service, conditionalCreate: true }),
          Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold),
        );
        // A pending reservation, its adoption, renditions, absence of an old link, and the new link.
        const pending = {
          contentSha256: digest(proposalPhoto.full.contentBase64),
          disposed: null,
          imageStageOwner: imageStageOwner(target),
          imageStageProvider: providerId,
          imageStageThumbnailSha256: digest(proposalPhoto.thumbnail.contentBase64),
          legalEntityId: store.legalEntityId,
          processingStatus: 'uploaded',
          sealedAt: null,
        };
        const rows = [[pending], [{ mediaAssetId: proposalId }], [], [], []];
        const commands: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
        const { db } = yield* harness({
          imageProduct: true,
          initial: { checkpoint: null, revision: 7 },
          media: (sql, params) => {
            commands.push({ params, sql });
            const result = rows.shift();
            return result === undefined ? Effect.die('Unexpected media query') : Effect.succeed(result);
          },
        });
        const edit = {
          expectedRevision: 7,
          expectedUpdatedAt: DateTime.makeUnsafe('2026-10-19T08:00:00.000Z'),
          productId: target.resourceId,
        };
        let authorizations = 0;
        const gallery = yield* db
          .transaction((tx) =>
            Effect.gen(function* gallerySnapshot() {
              const scoped = yield* installOperationalScope(tx, imageScope, defineDatabaseIdentityEnrollment([]));
              const mandate = {
                actionInvocationId: executionId,
                approvedImage: { mediaAssetId: proposalId, prepared },
                authorizeMediaStage: Effect.sync(() => {
                  authorizations += 1;
                }),
                compositionRevision: 'a'.repeat(64),
                scope: imageScope,
                transaction: (read) => read(scoped),
              } satisfies ActionServicePreparationContext;
              const change = { _tag: tag, image: proposalPhoto };
              const stale = yield* prepareProductImage(mandate, change, {
                ...edit,
                expectedUpdatedAt: DateTime.makeUnsafe('2026-10-18T08:00:00.000Z'),
              }).pipe(Effect.flip);
              expect(Schema.is(MerchandiseRevisionConflict)(stale)).toBe(true);
              const adopted = yield* prepareProductImage(mandate, change, edit);
              const [row] = yield* loadProducts(scoped, store);
              if (row === undefined) {
                return yield* Effect.die('Missing fixture product');
              }
              return yield* galleryAfterChange(scoped, {
                actionInvocationId: executionId,
                change,
                prepared: adopted,
                principalId: imageScope.principalId,
                product: row.product,
              });
            }),
          )
          .pipe(Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold));
        expect(gallery).toEqual(
          tag === 'Stage'
            ? { _tag: 'Staged', image: `media:${proposalId}` }
            : { _tag: 'Gallery', images: [`media:${proposalId}`] },
        );
        expect(authorizations).toBe(2);
        expect((yield* storage.calls).filter((call) => call.operation === 'put')).toHaveLength(2);
        const link = commands.at(-1);
        expect(link?.sql).toContain('insert into "core"."media_links"');
        expect(link?.params).toEqual(expect.arrayContaining([proposalId, executionId, target.resourceId]));
        const bindings = commands.flatMap(({ params }) => params);
        expect(bindings).not.toContain(proposalPhoto.full.contentBase64);
        expect(bindings).not.toContain(proposalPhoto.thumbnail.contentBase64);
      }),
  );
}
