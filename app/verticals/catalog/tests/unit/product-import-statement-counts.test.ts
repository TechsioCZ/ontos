import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { CatalogSelectionEvidenceSchema } from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, Effect, Match, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CreateProductPayloadSchema, CreateProductResultSchema } from '../../shared/actions/create-product.ts';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '../../shared/actions/set-product-unit-target-divisibility.ts';
import { readCatalogSourceProductPage } from '../../src/api/catalog-source-product-page.read.ts';
import { readCatalogSourceProducts } from '../../src/api/catalog-source-products.read.ts';
import {
  catalogPersistenceWithCurrentSelectionEvidenceForScope,
  loadCurrentProducts,
} from '../../src/persistence/catalog-persistence.ts';
import type { ProductSelectionEvidenceReader } from '../../src/persistence/catalog-persistence.ts';
import type { CatalogSelectionEvidenceRequest } from '../../src/persistence/catalog-selection-evidence-service.ts';
import {
  catalogSourceCorrelationForScope,
  catalogSourceProductPageForScope,
  catalogSourceProductsForScope,
} from '../../src/persistence/catalog-source-correlation.ts';
import { categoryPersistenceForScope } from '../../src/persistence/category-persistence.ts';
import type { CategoryAssignmentOutcome } from '../../src/persistence/category-persistence.ts';
import { gtinPersistenceForScope } from '../../src/persistence/gtin-persistence.ts';
import { localizedProductFactsPersistenceForScope } from '../../src/persistence/localized-product-facts-persistence.ts';
import { productUnitPersistenceForScope } from '../../src/persistence/product-unit-persistence.ts';
import { productUnitTargetBasisForScope } from '../../src/persistence/product-unit-target-basis.ts';
import { skuPersistenceForScope } from '../../src/persistence/sku-persistence.ts';
import type { SkuChangeOutcome } from '../../src/persistence/sku-persistence.ts';
import { variantPersistenceForScope } from '../../src/persistence/variant-persistence.ts';
import {
  LEDGER_INSTANT,
  ledgerPrincipalId,
  ledgerScope,
  ledgerTenantId,
  lockedRowsOf,
  recordStatements,
} from '../support/import-statement-ledger.ts';
import type { LedgerRow, LedgerStatement } from '../support/import-statement-ledger.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/* oxlint-disable sonarjs/no-undefined-assignment -- The persistence inputs model an absent optional field explicitly. expires: 2027-03-31. */

const uuid = (kind: number, index: number) =>
  `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;
const productIdOf = (index: number) => uuid(1, index);
const variantIdOf = (index: number) => uuid(2, index);
const categoryId = uuid(3, 1);
const unitId = uuid(4, 1);
const invocationId = uuid(5, 1);
const createInvocationId = uuid(5, 2);
const source = { issuerId: 'erp', recordNamespace: 'cards', routeScope: 'route' };
const reason = 'Symmy product import';
const evidenceRefs = ['fixture:erp'];
const refOf = (kind: 'product' | 'product-category' | 'product-unit' | 'variant', resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId: ledgerTenantId,
});
const productRefOf = (index: number) => ({
  ...refOf('product', productIdOf(index)),
  resourceType: 'commerce.catalog.product' as const,
});
const variantRefOf = (index: number) => ({
  ...refOf('variant', variantIdOf(index)),
  resourceType: 'commerce.catalog.variant' as const,
});

const base = { tenant_id: ledgerTenantId };
const audit = { created_at: LEDGER_INSTANT, updated_at: LEDGER_INSTANT };
const productRow = (index: number, lifecycle: string): LedgerRow => ({
  ...base,
  ...audit,
  created_by_action_invocation_id: createInvocationId,
  created_by_principal_id: ledgerPrincipalId,
  current_revision: 1,
  description: null,
  lifecycle_state: lifecycle,
  name: `Card ${index}`,
  product_id: productIdOf(index),
});
const variantRow = (index: number, lifecycle: string): LedgerRow => ({
  ...base,
  ...audit,
  combination_axis_revision: lifecycle === 'ACTIVE' ? 1 : null,
  combination_key: lifecycle === 'ACTIVE' ? 'key' : null,
  current_revision: 1,
  lifecycle_state: lifecycle,
  product_id: productIdOf(index),
  variant_id: variantIdOf(index),
});
const correlationRow = (index: number, entityKind: 'PRODUCT' | 'VARIANT'): LedgerRow => ({
  ...base,
  acting_principal_id: ledgerPrincipalId,
  action_invocation_id: createInvocationId,
  entity_kind: entityKind,
  intent_fingerprint: 'fingerprint',
  issuer_id: source.issuerId,
  mapping_revision: 'v1',
  product_id: productIdOf(index),
  record_id: `${entityKind.toLowerCase()}:${index}`,
  record_namespace: source.recordNamespace,
  recorded_at: LEDGER_INSTANT,
  route_scope: source.routeScope,
  variant_id: variantIdOf(index),
});
const productFactRow = (index: number): LedgerRow => ({
  ...base,
  current_revision: 1,
  description: null,
  locale: 'cs-CZ',
  name: `Karta ${index}`,
  product_id: productIdOf(index),
  short_description: null,
  state: 'SET',
  updated_at: LEDGER_INSTANT,
});
const productFactRevisionRow = (index: number): LedgerRow => ({
  ...productFactRow(index),
  acting_principal_id: ledgerPrincipalId,
  action_invocation_id: createInvocationId,
  evidence_refs: evidenceRefs,
  reason,
  recorded_at: LEDGER_INSTANT,
  revision: 1,
});
const indexes = (count: number) => Array.from({ length: count }, (_, index) => index + 1);
const cards = (count: number, lifecycle: 'ACTIVE' | 'DRAFT') => ({
  catalog_source_correlations: indexes(count).flatMap((index) => [
    correlationRow(index, 'PRODUCT'),
    correlationRow(index, 'VARIANT'),
  ]),
  product_localized_fact_revisions: indexes(count).map(productFactRevisionRow),
  product_localized_facts: indexes(count).map(productFactRow),
  product_variants: indexes(count).map((index) =>
    variantRow(index, lifecycle === 'ACTIVE' ? 'ACTIVE' : 'WORK_IN_PROGRESS'),
  ),
  products: indexes(count).map((index) => productRow(index, lifecycle)),
});
const categoryRow: LedgerRow = {
  ...base,
  ...audit,
  category_id: categoryId,
  created_by_action_invocation_id: createInvocationId,
  created_by_principal_id: ledgerPrincipalId,
  current_revision: 1,
  hidden: false,
  lifecycle_state: 'ACTIVE',
  name: 'Shoes',
  parent_category_id: null,
  position: 0,
};
const hierarchyRow: LedgerRow = { ...base, assignment_revision: 7, hierarchy_revision: 3, updated_at: LEDGER_INSTANT };

const change = { actionInvocationId: invocationId, evidenceRefs, principalId: ledgerPrincipalId, reason };
const variantTarget = { kind: 'VARIANT', tenantId: ledgerTenantId, variantId: variantIdOf(1) } as const;

interface Cost {
  /** The rows locked explicitly, in order. */
  readonly locks: readonly string[];
  readonly statements: number;
}

/**
 * What one operation sends to PostgreSQL. `before` was counted by this ledger on commit 3aab9a6290e. The result
 * snapshot of the Action, Core's own statements and what the database triggers run are not part of either count.
 */
const expectCost = (
  statements: readonly LedgerStatement[],
  { after, before }: { readonly after: Cost; readonly before: Cost },
) => {
  expect({ locks: lockedRowsOf(statements), statements: statements.length }).toEqual(after);
  expect(after.statements).toBeLessThanOrEqual(before.statements);
  expect(after).not.toEqual(before);
};

const validEvidence = (selection: CatalogSelectionEvidenceRequest['selection']) =>
  Schema.decodeUnknownSync(CatalogSelectionEvidenceSchema)({
    assessedAt: LEDGER_INSTANT,
    basis: [
      {
        role: 'PRODUCT',
        source: { resourceRef: selection.productRef, revision: 1 },
      },
      {
        role: 'VARIANT',
        source: { resourceRef: selection.variantRef, revision: 1 },
      },
      {
        provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
        role: 'PRODUCT_TYPE_UNTYPED_DECISION',
        source: { resourceRef: selection.productRef, revision: 1 },
      },
    ],
    membership: {
      attestationId: 'ledger-membership',
      observedAt: LEDGER_INSTANT,
      productRef: selection.productRef,
      source: 'CATALOG_OWNER_CURRENT_READ',
      variant: { resourceRef: selection.variantRef, revision: 1 },
    },
    purpose: 'PURCHASE_ACCEPTANCE',
    selection,
    status: 'VALID',
  });

/** An owner that finds only the selections of one Product valid, and records what it was asked together. */
const onlyReady = (productId: string) => {
  const asked: (readonly CatalogSelectionEvidenceRequest[])[] = [];
  const evidenceOf = ({ selection }: CatalogSelectionEvidenceRequest) => ({
    evidence:
      selection.productRef.resourceId === productId
        ? validEvidence(selection)
        : { kind: 'UNAVAILABLE' as const, reason: 'Not assessed' },
  });
  const reader: ProductSelectionEvidenceReader = {
    assessMany: (requests) =>
      Effect.sync(() => {
        asked.push(requests);
        return requests.map(evidenceOf);
      }),
  };
  return { asked, reader };
};

const TENANT_ROW = 'product_category_hierarchy_revisions update';
/** One assessment locks the selection basis of its Product; it is made and then revalidated. */
const ASSESSMENT_BEFORE = ['products share', 'product_type_assignments share', 'product_variants share'];
/** The first four are the steps of one statement; a Product without a Product Type has no row for the last two. */
const ASSESSMENT = [
  'products share',
  'product_type_assignments share',
  'product_types share',
  'product_type_revisions share',
  'product_variants share',
];

const createPayload = Schema.decodeUnknownSync(CreateProductPayloadSchema)({
  name: 'Card 1',
  sourceCorrelation: { ...source, initialVariantRecordId: 'variant:1', mappingRevision: 'v1', recordId: 'product:1' },
});
const updateLifecycle = (lifecycle: 'ACTIVE' | 'DRAFT') =>
  recordStatements({ ...cards(1, lifecycle), product_variants: [variantRow(1, 'ACTIVE')] }, (transaction) =>
    catalogPersistenceWithCurrentSelectionEvidenceForScope(transaction, ledgerScope).pipe(
      Effect.flatMap((catalog) =>
        catalog.update({
          ...change,
          activateVariantId: undefined,
          expectedRevision: 1,
          productId: productIdOf(1),
          targetLifecycle: 'ACTIVE',
          tenantId: ledgerTenantId,
        }),
      ),
    ),
  );
const assignment = { category_id: categoryId, product_id: productIdOf(1), tenant_id: ledgerTenantId };
const assignCategory = (tables: { readonly assigned: boolean; readonly revisions: boolean }) =>
  recordStatements(
    {
      ...cards(1, 'ACTIVE'),
      product_categories: [categoryRow],
      product_category_assignments: tables.assigned ? [assignment] : [],
      product_category_hierarchy_revisions: tables.revisions ? [hierarchyRow] : [],
    },
    (transaction) =>
      categoryPersistenceForScope(transaction, ledgerScope).pipe(
        Effect.flatMap((categories) =>
          categories.addAssignment({ ...change, categoryId, productId: productIdOf(1), tenantId: ledgerTenantId }),
        ),
      ),
  );
const appliedSkuRevision = (outcome: SkuChangeOutcome) =>
  Match.value(outcome).pipe(
    Match.tag('applied', ({ revision }) => revision),
    Match.orElse(() => 0),
  );
const addedRevision = (outcome: CategoryAssignmentOutcome) =>
  Match.value(outcome).pipe(
    Match.tag('added', ({ assignmentRevision }) => assignmentRevision),
    Match.orElse(() => -1),
  );
const unchangedRevision = (outcome: CategoryAssignmentOutcome) =>
  Match.value(outcome).pipe(
    Match.tag('unchanged', ({ assignmentRevision }) => assignmentRevision),
    Match.orElse(() => -1),
  );
const lookup = (lifecycle: 'ACTIVE' | 'DRAFT') =>
  recordStatements(cards(1, lifecycle), (transaction) =>
    catalogSourceProductsForScope(transaction, ledgerScope).pipe(
      Effect.flatMap((services) =>
        readCatalogSourceProducts(
          { ...source, entityKind: 'PRODUCT', locale: 'cs-CZ', operation: 'LOOKUP', recordId: 'product:1' },
          services,
        ),
      ),
    ),
  );
const readPage = (count: number) =>
  recordStatements(cards(count, 'ACTIVE'), (transaction) =>
    catalogSourceProductPageForScope(transaction, ledgerScope).pipe(
      Effect.flatMap((services) => readCatalogSourceProductPage({ ...source, limit: count, offset: 0 }, services)),
    ),
  );

const creationScenario = Effect.gen(function* creation() {
  const { statements, value } = yield* recordStatements({}, (transaction) =>
    Effect.gen(function* create() {
      const correlation = catalogSourceCorrelationForScope(transaction, ledgerScope);
      yield* correlation.recoverProduct(createPayload);
      const catalog = yield* catalogPersistenceWithCurrentSelectionEvidenceForScope(transaction, ledgerScope);
      const outcome = yield* catalog.create({
        actionInvocationId: invocationId,
        description: undefined,
        name: 'Card 1',
        principalId: ledgerPrincipalId,
        reason: undefined,
        tenantId: ledgerTenantId,
        variantId: undefined,
      });
      const created = yield* Match.value(outcome).pipe(
        Match.tag('created', ({ product, variantId }) =>
          Schema.decodeUnknownEffect(CreateProductResultSchema)({ product, variantId }),
        ),
        Match.orElse(() => Effect.die('The Product was not created')),
      );
      yield* correlation.captureProduct(createPayload, created, invocationId);
      return created;
    }),
  );
  expectCost(statements, { after: { locks: [], statements: 6 }, before: { locks: [], statements: 9 } });
  expect(value.product).toMatchObject({ catalogReady: false, lifecycle: 'DRAFT', name: 'Card 1', revision: 1 });
  expect(value.product.variants.map(({ variantId }) => variantId)).toEqual([value.variantId]);
});

it.layer(Layer.mergeAll(NodeCrypto.layer, UnrecordedStaffWritersLive))(
  'what one Product card costs the Catalog',
  (suite) => {
    suite.effect('reads a source record back without assessing or locking its Product', () =>
      Effect.gen(function* lookups() {
        const active = yield* lookup('ACTIVE');
        expectCost(active.statements, {
          after: { locks: [], statements: 7 },
          before: { locks: [...ASSESSMENT_BEFORE, ...ASSESSMENT_BEFORE], statements: 37 },
        });
        expect(active.value.items[0]).toMatchObject({
          localized: { name: 'Karta 1', revision: 1 },
          product: { lifecycle: 'ACTIVE', name: 'Card 1', revision: 1 },
        });
        // An answer that does not assess the readiness does not state one either.
        expect(active.value.items[0]?.product).not.toHaveProperty('catalogReady');
        const draft = yield* lookup('DRAFT');
        expectCost(draft.statements, { after: { locks: [], statements: 7 }, before: { locks: [], statements: 9 } });
      }),
    );

    suite.effect('reads a page of Products in the same statements whatever their number', () =>
      Effect.gen(function* pages() {
        const page = yield* readPage(20);
        expect(page.value.items).toHaveLength(20);
        // The assessment and its revalidation each lock the Variants of the whole page in one statement, after the
        // Products and Types. Locked one Product at a time, with the total read apart, this page took 55 statements.
        expect(page.statements).toHaveLength(16);
        expect(lockedRowsOf(page.statements)).toEqual([...ASSESSMENT, ...ASSESSMENT]);
        const single = yield* readPage(1);
        expect(single.statements).toHaveLength(page.statements.length);
      }).pipe(withStandInDatabaseClock),
    );

    suite.effect('gives each Product of a page the readiness of its own selection', () =>
      Effect.gen(function* readiness() {
        const { asked, reader } = onlyReady(productIdOf(2));
        const { value } = yield* recordStatements(cards(3, 'ACTIVE'), (transaction) =>
          loadCurrentProducts(transaction, ledgerScope, [1, 2, 3].map(productIdOf), reader),
        );
        expect(asked.map((requests) => requests.length)).toEqual([3]);
        expect([1, 2, 3].map((index) => value.get(productIdOf(index))?.catalogReady)).toEqual([false, true, false]);
      }),
    );

    suite.effect('creates a Product from the rows the inserts return', () => creationScenario);

    suite.effect('assesses only the Product a lifecycle change returns', () =>
      Effect.gen(function* lifecycle() {
        const activated = yield* updateLifecycle('DRAFT');
        expectCost(activated.statements, {
          after: { locks: [...ASSESSMENT, ...ASSESSMENT], statements: 14 },
          before: { locks: [...ASSESSMENT_BEFORE, ...ASSESSMENT_BEFORE], statements: 44 },
        });
        expect(activated.value).toMatchObject({ changed: true, product: { lifecycle: 'ACTIVE', revision: 2 } });
        const repeated = yield* updateLifecycle('ACTIVE');
        expectCost(repeated.statements, {
          after: { locks: [...ASSESSMENT, ...ASSESSMENT], statements: 11 },
          before: { locks: [...ASSESSMENT_BEFORE, ...ASSESSMENT_BEFORE], statements: 32 },
        });
        expect(repeated.value).toMatchObject({ changed: false, product: { revision: 1 } });
      }).pipe(withStandInDatabaseClock),
    );

    suite.effect('takes the Tenant row of the Categories only to write, and after everything it can read first', () =>
      Effect.gen(function* categories() {
        const added = yield* assignCategory({ assigned: false, revisions: true });
        expectCost(added.statements, {
          after: { locks: [TENANT_ROW], statements: 6 },
          before: { locks: [TENANT_ROW], statements: 8 },
        });
        expect(addedRevision(added.value)).toBe(8);
        // Before, six more statements ran while every other category write of the Tenant waited. The Category is read
        // again under the row, never locked: overlapping assignments would keep a change of it waiting without end.
        const locked = added.statements.findIndex(({ lock }) => lock === 'update');
        expect(added.statements.slice(locked + 1).map(({ kind, table }) => `${kind} ${table}`)).toEqual([
          'select product_categories',
          'insert product_category_assignments',
          'update product_category_hierarchy_revisions',
          'insert product_category_events',
        ]);
        // A card sent again writes nothing and no longer waits for the Tenant row at all.
        const repeated = yield* assignCategory({ assigned: true, revisions: true });
        expectCost(repeated.statements, {
          after: { locks: [], statements: 1 },
          before: { locks: [TENANT_ROW], statements: 5 },
        });
        expect(unchangedRevision(repeated.value)).toBe(7);
        // The first category write of a Tenant creates its row.
        const first = yield* assignCategory({ assigned: false, revisions: false });
        expect(addedRevision(first.value)).toBe(1);
        expect(lockedRowsOf(first.statements)).toEqual([TENANT_ROW, TENANT_ROW]);
      }).pipe(withStandInDatabaseClock),
    );

    suite.effect('reads the localized facts of a Product once', () =>
      Effect.gen(function* productFacts() {
        const { statements, value } = yield* recordStatements(cards(1, 'ACTIVE'), (transaction) =>
          localizedProductFactsPersistenceForScope(transaction, ledgerScope).changeProduct({
            ...change,
            expectedRevision: 1,
            locale: 'cs-CZ',
            productRef: productRefOf(1),
            value: { facts: { name: 'Nová' }, kind: 'SET' },
          }),
        );
        expectCost(statements, {
          after: { locks: ['products update'], statements: 5 },
          before: { locks: ['products update', 'product_localized_facts update'], statements: 8 },
        });
        expect(value).toEqual({ kind: 'CHANGED', revision: 2 });
      }).pipe(withStandInDatabaseClock),
    );

    suite.effect('leaves the uniqueness of a SKU to its unique keys', () =>
      Effect.gen(function* sku() {
        const { statements, value } = yield* recordStatements(cards(1, 'ACTIVE'), (transaction) =>
          skuPersistenceForScope(transaction, ledgerScope).assignFromSource(
            { ...change, code: 'SKU-1', expectedRevision: 0, target: variantTarget },
            { ...source, mappingRevision: 'v1', recordId: 'variant:1' },
          ),
        );
        expectCost(statements, {
          after: { locks: ['product_variants update'], statements: 9 },
          before: { locks: ['commercial_sku_reservations update', 'product_variants update'], statements: 14 },
        });
        expect(appliedSkuRevision(value)).toBe(1);
      }).pipe(withStandInDatabaseClock),
    );

    suite.effect(
      'locks the Variant before the reservation when a source rename competes with a confirmed handover',
      () =>
        Effect.gen(function* renameSourceSku() {
          const current = {
            ...base,
            current_revision: 1,
            display_code: 'SKU-1',
            normalized_code: 'SKU-1',
            package_definition_id: null,
            product_id: productIdOf(1),
            state: 'CURRENT',
            updated_at: LEDGER_INSTANT,
            variant_id: variantTarget.variantId,
          };
          const { statements, value } = yield* recordStatements(
            { ...cards(1, 'ACTIVE'), commercial_sku_reservations: [current] },
            (transaction) =>
              skuPersistenceForScope(transaction, ledgerScope).assignFromSource(
                { ...change, code: 'NEW-SKU', expectedRevision: 0, target: variantTarget },
                { ...source, mappingRevision: 'v1', recordId: 'variant:1' },
              ),
          );
          expect(lockedRowsOf(statements)).toEqual(['product_variants update', 'commercial_sku_reservations update']);
          expect(appliedSkuRevision(value)).toBe(1);
        }).pipe(withStandInDatabaseClock),
    );

    suite.effect('locks a Product before its Variant for a GTIN, as the confirmation of a Variant does', () =>
      Effect.gen(function* gtin() {
        const { statements, value } = yield* recordStatements(cards(1, 'ACTIVE'), (transaction) =>
          gtinPersistenceForScope(transaction, ledgerScope).confirm({
            actionInvocationId: invocationId,
            attributionEvidenceRef: 'fixture:erp',
            code: '4006381333931',
            effectiveAt: new Date(LEDGER_INSTANT),
            expectedRevision: 0,
            principalId: ledgerPrincipalId,
            reason,
            target: variantTarget,
          }),
        );
        const code = 'commercial_gtin_assignments update';
        expectCost(statements, {
          after: { locks: [code, 'products update', 'product_variants update'], statements: 8 },
          before: { locks: [code, 'product_variants update', 'products update'], statements: 11 },
        });
        expect(
          Match.value(value).pipe(
            Match.tag('confirmed', ({ revision }) => revision),
            Match.orElse(() => 0),
          ),
        ).toBe(1);
      }),
    );

    suite.effect('shares the Unit every Product is sold in, and locks the Product before its Variant', () =>
      Effect.gen(function* unit() {
        const payload = yield* Schema.decodeUnknownEffect(SetProductUnitTargetDivisibilityPayloadSchema)({
          divisible: false,
          evidenceRefs,
          expectedSources: {
            product: { resourceRef: productRefOf(1), revision: 1 },
            variant: { resourceRef: variantRefOf(1), revision: 1 },
          },
          reason,
          target: {
            targetId: variantIdOf(1),
            targetType: 'commerce.catalog.variant',
            tenantId: ledgerTenantId,
            unit: refOf('product-unit', unitId),
          },
        });
        const { statements, value } = yield* recordStatements(
          {
            ...cards(1, 'ACTIVE'),
            product_unit_rule_revisions: [{ ...base, revision: 1, rounding: 'HALF_UP', step: '1', unit_id: unitId }],
            product_units: [
              {
                ...base,
                code: 'ks',
                current_rule_revision: 1,
                label: 'ks',
                lifecycle_state: 'ACTIVE',
                unit_id: unitId,
              },
            ],
          },
          (transaction) =>
            productUnitPersistenceForScope(
              transaction,
              ledgerScope,
              productUnitTargetBasisForScope(transaction, ledgerScope),
            ).setTargetDivisibility({ actionInvocationId: invocationId, payload, principalId: ledgerPrincipalId }),
        );
        const written = 'variant_unit_divisibility update';
        expectCost(statements, {
          after: {
            locks: ['product_units share', 'products update', 'product_variants update', written],
            statements: 7,
          },
          before: {
            locks: ['product_units update', 'product_variants update', 'products update', written],
            statements: 7,
          },
        });
        expect(
          Match.value(value).pipe(
            Match.tag('divisibility_set', ({ changed }) => changed),
            Match.orElse(() => false),
          ),
        ).toBe(true);
      }),
    );

    suite.effect('locks only its own Product or Variant to create a Variant and to change its texts', () =>
      Effect.gen(function* variants() {
        const created = yield* recordStatements({ products: [productRow(1, 'DRAFT')] }, (transaction) =>
          variantPersistenceForScope(transaction, ledgerScope).create({
            ...change,
            expectedProductRevision: 1,
            productRef: productRefOf(1),
            variantRef: variantRefOf(1),
          }),
        );
        expect(created.statements).toHaveLength(4);
        expect(lockedRowsOf(created.statements)).toEqual(['products update', 'manufacturer_relations update']);
        const facts = yield* recordStatements(cards(1, 'ACTIVE'), (transaction) =>
          localizedProductFactsPersistenceForScope(transaction, ledgerScope).changeVariant({
            ...change,
            expectedRevision: 0,
            locale: 'cs-CZ',
            productRef: productRefOf(1),
            value: { facts: { name: 'Nová' }, kind: 'SET' },
            variantRef: variantRefOf(1),
          }),
        );
        expect(facts.value).toEqual({ kind: 'CHANGED', revision: 1 });
        expect(facts.statements).toHaveLength(7);
        expect(lockedRowsOf(facts.statements)).toEqual(['product_variants update', 'variant_localized_facts update']);
        // The names of the staff entry are read by the key that leads with the Product.
        const entry = facts.statements.at(-1);
        expect(entry?.table).toBe('product_variants');
        expect(entry?.sql).toContain(
          '"variant_localized_facts"."product_id" = "catalog"."product_variants"."product_id"',
        );
      }).pipe(withStandInDatabaseClock),
    );
  },
);
