import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ConfigurationScopeSchema } from '../../shared/configuration/policy.ts';
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { assessConfigurationReadiness } from '../../src/configuration/lifecycle/assessment.ts';
import type { AssessConfigurationReadinessInput } from '../../src/configuration/lifecycle/assessment.ts';
import {
  ReadinessGroupUnitIdSchema,
  ReadinessLaneIdSchema,
  ReadinessSliceIdSchema,
} from '../../src/configuration/lifecycle/contracts.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { effectiveCapabilityRequirements, resolveEffectivePolicy } from '../../src/configuration/policy/effective.ts';
import type { SearchOptionsPatch } from '../../src/configuration/policy/schema.ts';

// I1 #1764: a Tenant draft is assessed against the merged options of every inheriting Storefront, not on its own.
const scopeOf = (storefrontAppId: string) =>
  Schema.decodeUnknownSync(ConfigurationScopeSchema)({
    languageTag: 'en',
    storefrontAppId,
    tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
const kitchen = scopeOf('kitchen-shop');
const garden = scopeOf('garden-shop');
const installed = { adapterRevision: 'v1', kind: 'installed' } as const;
// Garden already narrowed its own sorts to relevance before the Tenant draft was written.
const gardenOverride = { allowedSorts: ['RELEVANCE'] } as const satisfies SearchOptionsPatch;

const inputFor = Effect.fn('test.inheritanceInput')(function* inputFor(tenantOptions: SearchOptionsPatch) {
  const policy = {
    businessDefaults: discoveryDefaultsV1,
    revisionId: 'revision-1',
    section: {
      layers: [
        { kind: 'TENANT', options: tenantOptions },
        { kind: 'STOREFRONT', options: gardenOverride, storefrontAppId: garden.storefrontAppId },
      ],
      schemaVersion: 1,
    },
  } as const;
  const { catalogUses } = yield* effectiveCapabilityRequirements(
    yield* resolveEffectivePolicy({ ...policy, scope: kitchen, section: { layers: [], schemaVersion: 1 } }),
  );
  return {
    capabilities: {
      ...commerceSearchCapabilityStates,
      'catalog.category-public': installed,
      'catalog.search-source': installed,
      'content.publication': installed,
      'pricing.listing-price': installed,
    },
    lexiconBounds: { maxAlternatives: 4, maxDirections: 10, maxPhraseTokens: 4, maxRules: 20 },
    lexiconSection: { layers: [], schemaVersion: 1 },
    policy,
    retiredRuleIds: [],
    retirementRevision: '0',
    scopes: [kitchen, garden].map(({ languageTag, storefrontAppId }) => ({
      analyzer: { id: 'core.fold-only', version: 'v1' },
      catalog: { grants: catalogUses, protectedIdentityTerms: [], revision: 'catalog-1' },
      merchandisingRules: [],
      profileAnalyzer: { kind: 'none' },
      scope: { languageTag, storefrontAppId },
      slices: [
        {
          currentLanes: [],
          groupUnits: [],
          metricBindings: {},
          metrics: [],
          pageChoice: Option.none(),
          servingLaneId: null,
          sliceId: ReadinessSliceIdSchema.make(`slice-${storefrontAppId}`),
          state: 'ACTIVE',
        },
      ],
    })),
    target: { kind: 'TENANT' },
    tenantId: kitchen.tenantId,
  } satisfies AssessConfigurationReadinessInput;
});

/** Serves every lane and group unit the assessment asks for, so only the options themselves can block. */
const withServedLanes = Effect.fn('test.withServedLanes')(function* withServedLanes(
  input: AssessConfigurationReadinessInput,
) {
  const { groupRequests, laneRequests } = yield* assessConfigurationReadiness(input);
  return {
    ...input,
    scopes: input.scopes.map((entry) => ({
      ...entry,
      slices: entry.slices.map((candidate) => ({
        ...candidate,
        currentLanes: laneRequests.flatMap(({ attributeRoleBindings, profileFingerprint, sliceId }) =>
          sliceId === candidate.sliceId
            ? [
                {
                  attributeRoleBindings,
                  laneId: ReadinessLaneIdSchema.make(`lane-${sliceId}`),
                  profileFingerprint,
                  state: 'VERIFIED' as const,
                },
              ]
            : [],
        ),
        groupUnits: groupRequests.flatMap(({ sliceId, unit }) =>
          sliceId === candidate.sliceId
            ? [
                {
                  group: unit.group,
                  profileFingerprint: unit.profileFingerprint,
                  state: 'SERVING' as const,
                  unitId: ReadinessGroupUnitIdSchema.make(`unit-${sliceId}-${unit.group.toLowerCase()}`),
                },
              ]
            : [],
        ),
      })),
    })),
  };
});
const verdict = ({
  basis,
  laneRequests,
  outcome,
  problems,
}: Effect.Success<ReturnType<typeof assessConfigurationReadiness>>) => ({
  laneRequests,
  outcome,
  problems,
  storefronts: basis.scopes.map(({ storefrontAppId }) => storefrontAppId),
});
const bothStorefronts = [garden.storefrontAppId, kitchen.storefrontAppId];

it.effect('blocks a Tenant draft that is valid alone but invalid merged under one inheriting storefront', () =>
  Effect.gen(function* blocksInheritedCombination() {
    // Title order as the Tenant default: kitchen allows it by default, garden allows only relevance yet inherits it.
    const breaking = yield* withServedLanes(yield* inputFor({ defaultSort: 'TITLE_ASC' }));
    expect(verdict(yield* assessConfigurationReadiness(breaking))).toEqual({
      laneRequests: [],
      outcome: 'BLOCKED',
      problems: ['INVALID_OPTIONS'],
      storefronts: bothStorefronts,
    });
    // The same section is ready for kitchen alone, so garden's merged options are what block the Tenant draft.
    expect(
      verdict(
        yield* assessConfigurationReadiness({
          ...breaking,
          target: { kind: 'STOREFRONT', storefrontAppId: kitchen.storefrontAppId },
        }),
      ),
    ).toEqual({ laneRequests: [], outcome: 'READY', problems: [], storefronts: [kitchen.storefrontAppId] });
    expect(
      verdict(
        yield* assessConfigurationReadiness({
          ...breaking,
          target: { kind: 'STOREFRONT', storefrontAppId: garden.storefrontAppId },
        }),
      ),
    ).toEqual({
      laneRequests: [],
      outcome: 'BLOCKED',
      problems: ['INVALID_OPTIONS'],
      storefronts: [garden.storefrontAppId],
    });
  }),
);

it.effect('passes a Tenant draft whose merged options are valid for every inheriting storefront', () =>
  Effect.gen(function* passesEveryStorefront() {
    // A narrower Tenant sort list: kitchen takes it, garden keeps its own relevance-only override.
    const valid = yield* withServedLanes(yield* inputFor({ allowedSorts: ['RELEVANCE', 'TITLE_ASC'] }));
    expect(verdict(yield* assessConfigurationReadiness(valid))).toEqual({
      laneRequests: [],
      outcome: 'READY',
      problems: [],
      storefronts: bothStorefronts,
    });
  }),
);
