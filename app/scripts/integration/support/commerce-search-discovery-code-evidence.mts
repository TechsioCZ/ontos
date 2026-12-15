import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Result, Schema } from 'effect';
import type { Statement } from 'effect/sql';

import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';
import { readDiscoveryPackage } from './commerce-search-discovery-retail.mts';

export interface DiscoveryCodeSlice {
  readonly admin: Statement.Constructor;
  readonly languageTag: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly projectionRevision: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}
interface DiscoveryGtinInput extends DiscoveryCodeSlice {
  readonly contentRevision: number;
  readonly gtin: string;
  readonly packageDefinitionId: string;
}
type DiscoveryCodeInput = (
  | (DiscoveryCodeSlice & { readonly catalogBasis: CatalogSearchBasis; readonly kind: 'currentSku' })
  | (DiscoveryGtinInput & { readonly kind: 'gtin' })
  | (DiscoveryCodeSlice & { readonly formerSku: string; readonly kind: 'sku' })
) & {
  readonly productId: string;
  readonly variantId: string;
};

const encodeBasis = Schema.encodeResult(Schema.fromJsonString(CatalogSearchBasisSchema));

const codeTarget = (input: DiscoveryCodeInput): readonly [string, string, string, string] => {
  if (input.kind === 'gtin') {
    return ['gtin', 'current', input.gtin, `1/l/1/${input.packageDefinitionId}/${input.contentRevision}`];
  }
  const target = `1/v/1/${input.variantId}`;
  return input.kind === 'sku'
    ? ['sku', 'historical', input.formerSku, target]
    : ['sku', 'current', discoveryExpectedFacts['guest-czech-mug'][1].exactSku.query, target];
};

export const discoveryCodeStatement = (input: DiscoveryCodeInput) => {
  const member = `display/${input.tenantId}/commerce.catalog/commerce.catalog.variant/${input.variantId}`;
  // Target grammar v1: the displayed original Variant, or a displayed package level with its receipt revision.
  const [kind, state, value, target] = codeTarget(input);
  // An unencodable basis binds SQL NULL, so equality cannot admit a lane.
  const basis =
    input.kind === 'currentSku'
      ? input.admin` and l.catalog_basis = ${Result.getOrNull(encodeBasis(input.catalogBasis))}::jsonb`
      : input.admin``;
  // Compare attribution in SELECT, not WHERE: a second owner must fail even when the expected owner matches.
  return input.admin<{ readonly attributed: boolean | null }>`
    select e.resource_id = ${input.productId} and m.member_key = ${member} and c.target = ${target}
      and c.code_kind = ${kind} and c.state = ${state} as attributed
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
    join core.search_structured_codes c on c.tenant_id = p.tenant_id and c.scope_id = p.scope_id
    join core.search_structured_entries e on e.tenant_id = c.tenant_id and e.scope_id = c.scope_id
      and e.entry_id = c.entry_id and e.corpus_kind = 'public'
    left join core.search_structured_members m on m.tenant_id = c.tenant_id and m.scope_id = c.scope_id
      and m.entry_id = c.entry_id and m.ordinal = c.member_ordinal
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
      and c.code_value = ${value}${basis}
    limit 2
  `;
};

const failure = () => new Error('Discovery did not prove unique serving code attribution');

export const checkDiscoveryCodeRows = (rows: readonly { readonly attributed: boolean | null }[]) =>
  rows.length === 1 && rows[0]?.attributed === true ? Effect.void : Effect.fail(failure());

export const verifyDiscoveryCodeAttribution = (input: DiscoveryCodeInput): Effect.Effect<void, Error> =>
  discoveryCodeStatement(input).pipe(Effect.mapError(failure), Effect.flatMap(checkDiscoveryCodeRows));

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
type PackageJourney = DiscoveryGtinInput & Parameters<typeof readDiscoveryPackage>[0] & { readonly catalog: Catalog };
const GtinProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryGtinProof'));
export type DiscoveryGtinProof = typeof GtinProof.Type;
const verified = new WeakMap<object, { readonly catalog: WeakRef<Catalog>; readonly revision: string }>();

export const isDiscoveryGtinProof = (proof: typeof Schema.Unknown.Type, catalog: Catalog, revision: string) => {
  const receipt = Schema.is(GtinProof)(proof) ? verified.get(proof) : undefined;
  return receipt?.catalog.deref() === catalog && receipt.revision === revision;
};

/** D24 deliberately hides the code target. Check the same serving generation on both sides of the real request. */
export const runDiscoveryPackage = Effect.fn('Discovery.runPackage')(function* runPackage(input: PackageJourney) {
  const { catalog, gtin, projectionRevision } = input;
  if (gtin !== discoveryExpectedFacts['guest-czech-mug'][1].packageGtin.query) {
    return yield* Effect.fail(failure());
  }
  const attribution = verifyDiscoveryCodeAttribution({
    ...input,
    kind: 'gtin',
    productId: catalog.permitted,
    variantId: catalog.permittedVariant,
  });
  yield* attribution;
  const answer = yield* readDiscoveryPackage(input);
  yield* verifyDiscoveryListing(catalog, 'packageGtin', answer.body);
  yield* attribution;
  const proof = GtinProof.make(Object.freeze({}));
  verified.set(proof, { catalog: new WeakRef(catalog), revision: projectionRevision });
  return proof;
});
