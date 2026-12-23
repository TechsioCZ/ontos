import { CoreSearchStructuredProfileSchema } from '@app/core-runtime/search/structured/contracts';
import type { PgClient } from '@effect/sql-pg';
import { Effect, Option, Schema } from 'effect';

import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import type { SliceMetricLayout } from '../../src/configuration/lifecycle/lane-routines.ts';
import { SliceMetricLayoutSchema } from '../../src/configuration/lifecycle/lane-routines.ts';
import { discoveryProfileFingerprint } from '../../src/configuration/policy/profile.ts';
import type { DiscoveryProfileInput } from '../../src/configuration/policy/profile.ts';
import type { BusinessDefaults } from '../../src/configuration/policy/schema.ts';
import { groupUnitsOfOptions } from '../../src/projection/groups/units.ts';

/*
 * Search's lane inventory as the seller's runner leaves it, for tests that assess a configuration over real
 * PostgreSQL: a Guest slice of one storefront and language, its Products lane, and the Category and Content units
 * that serve beside it.
 */

/** The language every seeded slice serves and the business defaults its Tenant is pinned to. */
export interface ConfigurationLaneScope {
  readonly defaults: BusinessDefaults;
  readonly languageTag: DiscoveryProfileInput['language'];
}

/** A slice that plans no metric: no price or availability is bound to its lane. */
export const emptySliceLayout = { metricBindings: {}, metrics: [] } satisfies SliceMetricLayout;

const stamp = 'lane-proof';
const encodeMetricLayout = Schema.encodeSync(Schema.fromJsonString(SliceMetricLayoutSchema));
const encodeProfile = Schema.encodeSync(Schema.fromJsonString(CoreSearchStructuredProfileSchema));
const installed = { adapterRevision: 'v1', kind: 'installed' } as const;

/**
 * The lane seeding of one scope. A slice's language is described without morphology, so its Products profile is the
 * fold-only one of the defaults' options and the slice's metric layout.
 */
export const configurationLaneSeeding = ({ defaults, languageTag }: ConfigurationLaneScope) => {
  const profileForLayout = ({ metrics }: SliceMetricLayout) =>
    discoveryProfileFingerprint({
      analyzer: { kind: 'none' },
      group: 'PRODUCTS',
      language: languageTag,
      metrics,
      options: defaults.options,
    });
  /**
   * The seller's runner serves the Category and Content units of the defaults for the storefront (D26): a
   * configuration answering those groups is ready only where they serve.
   */
  const seedServingGroupUnits = Effect.fn('CommerceSearchTest.seedServingGroupUnits')(function* seedServingGroupUnits(
    admin: PgClient.PgClient,
    tenantId: string,
    seller: string,
    storefront: string,
  ) {
    const units = yield* groupUnitsOfOptions({
      analyzer: { kind: 'none' },
      installed: {
        ...commerceSearchCapabilityStates,
        'catalog.category-public': installed,
        'content.publication': installed,
      },
      options: defaults.options,
      // The seeded slices record no registration: their storefront has no Content page choice yet.
      pageChoice: Option.none(),
      scope: { languageTag, storefrontAppId: storefront },
    });
    yield* Effect.forEach(
      units,
      (unit) => admin`insert into commerce_search.discovery_group_units
          (tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
           profile, analyzer_identity, state, core_active_revision, core_invalidation_revision, covered_position, covered_at)
          values (${tenantId}, ${seller}, ${crypto.randomUUID()}, ${storefront}, ${languageTag}, ${unit.group},
           ${unit.profileFingerprint}, ${encodeProfile(unit.profile)}::jsonb, ${unit.analyzerIdentity}, 'SERVING', 1, 0, 0,
           clock_timestamp())
          on conflict do nothing`,
      { concurrency: 1, discard: true },
    );
  });
  /** One Guest slice with a lane of the Products profile `p1`, serving or only verified, and its serving group units. */
  const seedConfigurationLane = Effect.fn('CommerceSearchTest.seedConfigurationLane')(function* seedConfigurationLane(
    admin: PgClient.PgClient,
    tenantId: string,
    seller: string,
    storefront: string,
    p1: string,
    serving: boolean,
    metricLayout: SliceMetricLayout = emptySliceLayout,
  ) {
    const slice = crypto.randomUUID();
    const lane = crypto.randomUUID();
    yield* admin`insert into commerce_search.discovery_slices
          (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel,
           subject_class, state, planned_from)
          values (${tenantId}, ${seller}, ${slice}, ${storefront}, 'sample-market', ${languageTag}, 'B2C', 'GUEST', 'PLANNED',
           jsonb_build_object('metricLayout', ${encodeMetricLayout(metricLayout)}::jsonb))`;
    yield* admin`insert into commerce_search.slice_lanes
          (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings, analyzer_identity,
           catalog_basis, classification_basis, coverage_digest, coverage_set_id, policy_epoch, slice_basis_key,
           valid_from, valid_until, core_active_revision, core_invalidation_revision)
          values (${tenantId}, ${slice}, ${lane}, ${p1}, ${serving ? 'SERVING' : 'VERIFIED'}, '{}'::jsonb, ${stamp}, '{}'::jsonb, ${stamp},
           ${stamp}, ${crypto.randomUUID()}, ${stamp}, ${stamp}, clock_timestamp(), clock_timestamp() + interval '1 week', 1, 0)`;
    if (serving) {
      yield* admin`update commerce_search.discovery_slices set serving_lane_id = ${lane}, state = 'ACTIVE'
            where tenant_id = ${tenantId} and slice_id = ${slice}`;
    }
    yield* seedServingGroupUnits(admin, tenantId, seller, storefront);
    return { lane, slice };
  });
  return { profileForLayout, seedConfigurationLane };
};
