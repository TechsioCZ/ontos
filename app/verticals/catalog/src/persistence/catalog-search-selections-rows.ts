import type { CatalogQuantityBasis } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CATALOG_SEARCH_PARSE_OPTIONS } from '@app/catalog-selection-contracts/catalog-search-member';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import { DISCOVERY_SCOPE, DiscoveryFieldGrantSchema } from '../../shared/domain/discovery-field-use.ts';
import {
  discoveryFieldGrantRevisions,
  discoveryFieldGrants,
  packageDefinitions,
  packageUnitDivisibility,
  packageUnitDivisibilityRevisions,
  productConfigurationDefinitions,
  productInventoryEpochs,
  productTypeUntypedDecisions,
  productUnits,
  productVariants,
  products,
  setCompositions,
  variantUnitDivisibility,
  variantUnitDivisibilityRevisions,
} from '../database/schema.ts';
import {
  CatalogSearchBasisUnavailable,
  catalogSearchBasisColumns,
  decodeCatalogSearchBasisRow,
} from './catalog-search-currentness.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';
import { catalogSearchMemberStatements } from './catalog-search-member-facts.ts';
import type { CatalogSearchMemberPage, CatalogSearchMemberRows } from './catalog-search-member-facts.ts';
import { readDiscoveryPublicProfile } from './discovery-field-authority.ts';

const active = 'ACTIVE';
const display = 'DISPLAY';
const variantIdentity = 'VARIANT_IDENTITY';
const packageRole = 'PACKAGE_ROLE';

/** A Product with no members still needs an active head. Count the two populations independently of assembly. */
const headStatement = ({ productIds, tenantId }: CatalogSearchMemberPage) => sql`
  select p.product_id as "productId", p.current_revision as revision,
    count(distinct v.variant_id) as "variantCount", count(d.package_definition_id) as "packageCount"
  from ${products} p
  left join ${productVariants} v on (v.tenant_id, v.product_id) = (p.tenant_id, p.product_id)
    and v.lifecycle_state = ${active}
  left join ${packageDefinitions} d on (d.tenant_id, d.product_id, d.variant_id) = (v.tenant_id, v.product_id, v.variant_id)
  where p.tenant_id = ${tenantId}::uuid and p.product_id = any(${sql.param(productIds)}::uuid[])
    and p.lifecycle_state = ${active}
  group by p.product_id, p.current_revision`;

interface Head {
  readonly packageCount: number;
  readonly productId: string;
  readonly revision: number;
  readonly variantCount: number;
}

const GrantSchema = Schema.Struct({
  ...DiscoveryFieldGrantSchema.fields,
  effectiveFrom: Schema.DateTimeUtcFromMillis,
  effectiveTo: Schema.optionalKey(Schema.DateTimeUtcFromMillis),
});

/** Only exact member DISPLAY heads. Apply the interval at database precision before projecting to milliseconds. */
const grantStatement = ({ asOf, productIds, tenantId }: CatalogSearchMemberPage) => {
  const at = sql`${DateTime.formatIso(asOf)}::timestamptz`;
  return sql`
    select g.grant_id as "grantId", g."use", r.state, r.revision,
      floor(extract(epoch from r.effective_from) * 1000) as "effectiveFrom",
      ceil(extract(epoch from r.effective_to) * 1000) as "effectiveTo",
      jsonb_build_object('scope', g.scope, 'tenantId', g.tenant_id, 'field', g.field,
        'resourceType', g.resource_type, 'resourceId', g.resource_id, 'memberVariantId', g.member_variant_id) as target
    from ${discoveryFieldGrants} g
    join ${productVariants} v on (v.tenant_id, v.variant_id) = (g.tenant_id, g.member_variant_id)
    join ${discoveryFieldGrantRevisions} r on (r.tenant_id, r.grant_id, r.revision) =
      (g.tenant_id, g.grant_id, g.current_revision)
    where g.tenant_id = ${tenantId}::uuid and v.product_id = any(${sql.param(productIds)}::uuid[])
      and g.scope = ${DISCOVERY_SCOPE} and g."use" = ${display} and g.field in (${variantIdentity}, ${packageRole})
      and g.attribute_definition_id is null and g.language is null
      and r.effective_from <= ${at} and (r.effective_to is null or ${at} < r.effective_to)`;
};

export const readSelectionRows = Effect.fn('Catalog.readSearchSelectionRows')(function* readSelectionRows(
  executor: CatalogSearchBasisExecutor,
  page: CatalogSearchMemberPage,
  basis: CatalogSearchBasis,
) {
  const statements = catalogSearchMemberStatements(page);
  const member = <Key extends keyof CatalogSearchMemberRows>(key: Key) =>
    executor
      .select({ row: sql<CatalogSearchMemberRows[Key][number]>`to_jsonb(member)` })
      .from(sql`(${statements[key]}) as member`)
      .pipe(Effect.map((rows) => rows.map(({ row }) => row)));
  const heads = yield* executor.select({ row: sql<Head>`to_jsonb(head)` }).from(sql`(${headStatement(page)}) as head`);
  const members: CatalogSearchMemberRows = yield* Effect.all(
    {
      allowances: member('allowances'),
      axes: member('axes'),
      axisHeads: member('axisHeads'),
      localized: member('localized'),
      packages: member('packages'),
      values: member('values'),
      variants: member('variants'),
    },
    { concurrency: 1 },
  );
  const rows = yield* executor
    .select({ row: sql<unknown>`jsonb_strip_nulls(to_jsonb(grant_head))` })
    .from(sql`(${grantStatement(page)}) as grant_head`);
  const grants = yield* Schema.decodeUnknownEffect(Schema.Array(GrantSchema))(
    rows.map(({ row }) => row),
    CATALOG_SEARCH_PARSE_OPTIONS,
  );
  const profile = yield* readDiscoveryPublicProfile({ grants, labels: [], tenantId: page.tenantId }, basis, page.asOf);
  return { heads: heads.map(({ row }) => row), members, profile };
});

type ReleaseQuantity = CatalogQuantityBasis & { readonly divisible?: boolean };

// A roster has no prepared divisibility values. The driver cannot type an all-null array;
// multi-array unnest pads a missing column with NULL at every target position.
const preparedDivisibility = (quantities: readonly ReleaseQuantity[]) =>
  quantities.some(({ divisible }) => divisible !== undefined)
    ? quantities.map(({ divisible }) => divisible ?? null)
    : null;

/** Unit rule and divisibility heads are not part of the discovery epoch. Compare both for every exact target. */
const quantitiesCurrent = (tenantId: string, quantities: readonly ReleaseQuantity[]) => sql<boolean>`not exists (
  select 1 from unnest(
    ${sql.param(quantities.map(({ targetRef }) => targetRef.resourceId))}::uuid[],
    ${sql.param(quantities.map(({ targetRef }) => targetRef.resourceType === 'commerce.catalog.package-definition'))}::boolean[],
    ${sql.param(quantities.map(({ targetDivisibilityRevision }) => targetDivisibilityRevision))}::integer[],
    ${sql.param(quantities.map(({ unitRef }) => unitRef.resourceId))}::uuid[],
    ${sql.param(quantities.map(({ unitRuleRevision }) => unitRuleRevision))}::integer[],
    ${sql.param(preparedDivisibility(quantities))}::boolean[]
  ) q(target_id, is_package, target_revision, unit_id, rule_revision, divisible)
  left join ${productUnits} u on (u.tenant_id, u.unit_id, u.current_rule_revision) =
    (${tenantId}::uuid, q.unit_id, q.rule_revision) and u.lifecycle_state = ${active}
  left join ${variantUnitDivisibility} v on not q.is_package and (v.tenant_id, v.variant_id, v.unit_id, v.current_revision) =
    (u.tenant_id, q.target_id, q.unit_id, q.target_revision)
  left join ${packageUnitDivisibility} d on q.is_package and (d.tenant_id, d.package_definition_id, d.unit_id, d.current_revision) =
    (u.tenant_id, q.target_id, q.unit_id, q.target_revision)
  left join ${variantUnitDivisibilityRevisions} vr on (vr.tenant_id, vr.variant_id, vr.unit_id, vr.revision) =
    (v.tenant_id, v.variant_id, v.unit_id, v.current_revision)
  left join ${packageUnitDivisibilityRevisions} dr on (dr.tenant_id, dr.package_definition_id, dr.unit_id, dr.revision) =
    (d.tenant_id, d.package_definition_id, d.unit_id, d.current_revision)
  where (vr.variant_id is null and dr.package_definition_id is null)
    or v.divisible is distinct from vr.divisible or d.divisible is distinct from dr.divisible
    or (q.divisible is not null and q.divisible is distinct from coalesce(v.divisible, d.divisible))
)`;

/**
 * One release snapshot for the discovery population, grants, effective edges and non-indexed purchase sources.
 * Plain Variant/Option enumeration cannot prove all the choices of a configured Product or a Set.
 */
export const selectionSourcesCurrent = Effect.fn('Catalog.searchSelectionSourcesCurrent')(function* sourcesCurrent(
  executor: CatalogSearchBasisExecutor,
  basis: CatalogSearchBasis,
  productIds: readonly string[],
  quantities: readonly ReleaseQuantity[],
  untyped: ReadonlyMap<string, number>,
  window: { readonly earliestExpiry: string | null; readonly latestObservation: string },
) {
  const { tenantId } = executor.scope;
  const page = sql`tenant_id = ${tenantId}::uuid and product_id = any(${sql.param(productIds)}::uuid[])`;
  const rows = yield* executor
    .select({
      ...catalogSearchBasisColumns(tenantId, sql`release_clock.at`),
      current: sql<boolean>`
        ${window.latestObservation}::timestamptz <= release_clock.at
        and (${window.earliestExpiry}::timestamptz is null or release_clock.at < ${window.earliestExpiry}::timestamptz)
        and not exists (select 1 from ${setCompositions} where ${page})
        and not exists (select 1 from ${productConfigurationDefinitions} where ${page})
        and not exists (
          select 1 from unnest(${sql.param([...untyped.keys()])}::uuid[], ${sql.param([...untyped.values()])}::integer[]) h(id, revision)
          where h.revision is distinct from (select max(d.decision_revision) from ${productTypeUntypedDecisions} d
            where (d.tenant_id, d.product_id) = (${tenantId}::uuid, h.id))
        ) and ${quantitiesCurrent(tenantId, quantities)}`,
    })
    .from(sql`"catalog"."search_source_basis"() as basis cross join (select clock_timestamp() as at) release_clock`)
    .leftJoin(productInventoryEpochs, eq(productInventoryEpochs.tenantId, tenantId));
  const [row] = rows;
  if (row === undefined || rows.length !== 1) {
    return yield* new CatalogSearchBasisUnavailable({ reason: 'INVALID_SNAPSHOT' });
  }
  const current = yield* decodeCatalogSearchBasisRow(row, basis);
  return row.current && sameCatalogSearchBasis(current, basis);
});
