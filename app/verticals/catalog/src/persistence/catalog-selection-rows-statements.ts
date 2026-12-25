/*
 * The three statements one load of the selection rows runs, whatever the number of selections. They only bring rows;
 * `catalog-selection-rows-load.ts` decides which questions the rows answer.
 *
 * READ COMMITTED gives every statement its own snapshot, and a statement that waits for a row lock still reads every
 * other row as of its start. So the locks are taken by a statement of their own, and the facts that must be at least as
 * new as those locks are read by the next one.
 */
import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { DateTime, Effect } from 'effect';

import {
  attributeDefinitionRevisions,
  attributeDefinitions,
  attributeValueItems,
  attributeValueRevisions,
  attributeValueSets,
  controlledAttributeValueRevisions,
  controlledAttributeValues,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productConfigurationDefinitions,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypeUntypedDecisions,
  productTypes,
  productUnitRuleRevisions,
  productUnits,
  productVariantAxes,
  productVariantAxisAllowanceEvents,
  productVariantAxisAllowedValues,
  productVariantAxisEvents,
  productVariants,
  products,
  setCompositions,
  variantUnitDivisibility,
} from '../database/schema.ts';
import { catalogSearchFamilyStatement } from './catalog-search-family-envelope.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/** An identity and the revision of it that is wanted. */
export type RevisionPair = readonly [string, number];

/** The asked Products with those of the asked Variants, and the Set Compositions, each of them owns. */
export const selectionTargetRows = (
  transaction: ScopedTransaction,
  tenantId: string,
  productIds: readonly string[],
  variantIds: readonly string[],
) =>
  transaction
    .select({
      lifecycleState: products.lifecycleState,
      productId: products.productId,
      set: setCompositions,
      variant: productVariants,
    })
    .from(products)
    .leftJoin(
      productVariants,
      and(
        eq(productVariants.tenantId, products.tenantId),
        eq(productVariants.productId, products.productId),
        inArray(productVariants.variantId, [...variantIds]),
      ),
    )
    .leftJoin(
      setCompositions,
      and(eq(setCompositions.tenantId, products.tenantId), eq(setCompositions.productId, products.productId)),
    )
    .where(and(eq(products.tenantId, tenantId), inArray(products.productId, [...productIds])));

/**
 * The first locking reads of an assessment, for each Product in identity order: the Product, its Product Type
 * assignment, the Type and its Current revision. Each lateral step names the row the step before it locked, so a
 * Product's rows are locked in the order the rules lock them. The rows stay locked until the transaction ends.
 */
export const lockedSelectionRows = (
  transaction: ScopedTransaction,
  tenantId: string,
  productIds: readonly string[],
) => {
  const product = transaction
    .select()
    .from(products)
    .where(and(eq(products.tenantId, tenantId), inArray(products.productId, [...productIds])))
    .orderBy(asc(products.productId))
    .for('share')
    .as('product');
  const assignment = transaction
    .select()
    .from(productTypeAssignments)
    .where(and(eq(productTypeAssignments.tenantId, tenantId), eq(productTypeAssignments.productId, product.productId)))
    .for('share')
    .as('assignment');
  const type = transaction
    .select()
    .from(productTypes)
    .where(and(eq(productTypes.tenantId, tenantId), eq(productTypes.productTypeId, assignment.productTypeId)))
    .for('share')
    .as('type');
  const revision = transaction
    .select()
    .from(productTypeRevisions)
    .where(
      and(
        eq(productTypeRevisions.tenantId, tenantId),
        eq(productTypeRevisions.productTypeId, type.productTypeId),
        eq(productTypeRevisions.revision, type.currentRevision),
      ),
    )
    .for('share')
    .as('revision');
  return transaction
    .select()
    .from(product)
    .leftJoinLateral(assignment, sql`true`)
    .leftJoinLateral(type, sql`true`)
    .leftJoinLateral(revision, sql`true`);
};

/** The columns of `r`, a row of `table`, under their property names. A numeric travels as its exact text. */
const columnsOf = (table: PgTable): SQL =>
  sql.raw(
    Object.entries<PgColumn>(getTableColumns(table))
      .map(([key, column]) => `r."${column.name}"${column.getSQLType() === 'numeric' ? '::text' : ''} as "${key}"`)
      .join(', '),
  );

const columns = {
  allowanceEvents: columnsOf(productVariantAxisAllowanceEvents),
  allowedValues: columnsOf(productVariantAxisAllowedValues),
  applicability: columnsOf(productAttributeApplicability),
  applicabilityRevisions: columnsOf(productAttributeApplicabilityRevisions),
  axes: columnsOf(productVariantAxes),
  axisEvents: columnsOf(productVariantAxisEvents),
  configurations: columnsOf(productConfigurationDefinitions),
  definitionRevisions: columnsOf(attributeDefinitionRevisions),
  definitions: columnsOf(attributeDefinitions),
  divisibility: columnsOf(variantUnitDivisibility),
  items: columnsOf(attributeValueItems),
  revisions: columnsOf(attributeValueRevisions),
  rules: columnsOf(productTypeRevisionAttributes),
  sets: columnsOf(attributeValueSets),
  unitRules: columnsOf(productUnitRuleRevisions),
  units: columnsOf(productUnits),
  untypedDecisions: columnsOf(productTypeUntypedDecisions),
  vocabulary: columnsOf(controlledAttributeValues),
  vocabularyRevisions: columnsOf(controlledAttributeValueRevisions),
};

/** A stored row as JSON carries it: an instant is its text. */
type Stored<Row> = { readonly [Key in keyof Row]: Row[Key] extends Date ? string : Row[Key] };

interface StoredFacts {
  readonly allowanceEvents: readonly Stored<typeof productVariantAxisAllowanceEvents.$inferSelect>[];
  readonly allowedValues: (typeof productVariantAxisAllowedValues.$inferSelect)[];
  readonly applicability: readonly Stored<typeof productAttributeApplicability.$inferSelect>[];
  readonly applicabilityRevisions: readonly Stored<typeof productAttributeApplicabilityRevisions.$inferSelect>[];
  readonly assigned: readonly { readonly productId: string }[];
  readonly axes: (typeof productVariantAxes.$inferSelect)[];
  readonly axisEvents: readonly Stored<typeof productVariantAxisEvents.$inferSelect>[];
  readonly configurations: readonly Stored<typeof productConfigurationDefinitions.$inferSelect>[];
  readonly definitionRevisions: readonly Stored<typeof attributeDefinitionRevisions.$inferSelect>[];
  readonly definitions: readonly Stored<typeof attributeDefinitions.$inferSelect>[];
  readonly divisibility: (typeof variantUnitDivisibility.$inferSelect)[];
  readonly items: (typeof attributeValueItems.$inferSelect)[];
  readonly revisions: readonly Stored<typeof attributeValueRevisions.$inferSelect>[];
  readonly rules: (typeof productTypeRevisionAttributes.$inferSelect)[];
  readonly sets: readonly Stored<typeof attributeValueSets.$inferSelect>[];
  readonly unitRules: readonly Stored<typeof productUnitRuleRevisions.$inferSelect>[];
  readonly units: readonly Stored<typeof productUnits.$inferSelect>[];
  readonly untypedDecisions: readonly Stored<typeof productTypeUntypedDecisions.$inferSelect>[];
  readonly vocabulary: readonly Stored<typeof controlledAttributeValues.$inferSelect>[];
  readonly vocabularyRevisions: readonly Stored<typeof controlledAttributeValueRevisions.$inferSelect>[];
}

const instant = (text: string) => DateTime.toDateUtc(DateTime.makeUnsafe(text));
const recorded = <Row extends Stored<{ readonly recordedAt: Date }>>({ recordedAt, ...row }: Row) => ({
  ...row,
  recordedAt: instant(recordedAt),
});
const effective = <Row extends Stored<{ readonly effectiveAt: Date }>>({ effectiveAt, ...row }: Row) => ({
  ...row,
  effectiveAt: instant(effectiveAt),
});
const updated = <Row extends Stored<{ readonly updatedAt: Date }>>({ updatedAt, ...row }: Row) => ({
  ...row,
  updatedAt: instant(updatedAt),
});
const created = <Row extends Stored<{ readonly createdAt: Date }>>({ createdAt, ...row }: Row) => ({
  ...row,
  createdAt: instant(createdAt),
});

const rowsWithInstants = (facts: StoredFacts) => ({
  ...facts,
  allowanceEvents: facts.allowanceEvents.map((row) => recorded(row)),
  applicability: facts.applicability.map((row) => updated(row)),
  applicabilityRevisions: facts.applicabilityRevisions.map((row) => recorded(row)),
  axisEvents: facts.axisEvents.map((row) => recorded(row)),
  configurations: facts.configurations.map((row) => created(row)),
  definitionRevisions: facts.definitionRevisions.map((row) => recorded(effective(row))),
  definitions: facts.definitions.map((row) => updated(created(row))),
  revisions: facts.revisions.map((row) => recorded(row)),
  sets: facts.sets.map((row) => updated(row)),
  unitRules: facts.unitRules.map((row) => recorded(row)),
  units: facts.units.map((row) => created(row)),
  untypedDecisions: facts.untypedDecisions.map((row) => recorded(row)),
  vocabulary: facts.vocabulary.map((row) => updated(created(row))),
  vocabularyRevisions: facts.vocabularyRevisions.map((row) => recorded(effective(row))),
});

/** The whole stored rows of every further fact of an assessment, each table's in the order the rules expect. */
export type SelectionFacts = ReturnType<typeof rowsWithInstants>;

/**
 * Every further fact of the assessed Products and Variants, from one snapshot: whole rows, each table's under a name
 * of its own. A row that names another by identity and revision, and a missing one, are thus observed together.
 */
export const readSelectionFacts = Effect.fn('CatalogSelectionRows.readFacts')(function* readSelectionFacts(
  transaction: ScopedTransaction,
  tenantId: string,
  {
    productIds,
    typeRevisions,
    variantIds,
  }: {
    readonly productIds: readonly string[];
    /** The locked Current Product Type revisions. */
    readonly typeRevisions: readonly RevisionPair[];
    readonly variantIds: readonly string[];
  },
) {
  const own = sql`r.tenant_id = ${tenantId}::uuid`;
  const ofProducts = sql`${own} and r.product_id = any(${sql.param(productIds)}::uuid[])`;
  const shared = sql`with value_set as (
      select r.* from ${attributeValueSets} r where ${ofProducts}
    ), value_item as (
      select r.* from ${attributeValueItems} r
      where ${own} and r.attribute_value_set_id in (select attribute_value_set_id from value_set)
    ), vocabulary as (
      select r.* from ${controlledAttributeValues} r
      where ${own} and r.controlled_attribute_value_id in (select controlled_attribute_value_id from value_item)
    ), axis as (
      select r.* from ${productVariantAxes} r where ${ofProducts}
    ), allowance_event as (
      select r.* from ${productVariantAxisAllowanceEvents} r where ${ofProducts}
    ), applicability as (
      select r.* from ${productAttributeApplicability} r where ${ofProducts}
    ), type_rule as (
      select r.* from ${productTypeRevisionAttributes} r
      where ${own} and (r.product_type_id, r.revision) in (
        select type_id, revision from unnest(
          ${sql.param(typeRevisions.map(([typeId]) => typeId))}::uuid[],
          ${sql.param(typeRevisions.map(([, revision]) => revision))}::integer[]
        ) as locked(type_id, revision))
    ), definition as (
      select r.* from ${attributeDefinitions} r
      where ${own} and r.attribute_definition_id in (
        select attribute_definition_id from value_set
        union select attribute_definition_id from axis
        union select attribute_definition_id from type_rule)
    ), divisibility as (
      select r.* from ${variantUnitDivisibility} r
      where ${own} and r.variant_id = any(${sql.param(variantIds)}::uuid[])
    ), unit as (
      select r.* from ${productUnits} r where ${own} and r.unit_id in (select unit_id from divisibility)
    )`;
  const { statement } = catalogSearchFamilyStatement(
    {
      allowanceEvents: sql`select ${columns.allowanceEvents} from allowance_event r order by r.allowance_revision desc`,
      allowedValues: sql`select ${columns.allowedValues} from ${productVariantAxisAllowedValues} r
        where ${own} and (r.product_id, r.attribute_definition_id, r.allowance_revision) in (
          select product_id, attribute_definition_id, max(allowance_revision) from allowance_event
          group by product_id, attribute_definition_id)`,
      applicability: sql`select ${columns.applicability} from applicability r`,
      applicabilityRevisions: sql`select ${columns.applicabilityRevisions}
        from ${productAttributeApplicabilityRevisions} r
        where ${own} and (r.product_id, r.attribute_definition_id, r.revision) in (
          select product_id, attribute_definition_id, current_revision from applicability)`,
      assigned: sql`select r.product_id as "productId" from ${productTypeAssignments} r where ${ofProducts}`,
      axes: sql`select ${columns.axes} from axis r order by r.product_id, r.ordinal`,
      axisEvents: sql`select ${columns.axisEvents} from ${productVariantAxisEvents} r
        where ${ofProducts} order by r.axis_revision desc`,
      configurations: sql`select ${columns.configurations} from ${productConfigurationDefinitions} r where ${ofProducts}`,
      definitionRevisions: sql`select ${columns.definitionRevisions} from ${attributeDefinitionRevisions} r
        where ${own} and (r.attribute_definition_id, r.revision) in (
          select attribute_definition_id, current_revision from definition
          union select attribute_definition_id, definition_revision from axis)`,
      definitions: sql`select ${columns.definitions} from definition r`,
      divisibility: sql`select ${columns.divisibility} from divisibility r`,
      items: sql`select ${columns.items} from value_item r order by r.attribute_value_set_id, r.ordinal`,
      revisions: sql`select ${columns.revisions} from ${attributeValueRevisions} r
        where ${own} and (r.attribute_value_set_id, r.revision) in (
          select attribute_value_set_id, current_revision from value_set)`,
      rules: sql`select ${columns.rules} from type_rule r order by r.attribute_definition_id, r.level`,
      sets: sql`select ${columns.sets} from value_set r order by r.attribute_value_set_id`,
      unitRules: sql`select ${columns.unitRules} from ${productUnitRuleRevisions} r
        where ${own} and (r.unit_id, r.revision) in (select unit_id, current_rule_revision from unit)`,
      units: sql`select ${columns.units} from unit r`,
      untypedDecisions: sql`select ${columns.untypedDecisions} from ${productTypeUntypedDecisions} r
        where ${ofProducts} order by r.decision_revision desc`,
      vocabulary: sql`select ${columns.vocabulary} from vocabulary r`,
      vocabularyRevisions: sql`select ${columns.vocabularyRevisions} from ${controlledAttributeValueRevisions} r
        where ${own} and (r.controlled_attribute_value_id, r.revision) in (
          select controlled_attribute_value_id, current_revision from vocabulary)`,
    },
    shared,
  );
  const rows = yield* transaction
    .select({ families: sql<StoredFacts>`selection_facts.families` })
    .from(sql`(${statement}) as selection_facts`);
  return rows.map(({ families }) => rowsWithInstants(families));
});
