import { MorphologyIdentitySchema } from '@app/core-runtime/search/lexical/contracts';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ValidationVerdictSchema } from '../../shared/actions/validate-search-configuration.ts';
import { AttributeDefinitionRefSchema, ConfigurationScopeSchema } from '../../shared/configuration/policy.ts';
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import {
  assessConfigurationReadiness,
  deriveConfigurationLifecycle,
} from '../../src/configuration/lifecycle/assessment.ts';
import type {
  AssessConfigurationReadinessInput,
  GroupUnitRequest,
  ProfileLaneRequest,
} from '../../src/configuration/lifecycle/assessment.ts';
import {
  ReadinessBasisSchema,
  ReadinessGroupUnitIdSchema,
  ReadinessLaneIdSchema,
  ReadinessSliceIdSchema,
} from '../../src/configuration/lifecycle/contracts.ts';
import type { ReadinessBasis } from '../../src/configuration/lifecycle/contracts.ts';
import type { ConfigurationGroupUnit } from '../../src/configuration/lifecycle/lane-routines.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { effectiveCapabilityRequirements, resolveEffectivePolicy } from '../../src/configuration/policy/effective.ts';
import type { SearchOptionsPatch } from '../../src/configuration/policy/schema.ts';
import { groupUnitsOfOptions } from '../../src/projection/groups/units.ts';
import type { DesiredGroupUnit } from '../../src/projection/groups/units.ts';
import { pageChoiceOf, TEST_STOREFRONT_REGISTRATION } from '../support/group-page-fakes.ts';

const scope = Schema.decodeUnknownSync(ConfigurationScopeSchema)({
  languageTag: 'en',
  storefrontAppId: 'kitchen-shop',
  tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
});
const installed = { adapterRevision: 'v1', kind: 'installed' } as const;
const policyWith = (options: SearchOptionsPatch) =>
  ({
    businessDefaults: discoveryDefaultsV1,
    revisionId: 'revision-1',
    section: { layers: [{ kind: 'TENANT', options }], schemaVersion: 1 },
  }) as const;
/** Group units of the slice's seller, storefront and language in one state, named after the slice and group. */
const groupUnitsOf = (
  name: string,
  units: readonly DesiredGroupUnit[],
  state: ConfigurationGroupUnit['state'] = 'SERVING',
): readonly ConfigurationGroupUnit[] =>
  units.map(({ group, profileFingerprint }) => ({
    group,
    profileFingerprint,
    state,
    unitId: ReadinessGroupUnitIdSchema.make(`${name}-${group.toLowerCase()}`),
  }));
const slice = (name: string, units: readonly DesiredGroupUnit[]) =>
  ({
    currentLanes: [],
    groupUnits: groupUnitsOf(name, units),
    metricBindings: {},
    metrics: [],
    pageChoice: Option.some(pageChoiceOf(TEST_STOREFRONT_REGISTRATION)),
    servingLaneId: null,
    sliceId: ReadinessSliceIdSchema.make(name),
    state: 'ACTIVE',
  }) as const;
const fixtureCapabilities = {
  ...commerceSearchCapabilityStates,
  'catalog.category-public': installed,
  'catalog.search-source': installed,
  'content.publication': installed,
  'pricing.listing-price': installed,
};
/** The Category and Content units the default options need for the fixture's storefront and language. */
const defaultGroupUnits = Effect.fn('test.defaultGroupUnits')(function* defaultGroupUnits() {
  const baseline = yield* resolveEffectivePolicy({ ...policyWith({}), scope });
  return yield* groupUnitsOfOptions({
    analyzer: { kind: 'none' },
    installed: fixtureCapabilities,
    options: baseline.options,
    pageChoice: Option.some(pageChoiceOf(TEST_STOREFRONT_REGISTRATION)),
    scope,
  });
});
/** Every slice of every scope has these units, serving or as given. */
const withGroupUnits = (
  input: AssessConfigurationReadinessInput,
  units: readonly DesiredGroupUnit[],
  state?: ConfigurationGroupUnit['state'],
) => ({
  ...input,
  scopes: input.scopes.map((entry) => ({
    ...entry,
    slices: entry.slices.map((candidate) => ({
      ...candidate,
      groupUnits: groupUnitsOf(candidate.sliceId, units, state),
    })),
  })),
});
type BasisSlice = ReadinessBasis['scopes'][number]['slices'][number];
/** The distinct units an assessment requested or held, one per group. */
const requestedUnits = ({ groupRequests }: { readonly groupRequests: readonly GroupUnitRequest[] }) => [
  ...new Map(groupRequests.map(({ unit }) => [unit.group, unit])).values(),
];
const fixture = Effect.fn('test.assessmentFixture')(function* fixture() {
  const policy = policyWith({});
  const baseline = yield* resolveEffectivePolicy({ ...policy, scope });
  const { catalogUses } = yield* effectiveCapabilityRequirements(baseline);
  const units = yield* defaultGroupUnits();
  return {
    capabilities: fixtureCapabilities,
    lexiconBounds: { maxAlternatives: 4, maxDirections: 10, maxPhraseTokens: 4, maxRules: 20 },
    lexiconSection: { layers: [], schemaVersion: 1 },
    policy,
    retiredRuleIds: [],
    retirementRevision: '0',
    scopes: [
      {
        analyzer: { id: 'core.fold-only', version: 'v1' },
        catalog: { grants: catalogUses, protectedIdentityTerms: ['SKU-42'], revision: 'catalog-1' },
        merchandisingRules: [],
        profileAnalyzer: { kind: 'none' },
        scope: { languageTag: scope.languageTag, storefrontAppId: scope.storefrontAppId },
        slices: [slice('slice-1', units), slice('slice-2', units)],
      },
    ],
    target: { kind: 'TENANT' },
    tenantId: scope.tenantId,
  } satisfies AssessConfigurationReadinessInput;
});
const withVerified = (input: AssessConfigurationReadinessInput, requests: readonly ProfileLaneRequest[]) => ({
  ...input,
  scopes: input.scopes.map((entry) => ({
    ...entry,
    slices: entry.slices.map((candidate) => ({
      ...candidate,
      currentLanes: requests.flatMap(({ attributeRoleBindings, profileFingerprint, sliceId }) =>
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
    })),
  })),
});

it.effect('blocks on an unavailable required capability and never treats an empty affected set as ready', () =>
  Effect.gen(function* blocksMissingReadiness() {
    const input = yield* fixture();
    const { laneRequests } = yield* assessConfigurationReadiness(input);
    const readyInputs = withVerified(input, laneRequests);
    // The shipped registry serves the shipped defaults, MATCHING_SELECTIONS included (#1696, I1).
    const shipped = yield* assessConfigurationReadiness({
      ...readyInputs,
      capabilities: commerceSearchCapabilityStates,
    });
    expect(shipped.problems).toEqual([]);
    expect(shipped.outcome).toBe('READY');
    const blocked = yield* assessConfigurationReadiness({
      ...readyInputs,
      capabilities: { ...commerceSearchCapabilityStates, 'pricing.listing-price': { kind: 'not_installed' } },
    });
    expect(blocked.outcome).toBe('BLOCKED');
    expect(blocked.problems).toEqual(['CAPABILITY_NOT_INSTALLED']);
    const empty = yield* assessConfigurationReadiness({ ...input, scopes: [] });
    expect(empty.outcome).toBe('BLOCKED');
    expect(empty.problems).toEqual(['NO_ACTIVE_SLICE']);
    const decode = Schema.decodeUnknownEffect(ValidationVerdictSchema, { onExcessProperty: 'error' });
    const { outcome, problems, warnings } = empty;
    const verdict = { outcome, problems, warnings };
    expect(yield* decode(verdict)).toEqual(verdict);
    yield* Effect.forEach(
      ['CATALOG_USE_NOT_GRANTED', 'INVALID_LEXICON', 'INVALID_MERCHANDISING', 'INVALID_OPTIONS'],
      (code) =>
        Effect.gen(function* decodesProducerCode() {
          const producerVerdict = { outcome: 'BLOCKED', problems: [code], warnings };
          expect(yield* decode(producerVerdict)).toEqual(producerVerdict);
        }),
    );
    expect(Result.isFailure(yield* Effect.result(decode({ ...verdict, problems: ['NOT_A_VALIDATION_CODE'] })))).toBe(
      true,
    );
  }),
);

it.effect('does not activate semantic membership on lexical lanes from adapter declarations alone', () =>
  Effect.gen(function* missingExecutionPath() {
    const input = yield* fixture();
    const verified = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const capabilities = {
      ...input.capabilities,
      'representation.text': installed,
      'semantic.rerank': installed,
      'semantic.text-embedding': installed,
    };
    for (const membershipMode of ['RANK_ONLY', 'EXPAND'] as const) {
      const result = yield* assessConfigurationReadiness({
        ...verified,
        capabilities,
        policy: policyWith({ membershipMode, semanticEnabled: true }),
      });
      expect(result.outcome).toBe('BLOCKED');
      expect(result.problems).toEqual(['CAPABILITY_NOT_INSTALLED']);
    }
  }),
);

it.effect('applies current platform safety bounds to an old pinned business defaults version', () =>
  Effect.gen(function* oldDefaultsPin() {
    const input = yield* fixture();
    const verified = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const oldVersion = 'ontos-commerce-search-defaults-v0';
    // The current platform bound (24 suggestions) applies to the resolved options; the version label is inert here.
    const unsafe = {
      ...discoveryDefaultsV1,
      options: {
        ...discoveryDefaultsV1.options,
        autocompleteLimits: { ...discoveryDefaultsV1.options.autocompleteLimits, products: 25 },
      },
      version: oldVersion,
    };
    const blocked = yield* assessConfigurationReadiness({
      ...verified,
      policy: { ...input.policy, businessDefaults: unsafe },
    });
    expect(blocked.outcome).toBe('BLOCKED');
    expect(blocked.problems).toEqual(['UNSUPPORTED_LIMIT']);
    // The same old pin with ordinary options is honoured, so the block is the current safety rule, not the pin.
    const honoured = yield* assessConfigurationReadiness({
      ...verified,
      policy: { ...input.policy, businessDefaults: { ...discoveryDefaultsV1, version: oldVersion } },
    });
    expect(honoured.outcome).toBe('READY');
  }),
);

it.effect('requires a newly verified profile for every affected slice, but not for changed class weights', () =>
  Effect.gen(function* requiresEveryLane() {
    const input = yield* fixture();
    const baseline = yield* assessConfigurationReadiness(input);
    const readyInputs = withVerified(input, baseline.laneRequests);
    const weighted = yield* assessConfigurationReadiness({
      ...readyInputs,
      policy: policyWith({ classWeights: { A: 950 } }),
    });
    expect(weighted.outcome).toBe('READY');
    expect(weighted.laneRequests).toEqual([]);
    const changedInputs = {
      ...readyInputs,
      policy: policyWith({ fields: [{ key: { kind: 'PRODUCT_TITLE' }, typo: false }] }),
    };
    const changed = yield* assessConfigurationReadiness(changedInputs);
    expect(changed.outcome).toBe('BLOCKED');
    expect(changed.problems).toEqual(['PROFILE_GENERATION_REQUIRED']);
    expect(changed.laneRequests).toHaveLength(2);
    const partial = yield* assessConfigurationReadiness(withVerified(changedInputs, changed.laneRequests.slice(0, 1)));
    expect(partial.laneRequests.map(({ sliceId }) => sliceId)).toEqual(['slice-2']);
    expect(partial.problems).toEqual(['PROFILE_GENERATION_REQUIRED']);
    const ready = yield* assessConfigurationReadiness(withVerified(changedInputs, changed.laneRequests));
    expect(ready.outcome).toBe('READY');
    expect(yield* Schema.decodeUnknownEffect(ReadinessBasisSchema, { onExcessProperty: 'error' })(ready.basis)).toEqual(
      ready.basis,
    );
  }),
);

it.effect('reuses verified lanes for a tenant-owned merchandising-only revision', () =>
  Effect.gen(function* reusesMerchandisingLane() {
    const input = yield* fixture();
    const first = yield* assessConfigurationReadiness(input);
    const readyInputs = withVerified(input, first.laneRequests);
    const ready = yield* assessConfigurationReadiness(readyInputs);
    const edited = yield* assessConfigurationReadiness({
      ...readyInputs,
      policy: { ...input.policy, revisionId: 'revision-2' },
      scopes: readyInputs.scopes.map((entry) => ({
        ...entry,
        merchandisingRules: [
          {
            amount: 100,
            id: 'boost-1',
            kind: 'BOOST',
            priority: 0,
            revision: '1',
            selector: {
              kind: 'PRODUCT',
              ref: {
                moduleId: 'commerce.catalog',
                resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                resourceType: 'commerce.catalog.product',
                tenantId: scope.tenantId,
              },
            },
          },
        ],
      })),
    });
    expect(ready.outcome).toBe('READY');
    expect(edited.outcome).toBe('READY');
    expect(edited.laneRequests).toEqual([]);
    expect(edited.basis).toEqual(ready.basis);
  }),
);

const attribute = (resourceId: string) =>
  Schema.decodeUnknownSync(AttributeDefinitionRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.attribute-definition',
    tenantId: scope.tenantId,
  });

it.effect('does not reuse a verified short role bound to another definition and checks grants per use', () =>
  Effect.gen(function* checksAttributeBinding() {
    const input = yield* fixture();
    const firstRef = attribute('12345678-9abc-4aaa-8aaa-aaaaaaaaaaaa');
    const secondRef = attribute('12345678-9abc-4bbb-8bbb-bbbbbbbbbbbb');
    const matchKey = { definitionRef: secondRef, kind: 'ATTRIBUTE' } as const;
    const facetKey = { definitionRef: secondRef, kind: 'DESCRIPTIVE_ATTRIBUTE' } as const;
    const field = { enabled: true, key: matchKey, typo: false, weightClass: 'D' } as const;
    const firstKey = { ...matchKey, definitionRef: firstRef };
    const firstInput = {
      ...input,
      policy: policyWith({ fields: [{ ...field, key: firstKey }] }),
      scopes: input.scopes.map((entry) => ({
        ...entry,
        catalog: { ...entry.catalog, grants: [...entry.catalog.grants, { key: firstKey, use: 'MATCH' as const }] },
      })),
    };
    const first = yield* assessConfigurationReadiness(firstInput);
    expect((yield* assessConfigurationReadiness(withVerified(firstInput, first.laneRequests))).outcome).toBe('READY');
    const verified = withVerified(input, first.laneRequests);
    const secondInput = { ...verified, policy: policyWith({ fields: [field] }) };
    const ungranted = yield* assessConfigurationReadiness(secondInput);
    expect(ungranted.problems).toContain('CATALOG_USE_NOT_GRANTED');
    expect(ungranted.laneRequests.map(({ profileFingerprint }) => profileFingerprint)).toEqual(
      first.laneRequests.map(({ profileFingerprint }) => profileFingerprint),
    );
    expect(ungranted.laneRequests.map(({ attributeRoleBindings }) => attributeRoleBindings)).not.toEqual(
      first.laneRequests.map(({ attributeRoleBindings }) => attributeRoleBindings),
    );
    const secondVerified = withVerified(secondInput, ungranted.laneRequests);
    const granted = {
      ...secondVerified,
      scopes: secondVerified.scopes.map((entry) =>
        entry.catalog === undefined
          ? entry
          : {
              ...entry,
              catalog: {
                ...entry.catalog,
                grants: [...entry.catalog.grants, { key: matchKey, use: 'MATCH' as const }],
              },
            },
      ),
    };
    expect((yield* assessConfigurationReadiness(granted)).outcome).toBe('READY');
    const wantsFacet = yield* assessConfigurationReadiness({
      ...granted,
      policy: policyWith({ facetSelections: [{ enabled: true, key: facetKey, order: 5 }], fields: [field] }),
    });
    expect(wantsFacet.problems).toEqual(['CATALOG_USE_NOT_GRANTED']);
    expect(wantsFacet.laneRequests).toEqual([]);
  }),
);

it('derives readiness against the current basis and generation without overwriting history', () => {
  const input = {
    activations: [{ generation: 1, revisionId: 'revision-1' }],
    currentBasisFingerprint: 'basis-1',
    head: { activeGeneration: 2, draftVersion: 1 },
    latestValidation: {
      basisFingerprint: 'basis-1',
      observedGeneration: 2,
      outcome: 'READY',
      revisionFingerprint: 'fingerprint-1',
      revisionId: 'revision-1',
    },
    revision: { fingerprint: 'fingerprint-1', revisionId: 'revision-1', revisionNumber: 1 },
  };
  expect(deriveConfigurationLifecycle(input)).toEqual(['DRAFT', 'VALIDATED', 'READY', 'HISTORY']);
  expect(
    deriveConfigurationLifecycle({ ...input, activations: [{ generation: 2, revisionId: 'revision-1' }] }),
  ).toEqual(['DRAFT', 'VALIDATED', 'READY', 'ACTIVE']);
  expect(
    deriveConfigurationLifecycle({ ...input, latestValidation: { ...input.latestValidation, observedGeneration: 1 } }),
  ).toEqual(['DRAFT', 'VALIDATED', 'HISTORY']);
  expect(
    deriveConfigurationLifecycle({
      ...input,
      latestValidation: { ...input.latestValidation, revisionFingerprint: 'other' },
    }),
  ).toEqual(['DRAFT', 'HISTORY']);
  expect(deriveConfigurationLifecycle({ ...input, currentBasisFingerprint: 'basis-2' })).toEqual([
    'DRAFT',
    'VALIDATED',
    'HISTORY',
  ]);
});

it.effect('returns only unrecorded retirements authorized in the defining target layer', () =>
  Effect.gen(function* authorizedRetirements() {
    const input = yield* fixture();
    const initial = yield* assessConfigurationReadiness(input);
    const ruleId = 'rule-screen';
    const add = {
      kind: 'ADD',
      rule: { from: 'television', kind: 'ONE_WAY', languageTag: 'en', revision: '1', ruleId, to: ['screen'] },
    };
    const retire = { kind: 'RETIRE', ruleId };
    const candidate = withVerified(input, initial.laneRequests);
    const valid = yield* assessConfigurationReadiness({
      ...candidate,
      lexiconSection: { layers: [{ changes: [add, retire], kind: 'TENANT' }], schemaVersion: 1 },
    });
    expect(valid.outcome).toBe('READY');
    expect(valid.targetRetirementIds).toEqual([ruleId]);
    const inherited = yield* assessConfigurationReadiness({
      ...candidate,
      lexiconSection: {
        layers: [
          { changes: [add], kind: 'TENANT' },
          { changes: [retire], kind: 'STOREFRONT', storefrontAppId: scope.storefrontAppId },
        ],
        schemaVersion: 1,
      },
      target: { kind: 'STOREFRONT', storefrontAppId: scope.storefrontAppId },
    });
    expect(inherited.problems).toEqual(['INVALID_LEXICON']);
    expect(inherited.targetRetirementIds).toEqual([]);
  }),
);

it.effect('requires a Czech lane attested for the planner morphology identity', () =>
  Effect.gen(function* checksMorphology() {
    const input = yield* fixture();
    const english = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const { languageTag } = yield* Schema.decodeUnknownEffect(ConfigurationScopeSchema)({
      ...scope,
      languageTag: 'cs-CZ',
    });
    const identity = yield* Schema.decodeUnknownEffect(MorphologyIdentitySchema)({
      analyzerId: 'czech-inflection',
      analyzerVersion: '1',
      dictionaryId: 'cs-fixture',
      dictionaryVersion: '1',
    });
    const czech = {
      ...english,
      capabilities: {
        ...english.capabilities,
        'morphology.cs': { ...installed, data: { coverage: 'seed' as const, version: '1' } },
      },
      scopes: english.scopes.map((entry) => ({
        ...entry,
        morphologyIdentity: identity,
        scope: { ...entry.scope, languageTag },
      })),
    };
    const foldOnly = yield* assessConfigurationReadiness(czech);
    expect(foldOnly.problems).toEqual(['INVALID_OPTIONS']);
    expect(foldOnly.laneRequests).toEqual([]);
    const attested = {
      ...czech,
      scopes: czech.scopes.map((entry) => ({
        ...entry,
        analyzer: { id: 'core.cs-conservative' as const, version: 'v1' },
        profileAnalyzer: { identity, kind: 'morphology' as const },
      })),
    };
    const wrongIdentity = yield* assessConfigurationReadiness({
      ...attested,
      scopes: attested.scopes.map((entry) => ({
        ...entry,
        morphologyIdentity: { ...identity, dictionaryVersion: '2' },
      })),
    });
    expect(wrongIdentity.problems).toEqual(['INVALID_OPTIONS']);
    expect(wrongIdentity.laneRequests).toEqual([]);
    const englishLanes = yield* assessConfigurationReadiness(attested);
    // The Czech analyzer changes the group profiles too: their units are requested with the lanes.
    expect(englishLanes.problems).toEqual(['GROUP_GENERATION_REQUIRED', 'PROFILE_GENERATION_REQUIRED']);
    expect(englishLanes.laneRequests).toHaveLength(2);
    expect(englishLanes.laneRequests[0]?.profileFingerprint).not.toBe(
      english.scopes[0]?.slices[0]?.currentLanes[0]?.profileFingerprint,
    );
    expect(requestedUnits(englishLanes).map(({ analyzerIdentity }) => analyzerIdentity)).not.toContain('none');
    const verified = withGroupUnits(withVerified(attested, englishLanes.laneRequests), requestedUnits(englishLanes));
    const enabled = yield* assessConfigurationReadiness(verified);
    const disabled = yield* assessConfigurationReadiness({
      ...verified,
      policy: policyWith({ morphologyEnabled: false }),
    });
    expect(enabled.outcome).toBe('READY');
    expect(disabled.outcome).toBe('READY');
    expect(disabled.laneRequests).toEqual([]);
    expect(disabled.basis).toEqual(enabled.basis);
  }),
);

const pin = (id: string, resourceId: string) => ({
  id,
  kind: 'PIN',
  position: 1,
  priority: 0,
  revision: '1',
  selector: {
    kind: 'PRODUCT',
    ref: {
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType: 'commerce.catalog.product',
      tenantId: scope.tenantId,
    },
  },
});

it.effect('validates pins within each storefront’s effective rule set', () =>
  Effect.gen(function* checksScopedPins() {
    const input = yield* fixture();
    const first = pin('pin-a', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    const second = pin('pin-b', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    const otherScope = yield* Schema.decodeUnknownEffect(ConfigurationScopeSchema)({
      ...scope,
      storefrontAppId: 'other-shop',
    });
    const units = yield* defaultGroupUnits();
    const scoped = {
      ...input,
      scopes: input.scopes.flatMap((entry) => [
        { ...entry, merchandisingRules: [first] },
        {
          ...entry,
          merchandisingRules: [second],
          scope: otherScope,
          slices: [slice('slice-b', units)],
        },
      ]),
    };
    const verified = withVerified(scoped, (yield* assessConfigurationReadiness(scoped)).laneRequests);
    const ready = yield* assessConfigurationReadiness(verified);
    expect(ready.outcome).toBe('READY');
    expect(ready.laneRequests).toEqual([]);
    const conflict = yield* assessConfigurationReadiness({
      ...verified,
      scopes: verified.scopes.map((entry) =>
        entry.scope.storefrontAppId === otherScope.storefrontAppId
          ? { ...entry, merchandisingRules: [first, second] }
          : entry,
      ),
    });
    expect(conflict.problems).toEqual(['INVALID_MERCHANDISING']);
    expect(conflict.laneRequests).toEqual([]);
  }),
);

it.effect('requires the admitted price key in each fixed metric layout before using or requesting a lane', () =>
  Effect.gen(function* checksPriceBinding() {
    const input = yield* fixture();
    const price = 'listing-price';
    const policy = policyWith({ allowedSorts: ['RELEVANCE', 'PRICE_ASC'], defaultSort: 'PRICE_ASC' });
    const withLayout = (metrics: readonly string[], metricBindings: { readonly price?: string }) => ({
      ...input,
      scopes: input.scopes.map((entry) => ({
        ...entry,
        slices: entry.slices.map((candidate) => ({ ...candidate, metricBindings, metrics })),
      })),
    });
    yield* Effect.forEach(
      [withLayout([], { price }), withLayout(['unrelated'], { price }), withLayout([price], {})],
      (layout) =>
        Effect.gen(function* rejectsLayout() {
          const verified = withVerified(layout, (yield* assessConfigurationReadiness(layout)).laneRequests);
          const blocked = yield* assessConfigurationReadiness({ ...verified, policy });
          expect(blocked.problems).toEqual(['INVALID_OPTIONS']);
          expect(blocked.laneRequests).toEqual([]);
        }),
    );
    const layout = withLayout([price], { price });
    const verified = withVerified(layout, (yield* assessConfigurationReadiness(layout)).laneRequests);
    const ready = yield* assessConfigurationReadiness({ ...verified, policy });
    expect(ready.outcome).toBe('READY');
    expect(ready.laneRequests).toEqual([]);
  }),
);

it.effect('allows explicit price orders of priced Retail answers without a shared price lane', () =>
  Effect.gen(function* allowsRetailPriceOrders() {
    const input = yield* fixture();
    const verified = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const ready = yield* assessConfigurationReadiness({
      ...verified,
      policy: policyWith({
        allowedSorts: ['RELEVANCE', 'PRICE_ASC', 'PRICE_DESC'],
        defaultSort: 'RELEVANCE',
        facetSelections: discoveryDefaultsV1.options.facetSelections.map((entry) =>
          entry.key.kind === 'PRICE' ? { ...entry, enabled: true } : entry,
        ),
      }),
    });
    expect(ready.problems).toEqual([]);
    expect(ready.outcome).toBe('READY');
    expect(ready.laneRequests).toEqual([]);
  }),
);

it.effect('blocks AVAILABLE_FIRST even with installed availability and verified metric lanes', () =>
  Effect.gen(function* checksUnsupportedAvailabilitySort() {
    const input = yield* fixture();
    const availability = 'listing-availability';
    const layout = {
      ...input,
      capabilities: { ...input.capabilities, 'availability.listing-availability': installed },
      policy: policyWith({ allowedSorts: ['RELEVANCE'], defaultSort: 'RELEVANCE' }),
      scopes: input.scopes.map((entry) => ({
        ...entry,
        slices: entry.slices.map((candidate) => ({
          ...candidate,
          metricBindings: { availability },
          metrics: [availability],
        })),
      })),
    };
    const verified = withVerified(layout, (yield* assessConfigurationReadiness(layout)).laneRequests);
    const ready = yield* assessConfigurationReadiness(verified);
    expect(ready.outcome).toBe('READY');
    expect(ready.laneRequests).toEqual([]);
    const allowedSorts = ['RELEVANCE', 'AVAILABLE_FIRST'] as const;
    const assessWithDefault = (defaultSort: (typeof allowedSorts)[number]) =>
      assessConfigurationReadiness({ ...verified, policy: policyWith({ allowedSorts, defaultSort }) });
    const relevanceDefault = yield* assessWithDefault('RELEVANCE');
    const availabilityDefault = yield* assessWithDefault('AVAILABLE_FIRST');
    const verdicts = [relevanceDefault, availabilityDefault].map(({ laneRequests, outcome, problems }) => ({
      laneRequests,
      outcome,
      problems,
    }));
    const unsupported = { laneRequests: [], outcome: 'BLOCKED', problems: ['UNSUPPORTED_SORT'] };
    expect(verdicts).toEqual([unsupported, unsupported]);
  }),
);

const serving = (
  verified: AssessConfigurationReadinessInput,
  sealRevision: number,
  changeId = false,
  current = true,
) => ({
  ...verified,
  scopes: verified.scopes.map((entry) => ({
    ...entry,
    slices: entry.slices.map((candidate) => {
      const lanes = candidate.currentLanes.map((lane) => ({
        ...lane,
        laneId: changeId ? ReadinessLaneIdSchema.make(`new-${lane.laneId}`) : lane.laneId,
        sealRevision,
        state: 'SERVING' as const,
      }));
      return { ...candidate, currentLanes: current ? lanes : [], servingLaneId: lanes[0]?.laneId ?? null };
    }),
  })),
});

it.effect(
  'keeps the readiness basis stable across serving-lane reseals, but still requires current lane evidence',
  () =>
    Effect.gen(function* checksReseal() {
      const input = yield* fixture();
      const verified = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
      const before = yield* assessConfigurationReadiness(serving(verified, 1));
      const after = yield* assessConfigurationReadiness(serving(verified, 2));
      expect(before.outcome).toBe('READY');
      expect(after.outcome).toBe('READY');
      expect(coreSearchStableJson(after.basis)).toBe(coreSearchStableJson(before.basis));
      expect(after.basis.scopes[0]?.slices[0]).toMatchObject({ lane: { laneId: 'lane-slice-1' } });
      expect(coreSearchStableJson(after.basis)).not.toContain('sealRevision');
      const notCurrent = yield* assessConfigurationReadiness(serving(verified, 2, false, false));
      expect(notCurrent.problems).toEqual(['PROFILE_GENERATION_REQUIRED']);
      const replaced = yield* assessConfigurationReadiness(serving(verified, 2, true));
      expect(replaced.outcome).toBe('READY');
      expect(replaced.basis).not.toEqual(after.basis);
    }),
);

it.effect('distinguishes missing protected identity evidence from a confirmed collision', () =>
  Effect.gen(function* checksProtectedTerms() {
    const input = yield* fixture();
    const ready = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const candidate = {
      ...ready,
      lexiconSection: {
        layers: [
          {
            changes: [
              {
                kind: 'ADD',
                rule: {
                  from: 'television',
                  kind: 'ONE_WAY',
                  languageTag: 'en',
                  revision: '1',
                  ruleId: 'rule-screen',
                  to: ['screen'],
                },
              },
            ],
            kind: 'TENANT',
          },
        ],
        schemaVersion: 1,
      },
    };
    const withoutCatalog = {
      ...candidate,
      scopes: candidate.scopes.map(({ catalog: _catalog, ...entry }) => entry),
    };
    const missing = yield* assessConfigurationReadiness(withoutCatalog);
    expect(missing.outcome).toBe('BLOCKED');
    expect(missing.problems).toEqual(['CATALOG_USE_NOT_GRANTED']);
    const invalidOptions = {
      ...withoutCatalog,
      policy: policyWith({ allowedSorts: ['RELEVANCE'], defaultSort: 'TITLE_ASC' }),
    };
    const withRule = yield* assessConfigurationReadiness(invalidOptions);
    expect(withRule.outcome).toBe('BLOCKED');
    expect(withRule.problems).toEqual(['CATALOG_USE_NOT_GRANTED', 'INVALID_OPTIONS']);
    const withoutRule = yield* assessConfigurationReadiness({
      ...invalidOptions,
      lexiconSection: { layers: [], schemaVersion: 1 },
    });
    expect(withoutRule.outcome).toBe('BLOCKED');
    expect(withoutRule.problems).toEqual(['INVALID_OPTIONS']);
    const invalidWithoutCatalog = yield* assessConfigurationReadiness({
      ...withoutCatalog,
      lexiconSection: {
        ...candidate.lexiconSection,
        layers: candidate.lexiconSection.layers.map((layer) => ({
          ...layer,
          changes: layer.changes.map((change) => ({
            ...change,
            rule: { ...change.rule, to: [change.rule.from] },
          })),
        })),
      },
    });
    expect(invalidWithoutCatalog.outcome).toBe('BLOCKED');
    expect(invalidWithoutCatalog.problems).toEqual(['CATALOG_USE_NOT_GRANTED', 'INVALID_LEXICON']);
    expect((yield* assessConfigurationReadiness(candidate)).outcome).toBe('READY');
    const collision = yield* assessConfigurationReadiness({
      ...candidate,
      scopes: candidate.scopes.map((entry) =>
        entry.catalog === undefined
          ? entry
          : {
              ...entry,
              catalog: { ...entry.catalog, protectedIdentityTerms: ['television'] },
            },
      ),
    });
    expect(collision.problems).toEqual(['INVALID_LEXICON']);
  }),
);

it.effect('blocks enrolled scopes without an active slice and storefronts without matching enrollment', () =>
  Effect.gen(function* checksAffectedInventory() {
    const input = yield* fixture();
    const ready = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const inactive = yield* assessConfigurationReadiness({
      ...ready,
      scopes: ready.scopes.map((entry) => ({
        ...entry,
        slices: entry.slices.map((candidate, index) => ({ ...candidate, state: index === 0 ? 'BUILDING' : 'PLANNED' })),
      })),
    });
    expect(inactive.outcome).toBe('BLOCKED');
    expect(inactive.problems).toEqual(['NO_ACTIVE_SLICE']);
    expect(inactive.laneRequests).toEqual([]);
    const { storefrontAppId } = yield* Schema.decodeUnknownEffect(ConfigurationScopeSchema)({
      ...scope,
      storefrontAppId: 'unenrolled',
    });
    const unenrolled = yield* assessConfigurationReadiness({
      ...ready,
      target: { kind: 'STOREFRONT', storefrontAppId },
    });
    expect(unenrolled.outcome).toBe('BLOCKED');
    expect(unenrolled.problems).toEqual(['NO_ACTIVE_SLICE']);
  }),
);

const verdictOf = (input: AssessConfigurationReadinessInput, options: SearchOptionsPatch) =>
  assessConfigurationReadiness({ ...input, policy: policyWith(options) }).pipe(
    Effect.map(({ laneRequests, outcome, problems }) => ({ laneRequests, outcome, problems })),
  );
const readyVerdict = { laneRequests: [], outcome: 'READY', problems: [] };

it.effect('blocks a Content group in use whose title is not matched, and allows it switched off', () =>
  Effect.gen(function* checksUnmatchableGroup() {
    const input = yield* fixture();
    const verified = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const titleOff = { fields: [{ enabled: false, key: { kind: 'CONTENT_TITLE' } }] } as const;
    const blocked = { laneRequests: [], outcome: 'BLOCKED', problems: ['UNMATCHABLE_GROUP'] };
    expect(yield* verdictOf(verified, {})).toEqual(readyVerdict);
    expect(yield* verdictOf(verified, titleOff)).toEqual(blocked);
    expect(yield* verdictOf(verified, { ...titleOff, fullSearch: { content: false } })).toEqual(blocked);
    expect(yield* verdictOf(verified, { ...titleOff, autocompleteLimits: { content: 0 } })).toEqual(blocked);
    expect(
      yield* verdictOf(verified, { ...titleOff, autocompleteLimits: { content: 0 }, fullSearch: { content: false } }),
    ).toEqual(readyVerdict);
  }),
);

it.effect('blocks a suggestion limit above its supported bound and allows the verified maximum', () =>
  Effect.gen(function* checksSuggestionBounds() {
    const input = yield* fixture();
    const verified = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const blocked = { laneRequests: [], outcome: 'BLOCKED', problems: ['UNSUPPORTED_LIMIT'] };
    expect(yield* verdictOf(verified, { autocompleteLimits: { categories: 24, content: 24, products: 24 } })).toEqual(
      readyVerdict,
    );
    for (const group of ['products', 'categories', 'content'] as const) {
      expect(yield* verdictOf(verified, { autocompleteLimits: { [group]: 25 } })).toEqual(blocked);
    }
    // A limit is bounded even while autocomplete is off: switching it on later must not activate an unsupported value.
    expect(yield* verdictOf(verified, { autocompleteEnabled: false, autocompleteLimits: { products: 25 } })).toEqual(
      blocked,
    );
  }),
);

/*
 * D26 design section 4: a configuration that answers a Category or Content group is ready for a storefront only once
 * the unit of that group's profile serves there; the readiness basis names the units the activation points at.
 */
it.effect('is ready for a storefront only once the unit of each group profile it answers serves there', () =>
  Effect.gen(function* checksGroupUnits() {
    const input = yield* fixture();
    const verified = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const defaults = yield* defaultGroupUnits();
    const ready = yield* assessConfigurationReadiness(verified);
    expect(ready.outcome).toBe('READY');
    expect(
      ready.basis.scopes[0]?.slices.map((entry: BasisSlice) => [entry.categoryUnitId, entry.contentUnitId]),
    ).toEqual([
      ['slice-1-categories', 'slice-1-content'],
      ['slice-2-categories', 'slice-2-content'],
    ]);
    // A ready candidate still holds its units, so the runner keeps them until it is activated.
    expect(ready.groupRequests.map(({ sliceId, unit }) => `${sliceId}:${unit.group}`)).toEqual([
      'slice-1:CATEGORIES',
      'slice-1:CONTENT',
      'slice-2:CATEGORIES',
      'slice-2:CONTENT',
    ]);

    // A unit that is requested but does not serve yet, or none at all, is not ready, and names no unit.
    for (const building of [withGroupUnits(verified, defaults, 'REQUESTED'), withGroupUnits(verified, [])]) {
      const blocked = yield* assessConfigurationReadiness(building);
      expect(blocked.problems).toEqual(['GROUP_GENERATION_REQUIRED']);
      expect(blocked.laneRequests).toEqual([]);
      expect(blocked.groupRequests).toHaveLength(4);
      expect(
        blocked.basis.scopes[0]?.slices.map((entry) => 'categoryUnitId' in entry || 'contentUnitId' in entry),
      ).toEqual([false, false]);
    }

    // A Category title field change is a new Category profile (and a new Product one, whose documents carry the
    // Category title): its unit must serve first, beside the new lanes; the Content unit is unchanged.
    const retyped = { ...verified, policy: policyWith({ fields: [{ key: { kind: 'CATEGORY_TITLE' }, typo: false }] }) };
    const changed = yield* assessConfigurationReadiness(retyped);
    expect(changed.problems).toEqual(['GROUP_GENERATION_REQUIRED', 'PROFILE_GENERATION_REQUIRED']);
    expect(changed.laneRequests).toHaveLength(2);
    const [category, content] = requestedUnits(changed);
    expect(category?.profileFingerprint).not.toBe(defaults[0]?.profileFingerprint);
    expect(content?.profileFingerprint).toBe(defaults[1]?.profileFingerprint);
    const lanesOnly = yield* assessConfigurationReadiness(withVerified(retyped, changed.laneRequests));
    expect(lanesOnly.problems).toEqual(['GROUP_GENERATION_REQUIRED']);
    const rebuilt = yield* assessConfigurationReadiness(
      withGroupUnits(withVerified(retyped, changed.laneRequests), requestedUnits(changed)),
    );
    expect(rebuilt.outcome).toBe('READY');

    // A group the candidate does not answer needs no unit and is pointed at none.
    const contentOnly = yield* assessConfigurationReadiness({
      ...withGroupUnits(
        verified,
        defaults.filter(({ group }) => group === 'CONTENT'),
      ),
      policy: policyWith({ autocompleteLimits: { categories: 0 }, fullSearch: { categories: false } }),
    });
    expect(contentOnly.outcome).toBe('READY');
    expect(contentOnly.groupRequests.map(({ unit }) => unit.group)).toEqual(['CONTENT', 'CONTENT']);
    expect(contentOnly.basis.scopes[0]?.slices.map((entry) => 'categoryUnitId' in entry)).toEqual([false, false]);
  }),
);

it.effect('keeps an active Products group with every text field off, because exact codes still match', () =>
  Effect.gen(function* codeOnlyProducts() {
    const input = yield* fixture();
    const verifiedInput = withVerified(input, (yield* assessConfigurationReadiness(input)).laneRequests);
    const allTextFieldsOff = {
      autocompleteLimits: { categories: 0, content: 0 },
      fields: discoveryDefaultsV1.options.fields.map(({ key }) => ({ enabled: false, key })),
      fullSearch: { categories: false, content: false },
    } satisfies SearchOptionsPatch;
    const candidate = { ...verifiedInput, policy: policyWith(allTextFieldsOff) };
    const changed = yield* assessConfigurationReadiness(candidate);
    expect(changed.problems).toEqual(['PROFILE_GENERATION_REQUIRED']);
    expect(changed.laneRequests).toHaveLength(2);
    const ready = yield* assessConfigurationReadiness(withVerified(candidate, changed.laneRequests));
    expect(ready).toMatchObject({ laneRequests: [], outcome: 'READY', problems: [] });
  }),
);
