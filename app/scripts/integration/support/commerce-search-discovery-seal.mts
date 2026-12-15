import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Option, Schema } from 'effect';

import type { DiscoveryCodeSlice } from './commerce-search-discovery-code-evidence.mts';

export interface VisibilityRoster {
  readonly deniedProductIds: readonly string[];
  readonly eligibleProductIds: readonly string[];
}
type Slice = DiscoveryCodeSlice & {
  readonly storefrontRegistrationId: string;
};
type Input = Slice & { readonly limitProductIds: readonly string[] };
const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const decodeSeal = Schema.decodeUnknownOption(
  Schema.Struct({
    basisKey: Schema.NonEmptyString.check(Schema.isTrimmed()).pipe(Schema.brand('DiscoverySliceBasisKey')),
    laneCatalogBasis: CatalogSearchBasisSchema,
    policyEpoch: uuid,
    sealedCatalogBasis: Schema.String,
    sealedEpoch: uuid,
  }),
  { onExcessProperty: 'error' },
);
const failure = () => new Error('Discovery did not prove the paused Guest coverage seal');

const sealStatement = (input: Slice, eligible: readonly string[], denied: readonly string[]) => input.admin`
    select g.slice_basis_key as "basisKey", f.generation::text as "policyEpoch", g.policy_epoch as "sealedEpoch",
      l.catalog_basis as "laneCatalogBasis", g.catalog_basis as "sealedCatalogBasis"
    from commerce_search.discovery_slices s
    join commerce_search.slice_lanes l
      on l.tenant_id = s.tenant_id and l.slice_id = s.slice_id and l.lane_id = s.serving_lane_id
    join core.search_projection_rebuilds r
      on r.tenant_id = l.tenant_id and r.slice_key = l.lane_id::text
      and r.source_module_key = 'commerce.catalog' and r.source_resource_type = 'commerce.catalog.product'
      and r.writer_module_key = 'commerce.search' and r.projection_key = 'commerce.search.discovery'
      and r.active_revision = l.core_active_revision and r.invalidation_revision = l.core_invalidation_revision
      and r.coverage_verified and r.covered_invalidation_revision = r.invalidation_revision
    join assortment.guest_coverage_seals g
      on g.tenant_id = s.tenant_id and g.legal_entity_id = s.selling_legal_entity_id
      and g.set_id = l.coverage_set_id and g.digest = l.coverage_digest
      and g.slice_basis_key = l.slice_basis_key and g.policy_epoch = l.policy_epoch
      and g.classification_basis = l.classification_basis
      and g.valid_from = l.valid_from and g.valid_until = l.valid_until
    join assortment.guest_coverage_builds a
      on a.tenant_id = g.tenant_id and a.legal_entity_id = g.legal_entity_id and a.build_id = g.build_id
      and a.slice_basis_key = g.slice_basis_key and a.catalog_basis = g.catalog_basis
      and a.channel = s.channel and a.language_tag = s.language_tag and a.market_id = s.market_id
      and a.storefront_app_id = s.storefront_app_id and a.storefront_application_id = ${input.storefrontRegistrationId}
    join assortment.assortment_decision_set_fences f on f.tenant_id = s.tenant_id
    where s.tenant_id = ${input.tenantId} and s.selling_legal_entity_id = ${input.legalEntityId}
      and s.storefront_app_id = ${input.storefrontAppId} and s.market_id = ${input.marketId}
      and s.language_tag = ${input.languageTag} and s.channel = 'B2C' and s.subject_class = 'GUEST'
      and s.state = 'ACTIVE' and l.state = 'SERVING'
      -- Sealing advances the revision but retains the successor document. Only a future seal is staging.
      and (l.successor is null or (l.successor->>'sealRevision')::bigint <= l.seal_revision)
      and statement_timestamp() >= l.valid_from and statement_timestamp() < l.valid_until
      and (l.release_deadline is null or statement_timestamp() < l.release_deadline)
      and l.lane_id::text || ':' || l.seal_revision::text || ':' || l.core_active_revision::text || ':' ||
        l.core_invalidation_revision::text = ${input.projectionRevision}
      and not exists (
        select 1 from commerce_search.slice_runs b
        join commerce_search.slice_lanes candidate on candidate.tenant_id = b.tenant_id and candidate.lane_id = b.lane_id
        where candidate.tenant_id = s.tenant_id and candidate.slice_id = s.slice_id and b.status = 'RUNNING'
      )
      and (select count(distinct m.product_ref) from assortment.guest_coverage_members m
        where m.tenant_id = g.tenant_id and m.legal_entity_id = g.legal_entity_id and m.build_id = g.build_id
          and m.slice_basis_key = g.slice_basis_key and m.policy_epoch = g.policy_epoch
          and m.classification_basis = g.classification_basis
          and m.valid_from <= g.valid_from and m.valid_until >= g.valid_until
          and m.product_ref in ${input.admin.in(eligible)}) = ${eligible.length}
      ${
        denied.length === 0
          ? input.admin``
          : input.admin`and not exists (
        select 1 from assortment.guest_coverage_members d
        where d.tenant_id = g.tenant_id and d.legal_entity_id = g.legal_entity_id
          and d.build_id = g.build_id and d.product_ref in ${input.admin.in(denied)}
      )`
      }
    limit 2
  `;

export const discoveryOmissionStatement = (input: Input) => sealStatement(input, input.limitProductIds, []);
export const discoveryVisibilityStatement = (input: Slice & VisibilityRoster) =>
  sealStatement(input, input.eligibleProductIds, input.deniedProductIds);

const checkRows = (current: boolean) => (rows: readonly (typeof Schema.Unknown.Type)[]) => {
  const decoded = decodeSeal(rows[0]);
  if (rows.length !== 1 || Option.isNone(decoded)) {
    return Effect.fail(failure());
  }
  const row = decoded.value;
  return (row.policyEpoch === row.sealedEpoch) === current &&
    row.sealedCatalogBasis === catalogSearchBasisStamp(row.laneCatalogBasis)
    ? Effect.succeed({ basisKey: row.basisKey, policyEpoch: row.policyEpoch })
    : Effect.fail(failure());
};

export const checkDiscoveryOmissionRows = checkRows(false);
export const checkDiscoveryVisibilityRows = checkRows(true);

export const readDiscoveryVisibilitySeal = (input: Slice & VisibilityRoster) =>
  Effect.suspend(() => {
    const { deniedProductIds: denied, eligibleProductIds: eligible } = input;
    const ids = [...eligible, ...denied];
    if (
      !((eligible.length === 1 && denied.length === 2) || (eligible.length === 2 && denied.length === 0)) ||
      new Set(ids).size !== ids.length ||
      !ids.every(Schema.is(uuid))
    ) {
      return Effect.fail(failure());
    }
    return discoveryVisibilityStatement(input).pipe(
      Effect.mapError(failure),
      Effect.flatMap(checkDiscoveryVisibilityRows),
    );
  });

export const readDiscoveryOmissionSeal = (
  input: Input,
): Effect.Effect<{ basisKey: string; policyEpoch: string }, Error> => {
  const ids = input.limitProductIds;
  if (ids.length !== 6 || new Set(ids).size !== 6 || !ids.every(Schema.is(uuid))) {
    return Effect.fail(failure());
  }
  return discoveryOmissionStatement(input).pipe(Effect.mapError(failure), Effect.flatMap(checkDiscoveryOmissionRows));
};
