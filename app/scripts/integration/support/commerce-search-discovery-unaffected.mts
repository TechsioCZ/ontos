import { isDeepStrictEqual } from 'node:util';
import { Effect, Option, Schema } from 'effect';
import type { Statement } from 'effect/sql';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import type { DiscoveryTenantPair } from './commerce-search-discovery-tenants.mts';

interface Input {
  readonly admin: Statement.Constructor;
  readonly second: DiscoveryTenantPair['second'];
}
const uuid = Schema.String.check(Schema.isUUID());
const row = Schema.Struct({
  coverageDigest: Schema.NonEmptyString,
  coverageSet: uuid,
  fingerprint: Schema.NonEmptyString,
  generation: Schema.NonEmptyString,
  languageTag: Schema.Literals(['cs-CZ', 'en-US']),
  policyEpoch: uuid,
  projectionRevision: Schema.String,
  recoveryEpoch: Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u)),
});
const decode = Schema.decodeUnknownOption(Schema.Tuple([row, row]), { onExcessProperty: 'error' });
const failure = () => new Error('Discovery did not prove unchanged second-tenant serving state');

interface RecoveryInput {
  readonly admin: Statement.Constructor;
  readonly first: DiscoveryTenantPair['first'];
  readonly projectionRevision: string;
  readonly requestId: string;
}

type ServingInput = (Input & { readonly kind: 'unchanged' }) | (RecoveryInput & { readonly kind: 'recovered' });

// Both recovery checks require a live Search seal, its Current Assortment authority and the same Core generation.
export const discoveryServingStatement = (input: ServingInput) => {
  const { admin } = input;
  const seller = input.kind === 'recovered' ? input.first : input.second;
  const pinned =
    input.kind === 'recovered'
      ? admin`
      runner.recovery_epoch = 1 and runner.lease_expires_at = '-infinity'::timestamptz
      and runner.requested = jsonb_build_array(jsonb_build_object('kind','RECOVER_FENCE_RECEIPT',
        'requestId',${input.requestId}::uuid::text,'recoveryEpoch','1'))
      and exists (
        select 1 from commerce_search.slice_runs b
        where b.tenant_id = l.tenant_id and b.lane_id = l.lane_id and b.status = 'ACTIVATED'
          and b.generation_key::text = r.active_generation_key and b.recovery_epoch = runner.recovery_epoch
      )`
      : admin`
      l.lane_id::text || ':' || l.seal_revision::text || ':' || l.core_active_revision::text || ':' ||
        l.core_invalidation_revision::text = case s.language_tag
          when 'cs-CZ' then ${input.second.projectionRevision} when 'en-US' then ${input.second.englishProjectionRevision} end`;
  return admin`
    select s.language_tag as "languageTag", runner.recovery_epoch::text as "recoveryEpoch",
      l.coverage_set_id as "coverageSet", l.coverage_digest as "coverageDigest", l.policy_epoch as "policyEpoch",
      r.active_generation_key as generation, r.fingerprint,
      l.lane_id::text || ':' || l.seal_revision::text || ':' || l.core_active_revision::text || ':' ||
        l.core_invalidation_revision::text as "projectionRevision"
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
    join commerce_search.projection_runners runner on runner.tenant_id = s.tenant_id
      and runner.selling_legal_entity_id = s.selling_legal_entity_id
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
      and a.storefront_app_id = s.storefront_app_id and a.storefront_application_id = ${seller.storefrontRegistrationId}
    join assortment.assortment_decision_set_fences f on f.tenant_id = s.tenant_id
    where s.tenant_id = ${seller.tenantId} and s.selling_legal_entity_id = ${seller.legalEntityId}
      and s.storefront_app_id = ${seller.storefrontAppId} and s.market_id = ${seller.marketId}
      and s.language_tag in ('cs-CZ', 'en-US') and s.channel = 'B2C' and s.subject_class = 'GUEST'
      and s.state = 'ACTIVE' and l.state = 'SERVING'
      -- Sealing advances the revision but retains the successor document. Only a future seal is staging.
      and (l.successor is null or (l.successor->>'sealRevision')::bigint <= l.seal_revision)
      and statement_timestamp() >= l.valid_from and statement_timestamp() < l.valid_until
      and (l.release_deadline is null or statement_timestamp() < l.release_deadline)
      and ${pinned}
      and not exists (
        select 1 from commerce_search.slice_runs b
        join commerce_search.slice_lanes candidate on candidate.tenant_id = b.tenant_id and candidate.lane_id = b.lane_id
        where candidate.tenant_id = s.tenant_id and candidate.slice_id = s.slice_id and b.status = 'RUNNING'
      )
      and f.generation::text = l.policy_epoch
      and r.staging_json->>'generationKey' = r.active_generation_key
      and r.staging_json->>'digest' = r.fingerprint
    order by case s.language_tag when 'cs-CZ' then 1 else 2 end
    limit 3
  `;
};
const snapshot = (input: ServingInput) => {
  const failed =
    input.kind === 'recovered'
      ? () => new Error('Discovery did not prove both recovered seller publications')
      : failure;
  return discoveryServingStatement(input).pipe(
    Effect.mapError(failed),
    Effect.flatMap((rows) => {
      const decoded = decode(rows);
      if (Option.isNone(decoded)) {
        return Effect.fail(failed());
      }
      const [cs, en] = decoded.value;
      return cs.languageTag === 'cs-CZ' &&
        en.languageTag === 'en-US' &&
        servingRevision(cs.projectionRevision) &&
        servingRevision(en.projectionRevision) &&
        (input.kind === 'recovered'
          ? cs.projectionRevision === input.projectionRevision && cs.recoveryEpoch === '1'
          : cs.projectionRevision === input.second.projectionRevision &&
            en.projectionRevision === input.second.englishProjectionRevision) &&
        cs.recoveryEpoch === en.recoveryEpoch &&
        cs.policyEpoch === en.policyEpoch
        ? Effect.succeed(decoded.value)
        : Effect.fail(failed());
    }),
  );
};
export const observeDiscoveryRecovered = (input: RecoveryInput) =>
  snapshot({ ...input, kind: 'recovered' }).pipe(
    Effect.map(([cs, en]) => ({
      recoveredEnglishRevision: en.projectionRevision,
      recoveredRevision: cs.projectionRevision,
    })),
  );

export const verifyDiscoveryUnaffected = (
  input: Input,
  before: readonly (typeof row.Type)[],
): Effect.Effect<void, Error> =>
  snapshot({ ...input, kind: 'unchanged' }).pipe(
    Effect.flatMap((after) => (isDeepStrictEqual(before, after) ? Effect.void : Effect.fail(failure()))),
  );

export const startDiscoveryUnaffected = (input: Input): Effect.Effect<Effect.Effect<void, Error>, Error> =>
  snapshot({ ...input, kind: 'unchanged' }).pipe(Effect.map((before) => verifyDiscoveryUnaffected(input, before)));
