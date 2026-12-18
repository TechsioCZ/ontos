import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { isDeepStrictEqual } from 'node:util';

import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchMeasurementEquivalentSchema,
  CatalogSearchPublicValueSchema,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchPublicValue,
  CatalogSearchValue,
} from '@app/catalog-selection-contracts/catalog-search-member';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { BigDecimal, DateTime, Effect, Match, Option, Schema } from 'effect';

import {
  AttributeDefinitionSchema,
  AttributeValueSchema,
  validateAttributeValues,
} from '../../shared/domain/attribute-values.ts';
import type { AttributeValue } from '../../shared/domain/attribute-values.ts';
import {
  DISCOVERY_PRODUCT_TYPE,
  DISCOVERY_SCOPE,
  DISCOVERY_VARIANT_TYPE,
  DiscoveryFieldUseSchema,
} from '../../shared/domain/discovery-field-use.ts';
import type { DiscoveryFieldTarget } from '../../shared/domain/discovery-field-use.ts';
import type { ConfigurationUnitRevision } from '../../shared/domain/configuration-unit.ts';
import type { DiscoveryMeasurement } from '../../shared/domain/discovery-measurement.ts';
import { DiscoveryMeasurementSchema } from '../../shared/domain/discovery-measurement.ts';
import type {
  CurrentUnitRevision,
  StandardSymbolConversion,
  UnitRevisionFacts,
} from '../../shared/domain/unit-conversion.ts';
import {
  consistentUnitIndex,
  convertExactDecimal,
  currentUnitFromHistory,
  currentUnitIndex,
  standardSymbolRatio,
  unitEquivalents,
} from '../../shared/domain/unit-conversion.ts';
import { resolveEffectiveAttributeValues } from '../../shared/domain/effective-attribute-values.ts';
import type { AttributeValueSetSnapshot } from '../../shared/domain/effective-attribute-values.ts';
import {
  attributeDefinitionRevisions,
  attributeDefinitions,
  attributeValueItems,
  attributeValueRevisions,
  attributeValueSets,
  configurationUnitRevisions,
  controlledAttributeValueRevisions,
  controlledAttributeValues,
  discoveryUnitBindingRevisions,
  discoveryUnitBindings,
  productAttributeApplicability,
  productAttributeApplicabilityRevisions,
  productTypeAssignments,
  productTypeRevisionAttributes,
  productTypeRevisions,
  productTypes,
  productVariants,
  standardSymbolConversions,
} from '../database/schema.ts';
import { catalogSearchFamilyStatement } from './catalog-search-family-envelope.ts';
import { DiscoveryFieldGrantedSchema, resolveDiscoveryFieldUse } from './discovery-field-authority.ts';
import type { DiscoveryPublicProfile } from './discovery-field-authority.ts';
import type { CurrentVariantAxisValue } from './variant-axis-persistence.ts';
import { resolveDiscoveryMeasurement } from './discovery-unit-authority.ts';

const product = 'PRODUCT';
const variant = 'VARIANT';
const measurement = 'MEASUREMENT';
const controlled = 'CONTROLLED';
const special = 'SPECIAL';
const text = 'TEXT';
const active = 'ACTIVE';
const retired = 'RETIRED';
const boundState = 'BOUND';
const set = 'SET';
const removed = 'REMOVED';
const required = 'REQUIRED';
const attributeType = 'commerce.catalog.attribute-definition';
const controlledType = 'commerce.catalog.controlled-attribute-value';
const unitType = 'commerce.catalog.unit';

interface ValuePage {
  readonly asOf: DateTime.Utc;
  readonly locale: string;
  readonly productIds: readonly string[];
  readonly tenantId: string;
}

/** Execute together under the same owner snapshot (or the enclosing source-basis fence). */
export const catalogSearchValueStatements = ({ asOf, productIds, tenantId }: ValuePage) => {
  const at = DateTime.formatIso(asOf);
  const page = sql`p.tenant_id = ${tenantId}::uuid and p.product_id = requested.product_id`;
  // Read decimal evidence as text before the driver decodes the JSONB snapshot into JS numbers.
  const snapshotAmount = sql`r.value_snapshot -> 'values' -> i.ordinal -> 'amount'`;
  const admittedSet = sql`(p.variant_id is null or exists (select 1 from ${productVariants} v
    where (v.tenant_id, v.product_id, v.variant_id) = (p.tenant_id, p.product_id, p.variant_id)
      and v.lifecycle_state = ${active}))`;
  // A Unit revision stays in force until a later revision of that Unit has started.
  const inForce = sql`not exists (select 1 from ${configurationUnitRevisions} later
    where (later.tenant_id, later.unit_id) = (u.tenant_id, u.unit_id) and later.revision > u.revision
      and later.effective_from <= ${at}::timestamptz)`;
  const bounded = (query: SQL) => sql`
    select family.* from unnest(${sql.param(productIds)}::uuid[]) as requested(product_id)
    cross join lateral (${query}) as family`;
  return {
    rules: bounded(sql`
      select p.tenant_id as "tenantId", p.product_id as "productId", p.attribute_definition_id as "attributeDefinitionId",
        d.current_revision as "definitionRevision", dr.revision as "verifiedDefinitionRevision",
        dr.effective_at <= ${at}::timestamptz as "definitionEligible",
        a.revision is not null as "applicabilityVerified", d.name, d.meaning, d.value_kind as "valueKind", d.multiplicity,
        d.applicable_levels as "levels", d.controlled_value_kind as "controlledKind", d.canonical_unit as "canonicalUnit",
        d.decimal_places as "decimalPlaces", d.maximum_value::text as "maximumValue", d.minimum_value::text as "minimumValue",
        d.measured_quantity as "measuredQuantity", d.allows_none as "allowsNone",
        d.allows_not_applicable as "allowsNotApplicable", d.allows_unknown as "allowsUnknown",
        (case when p.product_level and a.product_level then pr.requirement end) as "productRule",
        (case when p.variant_level and a.variant_level then vr.requirement end) as "variantRule",
        not p.product_level and not p.variant_level as "applicabilityRemoved",
        pa.product_type_id as "typeId", t.effective_at <= ${at}::timestamptz as "typeEligible", t.revision as "typeRevision", t.product_type_revision_id as "typeRevisionId",
        to_char(t.effective_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "effectiveFrom"
      from ${productAttributeApplicability} p
      left join ${productAttributeApplicabilityRevisions} a on (a.tenant_id, a.product_id, a.attribute_definition_id, a.revision,
        a.product_level, a.variant_level) = (p.tenant_id, p.product_id, p.attribute_definition_id, p.current_revision,
        p.product_level, p.variant_level)
      left join ${attributeDefinitions} d on (d.tenant_id, d.attribute_definition_id) = (p.tenant_id, p.attribute_definition_id)
      left join ${attributeDefinitionRevisions} dr on (dr.tenant_id, dr.attribute_definition_id, dr.revision) =
        (d.tenant_id, d.attribute_definition_id, d.current_revision)
        and (to_jsonb(dr) - array['attribute_definition_revision_id','revision','reason','effective_at','evidence_refs',
          'action_invocation_id','acting_principal_id','recorded_at']) =
          (to_jsonb(d) - array['current_revision','created_by_action_invocation_id','created_by_principal_id','created_at','updated_at'])
      left join ${productTypeAssignments} pa on (pa.tenant_id, pa.product_id) = (p.tenant_id, p.product_id)
      left join ${productTypes} th on (th.tenant_id, th.product_type_id) = (pa.tenant_id, pa.product_type_id)
      left join ${productTypeRevisions} t on (t.tenant_id, t.product_type_id, t.revision) =
        (th.tenant_id, th.product_type_id, th.current_revision)
      left join ${productTypeRevisionAttributes} pr on (pr.tenant_id, pr.product_type_id, pr.revision,
        pr.attribute_definition_id, pr.level) = (t.tenant_id, t.product_type_id, t.revision, d.attribute_definition_id, ${product})
      left join ${productTypeRevisionAttributes} vr on (vr.tenant_id, vr.product_type_id, vr.revision,
        vr.attribute_definition_id, vr.level) = (t.tenant_id, t.product_type_id, t.revision, d.attribute_definition_id, ${variant})
      where ${page}`),
    sets: bounded(sql`
      select p.tenant_id as "tenantId", p.product_id as "productId", p.variant_id as "variantId",
        p.attribute_definition_id as "attributeDefinitionId", p.attribute_value_set_id as "setId",
        p.current_revision as revision, p.current_state as state, r.change_kind as "revisionState",
        case when i.ordinal = 0 or i.ordinal is null then r.value_snapshot end as snapshot, i.ordinal, i.value_kind as kind, i.text_value as text, i.special_state as special,
        case when jsonb_typeof(${snapshotAmount}) = 'number' then (${snapshotAmount})::text end as "snapshotAmount",
        i.numeric_value::text as amount, i.unit, c.controlled_attribute_value_id as "controlledId",
        cr.revision as "controlledRevision", cr.specialization as "controlledKind",
        cr.effective_at <= ${at}::timestamptz and cr.lifecycle_state in (${active}, ${retired}) as "controlledEligible"
      from ${attributeValueSets} p
      left join ${attributeValueRevisions} r on (r.tenant_id, r.attribute_value_set_id, r.revision) =
        (p.tenant_id, p.attribute_value_set_id, p.current_revision)
      left join ${attributeValueItems} i on (i.tenant_id, i.attribute_value_set_id, i.attribute_definition_id) =
        (p.tenant_id, p.attribute_value_set_id, p.attribute_definition_id)
      left join ${controlledAttributeValues} c on (c.tenant_id, c.attribute_definition_id, c.controlled_attribute_value_id) =
        (i.tenant_id, i.attribute_definition_id, i.controlled_attribute_value_id)
      left join ${controlledAttributeValueRevisions} cr on (cr.tenant_id, cr.attribute_definition_id,
        cr.controlled_attribute_value_id, cr.revision, cr.specialization, cr.lifecycle_state) =
        (c.tenant_id, c.attribute_definition_id, c.controlled_attribute_value_id, c.current_revision, c.specialization, c.lifecycle_state)
        and cr.name = c.name and cr.meaning = c.meaning
      where ${page} and ${admittedSet}`),
    units: bounded(sql`
      select requested.product_id as "productId", b.tenant_id as "tenantId", b.attribute_definition_id as "attributeDefinitionId", b.unit_symbol as "unitSymbol",
        b.current_revision as revision, r.revision as "verifiedBindingRevision", u.unit_id as "unitId",
        u.revision as "unitRevision", u.dimension, u.meaning, u.evidence_refs as "evidenceRefs",
        to_char(u.effective_from at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "effectiveFrom",
        -- Ceil the exclusive end to milliseconds for the JS resolver; stored timestamps have microsecond precision.
        to_char((u.effective_to + interval '999 microseconds') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "effectiveTo",
        (r.state = ${boundState} and u.lifecycle_state = ${active}
          and u.effective_from <= ${at}::timestamptz and (u.effective_to is null or ${at}::timestamptz < u.effective_to)
          and ${inForce}) as eligible
      from ${discoveryUnitBindings} b
      left join ${discoveryUnitBindingRevisions} r on (r.tenant_id, r.binding_id, r.revision) =
        (b.tenant_id, b.binding_id, b.current_revision)
      left join ${configurationUnitRevisions} u on (u.tenant_id, u.unit_id, u.revision) = (r.tenant_id, r.unit_id, r.unit_revision)
      where b.tenant_id = ${tenantId}::uuid and exists (
        select 1 from ${attributeValueSets} p
        join ${attributeValueItems} i on (i.tenant_id, i.attribute_value_set_id, i.attribute_definition_id) =
          (p.tenant_id, p.attribute_value_set_id, p.attribute_definition_id)
        join ${attributeDefinitions} d on (d.tenant_id, d.attribute_definition_id, d.canonical_unit) =
          (b.tenant_id, b.attribute_definition_id, b.unit_symbol)
        where ${page} and p.attribute_definition_id = b.attribute_definition_id
          and i.value_kind = ${measurement} and i.unit = b.unit_symbol
          and ${admittedSet})`),
    variants: bounded(sql`
      select p.tenant_id as "tenantId", p.product_id as "productId", p.variant_id as "variantId"
      from ${productVariants} p where ${page} and p.lifecycle_state = ${active}`),
    // Every started revision of the Tenant's measurement Units with its exact base conversion, and
    // which one is Current: a conversion holds across revisions that did not change it.
    conversions: sql`
      select u.unit_id as "unitId", u.revision, u.dimension, u.base_unit_id as "baseUnitId",
        u.base_unit_revision as "baseUnitRevision", u.base_numerator as "baseNumerator",
        u.base_denominator as "baseDenominator",
        (u.lifecycle_state = ${active} and (u.effective_to is null or ${at}::timestamptz < u.effective_to)
          and ${inForce}) as current
      from ${configurationUnitRevisions} u
      where u.tenant_id = ${tenantId}::uuid and u.effective_from <= ${at}::timestamptz`,
    // Every BOUND binding of the Tenant, on any attribute: which Unit revision each symbol names and
    // whether that binding publishes. One fixed statement, never one per Product.
    unitSymbols: sql`
      select b.attribute_definition_id as "attributeDefinitionId", b.unit_symbol as "unitSymbol",
        b.current_revision as revision, d.measured_quantity as "measuredQuantity", r.unit_id as "unitId",
        r.unit_revision as "unitRevision", u.dimension,
        (u.lifecycle_state = ${active} and u.effective_from <= ${at}::timestamptz
          and (u.effective_to is null or ${at}::timestamptz < u.effective_to) and ${inForce}) as eligible
      from ${discoveryUnitBindings} b
      join ${discoveryUnitBindingRevisions} r on (r.tenant_id, r.binding_id, r.revision) =
        (b.tenant_id, b.binding_id, b.current_revision)
      join ${attributeDefinitions} d on (d.tenant_id, d.attribute_definition_id) = (b.tenant_id, b.attribute_definition_id)
      join ${configurationUnitRevisions} u on (u.tenant_id, u.unit_id, u.revision) = (r.tenant_id, r.unit_id, r.unit_revision)
      where b.tenant_id = ${tenantId}::uuid and r.state = ${boundState}`,
    // Catalog's recorded standard symbol facts; global reference rows with no Tenant data.
    standardConversions: sql`
      select s.measured_quantity as "measuredQuantity", s.from_symbol as "fromSymbol", s.to_symbol as "toSymbol",
        s.numerator, s.denominator
      from ${standardSymbolConversions} s`,
  };
};

/**
 * The one page statement of the value facts that scale with the page: the rules, sets, units and
 * Variants of its Products, and Catalog's standard symbol conversions (written only by migrations; the
 * runtime may only read them). Each family query of {@link catalogSearchValueStatements} runs inside it
 * unchanged, and each family's rows travel whole under the family name they were read by.
 *
 * The Tenant's Unit revisions (`conversions`) and BOUND bindings (`unitSymbols`) are not in it: they
 * are the same for every page and Catalog sets no limit on how many a Tenant records, while one jsonb
 * value is capped (about 255 MB). They stay rows of their own statements.
 */
export const catalogSearchValuePageStatement = (page: ValuePage) => {
  const { conversions: _conversions, unitSymbols: _unitSymbols, ...pageFamilies } = catalogSearchValueStatements(page);
  return catalogSearchFamilyStatement(pageFamilies);
};

interface DefinitionKey {
  readonly attributeDefinitionId: string;
  readonly tenantId: string;
}
interface Subject {
  readonly productId: string;
  readonly tenantId: string;
}
interface RuleRow extends DefinitionKey, Subject {
  readonly allowsNone: number;
  readonly allowsNotApplicable: number;
  readonly allowsUnknown: number;
  readonly applicabilityRemoved: boolean;
  readonly applicabilityVerified: boolean;
  readonly canonicalUnit: string | null;
  readonly controlledKind: string | null;
  readonly decimalPlaces: number | null;
  readonly definitionEligible: boolean | null;
  readonly definitionRevision: number;
  readonly effectiveFrom: string | null;
  readonly levels: readonly string[];
  readonly maximumValue: string | null;
  readonly meaning: string;
  readonly measuredQuantity: string | null;
  readonly minimumValue: string | null;
  readonly multiplicity: string;
  readonly name: string;
  readonly productRule: string | null;
  readonly typeEligible: boolean | null;
  readonly typeId: string | null;
  readonly typeRevision: number | null;
  readonly typeRevisionId: string | null;
  readonly valueKind: string;
  readonly variantRule: string | null;
  readonly verifiedDefinitionRevision: number | null;
}
interface SetRow extends DefinitionKey, Subject {
  readonly amount: string | null;
  readonly controlledEligible: boolean | null;
  readonly controlledId: string | null;
  readonly controlledKind: string | null;
  readonly controlledRevision: number | null;
  readonly kind: string | null;
  readonly ordinal: number | null;
  readonly revision: number;
  readonly revisionState: string | null;
  readonly setId: string;
  readonly snapshot: unknown;
  readonly snapshotAmount: string | null;
  readonly special: string | null;
  readonly state: string;
  readonly text: string | null;
  readonly unit: string | null;
  readonly variantId: string | null;
}
interface UnitRow extends DefinitionKey, Subject {
  readonly dimension: string | null;
  readonly effectiveFrom: string | null;
  readonly effectiveTo: string | null;
  readonly eligible: boolean | null;
  readonly evidenceRefs: readonly string[] | null;
  readonly meaning: string | null;
  readonly revision: number;
  readonly unitId: string | null;
  readonly unitRevision: number | null;
  readonly unitSymbol: string;
  readonly verifiedBindingRevision: number | null;
}
interface ConversionRow {
  readonly baseDenominator: string | null;
  readonly baseNumerator: string | null;
  readonly baseUnitId: string | null;
  readonly baseUnitRevision: number | null;
  readonly current: boolean;
  readonly dimension: string;
  readonly revision: number;
  readonly unitId: string;
}
interface UnitSymbolRow {
  readonly attributeDefinitionId: string;
  readonly dimension: string;
  readonly eligible: boolean;
  readonly measuredQuantity: string | null;
  readonly revision: number;
  readonly unitId: string;
  readonly unitRevision: number;
  readonly unitSymbol: string;
}
export interface CatalogSearchValueRows {
  readonly conversions: readonly ConversionRow[];
  readonly rules: readonly RuleRow[];
  readonly sets: readonly SetRow[];
  readonly standardConversions: readonly StandardSymbolConversion[];
  readonly units: readonly UnitRow[];
  readonly unitSymbols: readonly UnitSymbolRow[];
  readonly variants: readonly (Subject & { readonly variantId: string })[];
}

export class CatalogSearchValueFactsUnavailable extends Schema.TaggedError<CatalogSearchValueFactsUnavailable>()(
  'CatalogSearchValueFactsUnavailable',
  { reason: Schema.Literals(['INCOMPLETE', 'PIN_MISMATCH']) },
) {}

const incomplete = () => new CatalogSearchValueFactsUnavailable({ reason: 'INCOMPLETE' });

const ref = <T extends string>(resourceType: T, tenantId: string, resourceId: string) =>
  ({ moduleId: 'commerce.catalog', resourceId, resourceType, tenantId }) as const;
const strict = CATALOG_SEARCH_PARSE_OPTIONS;
const decodeDefinition = Schema.decodeUnknownOption(AttributeDefinitionSchema);
const decodeItem = Schema.decodeUnknownOption(AttributeValueSchema);
const decodePublic = Schema.decodeUnknownOption(CatalogSearchPublicValueSchema);
const snapshotRevision = Schema.Int.check(Schema.isGreaterThan(0));
const decodeSnapshot = Schema.decodeUnknownOption(
  Schema.Struct({
    attributeDefinitionRevision: snapshotRevision,
    classification: Schema.optionalKey(Schema.Unknown),
    productTypeId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('ProductTypeId')),
    productTypeRevision: snapshotRevision,
    sourceProductValueRevision: Schema.OptionFromNullOr(snapshotRevision),
    values: Schema.Array(AttributeValueSchema),
  }),
);
interface MeasurementConfig {
  canonicalUnit: string | null;
  decimalPlaces: number | null;
  maximum?: number;
  minimum?: number;
  quantity: string | null;
}

const readDefinition = (row: RuleRow) => {
  const base = {
    label: row.name,
    levels: row.levels,
    meaning: row.meaning,
    multiplicity: row.multiplicity,
    ref: ref(attributeType, row.tenantId, row.attributeDefinitionId),
    specialStates: [
      ...(row.allowsNone === 1 ? ['NONE'] : []),
      ...(row.allowsNotApplicable === 1 ? ['NOT_APPLICABLE'] : []),
      ...(row.allowsUnknown === 1 ? ['UNKNOWN'] : []),
    ],
    valueKind: row.valueKind,
  };
  if (row.valueKind !== measurement) {
    return decodeDefinition(base, strict);
  }
  const config: MeasurementConfig = {
    canonicalUnit: row.canonicalUnit,
    decimalPlaces: row.decimalPlaces,
    quantity: row.measuredQuantity,
  };
  if (row.maximumValue !== null) {
    config.maximum = Number(row.maximumValue);
  }
  if (row.minimumValue !== null) {
    config.minimum = Number(row.minimumValue);
  }
  return decodeDefinition({ ...base, measurement: config }, strict);
};

const readRevision = Schema.decodeUnknownOption(CatalogRevisionNumberSchema);
const readEquivalent = Schema.decodeUnknownOption(CatalogSearchMeasurementEquivalentSchema);
const agreesWithSnapshotAmount = ({ amount, snapshotAmount }: SetRow) => {
  if (amount === null || snapshotAmount === null) {
    return false;
  }
  const stored = BigDecimal.fromString(amount);
  const recorded = BigDecimal.fromString(snapshotAmount);
  return Option.isSome(stored) && Option.isSome(recorded) && BigDecimal.equals(stored.value, recorded.value);
};
const readItem = (item: SetRow, rule: RuleRow) =>
  Match.value(item.kind).pipe(
    Match.when(controlled, () =>
      item.controlledId === null ||
      Option.isNone(readRevision(item.controlledRevision)) ||
      item.controlledKind !== rule.controlledKind
        ? Option.none()
        : decodeItem({ kind: controlled, valueRef: ref(controlledType, item.tenantId, item.controlledId) }, strict),
    ),
    Match.when(measurement, () =>
      agreesWithSnapshotAmount(item)
        ? decodeItem({ amount: Number(item.amount), kind: measurement, unit: item.unit }, strict)
        : Option.none(),
    ),
    Match.when(special, () => decodeItem({ kind: special, state: item.special }, strict)),
    Match.when(text, () => decodeItem({ kind: text, text: item.text }, strict)),
    Match.orElse(() => Option.none()),
  );

// null is a proven absence; undefined is a corrupt head and must not trigger inheritance.
const readSet = (rows: readonly SetRow[], rule: RuleRow): AttributeValueSetSnapshot | null | undefined => {
  if (rows.length === 0) {
    return null;
  }
  const [head, ...extra] = rows.filter((row) => row.snapshot !== null && row.snapshot !== undefined);
  if (head === undefined || extra.length > 0) {
    return undefined;
  }
  const { revision, revisionState, setId, snapshot, state } = head;
  if (
    state !== revisionState ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    rows.some(
      (row) =>
        row.setId !== setId || row.revision !== revision || row.state !== state || row.revisionState !== revisionState,
    )
  ) {
    return undefined;
  }
  const items = rows.toSorted((a, b) => (a.ordinal ?? -1) - (b.ordinal ?? -1));
  const readValues = () => {
    if (state === removed && items.length === 1 && head.ordinal === null && head.kind === null) {
      return Option.some<readonly AttributeValue[]>([]);
    }
    if (state === set && items.every((item, index) => item.ordinal === index)) {
      return Option.all(items.map((item) => readItem(item, rule)));
    }
    return Option.none();
  };
  const values = readValues();
  const record = decodeSnapshot(snapshot, strict);
  return (state === set || state === removed) &&
    Option.isSome(values) &&
    Option.isSome(record) &&
    isDeepStrictEqual(values.value, record.value.values)
    ? { revision, state, values: values.value }
    : undefined;
};

type CurrentUnits = ReadonlyMap<string, CurrentUnitRevision>;

/** What Catalog converts a published measurement with: its consistent Units, bindings and standard facts. */
interface UnitFacts {
  readonly bindings: ReadonlyMap<string, readonly UnitSymbolRow[]>;
  readonly standard: readonly StandardSymbolConversion[];
  readonly units: CurrentUnits;
}

const factsOf = ({
  baseDenominator,
  baseNumerator,
  baseUnitId,
  baseUnitRevision,
  dimension,
  revision,
}: ConversionRow): UnitRevisionFacts =>
  baseUnitId === null || baseUnitRevision === null || baseNumerator === null || baseDenominator === null
    ? { dimension, revision }
    : {
        base: {
          denominator: baseDenominator,
          numerator: baseNumerator,
          revision: baseUnitRevision,
          unitId: baseUnitId,
        },
        dimension,
        revision,
      };

const currentUnitsOf = (rows: readonly ConversionRow[]): CurrentUnits => {
  const histories = Map.groupBy(rows, ({ unitId }) => unitId);
  return currentUnitIndex(
    rows.flatMap(({ current, revision, unitId }) => {
      const unit = current
        ? currentUnitFromHistory(unitId, (histories.get(unitId) ?? []).map(factsOf), revision)
        : null;
      return unit === null ? [] : [unit];
    }),
  );
};

const unitFactsOf = (rows: CatalogSearchValueRows): UnitFacts => ({
  bindings: Map.groupBy(rows.unitSymbols, ({ attributeDefinitionId }) => attributeDefinitionId),
  standard: rows.standardConversions,
  units: consistentUnitIndex(
    currentUnitsOf(rows.conversions),
    rows.unitSymbols.map(({ measuredQuantity, unitId, unitSymbol }) => ({
      quantity: measuredQuantity,
      symbol: unitSymbol,
      unitId,
    })),
    rows.standardConversions,
  ),
});

/**
 * The same quantity in the attribute's other published symbols by Catalog's standard facts: each
 * eligible binding whose Unit measures the quantity, never composed with a merchant chain.
 */
const standardEquivalents = (value: DiscoveryMeasurement, rule: RuleRow, facts: UnitFacts) => {
  const { canonicalUnit, measuredQuantity } = rule;
  const canonicalId = value.unit.unitRef.resourceId;
  if (canonicalUnit === null || measuredQuantity === null || !facts.units.has(canonicalId)) {
    return [];
  }
  return (facts.bindings.get(rule.attributeDefinitionId) ?? []).flatMap((binding) => {
    const unit = facts.units.get(binding.unitId);
    const ratio = standardSymbolRatio(facts.standard, measuredQuantity, canonicalUnit, binding.unitSymbol);
    const amount =
      ratio === null ||
      unit === undefined ||
      !binding.eligible ||
      binding.unitId === canonicalId ||
      binding.dimension !== measuredQuantity ||
      unit.revision !== binding.unitRevision
        ? null
        : convertExactDecimal(value.amount, ratio);
    return amount === null || unit === undefined ? [] : [{ amount, unit }];
  });
};

/** Catalog's own exact conversions of one published measurement into the Tenant's other Units. */
const withEquivalents = (value: DiscoveryMeasurement, rule: RuleRow, facts: UnitFacts): DiscoveryMeasurement => {
  const { tenantId } = value.unit.unitRef;
  const fromChains = unitEquivalents(facts.units, {
    revision: value.unit.revision,
    unitId: value.unit.unitRef.resourceId,
  }).flatMap(({ factor, unit }) => {
    const amount = convertExactDecimal(value.amount, factor);
    return amount === null ? [] : [{ amount, unit }];
  });
  // One entry per Unit; sources that would disagree about a Unit give it none rather than guess.
  const equivalents = [
    ...Map.groupBy([...fromChains, ...standardEquivalents(value, rule, facts)], ({ unit }) => unit.unitId).values(),
  ]
    .flatMap(([first, ...rest]) =>
      first === undefined || rest.some(({ amount }) => amount !== first.amount)
        ? []
        : [
            {
              amount: first.amount,
              dimension: first.unit.dimension,
              unit: { revision: first.unit.revision, unitRef: ref(unitType, tenantId, first.unit.unitId) },
            },
          ],
    )
    .toSorted((left, right) => (left.unit.unitRef.resourceId < right.unit.unitRef.resourceId ? -1 : 1))
    .slice(0, 32);
  // An equivalent the contract cannot carry exactly is withheld, never rounded into one.
  const exact = equivalents.filter((equivalent) => Option.isSome(readEquivalent(equivalent)));
  return exact.length === 0
    ? value
    : Option.getOrElse(
        Schema.decodeUnknownOption(DiscoveryMeasurementSchema)({ ...value, equivalents: exact }, strict),
        () => value,
      );
};

const readMeasurement = (
  rule: RuleRow,
  item: SetRow,
  unit: UnitRow | undefined,
  at: DateTime.Utc,
  facts: UnitFacts,
) => {
  if (
    unit?.eligible !== true ||
    item.amount === null ||
    item.unit === null ||
    unit.effectiveFrom === null ||
    unit.dimension === null ||
    unit.evidenceRefs === null ||
    unit.meaning === null ||
    unit.unitId === null
  ) {
    return null;
  }
  const revision = readRevision(unit.unitRevision);
  const from = DateTime.make(unit.effectiveFrom);
  const to = unit.effectiveTo === null ? Option.none() : DateTime.make(unit.effectiveTo);
  if (Option.isNone(revision) || Option.isNone(from) || (unit.effectiveTo !== null && Option.isNone(to))) {
    return null;
  }
  const unitRef = ref(unitType, unit.tenantId, unit.unitId);
  const currentRevision: ConfigurationUnitRevision = {
    dimension: unit.dimension,
    effectiveFrom: DateTime.toDateUtc(from.value),
    evidenceRefs: unit.evidenceRefs,
    lifecycleState: active,
    meaning: unit.meaning,
    ref: unitRef,
    revision: revision.value,
  };
  const resolved = resolveDiscoveryMeasurement(
    rule,
    { amount: item.amount, unitSymbol: item.unit },
    {
      definitionRef: ref(attributeType, rule.tenantId, rule.attributeDefinitionId),
      revision: unit.revision,
      state: boundState,
      unit: { revision: revision.value, unitRef },
      unitSymbol: unit.unitSymbol,
    },
    {
      assessedAt: DateTime.toDateUtc(at),
      revision: Option.isSome(to) ? { ...currentRevision, effectiveTo: DateTime.toDateUtc(to.value) } : currentRevision,
      status: 'CONFIRMED',
    },
    at,
  );
  return resolved === null ? null : withEquivalents(resolved, rule, facts);
};

const publicValue = (
  value: Exclude<AttributeValue, { readonly kind: typeof text }>,
  item: SetRow | undefined,
  rule: RuleRow,
  unit: UnitRow | undefined,
  at: DateTime.Utc,
  facts: UnitFacts,
): CatalogSearchValue | null =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTROLLED: (entry) => {
        const revision = readRevision(item?.controlledRevision);
        return Option.isSome(revision) && item?.controlledEligible === true
          ? {
              ...entry,
              revision: revision.value,
              valueRef: ref(controlledType, entry.valueRef.tenantId, entry.valueRef.resourceId),
            }
          : null;
      },
      MEASUREMENT: () => (item === undefined ? null : readMeasurement(rule, item, unit, at, facts)),
      SPECIAL: (entry) => entry,
    }),
  );

const resolveUses = Effect.fn('Catalog.resolveSearchAttributeUses')(function* resolveUses(
  profile: DiscoveryPublicProfile,
  target: DiscoveryFieldTarget,
) {
  const readUse = (use: typeof DiscoveryFieldUseSchema.Type) =>
    resolveDiscoveryFieldUse(profile, { target, use, valueLanguage: 'NONLINGUISTIC' }).pipe(
      Effect.map((decision) => (Schema.is(DiscoveryFieldGrantedSchema)(decision) ? use : null)),
    );
  const uses = yield* Effect.forEach(DiscoveryFieldUseSchema.literals, readUse, { concurrency: 1 });
  return uses.filter((use) => use !== null);
});

const withControlledLabel = Effect.fn('Catalog.resolveSearchControlledLabel')(function* resolveLabel(
  profile: DiscoveryPublicProfile,
  value: CatalogSearchValue,
  locale: string,
) {
  if (value.kind !== controlled) {
    return value;
  }
  const hasLabel = profile.labels.some(
    (label) =>
      label.resourceId === value.valueRef.resourceId &&
      label.resourceType === controlledType &&
      label.locale === locale &&
      label.state === 'APPROVED',
  );
  if (!hasLabel) {
    return value;
  }
  const target = {
    field: 'CONTROLLED_VALUE_LABEL',
    language: locale,
    resourceId: value.valueRef.resourceId,
    resourceType: value.valueRef.resourceType,
    scope: DISCOVERY_SCOPE,
    tenantId: value.valueRef.tenantId,
  } as const;
  const readLabel = (use: typeof DiscoveryFieldUseSchema.Type) =>
    resolveDiscoveryFieldUse(profile, { target, use }).pipe(
      Effect.map((decision) =>
        Schema.is(DiscoveryFieldGrantedSchema)(decision) && decision.text !== undefined
          ? { approved: decision.text, use }
          : null,
      ),
    );
  const approvals = (yield* Effect.forEach(DiscoveryFieldUseSchema.literals, readLabel, { concurrency: 1 })).filter(
    (approval) => approval !== null,
  );
  const label = approvals[0]?.approved;
  if (label === undefined) {
    return value;
  }
  const revision = readRevision(label.revision);
  if (Option.isNone(revision)) {
    return value;
  }
  return {
    ...value,
    label: { locale: label.locale, revision: revision.value, text: label.text, uses: approvals.map(({ use }) => use) },
  };
});

const makePublicFact = Effect.fn('Catalog.makePublicSearchValue')(function* makeFact(
  profile: DiscoveryPublicProfile,
  input: {
    readonly fact: Omit<
      CatalogSearchPublicValue,
      'definitionRef' | 'definitionRevision' | 'sourceRevision' | 'value'
    > & {
      readonly definitionRef: unknown;
      readonly definitionRevision: number;
      readonly sourceRevision: number;
    };
    readonly locale: string;
    readonly value: CatalogSearchValue;
  },
) {
  const value = yield* withControlledLabel(profile, input.value, input.locale);
  const fact = decodePublic({ ...input.fact, value }, strict);
  return Option.isSome(fact) ? [fact.value] : yield* incomplete();
});

const ruleEntry = (
  attributeDefinitionRef: (typeof AttributeDefinitionSchema)['Type']['ref'],
  level: typeof product | typeof variant,
  requirement: string | null,
) => ({
  attributeDefinitionRef,
  level,
  required: requirement === required,
});
const ruleKey = ({ attributeDefinitionId, productId }: Pick<SetRow, 'productId' | 'attributeDefinitionId'>) =>
  `${productId}/${attributeDefinitionId}`;
const setKey = (row: Pick<SetRow, 'attributeDefinitionId' | 'productId' | 'variantId'>) =>
  `${row.productId}/${row.attributeDefinitionId}/${row.variantId ?? ''}`;

const variantsForRule = (
  sets: readonly SetRow[],
  variants: CatalogSearchValueRows['variants'] | undefined,
  inherited: boolean,
) =>
  inherited
    ? (variants ?? []).map(({ variantId }) => variantId)
    : [...new Set(sets.flatMap(({ variantId }) => (variantId === null ? [] : [variantId])))];

const prepareRule = Effect.fnUntraced(function* prepareRule(
  page: ValuePage,
  rule: RuleRow,
  productItems: readonly SetRow[],
  ruleSets: readonly SetRow[],
) {
  const { productId, tenantId } = rule;
  const definition = readDefinition(rule);
  if (
    !rule.applicabilityVerified ||
    rule.verifiedDefinitionRevision === null ||
    rule.verifiedDefinitionRevision !== rule.definitionRevision ||
    Option.isNone(definition)
  ) {
    return yield* incomplete();
  }
  const productRef = ref(DISCOVERY_PRODUCT_TYPE, tenantId, productId);
  if (rule.typeId === null) {
    const allRemoved = [...Map.groupBy(ruleSets, (row) => row.variantId).values()].every(
      (items) => readSet(items, rule)?.state === removed,
    );
    return rule.applicabilityRemoved && allRemoved ? null : yield* incomplete();
  }
  const productTypeRef = ref('commerce.catalog.product-type', tenantId, rule.typeId);
  const productSet = readSet(productItems, rule);
  const productAllowed = rule.productRule !== null && definition.value.levels.includes(product);
  const variantAllowed = rule.variantRule !== null && definition.value.levels.includes(variant);
  const typeRevision = readRevision(rule.typeRevision);
  const effectiveFrom = Option.filter(Option.fromNullishOr(rule.effectiveFrom), (value) =>
    Option.isSome(DateTime.make(value)),
  );
  if (
    productSet === undefined ||
    Option.isNone(typeRevision) ||
    Option.isNone(effectiveFrom) ||
    rule.definitionEligible === null ||
    rule.typeEligible === null ||
    rule.typeRevisionId === null
  ) {
    return yield* incomplete();
  }
  if (!rule.definitionEligible || !rule.typeEligible) {
    return null;
  }
  const revision = {
    effectiveFrom: effectiveFrom.value,
    productTypeRef,
    revision: typeRevision.value,
    revisionId: rule.typeRevisionId,
  };
  const rulesRevision = {
    ...revision,
    rules: [
      ...(productAllowed ? [ruleEntry(definition.value.ref, product, rule.productRule)] : []),
      ...(variantAllowed ? [ruleEntry(definition.value.ref, variant, rule.variantRule)] : []),
    ],
  };
  const basis = { ...revision, currentRevision: typeRevision.value, evaluatedAt: DateTime.formatIso(page.asOf) };
  return { basis, definition: definition.value, productAllowed, productRef, productSet, rulesRevision, variantAllowed };
});

interface MeasuredSource {
  readonly definitionRevision: number;
  readonly items: readonly SetRow[];
  readonly rule: RuleRow;
  readonly unit: UnitRow;
}

// Effective authority is independent of permission to publish a descriptive attribute.
const measuredAxisReader = (sources: ReadonlyMap<string, MeasuredSource>, page: ValuePage, facts: UnitFacts) =>
  function readMeasuredAxis(member: Subject & { readonly variantId: string }, selection: CurrentVariantAxisValue) {
    const { attributeDefinitionId, items, sourceValueSetRef } = selection;
    const source = sources.get(setKey({ ...member, attributeDefinitionId }));
    if (
      source === undefined ||
      member.tenantId !== page.tenantId ||
      sourceValueSetRef?.tenantId !== page.tenantId ||
      selection.definitionRevision !== source.definitionRevision ||
      items.length !== source.items.length
    ) {
      return null;
    }
    const values = items.map((item, index) => {
      const row = source.items[index];
      if (
        row === undefined ||
        row.ordinal !== index ||
        item.ordinal !== index ||
        item.tenantId !== page.tenantId ||
        item.attributeDefinitionId !== attributeDefinitionId ||
        item.attributeValueSetId !== row.setId ||
        sourceValueSetRef.attributeValueSetId !== row.setId ||
        selection.sourceRevision !== row.revision ||
        selection.source !== (row.variantId === null ? product : variant) ||
        (row.variantId !== null && row.variantId !== member.variantId) ||
        row.kind !== measurement ||
        item.valueKind !== measurement ||
        item.unit !== row.unit ||
        !Schema.is(Schema.String)(item.numericValue) ||
        !agreesWithSnapshotAmount({ ...row, snapshotAmount: item.numericValue })
      ) {
        return null;
      }
      return readMeasurement(source.rule, row, source.unit, page.asOf, facts);
    });
    return values.every((value) => value !== null)
      ? {
          expiries: source.unit.effectiveTo === null ? [] : Option.toArray(DateTime.make(source.unit.effectiveTo)),
          values,
        }
      : null;
  };

/** Product and Variant maps are keyed by admitted owner IDs; inherited facts keep Product provenance. */
export const assembleCatalogSearchValues = Effect.fn('Catalog.assembleCatalogSearchValues')(function* assemble(
  page: ValuePage,
  rows: CatalogSearchValueRows,
  profile: DiscoveryPublicProfile,
) {
  if (
    profile.tenantId !== page.tenantId ||
    DateTime.toEpochMillis(profile.evaluatedAt) !== DateTime.toEpochMillis(page.asOf)
  ) {
    return yield* new CatalogSearchValueFactsUnavailable({ reason: 'PIN_MISMATCH' });
  }
  const wanted = new Set(page.productIds);
  const inPage = (row: Subject) => row.tenantId === page.tenantId && wanted.has(row.productId);
  const byProduct = <T extends Subject>(family: readonly T[]) =>
    Map.groupBy(family.filter(inPage), (row) => row.productId);
  const variantRows = byProduct(rows.variants);
  const admittedVariants = new Map(
    rows.variants.flatMap((row) => (inPage(row) ? [[row.variantId, row.productId] as const] : [])),
  );
  const pageSets = rows.sets.filter(
    (row) => inPage(row) && (row.variantId === null || admittedVariants.get(row.variantId) === row.productId),
  );
  const rules = rows.rules.filter(inPage);
  const unitFacts = unitFactsOf(rows);
  const canonicalUnits = new Map(rules.map((rule) => [ruleKey(rule), rule.canonicalUnit]));
  const unitKey = (row: DefinitionKey & Subject, symbol: string) => `${ruleKey(row)}/${symbol}`;
  const neededUnits = new Set(
    pageSets.flatMap((row) =>
      row.kind === measurement && row.unit !== null && row.unit === canonicalUnits.get(ruleKey(row))
        ? [unitKey(row, row.unit)]
        : [],
    ),
  );
  const unitRows = rows.units.filter((row) => inPage(row) && neededUnits.has(unitKey(row, row.unitSymbol)));
  const sets = Map.groupBy(pageSets, setKey);
  const setsByRule = Map.groupBy(pageSets, ruleKey);
  const ruleKeys = new Set(rules.map(ruleKey));
  if (ruleKeys.size !== rules.length || pageSets.some((row) => !ruleKeys.has(ruleKey(row)))) {
    return yield* incomplete();
  }
  const units = Map.groupBy(unitRows, ruleKey);
  if (
    unitRows.some(
      (row) => row.verifiedBindingRevision !== row.revision || row.unitRevision === null || row.eligible === null,
    )
  ) {
    return yield* incomplete();
  }
  const measuredSources = new Map<string, MeasuredSource>();
  const productValues = new Map<string, CatalogSearchPublicValue[]>();
  const variantValues = new Map<string, CatalogSearchPublicValue[]>();
  const append = (destination: typeof productValues, id: string, values: readonly CatalogSearchPublicValue[]) => {
    if (values.length > 0) {
      destination.set(id, [...(destination.get(id) ?? []), ...values]);
    }
  };
  yield* Effect.forEach(
    rules.toSorted((left, right) =>
      left.attributeDefinitionId < right.attributeDefinitionId
        ? -1
        : Number(left.attributeDefinitionId !== right.attributeDefinitionId),
    ),
    Effect.fn('Catalog.assembleSearchAttributeRule')(function* assembleRule(rule: RuleRow) {
      const { attributeDefinitionId, productId, tenantId } = rule;
      const productItems = sets.get(setKey({ ...rule, variantId: null })) ?? [];
      const ruleSets = setsByRule.get(ruleKey(rule)) ?? [];
      const verified = yield* prepareRule(page, rule, productItems, ruleSets);
      if (verified === null) {
        return yield* Effect.void;
      }
      const { basis, definition, productAllowed, productRef, productSet, rulesRevision, variantAllowed } = verified;
      const candidates = units.get(ruleKey(rule));
      const unit = candidates?.length === 1 ? candidates[0] : undefined;
      const orderedProduct = productItems.toSorted((a, b) => (a.ordinal ?? -1) - (b.ordinal ?? -1));
      const toFacts = Effect.fnUntraced(function* makeFacts({
        items,
        sourceLevel,
        sourceRevision,
        values,
        variantId,
      }: {
        readonly items: readonly SetRow[];
        readonly sourceLevel: typeof product | typeof variant;
        readonly sourceRevision: number;
        readonly values: readonly AttributeValue[];
        readonly variantId: string | null;
      }) {
        // Attribute items store no actual language. A grant is not language evidence.
        const nonlinguistic = values.flatMap((value, index) => (value.kind === text ? [] : [{ index, value }]));
        if (nonlinguistic.length === 0) {
          return [];
        }

        const target = {
          attributeDefinitionId,
          field: 'ATTRIBUTE_VALUE',
          resourceId: variantId ?? productId,
          resourceType: variantId === null ? DISCOVERY_PRODUCT_TYPE : DISCOVERY_VARIANT_TYPE,
          scope: DISCOVERY_SCOPE,
          tenantId,
        } as const;
        const uses = yield* resolveUses(
          profile,
          variantId === null ? target : { ...target, memberVariantId: variantId },
        );
        if (uses.length === 0) {
          return [];
        }
        const renderValue = (entry: (typeof nonlinguistic)[number]) => {
          const value = publicValue(entry.value, items[entry.index], rule, unit, page.asOf, unitFacts);
          if (value === null) {
            return Effect.succeed([]);
          }
          return makePublicFact(profile, {
            fact: {
              definitionRef: definition.ref,
              definitionRevision: rule.definitionRevision,
              scope: DISCOVERY_SCOPE,
              sourceLevel,
              sourceRevision,
              uses,
            },
            locale: page.locale,
            value,
          });
        };
        return (yield* Effect.forEach(nonlinguistic, renderValue, { concurrency: 1 })).flat();
      });
      const variantIds = variantsForRule(
        ruleSets,
        variantRows.get(productId),
        variantAllowed && productSet?.state === set,
      );
      if (!productAllowed && productSet?.state === set && (!variantAllowed || variantIds.length === 0)) {
        return yield* incomplete();
      }
      const checked =
        productAllowed && productSet?.state === set ? validateAttributeValues(definition, productSet.values) : null;
      const productFacts =
        checked?.valid === true && productSet?.state === set
          ? yield* toFacts({
              items: orderedProduct,
              sourceLevel: product,
              sourceRevision: productSet.revision,
              values: checked.normalized,
              variantId: null,
            })
          : [];
      append(productValues, productId, productFacts);
      yield* Effect.forEach(
        variantIds,
        Effect.fn('Catalog.assembleSearchVariantAttribute')(function* assembleVariant(variantId: string) {
          const items = sets.get(setKey({ ...rule, variantId })) ?? [];
          const variantSet = readSet(items, rule);
          if (variantSet === undefined || (!variantAllowed && variantSet?.state === set)) {
            return yield* incomplete();
          }
          if (!variantAllowed) {
            return yield* Effect.void;
          }
          const result = resolveEffectiveAttributeValues({
            basis,
            definition,
            productRef,
            productSet,
            rulesRevision,
            variantProductRef: productRef,
            variantRef: ref(DISCOVERY_VARIANT_TYPE, tenantId, variantId),
            variantSet,
          });
          if (result.status === 'INVALID_AUTHORITY' || result.status === 'STALE_BASIS') {
            return yield* incomplete();
          }
          if (result.status !== 'CURRENT' || result.source === undefined) {
            return yield* Effect.void;
          }
          const ordered =
            result.source.level === product
              ? orderedProduct
              : items.toSorted((a, b) => (a.ordinal ?? -1) - (b.ordinal ?? -1));
          if (
            unit !== undefined &&
            rule.valueKind === measurement &&
            result.source.revision === ordered[0]?.revision &&
            result.values.length === ordered.length
          ) {
            measuredSources.set(setKey({ ...rule, variantId }), {
              definitionRevision: rule.definitionRevision,
              items: ordered,
              rule,
              unit,
            });
          }
          const facts = yield* toFacts({
            items: ordered,
            sourceLevel: result.source.level,
            sourceRevision: result.source.revision,
            values: result.values,
            variantId,
          });
          append(variantValues, variantId, facts);
          return yield* Effect.void;
        }),
        { concurrency: 1, discard: true },
      );
      return yield* Effect.void;
    }),
    { concurrency: 1, discard: true },
  );
  return {
    measuredAxis: measuredAxisReader(measuredSources, page, unitFacts),
    productValues,
    variantValues: new Map([...variantValues].filter(([id]) => admittedVariants.has(id))),
  };
});
