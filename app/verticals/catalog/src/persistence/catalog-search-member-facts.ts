import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchPublicUsesSchema,
} from '@app/catalog-selection-contracts/catalog-search-member';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { AttributeDefinitionSchema, AttributeValueSchema } from '../../shared/domain/attribute-values.ts';
import { assessPackageOption } from '../../shared/domain/package-option.ts';
import {
  attributeDefinitionRevisions,
  attributeDefinitions,
  attributeValueItems,
  attributeValueRevisions,
  attributeValueSets,
  controlledAttributeValueRevisions,
  controlledAttributeValues,
  packageContentRevisions,
  packageDefinitions,
  packageOptionRoleRevisions,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypes,
  productUnits,
  productVariantAxes,
  productVariantAxisAllowanceEvents,
  productVariantAxisAllowedValues,
  productVariantAxisEvents,
  productVariantRevisions,
  productVariants,
  products,
  variantLocalizedFactRevisions,
  variantLocalizedFacts,
} from '../database/schema.ts';
import {
  allowedValueKeyHash,
  effectiveItemToAttributeValue,
  effectiveValueItemKeyHash,
  recordedVariantCombinationKey,
} from './variant-axis-persistence.ts';
import type { CurrentVariantAxisValue } from './variant-axis-persistence.ts';

const active = 'ACTIVE';
const set = 'SET';
const variant = 'VARIANT';
const product = 'PRODUCT';
const controlled = 'CONTROLLED';
const measurement = 'MEASUREMENT';
const catalog = 'commerce.catalog';
const packageLevel = 'PACKAGE_LEVEL';
const selectableOption = 'SELECTABLE_OPTION';
const unverified = 'UNVERIFIED';
const verified = 'VERIFIED';
const removed = 'REMOVED';
const draft = 'DRAFT';
const retired = 'RETIRED';
const variantType = 'commerce.catalog.variant';
const productType = 'commerce.catalog.product';
const packageType = 'commerce.catalog.package-definition';

const attributeDefinitionType = 'commerce.catalog.attribute-definition';
const productUnitType = 'commerce.catalog.product-unit';

export interface CatalogSearchMemberPage {
  readonly asOf: DateTime.Utc;
  readonly locale: string;
  readonly productIds: readonly string[];
  readonly tenantId: string;
}

/** A fixed number of bounded statements for one already-admitted owner page. */
export const catalogSearchMemberStatements = ({ asOf, locale, productIds, tenantId }: CatalogSearchMemberPage) => {
  const at = sql`${DateTime.formatIso(asOf)}::timestamptz`;
  const snapshotValues = sql`snapshot.value_snapshot -> 'values'`;
  const snapshotAmount = sql`(${snapshotValues}) -> i.ordinal -> 'amount'`;
  const liveVariant = sql`exists (
    select 1 from ${productVariants} v
    join ${products} p using (tenant_id, product_id)
    where (v.tenant_id, v.product_id, v.variant_id) = (r.tenant_id, r.product_id, r.variant_id)
      and v.lifecycle_state = ${active} and p.lifecycle_state = ${active}
  )`;
  const page = sql`(r.tenant_id, r.product_id) = ANY(
    select ${tenantId}::uuid, unnest(${sql.param(productIds)}::uuid[])
  )`;
  return {
    allowances: sql`
      select r.tenant_id as "tenantId", r.product_id as "productId",
        r.attribute_definition_id as "attributeDefinitionId", h.axis_revision as "axisRevision",
        h.definition_revision as "definitionRevision", h.allowance_revision as "allowanceRevision",
        h.value_count as "valueCount", a.value_key as "valueKey", a.value_snapshot as "valueSnapshot"
      from ${productVariantAxes} r
      join lateral (
        select e.* from ${productVariantAxisAllowanceEvents} e
        where (e.tenant_id, e.product_id, e.attribute_definition_id) = (r.tenant_id, r.product_id, r.attribute_definition_id)
        order by e.allowance_revision desc limit 1
      ) h on true
      left join ${productVariantAxisAllowedValues} a
        on (a.tenant_id, a.product_id, a.attribute_definition_id, a.allowance_revision, a.axis_revision) =
           (h.tenant_id, h.product_id, h.attribute_definition_id, h.allowance_revision, h.axis_revision)
      where ${page}`,
    axes: sql`
      select r.tenant_id as "tenantId", r.product_id as "productId", r.ordinal,
        r.attribute_definition_id as "attributeDefinitionId", r.axis_revision as "axisRevision",
        dh.current_revision as "definitionHeadRevision", r.definition_revision as "definitionRevision",
        d.value_kind as "valueKind", d.multiplicity,
        case when r.definition_revision = dh.current_revision then jsonb_strip_nulls(jsonb_build_object(
          'label', dh.name, 'levels', dh.applicable_levels, 'meaning', dh.meaning,
          'measurement', case when dh.value_kind = 'MEASUREMENT' then jsonb_build_object(
            'canonicalUnit', dh.canonical_unit, 'decimalPlaces', dh.decimal_places,
            'maximum', dh.maximum_value, 'minimum', dh.minimum_value, 'quantity', dh.measured_quantity
          ) end,
          'multiplicity', dh.multiplicity,
          'ref', jsonb_build_object('moduleId', ${catalog}::text, 'resourceId', r.attribute_definition_id,
            'resourceType', ${attributeDefinitionType}::text, 'tenantId', r.tenant_id),
          'specialStates', array_remove(array[
            case when dh.allows_unknown = 1 then 'UNKNOWN' end,
            case when dh.allows_none = 1 then 'NONE' end,
            case when dh.allows_not_applicable = 1 then 'NOT_APPLICABLE' end
          ], null),
          'valueKind', dh.value_kind
        )) end as "currentDefinition",
        (d.revision is not null and d.effective_at <= ${at}
          and d.applicable_levels @> array[${variant}]::text[]
          and r.definition_revision > 0 and r.definition_revision <= dh.current_revision
          and (r.definition_revision < dh.current_revision
            or (d.revision = dh.current_revision
              and (dh.allows_none, dh.allows_not_applicable, dh.allows_unknown, dh.applicable_levels,
                  dh.canonical_unit, dh.controlled_value_kind, dh.decimal_places, dh.maximum_value,
                  dh.meaning, dh.measured_quantity, dh.minimum_value, dh.multiplicity,
                  dh.name, dh.value_kind) is not distinct from
                 (d.allows_none, d.allows_not_applicable, d.allows_unknown, d.applicable_levels,
                  d.canonical_unit, d.controlled_value_kind, d.decimal_places, d.maximum_value,
                  d.meaning, d.measured_quantity, d.minimum_value, d.multiplicity,
                  d.name, d.value_kind)))
          and pt.revision is not null and pt.effective_at <= ${at} and app_revision.variant_level is true
          and vr.attribute_definition_id is not null) is true as complete,
        (d.applicable_levels @> array[${product}]::text[]
          and pr.attribute_definition_id is not null) is true as inheritable
      from ${productVariantAxes} r
      left join ${attributeDefinitions} dh using (tenant_id, attribute_definition_id)
      left join ${attributeDefinitionRevisions} d
        on (d.tenant_id, d.attribute_definition_id, d.revision) = (r.tenant_id, r.attribute_definition_id, r.definition_revision)
      left join ${productTypeAssignments} a
        on (a.tenant_id, a.product_id) = (r.tenant_id, r.product_id)
      left join ${productTypes} t on (t.tenant_id, t.product_type_id) = (r.tenant_id, a.product_type_id)
      left join ${productTypeRevisions} pt
        on (pt.tenant_id, pt.product_type_id, pt.revision) = (r.tenant_id, a.product_type_id, t.current_revision)
      left join ${productTypeRevisionAttributes} vr
        on (vr.tenant_id, vr.product_type_id, vr.revision, vr.attribute_definition_id, vr.level) =
           (r.tenant_id, a.product_type_id, pt.revision, r.attribute_definition_id, ${variant})
      left join ${productTypeRevisionAttributes} pr
        on (pr.tenant_id, pr.product_type_id, pr.revision, pr.attribute_definition_id, pr.level) =
           (r.tenant_id, a.product_type_id, pt.revision, r.attribute_definition_id, ${product})
      left join ${productAttributeApplicability} app
        on (app.tenant_id, app.product_id, app.attribute_definition_id) = (r.tenant_id, r.product_id, r.attribute_definition_id)
      left join ${productAttributeApplicabilityRevisions} app_revision
        on (app_revision.tenant_id, app_revision.product_id, app_revision.attribute_definition_id,
            app_revision.revision, app_revision.variant_level, app_revision.product_level) =
           (r.tenant_id, r.product_id, r.attribute_definition_id, app.current_revision, app.variant_level, app.product_level)
      where ${page}`,
    axisHeads: sql`
      select distinct on (r.tenant_id, r.product_id) r.tenant_id as "tenantId", r.product_id as "productId",
        r.axis_revision as "axisRevision", r.attribute_definition_ids as "definitionIds",
        r.attribute_definition_revisions as "definitionRevisions"
      from ${productVariantAxisEvents} r where ${page}
      order by r.tenant_id, r.product_id, r.axis_revision desc`,
    localized: sql`
      select r.tenant_id as "tenantId", r.product_id as "productId", r.variant_id as "variantId",
        r.current_revision as revision, r.locale, r.name, r.description, r.state,
        (h.revision is not null and h.state = r.state and h.name is not distinct from r.name
          and h.description is not distinct from r.description) is true as complete
      from ${variantLocalizedFacts} r
      left join ${variantLocalizedFactRevisions} h
        on (h.tenant_id, h.product_id, h.variant_id, h.locale, h.revision) =
           (r.tenant_id, r.product_id, r.variant_id, r.locale, r.current_revision)
      where ${page} and ${liveVariant} and r.locale = ${locale}`,
    packages: sql`
      with page_definitions as (
        select r.* from ${packageDefinitions} r where ${page} and ${liveVariant}
      ), ordered_history as (
        select h.tenant_id, h.product_id, h.variant_id, h.package_definition_id,
          h.revision, h.effective_at, r.current_revision,
          row_number() over definition_order as history_position,
          lag(h.effective_at) over definition_order as previous_at
        from ${packageContentRevisions} h
        join page_definitions r using (tenant_id, product_id, variant_id, package_definition_id)
        window definition_order as (
          partition by h.tenant_id, h.product_id, h.variant_id, h.package_definition_id order by h.revision
        )
      ), history as (
        select tenant_id, product_id, variant_id, package_definition_id, (
          bool_and(revision = history_position and isfinite(effective_at)
            and (previous_at is null or previous_at < effective_at))
          and bool_or(revision = current_revision)
          and count(*) filter (where revision > current_revision) <= 1
        ) is true as complete,
          max(revision) filter (where effective_at <= ${at}) as effective_revision,
          min(effective_at) filter (where effective_at > ${at}) as next_at
        from ordered_history group by tenant_id, product_id, variant_id, package_definition_id
      )
      select r.tenant_id as "tenantId", r.product_id as "productId", r.variant_id as "variantId",
        r.package_definition_id as "definitionId", r.lifecycle_state as lifecycle,
        r.current_revision as "currentRevision", r.option_state as "optionState",
        c.revision, c.lifecycle_state as "contentLifecycle", c.unit_resource_type as "unitResourceType",
        u.lifecycle_state as "unitLifecycle", history.complete is true as "historyComplete",
        extract(epoch from history.next_at)::double precision * 1000 as "nextContentMillis",
        extract(epoch from o.effective_at)::double precision * 1000 as "roleEffectiveAtMillis",
        o.revision as "roleRevision", o.state as "roleState", o.content_revision as "roleContentRevision",
        o.independently_requested as "independentlyRequested", o.loose_units_substitutable as "looseUnitsSubstitutable"
      from page_definitions r
      left join history using (tenant_id, product_id, variant_id, package_definition_id)
      left join ${packageContentRevisions} c
        on (c.tenant_id, c.product_id, c.variant_id, c.package_definition_id, c.revision) =
           (r.tenant_id, r.product_id, r.variant_id, r.package_definition_id, history.effective_revision)
      left join ${productUnits} u
        on (u.tenant_id, u.unit_id) = (c.tenant_id, c.unit_resource_id)
          and c.unit_resource_type = ${productUnitType}
      left join ${packageOptionRoleRevisions} o
        on (o.tenant_id, o.product_id, o.variant_id, o.package_definition_id, o.revision) =
           (r.tenant_id, r.product_id, r.variant_id, r.package_definition_id, r.current_option_revision)`,
    values: sql`
      select r.tenant_id as "tenantId", r.product_id as "productId", r.variant_id as "variantId",
        r.attribute_definition_id as "attributeDefinitionId", r.attribute_value_set_id as "attributeValueSetId",
        r.current_state as state, r.current_revision as revision,
        (${snapshotValues}) -> i.ordinal as "snapshotElement",
        case when jsonb_typeof(${snapshotValues}) = 'array'
          then jsonb_array_length(${snapshotValues}) end as "snapshotLength",
        (snapshot.change_kind = r.current_state and case when i.value_kind = ${measurement}
          then jsonb_typeof(${snapshotAmount}) = 'number' and (${snapshotAmount}) = to_jsonb(i.numeric_value)
          else true end) is true as complete,
        i.ordinal, i.value_kind as "valueKind", i.text_value as "textValue", i.numeric_value::text as "numericValue",
        i.unit, i.controlled_attribute_value_id as "controlledAttributeValueId", i.special_state as "specialState",
        cvh.revision as "controlledRevision"
      from ${attributeValueSets} r
      join ${productVariantAxes} a using (tenant_id, product_id, attribute_definition_id)
      left join ${attributeValueRevisions} snapshot
        on (snapshot.tenant_id, snapshot.attribute_value_set_id, snapshot.revision) =
           (r.tenant_id, r.attribute_value_set_id, r.current_revision)
      left join ${attributeValueItems} i
        on (i.tenant_id, i.attribute_value_set_id, i.attribute_definition_id) =
           (r.tenant_id, r.attribute_value_set_id, r.attribute_definition_id)
      left join ${attributeDefinitionRevisions} d
        on (d.tenant_id, d.attribute_definition_id, d.revision) = (a.tenant_id, a.attribute_definition_id, a.definition_revision)
      left join ${controlledAttributeValues} cv
        on (cv.tenant_id, cv.attribute_definition_id, cv.controlled_attribute_value_id) =
           (r.tenant_id, r.attribute_definition_id, i.controlled_attribute_value_id)
           and cv.lifecycle_state in (${active}, ${retired}) and cv.specialization = d.controlled_value_kind
      left join ${controlledAttributeValueRevisions} cvh
        on (cvh.tenant_id, cvh.attribute_definition_id, cvh.controlled_attribute_value_id, cvh.revision,
            cvh.lifecycle_state, cvh.specialization, cvh.name, cvh.meaning) =
           (cv.tenant_id, cv.attribute_definition_id, cv.controlled_attribute_value_id, cv.current_revision,
            cv.lifecycle_state, cv.specialization, cv.name, cv.meaning)
           and cvh.effective_at <= ${at}
      where ${page} and (r.variant_id is null or ${liveVariant})`,
    variants: sql`
      select r.tenant_id as "tenantId", r.product_id as "productId", r.variant_id as "variantId",
        r.current_revision as revision, r.lifecycle_state as lifecycle, p.lifecycle_state as "productLifecycle",
        r.combination_axis_revision as "axisRevision", r.combination_key as "combinationKey",
        (h.revision is not null and h.lifecycle_state = r.lifecycle_state) is true as complete
      from ${productVariants} r
      join ${products} p using (tenant_id, product_id)
      left join ${productVariantRevisions} h
        on (h.tenant_id, h.product_id, h.variant_id, h.revision) =
           (r.tenant_id, r.product_id, r.variant_id, r.current_revision)
      where ${page} and r.lifecycle_state = ${active} and p.lifecycle_state = ${active}`,
  };
};

/**
 * The one page statement of the member facts: every family query of
 * {@link catalogSearchMemberStatements} runs inside it unchanged, and each family's rows travel
 * whole under the family name they were read by. A page therefore reads its member facts in one
 * round trip instead of seven, and every family is still read exactly as its own statement read it.
 */
export const catalogSearchMemberPageStatement = (page: CatalogSearchMemberPage) => {
  const statements = catalogSearchMemberStatements(page);
  const pairs = Object.entries(statements).flatMap(([family, statement]) => [
    sql`${family}`,
    sql`coalesce((select jsonb_agg(to_jsonb(member_family)) from (${statement}) as member_family), '[]'::jsonb)`,
  ]);
  return sql`select jsonb_build_object(${sql.join(pairs, sql.raw(', '))}) as families`;
};

interface ProductKey {
  readonly productId: string;
  readonly tenantId: string;
}
interface VariantKey extends ProductKey {
  readonly variantId: string;
}
interface AxisRow extends ProductKey {
  readonly attributeDefinitionId: string;
  readonly axisRevision: number;
  readonly complete: boolean;
  readonly currentDefinition: unknown;
  readonly definitionHeadRevision: number | null;
  readonly definitionRevision: number | null;
  readonly inheritable: boolean;
  readonly multiplicity: string | null;
  readonly ordinal: number;
  readonly valueKind: string | null;
}
interface AxisHead extends ProductKey {
  readonly axisRevision: number;
  readonly definitionIds: readonly string[];
  readonly definitionRevisions: readonly number[] | null;
}
interface AllowanceRow extends ProductKey {
  readonly allowanceRevision: number;
  readonly attributeDefinitionId: string;
  readonly axisRevision: number;
  readonly definitionRevision: number;
  readonly valueCount: number;
  readonly valueKey: string | null;
  readonly valueSnapshot: unknown;
}
type Item = typeof attributeValueItems.$inferSelect;
interface ValueRow extends Omit<Item, 'ordinal' | 'tenantId' | 'valueKind'>, ProductKey {
  readonly complete: boolean;
  readonly controlledRevision: number | null;
  readonly ordinal: number | null;
  readonly revision: number;
  readonly snapshotElement: unknown;
  readonly snapshotLength: number | null;
  readonly state: string;
  readonly valueKind: string | null;
  readonly variantId: string | null;
}
interface VariantRow extends VariantKey {
  readonly axisRevision: number | null;
  readonly combinationKey: string | null;
  readonly complete: boolean;
  readonly lifecycle: string;
  readonly productLifecycle: string;
  readonly revision: number;
}
interface LocalizedRow extends VariantKey {
  readonly complete: boolean;
  readonly description: string | null;
  readonly locale: string;
  readonly name: string | null;
  readonly revision: number;
  readonly state: string;
}
interface PackageRow extends VariantKey {
  readonly contentLifecycle: string | null;
  readonly currentRevision: number;
  readonly definitionId: string;
  readonly historyComplete: boolean;
  readonly independentlyRequested: boolean | null;
  readonly lifecycle: string;
  readonly looseUnitsSubstitutable: boolean | null;
  readonly nextContentMillis: number | null;
  readonly optionState: string;
  readonly revision: number | null;
  readonly roleContentRevision: number | null;
  readonly roleEffectiveAtMillis: number | null;
  readonly roleRevision: number | null;
  readonly roleState: string | null;
  readonly unitLifecycle: string | null;
  readonly unitResourceType: string | null;
}
export interface CatalogSearchMemberRows {
  readonly allowances: readonly AllowanceRow[];
  readonly axes: readonly AxisRow[];
  readonly axisHeads: readonly AxisHead[];
  readonly localized: readonly LocalizedRow[];
  readonly packages: readonly PackageRow[];
  readonly values: readonly ValueRow[];
  readonly variants: readonly VariantRow[];
}

const readDefinition = Schema.decodeUnknownOption(AttributeDefinitionSchema);
const readValue = Schema.decodeUnknownOption(AttributeValueSchema);
const validRevision = Schema.is(CatalogRevisionNumberSchema);
const keyBy = <T>(rows: readonly T[], key: (row: T) => string) => Map.groupBy(rows, key);
const definitionKey = ({ attributeDefinitionId }: AxisRow | AllowanceRow) => attributeDefinitionId;
const valueKey = ({ attributeDefinitionId, variantId }: ValueRow) => `${variantId ?? ''}:${attributeDefinitionId}`;
const ref = <Type extends string>(resourceType: Type, resourceId: string, tenantId: string) =>
  ({
    moduleId: catalog,
    resourceId,
    resourceType,
    tenantId,
  }) as const;

const allowanceKeys = (axis: AxisRow, rows: readonly AllowanceRow[]) => {
  const [first] = rows;
  if (
    first === undefined ||
    !validRevision(first.allowanceRevision) ||
    !validRevision(first.axisRevision) ||
    first.axisRevision > axis.axisRevision ||
    first.definitionRevision !== axis.definitionRevision ||
    rows.some(
      (row) =>
        row.allowanceRevision !== first.allowanceRevision ||
        row.axisRevision !== first.axisRevision ||
        row.definitionRevision !== first.definitionRevision ||
        row.valueCount !== first.valueCount,
    )
  ) {
    return null;
  }
  if (first.valueCount === 0 && rows.length === 1 && first.valueKey === null) {
    return new Set<string>();
  }
  const keys = new Set<string>();
  for (const row of rows) {
    const value = readValue(row.valueSnapshot, CATALOG_SEARCH_PARSE_OPTIONS);
    if (row.valueKey === null || Option.isNone(value) || allowedValueKeyHash(value.value) !== row.valueKey) {
      return null;
    }
    if (value.value.kind === controlled && value.value.valueRef.tenantId !== axis.tenantId) {
      return null;
    }
    keys.add(row.valueKey);
  }
  return keys.size === rows.length && keys.size === first.valueCount ? keys : null;
};

const readAxes = (rows: readonly AxisRow[], heads: readonly AxisHead[], allowances: readonly AllowanceRow[]) => {
  const [head] = heads;
  if (head === undefined) {
    return rows.length === 0 ? { axes: [], revision: 0 } : null;
  }
  if (
    heads.length !== 1 ||
    !validRevision(head.axisRevision) ||
    rows.length !== head.definitionIds.length ||
    rows.length !== head.definitionRevisions?.length ||
    new Set(head.definitionIds).size !== rows.length
  ) {
    return null;
  }
  const byDefinition = keyBy(allowances, definitionKey);
  const axes = rows
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .map((axis, index) => {
      if (
        !axis.complete ||
        axis.ordinal !== index ||
        axis.axisRevision !== head.axisRevision ||
        axis.attributeDefinitionId !== head.definitionIds[index] ||
        !validRevision(axis.definitionRevision) ||
        axis.definitionRevision !== head.definitionRevisions?.[index] ||
        !validRevision(axis.definitionHeadRevision) ||
        axis.definitionRevision > axis.definitionHeadRevision ||
        (axis.definitionRevision === axis.definitionHeadRevision &&
          Option.isNone(readDefinition(axis.currentDefinition, CATALOG_SEARCH_PARSE_OPTIONS)))
      ) {
        return null;
      }
      const allowanceRows = byDefinition.get(axis.attributeDefinitionId) ?? [];
      const [allowanceHead] = allowanceRows;
      const allowed = allowanceKeys(axis, allowanceRows);
      return allowed === null || allowanceHead === undefined
        ? null
        : {
            ...axis,
            allowanceRevision: allowanceHead.allowanceRevision,
            allowed,
            definitionRevision: axis.definitionRevision,
          };
    });
  return axes.every((axis) => axis !== null) ? { axes, revision: head.axisRevision } : null;
};
type VerifiedAxis = NonNullable<ReturnType<typeof readAxes>>['axes'][number];

const readSet = (rows: readonly ValueRow[]) => {
  const [head] = rows;
  if (head === undefined) {
    return { state: removed } as const;
  }
  if (
    !validRevision(head.revision) ||
    rows.some(
      (row) =>
        !row.complete ||
        row.state !== head.state ||
        row.revision !== head.revision ||
        row.snapshotLength !== head.snapshotLength ||
        row.attributeValueSetId !== head.attributeValueSetId,
    )
  ) {
    return null;
  }
  if (head.state === removed) {
    return rows.length === 1 && head.ordinal === null && head.snapshotLength === 0
      ? ({ state: removed } as const)
      : null;
  }
  if (head.state !== set || rows.length !== head.snapshotLength) {
    return null;
  }
  const items = rows
    .toSorted((a, b) => (a.ordinal ?? -1) - (b.ordinal ?? -1))
    .map((row, index) => {
      const expected = readValue(row.snapshotElement, CATALOG_SEARCH_PARSE_OPTIONS);
      if (
        row.ordinal !== index ||
        row.valueKind === null ||
        Option.isNone(expected) ||
        (row.valueKind === controlled && !validRevision(row.controlledRevision))
      ) {
        return null;
      }
      const item: Item = {
        attributeDefinitionId: row.attributeDefinitionId,
        attributeValueSetId: row.attributeValueSetId,
        controlledAttributeValueId: row.controlledAttributeValueId,
        numericValue: row.numericValue,
        ordinal: row.ordinal,
        specialState: row.specialState,
        tenantId: row.tenantId,
        textValue: row.textValue,
        unit: row.unit,
        valueKind: row.valueKind,
      };
      const value = effectiveItemToAttributeValue(item);
      return value !== undefined && effectiveValueItemKeyHash(item) === allowedValueKeyHash(expected.value)
        ? { controlledRevision: row.controlledRevision, item, value }
        : null;
    });
  return items.every((item) => item !== null) ? ({ head, items, state: set } as const) : null;
};

const axisSelection = (axis: VerifiedAxis, variantId: string, sets: ReadonlyMap<string, readonly ValueRow[]>) => {
  const direct = readSet(sets.get(`${variantId}:${axis.attributeDefinitionId}`) ?? []);
  if (direct === null) {
    return null;
  }
  const inherited = () => (axis.inheritable ? readSet(sets.get(`:${axis.attributeDefinitionId}`) ?? []) : null);
  const chosen = direct.state === set ? direct : inherited();
  if (
    chosen?.state !== set ||
    chosen.items.length === 0 ||
    (axis.multiplicity === 'SINGLE' && chosen.items.length !== 1) ||
    chosen.items.some(
      ({ item }) =>
        (item.valueKind !== axis.valueKind && item.valueKind !== 'SPECIAL') ||
        !axis.allowed.has(effectiveValueItemKeyHash(item)),
    )
  ) {
    return null;
  }
  const selection = {
    attributeDefinitionId: axis.attributeDefinitionId,
    definitionRevision: axis.definitionRevision,
    items: chosen.items.map(({ item }) => item),
    source: chosen.head.variantId === null ? product : variant,
    sourceRevision: chosen.head.revision,
    sourceValueSetRef: { attributeValueSetId: chosen.head.attributeValueSetId, tenantId: axis.tenantId },
  } satisfies CurrentVariantAxisValue;
  return {
    allowanceRevision: axis.allowanceRevision,
    selection,
    values: chosen.items.map(({ controlledRevision, value }) => ({ controlledRevision, value })),
  };
};

const packageFact = (head: PackageRow, at: DateTime.Utc, member: VariantRow) => {
  if (head.lifecycle !== active) {
    return false;
  }
  const contentRevision = head.revision;
  if (!head.historyComplete || !validRevision(head.currentRevision) || !validRevision(contentRevision)) {
    return null;
  }
  if (head.contentLifecycle !== active) {
    return head.contentLifecycle === draft || head.contentLifecycle === retired ? false : null;
  }
  if (head.unitResourceType !== productUnitType) {
    return null;
  }
  const definitionRef = ref(packageType, head.definitionId, head.tenantId);
  const level = { contentRevision, definitionRef, role: packageLevel } as const;
  if (
    head.optionState !== active ||
    head.roleState !== active ||
    head.roleContentRevision !== contentRevision ||
    head.roleEffectiveAtMillis === null ||
    head.roleEffectiveAtMillis > DateTime.toEpochMillis(at) ||
    !validRevision(head.roleRevision) ||
    head.independentlyRequested === null ||
    head.looseUnitsSubstitutable === null
  ) {
    return level;
  }
  const decision = assessPackageOption(
    {
      currentContent: { resourceRef: definitionRef, revision: contentRevision },
      definitionRef,
      form: {
        productRef: ref(productType, member.productId, member.tenantId),
        variantRef: ref(variantType, member.variantId, member.tenantId),
      },
      independentlyRequested: head.independentlyRequested,
      lifecycle: active,
      substitutionWithLooseQuantitySatisfiesRequest: head.looseUnitsSubstitutable,
    },
    active,
    active,
  );
  if (decision.status !== 'SELECTABLE' || head.unitLifecycle === retired) {
    return level;
  }
  return head.unitLifecycle === active
    ? ({ ...level, role: selectableOption, roleRevision: head.roleRevision } as const)
    : null;
};

const memberFacts = (
  member: VariantRow,
  basis: NonNullable<ReturnType<typeof readAxes>>,
  sets: ReadonlyMap<string, readonly ValueRow[]>,
  localeRows: readonly LocalizedRow[],
  packages: readonly PackageRow[],
  page: CatalogSearchMemberPage,
) => {
  if (!member.complete || member.axisRevision !== basis.revision || !validRevision(member.revision)) {
    return null;
  }
  const axes = basis.axes.map((axis) => axisSelection(axis, member.variantId, sets));
  if (
    !axes.every((axis) => axis !== null) ||
    recordedVariantCombinationKey(
      axes.map(({ selection }) => selection),
      member.tenantId,
    ) !== member.combinationKey
  ) {
    return null;
  }
  const [localized] = localeRows;
  if (
    localeRows.length > 1 ||
    (localized !== undefined &&
      (!localized.complete ||
        localized.locale !== page.locale ||
        !validRevision(localized.revision) ||
        (localized.state !== set && localized.state !== removed)))
  ) {
    return null;
  }
  if (new Set(packages.map(({ definitionId }) => definitionId)).size !== packages.length) {
    return null;
  }
  const packageFacts = packages.map((row) => packageFact(row, page.asOf, member));
  if (packageFacts.includes(null)) {
    return null;
  }
  return {
    axes,
    localized: localized?.state === set ? localized : null,
    packages: packageFacts
      .filter((fact) => fact !== false && fact !== null)
      .toSorted((a, b) => a.definitionRef.resourceId.localeCompare(b.definitionRef.resourceId)),
    productId: member.productId,
    revision: member.revision,
    tenantId: member.tenantId,
    variantId: member.variantId,
  };
};

/** Private Catalog facts only. No raw fact is authority to publish a field or target. */
export const assembleCatalogSearchMembers = (page: CatalogSearchMemberPage, rows: CatalogSearchMemberRows) => {
  const scope = new Set(page.productIds);
  const families = [
    rows.allowances,
    rows.axes,
    rows.axisHeads,
    rows.localized,
    rows.packages,
    rows.values,
    rows.variants,
  ];
  if (
    families.some((family) =>
      family.some((row: ProductKey) => row.tenantId !== page.tenantId || !scope.has(row.productId)),
    )
  ) {
    return { status: unverified } as const;
  }
  const recorded = rows.variants.filter((row) => row.lifecycle === active && row.productLifecycle === active);
  const liveIds = new Map(
    [...keyBy(recorded, (row) => row.productId)].map(([id, members]) => [
      id,
      new Set(members.map((row) => row.variantId)),
    ]),
  );
  const admitted = (row: VariantKey) => liveIds.get(row.productId)?.has(row.variantId) === true;
  const grouped = {
    allowances: keyBy(rows.allowances, (row) => row.productId),
    axes: keyBy(rows.axes, (row) => row.productId),
    axisHeads: keyBy(rows.axisHeads, (row) => row.productId),
    localized: keyBy(rows.localized.filter(admitted), (row) => row.productId),
    packages: keyBy(rows.packages.filter(admitted), (row) => row.productId),
    values: keyBy(
      rows.values.filter((row) => row.variantId === null || liveIds.get(row.productId)?.has(row.variantId) === true),
      (row) => row.productId,
    ),
    variants: keyBy(recorded, (row) => row.productId),
  };
  return {
    products: [...scope].map((productId) => {
      const basis = readAxes(
        grouped.axes.get(productId) ?? [],
        grouped.axisHeads.get(productId) ?? [],
        grouped.allowances.get(productId) ?? [],
      );
      if (basis === null) {
        return { productId, status: unverified } as const;
      }
      const membersForProduct = grouped.variants.get(productId) ?? [];
      if (
        new Set(membersForProduct.map(({ variantId }) => variantId)).size !== membersForProduct.length ||
        new Set(membersForProduct.map(({ combinationKey }) => combinationKey)).size !== membersForProduct.length
      ) {
        return { productId, status: unverified } as const;
      }
      const sets = keyBy(grouped.values.get(productId) ?? [], valueKey);
      const localized = keyBy(grouped.localized.get(productId) ?? [], (row) => row.variantId);
      const packages = keyBy(grouped.packages.get(productId) ?? [], (row) => row.variantId);
      const atMillis = DateTime.toEpochMillis(page.asOf);
      let nextPackageMillis = Number.POSITIVE_INFINITY;
      for (const row of grouped.packages.get(productId) ?? []) {
        for (const instant of [row.nextContentMillis, row.roleEffectiveAtMillis]) {
          if (instant !== null && instant > atMillis && instant < nextPackageMillis) {
            nextPackageMillis = instant;
          }
        }
      }
      const members = membersForProduct
        .toSorted((a, b) => a.variantId.localeCompare(b.variantId))
        .map((row) =>
          memberFacts(row, basis, sets, localized.get(row.variantId) ?? [], packages.get(row.variantId) ?? [], page),
        );
      return members.every((member) => member !== null)
        ? ({
            members,
            nextPackageBoundary: Number.isFinite(nextPackageMillis) ? DateTime.makeUnsafe(nextPackageMillis) : null,
            productId,
            status: verified,
          } as const)
        : ({ productId, status: unverified } as const);
    }),
    status: verified,
  } as const;
};

type PrivateMember = NonNullable<ReturnType<typeof memberFacts>>;
type GrantSubject =
  | {
      readonly target:
        | IdentityTarget<'VARIANT_IDENTITY', typeof variantType>
        | IdentityTarget<'PACKAGE_ROLE', typeof packageType>;
    }
  | { readonly fact: LocalizedGrantFact; readonly target: LocalizedGrantTarget };
interface IdentityTarget<Field, ResourceType> {
  readonly field: Field;
  readonly memberVariantId: string;
  readonly resourceId: string;
  readonly resourceType: ResourceType;
  readonly scope: 'B2C_GUEST_DISCOVERY';
  readonly tenantId: string;
}
type LocalizedGrantTarget = IdentityTarget<'VARIANT_TITLE' | 'VARIANT_DESCRIPTION', typeof variantType> & {
  readonly language: string;
};
interface LocalizedGrantFact {
  readonly locale: string;
  readonly revision: number;
  readonly state: typeof set;
  readonly target: LocalizedGrantTarget;
  readonly text: string;
}
export type CatalogSearchMemberGrantRequest = GrantSubject & {
  readonly use: (typeof CatalogSearchPublicUsesSchema.Type)[number];
};

const memberGrantSubjects = (member: PrivateMember): readonly GrantSubject[] => {
  const base = { memberVariantId: member.variantId, scope: 'B2C_GUEST_DISCOVERY', tenantId: member.tenantId } as const;
  const memberTarget = { ...base, resourceId: member.variantId, resourceType: variantType } as const;
  const identity = { target: { ...memberTarget, field: 'VARIANT_IDENTITY' } } as const;
  const { localized } = member;
  const localizedSubjects: readonly GrantSubject[] =
    localized === null
      ? []
      : (
          [
            ['VARIANT_TITLE', localized.name],
            ['VARIANT_DESCRIPTION', localized.description],
          ] as const
        ).flatMap(([field, text]) => {
          if (text === null) {
            return [];
          }
          const target = { ...memberTarget, field, language: localized.locale } satisfies LocalizedGrantTarget;
          return [
            { fact: { locale: localized.locale, revision: localized.revision, state: set, target, text }, target },
          ];
        });
  const packages = member.packages.map(
    ({ definitionRef }) =>
      ({
        target: { ...base, field: 'PACKAGE_ROLE', resourceId: definitionRef.resourceId, resourceType: packageType },
      }) as const,
  );
  return [identity, ...localizedSubjects, ...packages];
};

/** Resolve reusable Guest grants independently; a code's use never authorizes its target. */
export const resolveCatalogSearchMemberGrants = <Decision, Failure, Requirements>(
  decide: (request: CatalogSearchMemberGrantRequest) => Effect.Effect<Decision, Failure, Requirements>,
  member: PrivateMember,
) =>
  Effect.forEach(
    memberGrantSubjects(member).flatMap((subject) =>
      CatalogSearchPublicUsesSchema.value.literals.map((use) => ({ ...subject, use })),
    ),
    (request) =>
      decide(request).pipe(Effect.map((decision) => ({ decision, target: request.target, use: request.use }))),
    { concurrency: 1 },
  );
