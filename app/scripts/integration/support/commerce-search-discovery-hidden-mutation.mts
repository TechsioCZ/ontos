import { isDeepStrictEqual } from 'node:util';
import { Effect, Option, Schema } from 'effect';
import { createMug } from './commerce-search-discovery-catalog.mts';
import type { DiscoveryCodeSlice } from './commerce-search-discovery-code-evidence.mts';
import { discoveryLimitCorpus } from './commerce-search-discovery-expected.mts';
import { isDiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import type { DiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';

type Slice = DiscoveryCodeSlice & { readonly catalog: Parameters<typeof isDiscoveryGroupsProof>[1] };
type Input = Slice & Parameters<typeof createMug>[0] & { readonly groupsProof: DiscoveryGroupsProof };
const title = `${discoveryLimitCorpus.query} skrytá`;
const snapshot = Schema.Struct({
  fingerprint: Schema.NonEmptyString,
  generation: Schema.NonEmptyString,
  manifest: Schema.NonEmptyString,
  projectionRevision: Schema.NonEmptyString,
  scope: Schema.NonEmptyString,
});
const decode = Schema.decodeUnknownOption(Schema.Tuple([snapshot]), { onExcessProperty: 'error' });
const failure = () => new Error('Discovery hidden mutation: owner or serving state unverified');
interface Ids {
  readonly productId: string;
  readonly variantId: string;
}
export type DiscoveryHiddenMutationProof = Ids & {
  readonly generation: string;
  readonly projectionRevision: string;
  readonly title: string;
};
const issued = new WeakMap<
  DiscoveryHiddenMutationProof,
  { readonly groupsProof: DiscoveryGroupsProof; readonly initial: typeof snapshot.Type }
>();
export const isDiscoveryHiddenMutationProof = (
  proof: DiscoveryHiddenMutationProof,
  groupsProof: DiscoveryGroupsProof,
) => issued.has(proof) && issued.get(proof)?.groupsProof === groupsProof;

// One statement snapshot binds the committed owner rows to the old public projection.
export const discoveryHiddenMutationStatement = (input: Slice, ids?: Ids) => {
  const { admin, tenantId } = input;
  const member = (id: string) => `display/${tenantId}/commerce.catalog/commerce.catalog.variant/${id}`;
  const owner =
    ids === undefined
      ? admin`not exists (select 1 from catalog.products where tenant_id = ${tenantId} and name = ${title})`
      : admin`
  array(select product.product_id = ${ids.productId} and product.lifecycle_state = 'DRAFT' and product.current_revision = 1
    and v.variant_id = ${ids.variantId} and v.lifecycle_state = 'WORK_IN_PROGRESS' and v.current_revision = 1
    from catalog.products product left join catalog.product_variants v using (tenant_id, product_id)
    where product.tenant_id = ${tenantId} and product.name = ${title} limit 2) = array[true]
  and not exists (select 1 from core.search_structured_entries e where e.tenant_id = p.tenant_id and e.scope_id = p.scope_id and e.resource_id = ${ids.productId})
  and not exists (select 1 from core.search_index_entries i where i.tenant_id = p.tenant_id and i.structured_scope_id = p.scope_id and i.source_resource_id = ${ids.productId})
  and not exists (select 1 from core.search_structured_members m where m.tenant_id = p.tenant_id and m.scope_id = p.scope_id and m.member_key = ${member(ids.variantId)})`;
  return admin`
 select r.active_generation_key as generation, r.fingerprint, p.scope_id::text as scope,
 encode(sha256(convert_to(jsonb_build_array(r.staging_json, l.coverage_digest, l.coverage_set_id,
   l.slice_basis_key, l.catalog_basis, l.classification_basis, l.policy_epoch, l.successor,
   l.valid_from, l.valid_until, l.release_deadline)::text, 'UTF8')), 'hex') as manifest,
 l.lane_id::text || ':' || l.seal_revision::text || ':' || l.core_active_revision::text || ':' || l.core_invalidation_revision::text as "projectionRevision"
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
      and exists (select 1 from core.search_structured_entries e where e.tenant_id = p.tenant_id and e.scope_id = p.scope_id and e.resource_id = ${input.catalog.permitted})
      and ${owner}
    limit 2`;
};
const inspect = (input: Slice, ids?: Ids) =>
  discoveryHiddenMutationStatement(input, ids).pipe(
    Effect.mapError(failure),
    Effect.flatMap((rows) => {
      const result = decode(rows);
      return Option.isSome(result) && result.value[0].projectionRevision === input.projectionRevision
        ? Effect.succeed(result.value[0])
        : Effect.fail(failure());
    }),
  );

// Recheck the retained manifest and draft exclusions after the last HTTP response, not only after creation.
export const verifyDiscoveryHiddenMutation = Effect.fn('Discovery.verifyHiddenMutation')(function* verifyHiddenMutation(
  input: Input,
  proof: DiscoveryHiddenMutationProof,
) {
  const saved = issued.get(proof);
  if (
    saved === undefined ||
    saved.groupsProof !== input.groupsProof ||
    !isDeepStrictEqual(saved.initial, yield* inspect(input, proof))
  ) {
    yield* Effect.fail(failure());
  }
});

export const runDiscoveryHiddenMutation = Effect.fn('Discovery.hiddenMutation')(function* hiddenMutation(input: Input) {
  const { groupsProof, projectionRevision } = input;
  if (
    input.languageTag !== 'cs-CZ' ||
    !servingRevision(projectionRevision) ||
    !isDiscoveryGroupsProof(groupsProof, input.catalog, projectionRevision)
  ) {
    return yield* Effect.fail(failure());
  }
  const before = yield* inspect(input);
  const { productRef, variantRef } = yield* createMug(input, title);
  const ids = { productId: productRef.resourceId, variantId: variantRef.resourceId };
  const after = yield* inspect(input, ids);
  if (ids.productId === ids.variantId || !isDeepStrictEqual(before, after)) {
    return yield* Effect.fail(failure());
  }
  const proof = Object.freeze({ ...ids, generation: before.generation, projectionRevision, title });
  issued.set(proof, { groupsProof, initial: before });
  return proof;
});
