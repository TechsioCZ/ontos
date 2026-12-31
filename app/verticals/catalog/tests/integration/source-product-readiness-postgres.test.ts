import { defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { ConfirmVariantCombinationPayloadSchema } from '../../shared/actions/confirm-variant-combination.ts';
import { DecideProductTypeUnnecessaryPayloadSchema } from '../../shared/actions/decide-product-type-unnecessary.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../shared/actions/localized-facts.ts';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '../../shared/actions/set-product-unit-target-divisibility.ts';
import { createProductAction } from '../../src/actions/create-product.action.ts';
import { createProductUnitAction } from '../../src/actions/create-product-unit.action.ts';
import { prepareSourceProductsBulkAction } from '../../src/actions/prepare-source-products-bulk.action.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import { sourceProductReadinessPersistenceForScope } from '../../src/persistence/source-product-readiness-persistence.ts';
import type { SourceProductReadinessItem } from '../../src/persistence/source-product-readiness-persistence.ts';
import { importWorkload } from '../support/import-workload.fixture.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const evidenceRefs = ['fixture:erp'];
const reason = 'ERP product import';
const VARIANT = 'commerce.catalog.variant';

/** One Tenant with a Unit, and drafts of one source to prepare in either way. */
const readinessFixture = Effect.fnUntraced(function* readinessFixture() {
  const { admin, executor, principal, run, tenantId } = yield* importWorkload();
  const scope: OperationalScope = { ...principal, correlationId: randomUUID() };
  const source = { issuerId: 'erp', mappingRevision: 'v1', recordNamespace: 'cards', routeScope: randomUUID() };
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  };
  yield* run(createProductUnitAction, {
    code: 'PCE',
    evidenceRefs,
    label: 'Piece',
    reason,
    rule: { rounding: 'UP', step: '1' },
    unitRef,
  });
  /** Creates a draft and states its whole readiness. */
  const draft = Effect.fnUntraced(function* draft(label: string) {
    const sourceProduct = {
      name: 'Card',
      sourceCorrelation: { ...source, initialVariantRecordId: `variant:${label}`, recordId: `product:${label}` },
    };
    const { product, variantId } = yield* run(createProductAction, sourceProduct);
    const { productRef } = product;
    const variantRef = { ...productRef, resourceId: variantId, resourceType: VARIANT };
    const stated = { evidenceRefs, productRef, reason, sourceProduct };
    const confirm = yield* Schema.decodeUnknownEffect(ConfirmVariantCombinationPayloadSchema)({
      ...stated,
      expectedAxisRevision: 1,
      expectedVariantRevision: 1,
      variantRef,
    });
    const text = yield* Schema.decodeUnknownEffect(SetProductLocalizedFactsPayloadSchema)({
      ...stated,
      expectedRevision: 0,
      facts: { name: 'Vrut' },
      locale: 'cs-CZ',
    });
    const measure = yield* Schema.decodeUnknownEffect(SetProductUnitTargetDivisibilityPayloadSchema)({
      divisible: false,
      evidenceRefs,
      expectedSources: {
        product: { resourceRef: productRef, revision: 2 },
        variant: { resourceRef: variantRef, revision: 2 },
      },
      reason,
      sourceProduct,
      target: { targetId: variantId, targetType: VARIANT, tenantId, unit: unitRef },
    });
    const decide = yield* Schema.decodeUnknownEffect(DecideProductTypeUnnecessaryPayloadSchema)({
      ...stated,
      decisionState: 'CONFIRMED',
      expectedAxisRevision: 1,
      expectedDecisionRevision: 0,
      expectedProductRevision: 1,
      expectedValueRevisionTokens: [],
      expectedVariantRevisionTokens: [`${variantId}:2`],
      structuredAttributesRequired: false,
      variantAxesRequired: false,
    });
    assert(confirm.sourceProduct !== undefined && text.facts.name !== undefined);
    const item: SourceProductReadinessItem = {
      actionInvocationId: randomUUID(),
      command: {
        divisible: false,
        evidenceRefs: confirm.evidenceRefs,
        expectedProductRevision: decide.expectedProductRevision,
        expectedVariantRevision: 1,
        locale: text.locale,
        name: text.facts.name,
        productRef: confirm.productRef,
        reason: confirm.reason,
        sourceProduct: confirm.sourceProduct,
        unitRef: measure.target.unit,
        variantRef: confirm.variantRef,
      },
      itemKey: label,
    };
    /** The six steps as the Actions of today take them, each in a call of its own. */
    const steps = [
      {
        command: {
          axes: [],
          classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
          expectedAxisRevision: 0,
          productRef,
          reason,
          sourceProduct,
        },
        step: 'AXES',
      },
      {
        command: { ...stated, expectedAxisRevision: 1, expectedVariantRevision: 1, variantRef },
        step: 'CONFIRM',
      },
      { command: { ...stated, expectedRevision: 0, facts: { name: 'Vrut' }, locale: 'cs-CZ' }, step: 'NAME' },
      {
        command: { expectedRevision: 1, productRef, reason, sourceProduct, targetLifecycle: 'ACTIVE' },
        step: 'ACTIVATE',
      },
      {
        command: {
          divisible: false,
          evidenceRefs,
          expectedSources: {
            product: { resourceRef: productRef, revision: 2 },
            variant: { resourceRef: variantRef, revision: 2 },
          },
          reason,
          sourceProduct,
          target: { targetId: variantId, targetType: VARIANT, tenantId, unit: unitRef },
        },
        step: 'UNIT',
      },
      {
        command: {
          ...stated,
          decisionState: 'CONFIRMED',
          expectedAxisRevision: 1,
          expectedDecisionRevision: 0,
          expectedProductRevision: 2,
          expectedValueRevisionTokens: [],
          expectedVariantRevisionTokens: [`${variantId}:2`],
          structuredAttributesRequired: false,
          variantAxesRequired: false,
        },
        step: 'UNTYPED',
      },
    ];
    return { item, productId: productRef.resourceId, steps, variantId };
  });
  type Draft = Effect.Success<ReturnType<typeof draft>>;
  const stepByStep = ({ steps }: Draft) =>
    Effect.forEach(
      steps,
      (payload) =>
        run(prepareSourceProductsBulkAction, { items: [{ itemKey: payload.step, payload }] }).pipe(
          Effect.map(({ items }) => items[0]),
        ),
      { concurrency: 1 },
    );
  const inScope = <Value, Failure, Requirements>(
    use: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
  ) =>
    executor.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(use)),
    );
  const together = (drafts: readonly Draft[]) =>
    inScope((transaction) =>
      sourceProductReadinessPersistenceForScope(transaction, scope).completeUntouched(drafts.map(({ item }) => item)),
    ).pipe(withUnrecordedStaffWrites);

  const tables = yield* admin.execute<{ column: string; name: string }>(
    sql`select c.table_name as name,
        case when bool_or(c.column_name = 'product_id') then 'product_id' else 'variant_id' end as "column"
      from information_schema.columns c
      join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'catalog' and c.column_name in ('product_id', 'variant_id') and t.table_type = 'BASE TABLE'
        and exists (select from information_schema.columns o where o.table_schema = 'catalog'
          and o.table_name = c.table_name and o.column_name = 'tenant_id')
      group by c.table_name order by c.table_name`,
    'objects',
  );
  /**
   * Every Catalog row of a Product or of its Variant, without what differs between any two Products: their ids, the
   * instants, the ids of the calls and what is derived from the source record.
   */
  const rowsOf = ({ productId, variantId }: Draft) =>
    admin
      .execute<{ held: string; name: string }>(
        sql
          .join(
            tables.map(({ column, name }) => {
              const own = column === 'product_id' ? productId : variantId;
              return sql`select ${name}::text as name, (select coalesce(jsonb_object_agg(entry.key, entry.value), '{}')
                from jsonb_each(to_jsonb(held)) entry where entry.key !~ '(_at|_id|record_id|invocation_id|fingerprint)$'
                and entry.key not in ('combination_key', 'epoch', 'impact_seq', 'record_id'))::text as held
                from ${sql.identifier('catalog')}.${sql.identifier(name)} held
                where held.tenant_id = ${tenantId}::uuid and held.${sql.identifier(column)} = ${own}::uuid`;
            }),
            sql` union all `,
          )
          .append(sql` order by 1, 2`),
        'objects',
      )
      .pipe(Effect.map((rows) => rows.map(({ held, name }) => [name, held.replaceAll(variantId, 'variant')] as const)));
  const combinationOf = ({ variantId }: Draft) =>
    admin
      .execute<{ key: string }>(
        sql`select combination_key as key from catalog.product_variants where variant_id = ${variantId}::uuid`,
        'objects',
      )
      .pipe(Effect.map(([row]) => row?.key));
  return { admin, combinationOf, draft, rowsOf, stepByStep, tenantId, together };
});

const changedOf = (answers: readonly ({ readonly outcome: string } | undefined)[]) =>
  answers.map((answer) =>
    answer !== undefined && 'result' in answer ? JSON.stringify(answer.result).includes('"changed":true') : answer,
  );

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('leaves the rows the six steps leave, which PostgreSQL accepts at the commit', () =>
    Effect.scoped(
      Effect.gen(function* sameRows() {
        const { combinationOf, draft, rowsOf, stepByStep, together } = yield* readinessFixture();
        const stepped = yield* draft('STEPPED');
        const joined = yield* Effect.forEach(['ONE', 'TWO', 'THREE'], draft, { concurrency: 1 });
        expect(changedOf(yield* stepByStep(stepped))).toEqual(stepped.steps.map(() => true));
        const answers = yield* together(joined);
        expect([...answers.keys()]).toEqual(['ONE', 'TWO', 'THREE']);
        const expected = yield* rowsOf(stepped);
        expect(expected.length).toBeGreaterThan(10);
        for (const product of joined) {
          expect(yield* rowsOf(product)).toEqual(expected);
          // The combination is derived from the source record, so each Product has its own; it is the one answered.
          expect(answers.get(product.item.itemKey)?.confirmed.combinationKey).toBe(yield* combinationOf(product));
        }
        expect(new Set(yield* Effect.forEach(joined, combinationOf, { concurrency: 1 })).size).toBe(3);
      }),
    ),
  );

  suite.effect('is adopted by each of the six steps, and leaves a Product already prepared as it is', () =>
    Effect.scoped(
      Effect.gen(function* adopted() {
        const { draft, rowsOf, stepByStep, together } = yield* readinessFixture();
        const product = yield* draft('RESUMED');
        const partly = yield* draft('PARTLY');
        yield* together([product]);
        const held = yield* rowsOf(product);
        // The reply was lost: a new call finds no untouched draft and the steps change nothing.
        expect((yield* together([product])).size).toBe(0);
        expect(changedOf(yield* stepByStep(product))).toEqual(product.steps.map(() => false));
        expect(yield* rowsOf(product)).toEqual(held);

        // A draft whose first step is done is left to the steps, which finish it.
        yield* stepByStep({ ...partly, steps: partly.steps.slice(0, 1) });
        const before = yield* rowsOf(partly);
        expect((yield* together([partly])).size).toBe(0);
        expect(yield* rowsOf(partly)).toEqual(before);
        expect(changedOf(yield* stepByStep(partly))).toEqual([false, true, true, true, true, true]);
        expect(yield* rowsOf(partly)).toEqual(held);
      }),
    ),
  );

  suite.effect('writes nothing of any Product when one of its rows cannot be written', () =>
    Effect.scoped(
      Effect.gen(function* allOrNothing() {
        const { admin, draft, rowsOf, together } = yield* readinessFixture();
        const products = yield* Effect.forEach(['GOOD', 'BAD'], draft, { concurrency: 1 });
        const before = yield* Effect.forEach(products, rowsOf, { concurrency: 1 });
        const [, bad] = products;
        assert(bad !== undefined);
        const name = `test_readiness_${bad.productId.replaceAll('-', '')}`;
        yield* Effect.acquireRelease(
          admin
            .execute(
              sql.raw(`create function catalog.${name}() returns trigger language plpgsql as $$ begin
                if new.product_id = '${bad.productId}'::uuid then raise exception 'refused'; end if; return new; end $$`),
              'objects',
            )
            .pipe(
              Effect.andThen(
                // The last table the completion writes.
                admin.execute(
                  sql.raw(`create trigger ${name} before insert on catalog.product_type_untyped_decisions
                    for each row execute function catalog.${name}()`),
                  'objects',
                ),
              ),
            ),
          () => admin.execute(sql.raw(`drop function catalog.${name}() cascade`), 'objects').pipe(Effect.orDie),
        );
        expect(yield* together(products).pipe(Effect.flip)).toBeInstanceOf(CatalogPersistenceUnavailable);
        expect(yield* Effect.forEach(products, rowsOf, { concurrency: 1 })).toEqual(before);
      }),
    ),
  );
});
