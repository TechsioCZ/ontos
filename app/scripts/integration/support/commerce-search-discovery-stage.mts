import { isDeepStrictEqual } from 'node:util';
import { CORE_SEARCH_EMPTY_GENERATION_DIGEST, coreSearchGenerationDigest } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';
import type { DiscoveryCodeSlice } from './commerce-search-discovery-code-evidence.mts';

export type DiscoveryStageInput = DiscoveryCodeSlice & { readonly requestId: string };
const uuid = Schema.String.check(Schema.isUUID());
const fingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const generation = uuid.pipe(Schema.brand('DiscoveryGenerationKey'));
const stageSchema = Schema.Struct({
  deliveryId: uuid.pipe(Schema.brand('DiscoveryDeliveryId')),
  digest: fingerprint,
  documentCount: Schema.Int.check(Schema.isGreaterThan(0)),
  generationKey: generation,
  previousGenerationKey: generation,
  runId: uuid.pipe(Schema.brand('DiscoveryRunId')),
});
export type DiscoveryStage = typeof stageSchema.Encoded;
const decode = Schema.decodeUnknownOption(
  Schema.Tuple([Schema.Struct({ ...stageSchema.fields, pages: Schema.NonEmptyArray(fingerprint) })]),
);
interface Resume {
  readonly projectionRevision: string;
  readonly stage: DiscoveryStage;
}

export const discoveryStageStatement = (input: DiscoveryStageInput, resume?: Resume) => {
  const { admin } = input;
  const advance = resume === undefined ? 0 : 1;
  const phase =
    resume === undefined
      ? admin`
      b.status = 'RUNNING' and prior.generation_key::text = r.active_generation_key
      and prior.rebuild_version = r.rebuild_version and b.rebuild_version > r.rebuild_version
      and (l.successor is null or (l.successor->>'sealRevision')::bigint <= l.seal_revision)`
      : admin`
      b.status = 'ACTIVATED' and prior.generation_key = ${resume.stage.previousGenerationKey}
      and r.active_generation_key = b.generation_key::text and r.rebuild_version = b.rebuild_version
      and r.fingerprint = r.staging_json->>'digest'
      and l.successor->>'generationKey' = r.active_generation_key
      and l.successor->>'sealRevision' = l.seal_revision::text
      and l.successor->>'coreActiveRevision' = r.active_revision::text
      and l.successor->>'coreInvalidationRevision' = r.invalidation_revision::text
      and l.successor->>'coverageSetId' = l.coverage_set_id::text
      and l.successor->>'coverageDigest' = l.coverage_digest
      and l.successor->'catalogBasis' = l.catalog_basis
      and concat_ws(':', l.lane_id, l.seal_revision, r.active_revision, r.invalidation_revision) = ${resume.projectionRevision}`;
  // The writer checkpoints owner pages separately. Only nonempty pages advance Core's digest and nextPage.
  return admin`
    select b.run_id as "runId", b.generation_key as "generationKey", prior.generation_key as "previousGenerationKey",
      d.outbox_delivery_id as "deliveryId", r.staging_json->>'digest' as digest, receipts.total as "documentCount", receipts.pages
    from commerce_search.discovery_slices s
    join core.legal_entities seller on seller.tenant_id = s.tenant_id and seller.legal_entity_id = s.selling_legal_entity_id
      and seller.status = 'active'
    join commerce_search.slice_lanes l on l.tenant_id = s.tenant_id and l.slice_id = s.slice_id and l.lane_id = s.serving_lane_id
    join commerce_search.projection_runners runner on runner.tenant_id = s.tenant_id and runner.selling_legal_entity_id = s.selling_legal_entity_id
    join commerce_search.slice_runs b on b.tenant_id = l.tenant_id and b.lane_id = l.lane_id and b.recovery_epoch = runner.recovery_epoch
    join commerce_search.slice_runs prior on prior.tenant_id = b.tenant_id and prior.lane_id = b.lane_id
      and prior.status = 'ACTIVATED' and prior.generation_key <> b.generation_key
    join core.domain_events ev on ev.tenant_id = s.tenant_id and ev.legal_entity_id = s.selling_legal_entity_id
      and ev.action_invocation_id = ${input.requestId} and ev.producer_module_key = 'commerce.search'
      and ev.event_type = 'commerce.search.projection-work-requested.v1'
      and ev.payload_json = jsonb_build_object('requestId', ev.action_invocation_id, 'sellingLegalEntityId', s.selling_legal_entity_id)
    join core.outbox_messages m on m.domain_event_id = ev.domain_event_id and m.tenant_id = ev.tenant_id
      and m.topic = ev.event_type and m.producer_module_key = ev.producer_module_key and m.payload_json = ev.payload_json
    join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id and d.consumer_module_key = 'commerce.search'
      and d.worker_key = 'commerce.search.run-search-projection-work'
      and b.lease_owner = lpad(ev.tenant_sequence_no::text, 19, '0') || ':' || d.outbox_delivery_id::text
    join core.search_projection_rebuilds r on r.tenant_id = l.tenant_id and r.slice_key = l.lane_id::text
      and r.source_module_key = 'commerce.catalog' and r.source_resource_type = 'commerce.catalog.product'
      and r.writer_module_key = 'commerce.search' and r.projection_key = 'commerce.search.discovery'
      and r.active_revision = l.core_active_revision and r.invalidation_revision = l.core_invalidation_revision
      and r.coverage_verified and r.covered_invalidation_revision = r.invalidation_revision
      and r.staging_json->>'generationKey' = b.generation_key::text and r.staging_json->>'rebuildVersion' = b.rebuild_version::text
      and r.staging_json->>'expectedActiveRevision' = (r.active_revision - ${advance}::int)::text
      and r.staging_json->>'expectedInvalidationRevision' = r.invalidation_revision::text
    join lateral (
      select sum(p.document_count)::int as total, array_agg(p.fingerprint order by p.page_index) filter (where p.document_count > 0) as pages
      from commerce_search.slice_run_pages p where p.tenant_id = b.tenant_id and p.run_id = b.run_id
      having min(p.page_index) = 0 and max(p.page_index) + 1 = count(*)
    ) receipts on receipts.total > 0 and r.staging_json->'documentCount' = to_jsonb(receipts.total)
      and r.staging_json->'nextPage' = to_jsonb(cardinality(receipts.pages))
    where s.tenant_id = ${input.tenantId} and s.selling_legal_entity_id = ${input.legalEntityId}
      and s.storefront_app_id = ${input.storefrontAppId} and s.market_id = ${input.marketId}
      and s.language_tag = ${input.languageTag} and s.language_tag = 'cs-CZ' and s.channel = 'B2C' and s.subject_class = 'GUEST'
      and s.state = 'ACTIVE' and l.state = 'SERVING'
      and statement_timestamp() >= l.valid_from and statement_timestamp() < l.valid_until
      and (l.release_deadline is null or statement_timestamp() < l.release_deadline)
      and concat_ws(':', l.lane_id, l.seal_revision - ${advance}::int, r.active_revision - ${advance}::int, r.invalidation_revision) = ${input.projectionRevision}
      and ${phase}
      and not exists (
        select 1 from commerce_search.slice_runs other join commerce_search.slice_lanes candidate
          on candidate.tenant_id = other.tenant_id and candidate.lane_id = other.lane_id
        where candidate.tenant_id = s.tenant_id and candidate.slice_id = s.slice_id and other.status = 'RUNNING' and other.run_id <> b.run_id
      )
      and not exists (
        select 1 from core.search_structured_scopes extra where extra.tenant_id = r.tenant_id
          and extra.source_module_key = r.source_module_key and extra.source_resource_type = r.source_resource_type
          and extra.writer_module_key = r.writer_module_key and extra.projection_key = r.projection_key and extra.slice_key = r.slice_key
          and extra.generation_key not in (prior.generation_key::text, b.generation_key::text)
      )
      and (select count(*) from core.search_structured_scopes p
        where p.tenant_id = r.tenant_id and p.source_module_key = r.source_module_key and p.source_resource_type = r.source_resource_type
          and p.writer_module_key = r.writer_module_key and p.projection_key = r.projection_key and p.slice_key = r.slice_key
          and p.generation_key in (r.active_generation_key, b.generation_key::text)
          and p.profile_fingerprint = l.profile_fingerprint and p.corpus_kind = 'public'
          and (select count(*) from core.search_structured_entries e where e.tenant_id = p.tenant_id and e.scope_id = p.scope_id) = receipts.total
          and (select count(*) from core.search_index_entries i join core.search_structured_entries e
            on e.tenant_id = i.tenant_id and e.scope_id = i.structured_scope_id and e.resource_id = i.source_resource_id
            where i.tenant_id = p.tenant_id and i.structured_scope_id = p.scope_id and i.generation_key = p.generation_key
              and i.source_module_key = p.source_module_key and i.source_resource_type = p.source_resource_type
              and i.writer_module_key = p.writer_module_key and i.projection_key = p.projection_key and i.slice_key = p.slice_key
              and not i.deleted) = receipts.total
      ) = ${2 - advance}::int
    limit 2
  `;
};

const failure = () => new Error('Discovery did not prove a unique, complete REBUILD generation');
const read = (input: DiscoveryStageInput, resume?: Resume): Effect.Effect<DiscoveryStage, Error> =>
  discoveryStageStatement(input, resume).pipe(
    Effect.mapError(failure),
    Effect.flatMap((rows) => {
      const result = decode(rows);
      if (Option.isNone(result)) {
        return Effect.fail(failure());
      }
      const [{ pages, ...stage }] = result.value;
      let digest: string = CORE_SEARCH_EMPTY_GENERATION_DIGEST;
      for (const page of pages) {
        digest = coreSearchGenerationDigest(digest, page);
      }
      if (
        stage.previousGenerationKey === stage.generationKey ||
        digest !== stage.digest ||
        (resume !== undefined && !isDeepStrictEqual(stage, resume.stage))
      ) {
        return Effect.fail(failure());
      }
      return Effect.succeed(Object.freeze(stage));
    }),
  );
export const observeDiscoveryStage = (input: DiscoveryStageInput): Effect.Effect<DiscoveryStage, Error> => read(input);
export const verifyDiscoveryResumed = (
  input: DiscoveryStageInput,
  stage: DiscoveryStage,
  projectionRevision: string,
): Effect.Effect<void, Error> => read(input, { projectionRevision, stage }).pipe(Effect.asVoid);
