import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Result, Schema } from 'effect';

import type { DiscoveryCodeSlice } from './commerce-search-discovery-code-evidence.mts';
import { discoveryInventory } from './commerce-search-discovery-expected.mts';

type Input = DiscoveryCodeSlice & {
  readonly catalogBasis: CatalogSearchBasis;
  readonly knownProductId: string;
  readonly knownVariantId: string;
} & (
    | { readonly phase: 'before' }
    | {
        readonly inventoryProductId: string;
        readonly inventoryVariantId: string;
        readonly phase: 'paused' | 'recovered';
      }
  );

const encodeBasis = Schema.encodeResult(Schema.fromJsonString(CatalogSearchBasisSchema));

export const discoveryInventorySealStatement = (input: Input) => {
  const { admin, knownProductId } = input;
  const recovered = input.phase === 'recovered';
  const product = recovered ? input.inventoryProductId : knownProductId;
  const variant = recovered ? input.inventoryVariantId : input.knownVariantId;
  const { newSku, oldSku } = discoveryInventory;
  const products = (id: string) => admin`array(
    select e.corpus_kind from core.search_structured_entries e
    where e.tenant_id = p.tenant_id and e.scope_id = p.scope_id and e.resource_id = ${id}
    limit 2
  )`;
  const expectedInventory = recovered ? admin`array['public']` : admin`array[]::text[]`;
  const inventory =
    input.phase === 'before'
      ? admin``
      : admin`
    and ${products(input.inventoryProductId)} = ${expectedInventory}`;
  // Compare the entire bounded result: filtering by expected owner would hide competing or broken joins.
  return admin<{ readonly verified: boolean | null }>`
    select ${products(knownProductId)} = array['public']${inventory}
      and not exists (
        select 1 from core.search_structured_codes c
        where c.tenant_id = p.tenant_id and c.scope_id = p.scope_id and c.code_value = ${recovered ? oldSku : newSku}
      )
      and array(
        select e.resource_id = ${product} and e.corpus_kind = 'public'
          and m.member_key = ${`display/${input.tenantId}/commerce.catalog/commerce.catalog.variant/${variant}`}
          and c.target = ${`1/v/1/${variant}`} and c.code_kind = 'sku' and c.state = 'current'
        from core.search_structured_codes c
        left join core.search_structured_entries e on e.tenant_id = c.tenant_id and e.scope_id = c.scope_id
          and e.entry_id = c.entry_id
        left join core.search_structured_members m on m.tenant_id = c.tenant_id and m.scope_id = c.scope_id
          and m.entry_id = c.entry_id and m.ordinal = c.member_ordinal
        where c.tenant_id = p.tenant_id and c.scope_id = p.scope_id and c.code_value = ${recovered ? newSku : oldSku}
        limit 2
      ) = array[true] as verified
    from commerce_search.discovery_slices s
    join commerce_search.slice_lanes l
      on l.tenant_id = s.tenant_id and l.slice_id = s.slice_id and l.lane_id = s.serving_lane_id
    join core.search_projection_rebuilds r
      on r.tenant_id = l.tenant_id and r.slice_key = l.lane_id::text
      and r.source_module_key = 'commerce.catalog' and r.source_resource_type = 'commerce.catalog.product'
      and r.writer_module_key = 'commerce.search' and r.projection_key = 'commerce.search.discovery'
      and r.active_revision = l.core_active_revision and r.invalidation_revision = l.core_invalidation_revision
      and r.coverage_verified and r.covered_invalidation_revision = r.invalidation_revision
    join core.search_structured_scopes p
      on p.tenant_id = r.tenant_id and p.source_module_key = r.source_module_key
      and p.source_resource_type = r.source_resource_type and p.writer_module_key = r.writer_module_key
      and p.projection_key = r.projection_key and p.slice_key = r.slice_key
      and p.generation_key = r.active_generation_key and p.profile_fingerprint = l.profile_fingerprint
      and p.corpus_kind = 'public'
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
      -- Core retains the activated manifest. A pending stage names a different generation.
      and r.staging_json->>'generationKey' = r.active_generation_key
      and r.staging_json->>'digest' = r.fingerprint
      and l.catalog_basis = ${Result.getOrNull(encodeBasis(input.catalogBasis))}::jsonb
    limit 2
  `;
};

const failure = (phase: Input['phase'], reason: string) => new Error(`Discovery inventory seal ${phase}: ${reason}`);

export const verifyDiscoveryInventorySeal = (input: Input): Effect.Effect<void, Error> =>
  discoveryInventorySealStatement(input).pipe(
    Effect.mapError(() => failure(input.phase, 'read failed')),
    Effect.flatMap((rows) => {
      if (rows.length !== 1) {
        return Effect.fail(failure(input.phase, 'missing or competing generation'));
      }
      return rows[0]?.verified === true ? Effect.void : Effect.fail(failure(input.phase, 'product or SKU mismatch'));
    }),
  );
