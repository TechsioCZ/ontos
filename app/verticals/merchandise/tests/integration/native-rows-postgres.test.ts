// A native catalog import (`ImportNativeRows`) as its Action runs it on PostgreSQL: the runtime role, one transaction
// per command, planned before the company lock and confirmed under it, the products and their staff search entries
// committed together.
import { DATABASE_POOLS, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { CORE_SEARCH_STAFF_NO_EPOCH, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { asc, sql } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import type { ImportNativeRowSchema } from '../../shared/actions/apply-command.ts';
import {
  ImportedNativeRowSchema,
  ImportSourceCatalogResultSchema,
} from '../../shared/actions/import-source-catalog.ts';
import { catalogHeads, categories, products, productVariants } from '../../src/database/schema.ts';
import { productStaffIndexUnit } from '../../src/search/product.staff-index.ts';
import { merchandiseStaffTarget } from '../../src/services/merchandise-staff-index.service.ts';
import { lockUnchangedHead, whereScope } from '../../src/services/merchandise-store.ts';
import { persistenceService, planSourceImport, prepareCommandTax } from '../../src/services/persistence.service.ts';
import { TaxRateSource } from '../../src/services/tax-rates.ts';
import { merchandiseManifest } from '../../vertical.manifest.ts';
import { TEST_TAX_BOOK } from '../support/tax-fixtures.ts';

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(merchandiseManifest) ?? [];
const staffWriters = makeCoreSearchStaffWriters({ registrations, writerModuleKey: 'demo.merchandise' });
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const decodeResult = Schema.decodeUnknownEffect(
  Schema.toType(
    Schema.Struct({ ...ImportSourceCatalogResultSchema.fields, rows: Schema.Array(ImportedNativeRowSchema) }),
  ),
);

type Row = typeof ImportNativeRowSchema.Encoded;
const create = (sku: string): Row => ({
  _tag: 'CreateProduct',
  active: true,
  category: 'Import',
  lowStockThreshold: 0,
  name: `Šroub ${sku}`,
  priceMinor: 1000,
  sku,
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
  variants: [
    { attributes: 'M6', name: 'M6', priceMinor: 1000, sku: `${sku}-6` },
    { attributes: 'M8', name: 'M8', priceMinor: 2000, sku: `${sku}-8` },
  ],
});

const category = (id: string, parentId: string | null, slug = id): Row => ({
  _tag: 'CreateCategory',
  id,
  name: id,
  parentId,
  position: 0,
  slug,
});

/** An ERP product of one variant, sold under `sku`. */
const erpProductOf = (code: string, sku: string, sourceUpdatedAt = '2026-11-20T10:00:00Z') => ({
  _tag: 'UpsertSourceProduct' as const,
  catalogProductId: `catalog-${code}`,
  erpCode: code,
  lifecycle: 'ACTIVE' as const,
  // One name for all: each product still gets an address of its own.
  name: 'Matice',
  sourceRecordId: `product:erpId:${code}`,
  sourceUpdatedAt,
  variants: [{ catalogVariantId: `variant-${code}`, priceNetMinor: 10_000, sku, stockOnHand: 7 }],
});
type ErpProduct = ReturnType<typeof erpProductOf>;

const importFixture = Effect.gen(function* importFixture() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, principalId] = yield* Effect.all([nextId, nextId, nextId], { concurrency: 1 });
  const tenantSlug = `native-rows-${tenantId}`;
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
      values (${tenantId}::uuid, ${tenantSlug}, 'Native rows', 'active', 'cs')`,
  );
  yield* owner.executor.execute(
    sql`insert into core.legal_entities
        (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
      values (${legalEntityId}::uuid, ${tenantId}::uuid, 'Native rows s.r.o.', 'CZ', ${legalEntityId}, 'active')`,
  );
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, { moduleKey: 'demo.merchandise', registrations, tenantId }),
  );
  const tenant: OperationalScope = {
    ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:merchandise-native-rows-postgres:run:1',
      authMethod: 'system',
      principalId,
      tenantId,
    })),
    correlationId: 'merchandise-native-rows-postgres',
  };
  const company: OperationalScope = { ...tenant, legalEntityId };
  const store = { legalEntityId, tenantId };
  const writers = yield* staffWriters;
  const inScope = <Value, Failure, Requirements>(
    scope: OperationalScope,
    work: (
      transaction: ScopedTransactionExecutor,
    ) => Effect.Effect<Value, Failure, Requirements | CoreSearchStaffWriters>,
  ) =>
    runtime.executor
      .transaction((raw) => installOperationalScope(raw, scope, ENROLLMENT).pipe(Effect.orDie, Effect.flatMap(work)))
      .pipe(Effect.provideService(CoreSearchStaffWriters, writers));
  // The product unit serves before any product: the first build of an empty company.
  yield* inScope(tenant, (transaction) =>
    Effect.gen(function* firstBuild() {
      const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
      const { buildingEpoch } = yield* writer.changeEpoch({ kind: 'begin-first', unit: productStaffIndexUnit }, tenant);
      yield* writer.changeEpoch(
        {
          expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
          kind: 'flip',
          nextEpoch: buildingEpoch ?? '',
          unit: productStaffIndexUnit,
        },
        tenant,
      );
    }),
  );
  /** One Action invocation: the rows and their staff entries in one transaction. */
  const runImport = Effect.fn('NativeRowsTest.runImport')(function* runImport<Failure, Requirements>(
    command: typeof MerchandiseCommandPayloadSchema.Encoded.command,
    expectedRevision: number,
    /** Commits between the plan and the company lock, as another request does: on a connection of its own. */
    meanwhile: Effect.Effect<unknown, Failure, Requirements>,
  ) {
    const planning = yield* Deferred.make<null>();
    const committed = yield* Deferred.make<unknown, Failure>();
    // Forked before this import opens its transaction: a write started inside it would be part of it, and undone with it.
    yield* Deferred.await(planning).pipe(
      Effect.andThen(meanwhile),
      Deferred.into(committed),
      Effect.forkScoped({ startImmediately: true }),
    );
    const invocationId = yield* nextId;
    const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({ command, expectedRevision });
    const tax = yield* prepareCommandTax(payload.command, company).pipe(
      Effect.provideService(TaxRateSource, { read: () => Effect.succeed(TEST_TAX_BOOK) }),
    );
    return yield* inScope(company, (transaction) =>
      Effect.gen(function* invocation() {
        const prepared = { actionInvocationId: invocationId, payload, tax };
        const planned = yield* planSourceImport({ select: transaction.select }, company, prepared);
        yield* Deferred.succeed(planning, null);
        yield* Deferred.await(committed);
        // A plan whose head moved is dropped, and the whole import runs in the transaction that found it out.
        const plan =
          Option.isSome(planned) && (yield* lockUnchangedHead(transaction, store, planned.value.rowVersion))
            ? planned.value
            : undefined;
        const persistence = yield* persistenceService(transaction, {
          prepared: plan === undefined ? prepared : { ...prepared, plan },
          scope: company,
        });
        const result = yield* persistence.apply(payload.command, expectedRevision, invocationId);
        yield* persistence.writeStaffEntries(merchandiseStaffTarget(payload.command, result.entityIds));
        return { planned: plan !== undefined, result };
      }),
    );
  }, Effect.scoped);
  const importRows = Effect.fn('NativeRowsTest.importRows')(function* importRows(
    rows: readonly [Row, ...Row[]],
    expectedRevision: number,
  ) {
    const imported = yield* runImport({ _tag: 'ImportNativeRows', rows }, expectedRevision, Effect.void);
    return yield* decodeResult(imported.result);
  });
  const stored = inScope(company, (transaction) =>
    Effect.gen(function* readStored() {
      const [head] = yield* transaction.select().from(catalogHeads).where(whereScope(catalogHeads, store));
      return {
        categories: yield* transaction
          .select({ hasChildren: categories.hasChildren, id: categories.id })
          .from(categories)
          .where(whereScope(categories, store))
          .orderBy(asc(categories.ordinal)),
        products: yield* transaction
          .select({ id: products.id, name: products.name, sku: products.sku, updatedAt: products.updatedAt })
          .from(products)
          .where(whereScope(products, store))
          .orderBy(asc(products.ordinal)),
        revision: head?.revision ?? 0,
        variants: yield* transaction
          .select({ name: productVariants.name, productId: productVariants.productId, sku: productVariants.sku })
          .from(productVariants)
          .where(whereScope(productVariants, store)),
      };
    }),
  );
  return { importRows, runImport, stored };
});

it.layer(services, { excludeTestServices: true })('native catalog rows on PostgreSQL', (suite) => {
  suite.effect('saves many creates, then many versioned edits, each in one transaction', () =>
    Effect.gen(function* manyRows() {
      const { importRows, stored } = yield* importFixture;
      const skus = Array.from({ length: 200 }, (_, index) => `S-${index}`);
      const [first, ...others] = skus.map(create);
      assert.ok(first);
      const created = yield* importRows([first, ...others], 0);
      expect(created.rows.map(({ revision }) => revision)).toEqual(skus.map((_, index) => index + 1));
      const before = yield* stored;
      expect(before.revision).toBe(200);
      expect(created.revision).toBe(200);
      expect(before.products.map(({ sku }) => sku)).toEqual(skus);
      expect(before.products.map(({ id }) => id)).toEqual(created.rows.map(({ entityId }) => String(entityId)));
      expect(before.variants).toHaveLength(400);

      const edits = before.products.map(({ id, updatedAt }, index): Row => ({
        _tag: 'UpdateNativeProduct',
        expectedUpdatedAt: updatedAt.toISOString(),
        id,
        patch: { name: `Nový ${index}`, variants: [{ id: `${id}-v1`, name: 'M6 nerez' }] },
      }));
      const [firstEdit, ...otherEdits] = edits;
      assert.ok(firstEdit);
      const edited = yield* importRows([firstEdit, ...otherEdits], created.revision);
      const after = yield* stored;
      expect(edited.revision).toBe(400);
      expect(after.revision).toBe(400);
      expect(after.products.map(({ name }) => name)).toEqual(skus.map((_, index) => `Nový ${index}`));
      expect(edited.rows.map(({ updatedAt }) => updatedAt && DateTime.formatIso(updatedAt))).toEqual(
        after.products.map(({ updatedAt }) => updatedAt.toISOString()),
      );
      expect(after.variants.filter(({ name }) => name === 'M6 nerez')).toHaveLength(200);
      expect(after.variants.filter(({ name }) => name === 'M8')).toHaveLength(200);

      // The same edits again name versions the first run replaced: nothing is written twice.
      expect(yield* importRows([firstEdit, ...otherEdits], edited.revision).pipe(Effect.flip)).toMatchObject({
        code: 'merchandise_revision_conflict',
      });
      expect(yield* stored).toEqual(after);
    }).pipe(Effect.scoped),
  );

  suite.effect('saves the rows before a refused one, and nothing when the first is refused', () =>
    Effect.gen(function* refusedRow() {
      const { importRows, stored } = yield* importFixture;
      const partial = yield* importRows([create('A'), create('B'), create('a-6'), create('C')], 0);
      expect(partial.rows).toHaveLength(2);
      const before = yield* stored;
      expect(before.revision).toBe(2);
      expect(before.products.map(({ sku }) => sku)).toEqual(['A', 'B']);
      expect(yield* importRows([create('a-6'), create('C')], 2).pipe(Effect.flip)).toMatchObject({
        reason: 'A product with this SKU already exists',
      });
      expect(yield* importRows([create('C')], 0).pipe(Effect.flip)).toMatchObject({
        code: 'merchandise_revision_conflict',
      });
      expect(yield* stored).toEqual(before);

      // Text the database cannot keep refuses its own row, never the rows before it.
      for (const [index, sku] of ['nul\u0000', 'half\uD83D'].entries()) {
        const kept = yield* importRows([create(`K-${index}`), create(sku)], 2 + index);
        expect(kept.rows).toHaveLength(1);
        expect(yield* importRows([create(sku)], kept.revision).pipe(Effect.flip)).toMatchObject({
          code: 'merchandise_persistence_unavailable',
        });
      }
      // An escaped backslash and a whole pair are ordinary text.
      const ordinary = yield* importRows([create(String.raw`\u0000`), create('😀')], 4);
      expect(ordinary.rows).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  suite.effect('saves a category tree and refuses an address another category holds', () =>
    Effect.gen(function* categoryRows() {
      const { importRows, stored } = yield* importFixture;
      yield* importRows([category('a', null)], 0);
      const tree = yield* importRows([category('b', 'a'), category('c', 'b'), category('d', 'a', 'c')], 1);
      expect(tree.rows.map(({ entityId }) => String(entityId))).toEqual(['b', 'c']);
      const after = yield* stored;
      expect(after.revision).toBe(3);
      expect(after.categories).toEqual([
        { hasChildren: true, id: 'a' },
        { hasChildren: true, id: 'b' },
        { hasChildren: false, id: 'c' },
      ]);
      expect(yield* importRows([category('d', 'a', 'a')], 3).pipe(Effect.flip)).toMatchObject({
        code: 'merchandise_category_slug_taken',
      });
      expect(yield* stored).toEqual(after);
    }).pipe(Effect.scoped),
  );

  suite.effect(
    'plans every import after the first, and works on what another import committed once that moved its plan',
    () =>
      Effect.gen(function* changedCatalog() {
        const { importRows, runImport, stored } = yield* importFixture;
        const rowsOf = (sku: string) => ({ _tag: 'ImportNativeRows' as const, rows: [create(sku)] as const });
        // The first import has no head row to plan on.
        expect((yield* runImport(rowsOf('A'), 0, Effect.void)).planned).toBe(false);
        // Its plan was good for revision 1; the catalog it meets under the lock is at revision 2.
        const refused = yield* runImport(rowsOf('C'), 1, importRows([create('B')], 1)).pipe(Effect.flip);
        expect(refused).toMatchObject({ code: 'merchandise_revision_conflict' });
        expect((yield* stored).products.map(({ sku }) => sku)).toEqual(['A', 'B']);
        expect((yield* runImport(rowsOf('C'), 2, Effect.void)).planned).toBe(true);
        // An ERP product states no revision: it is written beside the import that moved its plan.
        const upsert = {
          _tag: 'UpsertSourceProduct',
          catalogProductId: 'catalog-1',
          erpCode: 'ERP-1',
          lifecycle: 'ACTIVE',
          name: 'Šroub',
          sourceRecordId: 'product:erpId:ERP-1',
          variants: [{ catalogVariantId: 'variant-1', priceNetMinor: 10_000, sku: 'ERP-V1', stockOnHand: 7 }],
        } as const;
        expect(yield* runImport(upsert, 0, importRows([create('D')], 3))).toMatchObject({
          planned: false,
          result: { revision: 5, sourceUpsert: { outcome: 'CREATED' } },
        });
        const { products: storedProducts } = yield* stored;
        expect(new Set(storedProducts.map(({ name }) => name))).toEqual(
          new Set(['Šroub A', 'Šroub B', 'Šroub C', 'Šroub D', 'Šroub']),
        );
      }).pipe(Effect.scoped),
  );

  suite.effect('creates, changes and repeats an ERP product on its plan', () =>
    Effect.gen(function* erpProduct() {
      const { importRows, runImport, stored } = yield* importFixture;
      yield* importRows([create('A')], 0);
      const upsert = (name: string, sourceUpdatedAt: string) =>
        runImport(
          {
            _tag: 'UpsertSourceProduct',
            catalogProductId: 'catalog-1',
            erpCode: 'ERP-1',
            lifecycle: 'ACTIVE',
            localized: { en: { name: 'Screw' } },
            name,
            sourceRecordId: 'product:erpId:ERP-1',
            sourceUpdatedAt,
            variants: [{ catalogVariantId: 'variant-1', priceNetMinor: 10_000, sku: 'ERP-V1', stockOnHand: 7 }],
          },
          1,
          Effect.void,
        );
      const created = yield* upsert('Šroub', '2026-11-20T10:00:00Z');
      expect(created).toMatchObject({ planned: true, result: { revision: 2, sourceUpsert: { outcome: 'CREATED' } } });
      expect(yield* upsert('Nový šroub', '2026-11-21T10:00:00Z')).toMatchObject({
        planned: true,
        result: { revision: 3, sourceUpsert: { outcome: 'UPDATED' } },
      });
      const after = yield* stored;
      expect(after.products.map(({ name }) => name)).toEqual(['Šroub A', 'Nový šroub']);
      // An ERP product of one variant is that variant: the SKU it sells under is the product's own.
      expect(after.products.map(({ sku }) => sku)).toEqual(['A', 'ERP-V1']);
      expect(new Set(after.variants.map(({ sku }) => sku))).toEqual(new Set(['A-6', 'A-8']));
      expect(yield* upsert('Nový šroub', '2026-11-21T10:00:00Z')).toMatchObject({
        planned: true,
        result: { revision: 3, sourceUpsert: { outcome: 'UNCHANGED' } },
      });
      expect(yield* stored).toEqual(after);
    }).pipe(Effect.scoped),
  );

  suite.effect('rewrites every variant of a changed ERP product on its plan, and no other product', () =>
    Effect.gen(function* erpVariants() {
      const { importRows, runImport, stored } = yield* importFixture;
      yield* importRows([create('A')], 0);
      const upsert = (secondName: string, sourceUpdatedAt: string) =>
        runImport(
          {
            _tag: 'UpsertSourceProduct',
            catalogProductId: 'catalog-2',
            erpCode: 'ERP-2',
            lifecycle: 'ACTIVE',
            name: 'Matice',
            sourceRecordId: 'product:erpId:ERP-2',
            sourceUpdatedAt,
            variants: [
              { catalogVariantId: 'variant-1', name: 'M6', priceNetMinor: 10_000, sku: 'ERP-V1', stockOnHand: 7 },
              { catalogVariantId: 'variant-2', name: secondName, priceNetMinor: 20_000, sku: 'ERP-V2', stockOnHand: 3 },
            ],
          },
          1,
          Effect.void,
        );
      const variantsOf = ({ products: rows, variants }: Effect.Success<typeof stored>, productSku: string) => {
        const product = rows.find(({ sku }) => sku === productSku);
        return new Map(
          variants.flatMap(({ name, productId, sku }) => (productId === product?.id ? [[sku, name]] : [])),
        );
      };
      expect(yield* upsert('M8', '2026-11-20T10:00:00Z')).toMatchObject({
        planned: true,
        result: { sourceUpsert: { outcome: 'CREATED' } },
      });
      const created = yield* stored;
      expect(created.products.map(({ sku }) => sku)).toEqual(['A', 'ERP-2']);
      expect(variantsOf(created, 'ERP-2')).toEqual(
        new Map([
          ['ERP-V1', 'M6'],
          ['ERP-V2', 'M8'],
        ]),
      );
      expect(yield* upsert('M8 nerez', '2026-11-21T10:00:00Z')).toMatchObject({
        planned: true,
        result: { sourceUpsert: { outcome: 'UPDATED' } },
      });
      const changed = yield* stored;
      expect(variantsOf(changed, 'ERP-2')).toEqual(
        new Map([
          ['ERP-V1', 'M6'],
          ['ERP-V2', 'M8 nerez'],
        ]),
      );
      expect(variantsOf(changed, 'A')).toEqual(variantsOf(created, 'A'));
      expect(changed.variants).toHaveLength(4);
    }).pipe(Effect.scoped),
  );

  suite.effect('saves a group of ERP products in one transaction and keeps a failed one apart', () =>
    Effect.gen(function* erpGroup() {
      const { importRows, runImport, stored } = yield* importFixture;
      yield* importRows([create('A')], 0);
      const group = <Failure, Requirements>(
        entries: readonly [ErpProduct, ...ErpProduct[]],
        meanwhile: Effect.Effect<unknown, Failure, Requirements>,
      ) => runImport({ _tag: 'UpsertSourceProducts', products: entries }, 0, meanwhile);

      const bad = { ...erpProductOf('BAD', 'BAD-V'), name: 'nul\u0000' };
      const created = yield* group([erpProductOf('B', 'B-V'), bad, erpProductOf('C', 'C-V')], Effect.void);
      expect(created).toMatchObject({
        planned: true,
        result: {
          revision: 3,
          sourceUpserts: [{ outcome: 'CREATED' }, { outcome: 'FAILED' }, { outcome: 'CREATED' }],
        },
      });
      const afterCreate = yield* stored;
      expect(afterCreate.products.map(({ sku }) => sku)).toEqual(['A', 'B-V', 'C-V']);

      // The same products again write nothing.
      expect(yield* group([erpProductOf('B', 'B-V'), erpProductOf('C', 'C-V')], Effect.void)).toMatchObject({
        result: { entityIds: [], revision: 3, sourceUpserts: [{ outcome: 'UNCHANGED' }, { outcome: 'UNCHANGED' }] },
      });
      expect(yield* stored).toEqual(afterCreate);

      // B gives its SKU up and D takes it in the same group, on a catalog another import moved under the plan.
      const later = '2026-11-21T10:00:00Z';
      const moved = yield* group(
        [erpProductOf('B', 'B-NEW', later), erpProductOf('D', 'B-V')],
        importRows([create('E')], 3),
      );
      expect(moved).toMatchObject({
        planned: false,
        result: { revision: 6, sourceUpserts: [{ outcome: 'UPDATED' }, { outcome: 'CREATED' }] },
      });
      expect(new Set((yield* stored).products.map(({ sku }) => sku))).toEqual(
        new Set(['A', 'B-NEW', 'C-V', 'B-V', 'E']),
      );

      // The older C takes what the newer D gives up, on the plan and on a catalog moved under it: SKUs are unique row
      // by row, so D is written first although C was stored first.
      const again = '2026-11-22T10:00:00Z';
      expect(
        yield* group([erpProductOf('D', 'D-NEW', again), erpProductOf('C', 'B-V', again)], Effect.void),
      ).toMatchObject({ planned: true, result: { sourceUpserts: [{ outcome: 'UPDATED' }, { outcome: 'UPDATED' }] } });
      const last = '2026-11-23T10:00:00Z';
      expect(
        yield* group(
          [erpProductOf('D', 'D-LAST', last), erpProductOf('C', 'D-NEW', last)],
          importRows([create('F')], 8),
        ),
      ).toMatchObject({ planned: false, result: { sourceUpserts: [{ outcome: 'UPDATED' }, { outcome: 'UPDATED' }] } });
      expect(new Set((yield* stored).products.map(({ sku }) => sku))).toEqual(
        new Set(['A', 'B-NEW', 'D-NEW', 'D-LAST', 'E', 'F']),
      );
    }).pipe(Effect.scoped),
  );

  suite.effect('drops a plan made before another copy took a newer price, also when that one changed no product', () =>
    Effect.gen(function* takenMeanwhile() {
      const { runImport } = yield* importFixture;
      const priceId = yield* nextId;
      const at = (observedAt: string, priceNetMinor: number, revision: number) => {
        const product = erpProductOf('P', 'P-V');
        return {
          ...product,
          variants: product.variants.map((variant) => ({
            ...variant,
            priceNetMinor,
            priceSource: { observedAt, priceId, priceKey: 'CZ|B2C|CZK|unit|1', revision },
          })),
        };
      };
      const group = <Failure, Requirements>(
        product: ReturnType<typeof at>,
        meanwhile: Effect.Effect<unknown, Failure, Requirements>,
      ) => runImport({ _tag: 'UpsertSourceProducts', products: [product] }, 0, meanwhile);
      yield* group(at('2026-12-31T05:00:00.000Z', 20_000, 1), Effect.void);

      // The older answer is planned while the shop still knows nothing newer; then the same price is taken again later.
      const older = at('2026-12-31T06:00:00.000Z', 10_000, 2);
      const newer = at('2026-12-31T07:00:00.000Z', 20_000, 3);
      expect(yield* group(older, runImport(newer, 0, Effect.void))).toMatchObject({
        planned: false,
        result: { sourceUpserts: [{ outcome: 'UNCHANGED' }] },
      });
      const oldest = at('2026-12-31T06:30:00.000Z', 10_000, 2);
      const newest = at('2026-12-31T08:00:00.000Z', 20_000, 4);
      expect(yield* runImport(oldest, 0, group(newest, Effect.void))).toMatchObject({
        planned: false,
        result: { sourceUpsert: { outcome: 'UNCHANGED' } },
      });
    }).pipe(Effect.scoped),
  );
});
