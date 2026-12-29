import {
  defineDatabaseIdentityEnrollment,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { describe, expect, it } from 'effect-rstest';
import { DateTime, Effect, Layer, Match, Option, Schema, SchemaAST } from 'effect';
import { Reactivity } from 'effect/reactivity';

import {
  PROJECTION_WORK_PARSE_OPTIONS,
  RequestSearchProjectionWorkPayloadSchema,
  RequestSearchProjectionWorkResultSchema,
} from '../../shared/actions/request-search-projection-work.ts';
import type { ConfigurationRecordIdSchema } from '@app/commerce-search-contracts/domain/configuration-identity';
import { ValidateSearchConfigurationResultSchema } from '../../shared/actions/validate-search-configuration.ts';
import {
  ActivationStatusSchema,
  CONFIGURATION_READ_PARSE_OPTIONS,
  CapabilitiesViewSchema,
  ConfigurationRevisionsPageSchema,
  ConfigurationViewSchema,
  ProjectionStatusSchema,
} from '../../shared/configuration-contracts.ts';
import { LexiconSectionSchema } from '../../shared/configuration/lexicon.ts';
import { MerchandisingRulesSchema } from '../../shared/configuration/merchandising.ts';
import {
  MembershipModeSchema,
  PriceAvailabilityPolicySchema,
  SEARCH_TIERS,
  SearchGroupSchema,
  SearchSortSchema,
  VariantPolicySchema,
  WeightClassSchema,
} from '../../shared/configuration/policy.ts';
import {
  ValidationProblemCodeSchema,
  ValidationWarningCodeSchema,
} from '../../shared/configuration/validation-codes.ts';
import {
  STOREFRONT_SEARCH_PARSE_OPTIONS,
  StorefrontFullSearchRequestSchema,
  StorefrontFullSearchResponseSchema,
  StorefrontListingRequestSchema,
  StorefrontListingResponseSchema,
  StorefrontSuggestionsRequestSchema,
  StorefrontSuggestionsResponseSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';

import { commerceSearchCapabilitiesRevision, commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { commerceSearchCapabilityKeys } from '../../shared/configuration/capabilities.ts';
import { fingerprintConfigurationSection } from '../../src/configuration/lifecycle/fingerprint.ts';
import { makeConfigurationRepository } from '../../src/configuration/persistence/configuration-persistence.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';

const fixtureEnrollment = defineDatabaseIdentityEnrollment([]);
const languageTag = 'cs-CZ';
const request = { languageTag, query: 'vrták' };
const catalogRef = <const ResourceType extends string>(resourceType: ResourceType) => ({
  moduleId: 'commerce.catalog',
  resourceId: 'ab222222-2222-4222-8222-222222222222',
  resourceType,
  tenantId: 'ab111111-1111-4111-8111-111111111111',
});
const hit = {
  identity: { kind: 'product', productRef: catalogRef('commerce.catalog.product') },
  matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
  title: 'Vrták do betonu',
};

const children = (ast: SchemaAST.AST): readonly SchemaAST.AST[] =>
  Match.value(ast).pipe(
    Match.tag('Arrays', ({ elements, rest }) => [...elements, ...rest]),
    Match.tag('Declaration', ({ typeParameters }) => typeParameters),
    Match.tag('Objects', ({ indexSignatures, propertySignatures }) => [
      ...propertySignatures.map(({ type }) => type),
      ...indexSignatures.flatMap(({ parameter, type }) => [parameter, type]),
    ]),
    Match.tag('Suspend', ({ thunk }) => [thunk()]),
    Match.tag('Union', ({ types }) => types),
    Match.orElse(() => []),
  );
const checkConcrete = (ast: SchemaAST.AST, seen: Set<SchemaAST.AST>): boolean => {
  if (seen.has(ast)) {
    return true;
  }
  seen.add(ast);
  const opaque = Match.value(ast).pipe(
    Match.tag('Any', 'Unknown', () => true),
    Match.tag(
      'Declaration',
      (declaration) =>
        SchemaAST.resolveAt<{ readonly id: string }>('representation')(declaration)?.id === 'effect/schema/Json',
    ),
    Match.orElse(() => false),
  );
  return (
    !opaque &&
    [...children(ast), ...(ast.encoding ?? []).map(({ to }) => to)].every((child) => checkConcrete(child, seen))
  );
};

const nested = (value: Schema.Top) => Schema.Struct({ nested: Schema.Struct({ value: Schema.optionalKey(value) }) });

const tuple = { languageTag, marketId: 'cz-retail', storefrontAppId: 'shop-cz' };
const { resourceId: recordId, tenantId } = catalogRef('commerce.catalog.product');
const instant = '2026-12-04T10:00:00.000Z';
const effectiveDefaults = {
  businessDefaultsVersion: discoveryDefaultsV1.version,
  generation: 0,
  scope: { languageTag, storefrontAppId: tuple.storefrontAppId, tenantId },
};
const currentView = { ...effectiveDefaults, draftVersion: 0, options: discoveryDefaultsV1.options, provenance: {} };
const toggles = [false, true];
const nonNegative = { minimum: 0 };
const suggestionBound = { maximum: 24, minimum: 0 };
const suggestionBounds = {
  categories: suggestionBound,
  content: suggestionBound,
  products: suggestionBound,
  total: { maximum: 72, minimum: 0 },
};
const capabilityView = {
  ...effectiveDefaults,
  capabilitiesRevision: commerceSearchCapabilitiesRevision,
  configured: { ...discoveryDefaultsV1.options, morphologyEnabled: true, typoBudgets: { long: 1, medium: 0 } },
  installed: commerceSearchCapabilityStates,
  supported: {
    autocompleteEnabled: toggles,
    autocompleteLimits: suggestionBounds,
    classWeights: { maximum: 1000, minimum: 0 },
    facetSelections: { enabled: toggles, order: nonNegative },
    fields: { enabled: toggles, typo: toggles, weightClasses: WeightClassSchema.literals },
    fullSearch: { categories: toggles, content: toggles, products: [true] },
    groups: SearchGroupSchema.literals,
    membershipModes: MembershipModeSchema.literals,
    morphologyEnabled: toggles,
    pageSize: { maximum: 24, minimum: 1 },
    priceAvailabilityPolicies: PriceAvailabilityPolicySchema.literals,
    semanticEnabled: toggles,
    sorts: SearchSortSchema.literals,
    synonymsEnabled: toggles,
    tiers: SEARCH_TIERS,
    typoBudgets: { long: [0, 1, 2], medium: [0, 1] },
    typoEnabled: toggles,
    variantPolicies: VariantPolicySchema.literals,
    wordPrefixEnabled: toggles,
  },
  usableNow: {
    capabilities: Object.fromEntries(commerceSearchCapabilityKeys.map((key) => [key, false])),
    sorts: [],
  },
};

const validationHistoryPage = (outcome: string, codes: readonly string[], warnings: readonly string[] = []) => ({
  items: [
    {
      kind: 'VALIDATION',
      validation: {
        actionInvocationId: recordId,
        assessment: { outcome, problems: codes, warnings },
        basisFingerprint: 'basis',
        observedGeneration: 0,
        principalId: tenantId,
        recordedAt: instant,
        revisionFingerprint: 'revision',
        revisionId: recordId,
        validationId: recordId,
      },
    },
  ],
});

describe('Commerce Search public contracts', () => {
  it('bounds pagination and rejects additional fields and uninstalled sorts', () => {
    const full = Schema.decodeUnknownOption(StorefrontFullSearchRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const listing = Schema.decodeUnknownOption(StorefrontListingRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const decodedPages = (pageSizes: readonly number[]) =>
      pageSizes.flatMap((pageSize) => [
        Option.isSome(full({ ...request, pageSize })),
        Option.isSome(listing({ ...request, pageSize })),
      ]);
    expect(decodedPages([1, 24])).toEqual([true, true, true, true]);
    expect(decodedPages([0, 25, 1.5]).some(Boolean)).toBe(false);
    expect(Option.isNone(full({ ...request, tenantId: 'another tenant' }))).toBe(true);
    expect(Option.isNone(listing({ ...request, sort: 'RATING' }))).toBe(true);
    expect(Option.isSome(listing({ ...request, sort: 'TITLE_ASC' }))).toBe(true);
    const suggest = Schema.decodeUnknownOption(StorefrontSuggestionsRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    expect(Option.isSome(suggest(request))).toBe(true);
    expect(Option.isNone(suggest({ ...request, query: '' }))).toBe(true);
    expect(Option.isNone(suggest({ ...request, query: 'a'.repeat(201) }))).toBe(true);
  });

  it('requires a nonempty filter for queryless browse', () => {
    const decode = Schema.decodeUnknownOption(StorefrontListingRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const category = catalogRef('commerce.catalog.product-category');
    expect(Option.isNone(decode({ languageTag }))).toBe(true);
    expect(Option.isNone(decode({ filters: { attributes: [], brands: [], categories: [] }, languageTag }))).toBe(true);
    expect(Option.getOrUndefined(decode({ languageTag, query: '' }))).toMatchObject({ query: '' });
    expect(Option.isSome(decode({ filters: { brands: [catalogRef('commerce.catalog.brand')] }, languageTag }))).toBe(
      true,
    );
    const attribute = {
      definitionRef: catalogRef('commerce.catalog.attribute-definition'),
      values: [{ kind: 'text', text: 'ocel' }],
    };
    expect(Option.isSome(decode({ filters: { attributes: [attribute] }, languageTag }))).toBe(true);
    expect(Option.isSome(decode({ filters: { categories: [category] }, languageTag }))).toBe(true);
    expect(Option.isNone(decode({ filters: { categories: [{ ...category, label: 'Nářadí' }] }, languageTag }))).toBe(
      true,
    );
  });

  it('keeps state, exact totals and cursor restarts truthful', () => {
    const full = Schema.decodeUnknownOption(StorefrontFullSearchResponseSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const listing = Schema.decodeUnknownOption(StorefrontListingResponseSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const products = { hits: [hit], state: 'ready' };
    const result = {
      categories: { state: 'disabled' },
      content: { hits: [], state: 'ready' },
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products,
      state: 'results',
    };
    expect(Option.isSome(full(result))).toBe(true);
    expect(Option.isSome(full({ ...result, groupOrder: ['CONTENT', 'CATEGORIES', 'PRODUCTS'] }))).toBe(true);
    for (const groupOrder of [undefined, [], ['PRODUCTS', 'CATEGORIES'], ['PRODUCTS', 'PRODUCTS', 'CONTENT']]) {
      expect(Option.isNone(full({ ...result, groupOrder }))).toBe(true);
    }
    expect(Option.isNone(full({ ...result, groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT', 'STAFF'] }))).toBe(true);
    expect(Option.isSome(full({ ...result, products: { ...products, total: { kind: 'exact', value: 1 } } }))).toBe(
      true,
    );
    expect(Option.isNone(full({ ...result, categories: { state: 'unavailable' } }))).toBe(true);
    expect(Option.isNone(full({ ...result, categories: { setting: 'TENANT', state: 'disabled' } }))).toBe(true);
    expect(Option.isNone(full({ ...result, content: { state: 'forced_off' } }))).toBe(true);
    for (const decode of [full, listing]) {
      expect(Option.isSome<unknown>(decode({ state: 'restart_required' }))).toBe(true);
      expect(Option.isNone<unknown>(decode({ reason: 'generation changed', state: 'restart_required' }))).toBe(true);
    }
    expect(
      Option.isSome(
        listing({
          appliedSort: 'RELEVANCE',
          metricScope: 'MATCHING_SELECTIONS',
          products: { hits: [hit] },
          sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
          state: 'results',
        }),
      ),
    ).toBe(true);
  });

  it('only accepts explicitly scoped projection work and returns its request ID', () => {
    const decode = Schema.decodeUnknownOption(RequestSearchProjectionWorkPayloadSchema, PROJECTION_WORK_PARSE_OPTIONS);
    for (const kind of ['ENROLL', 'REBUILD', 'RECONCILE', 'RECOVER', 'RETIRE']) {
      expect(Option.isSome(decode({ ...tuple, kind }))).toBe(true);
      expect(Option.isNone(decode({ ...tuple, kind, query: request.query }))).toBe(true);
    }
    expect(Option.isNone(decode({ ...tuple, kind: 'PLAN' }))).toBe(true);
    const result = Schema.decodeUnknownOption(RequestSearchProjectionWorkResultSchema, PROJECTION_WORK_PARSE_OPTIONS);
    const payload = { ...tuple, kind: 'ENROLL' };
    for (const field of ['languageTag', 'marketId', 'storefrontAppId'] as const) {
      const { [field]: omitted, ...withoutField } = payload;
      expect(Option.isNone(decode(withoutField)), `omitted ${omitted}`).toBe(true);
    }
    expect(Option.isNone(decode({ ...payload, channel: 'B2C' })), 'caller supplied channel').toBe(true);
    for (const field of ['sellingLegalEntityId', 'tenantId']) {
      expect(Option.isNone(decode({ ...payload, [field]: tenantId })), `caller supplied ${field}`).toBe(true);
    }
    type RequestId = (typeof RequestSearchProjectionWorkResultSchema.Type)['requestId'];
    type IsConfigurationId = RequestId extends typeof ConfigurationRecordIdSchema.Type ? true : false;
    expect(false satisfies IsConfigurationId).toBe(false);
    expect(Option.isSome(result({ requestId: recordId }))).toBe(true);
    expect(Option.isNone(result({ requestId: recordId.toUpperCase() }))).toBe(true);
  });

  it('preserves opaque enrollment Markets and rejects text that PostgreSQL cannot represent', () => {
    const decode = Schema.decodeUnknownOption(RequestSearchProjectionWorkPayloadSchema, PROJECTION_WORK_PARSE_OPTIONS);
    const payload = { ...tuple, kind: 'ENROLL', marketId: 'CZ:Retail/🛍️' };
    expect(decode(payload)).toEqual(Option.some(payload));
    for (const marketId of ['Retail\u0000CZ', 'Retail\uD800', ' Retail ']) {
      expect(Option.isNone(decode({ ...payload, marketId }))).toBe(true);
    }
    expect(Option.isNone(decode({ ...payload, languageTag: 'cs-cz' }))).toBe(true);
  });

  it('rejects duplicate suggestion groups but preserves the order of unsuppressed groups', () => {
    const decode = Schema.decodeUnknownOption(StorefrontSuggestionsResponseSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const products = { group: 'PRODUCTS', hits: [hit] };
    const state = 'suggestions';
    expect(Option.isNone(decode({ groups: [products, products], state }))).toBe(true);
    const groups = [{ group: 'CONTENT', hits: [] }, products];
    expect(Option.getOrUndefined(decode({ groups, state }))).toMatchObject({ groups, state });
  });

  it('distinguishes defaults-only views from activated revisions independently of draft edits', () => {
    const current = Schema.decodeUnknownOption(ConfigurationViewSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    const capabilities = Schema.decodeUnknownOption(CapabilitiesViewSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    expect(Option.getOrUndefined(current({ ...currentView, draftVersion: 1 }))).toMatchObject({
      draftVersion: 1,
      generation: 0,
    });
    for (const { decode, view } of [
      { decode: current, view: currentView },
      { decode: capabilities, view: capabilityView },
    ]) {
      expect(Option.isSome<unknown>(decode(view))).toBe(true);
      expect(Option.isNone<unknown>(decode({ ...view, activationId: recordId }))).toBe(true);
      expect(Option.isNone<unknown>(decode({ ...view, revisionId: recordId }))).toBe(true);
      expect(Option.isNone<unknown>(decode({ ...view, activationId: recordId, generation: 1 }))).toBe(true);
      expect(Option.isNone<unknown>(decode({ ...view, generation: 1, revisionId: recordId }))).toBe(true);
      expect(
        Option.isSome<unknown>(decode({ ...view, activationId: recordId, generation: 1, revisionId: recordId })),
      ).toBe(true);
    }
  });

  it.effect('round-trips the recorded validation through the action result and history', () =>
    Effect.gen(function* recordedValidationHistory() {
      const basis = { basis: { profileRevision: 'profile-v1' }, target: { kind: 'TENANT' } };
      const row = {
        actionInvocationId: recordId,
        basis,
        basisFingerprint: yield* fingerprintConfigurationSection(basis),
        observedGeneration: 7,
        outcome: 'BLOCKED',
        principalId: recordId,
        problems: ['PROFILE_GENERATION_REQUIRED', 'CAPABILITY_NOT_INSTALLED'],
        recordedAt: instant,
        revisionFingerprint: 'revision',
        revisionId: recordId,
        tenantId,
        validationId: 'ab333333-3333-4333-8333-333333333333',
        warnings: [],
      };
      const scope = trustVerifiedGatewayPrincipalContext(
        {
          ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            authBindingId: row.actionInvocationId,
            authContextRef: 'search-history-test',
            authMethod: 'session',
            principalId: row.principalId,
            tenantId,
          })),
          correlationId: 'search-history-test',
        },
        'a'.repeat(64),
      );
      const connection = testSqlConnection((sql, params) => {
        const role = 'ontos_runtime';
        if (sql === 'select current_user::text as role') {
          return Effect.succeed([{ role }]);
        }
        if (sql.includes("set_config('ontos.tenant_id'")) {
          return Effect.succeed([{ legal_entity_id: '', role, tenant_id: tenantId }]);
        }
        return Effect.succeed(
          sql.includes('"configuration_validations"') && params.includes(tenantId) && params.includes(row.revisionId)
            ? [row]
            : [],
        );
      });
      const context = yield* Layer.build(
        scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provideMerge(Reactivity.layer)),
      );
      const db = yield* makeWithDefaults({ relations: defineRelations({}) }).pipe(Effect.provide(context));
      const stored = yield* db
        .transaction((transaction) =>
          installOperationalScope(transaction, scope, fixtureEnrollment).pipe(
            Effect.flatMap((executor) =>
              makeConfigurationRepository(executor, {
                codecs: {
                  basis: Schema.Struct({ profileRevision: Schema.String }),
                  lexicon: LexiconSectionSchema,
                  merchandisingRules: MerchandisingRulesSchema,
                  problem: ValidationProblemCodeSchema,
                  warning: ValidationWarningCodeSchema,
                },
                principalId: row.principalId,
              }).loadLatestValidation(row.revisionId),
            ),
          ),
        )
        .pipe(Effect.flatMap(Effect.fromNullishOr));
      const strict = CONFIGURATION_READ_PARSE_OPTIONS;
      const result = yield* Schema.decodeUnknownEffect(
        ValidateSearchConfigurationResultSchema,
        strict,
      )({
        observedGeneration: stored.observedGeneration,
        outcome: stored.outcome,
        problems: stored.problems,
        revisionId: stored.revisionId,
        validationId: stored.validationId,
        warnings: stored.warnings,
      });
      const { observedGeneration, revisionId, validationId, ...assessment } = result;
      const decode = Schema.decodeUnknownEffect(ConfigurationRevisionsPageSchema, strict);
      const page = yield* decode({
        items: [
          {
            kind: 'VALIDATION',
            validation: {
              actionInvocationId: stored.actionInvocationId,
              assessment,
              basisFingerprint: stored.basisFingerprint,
              observedGeneration,
              principalId: stored.principalId,
              recordedAt: DateTime.formatIso(DateTime.fromDateUnsafe(stored.recordedAt)),
              revisionFingerprint: stored.revisionFingerprint,
              revisionId,
              validationId,
            },
          },
        ],
      });
      const encoded = yield* Schema.encodeEffect(ConfigurationRevisionsPageSchema, strict)(page);
      const { basis: _basis, outcome, problems, tenantId: _tenantId, warnings, ...metadata } = row;
      expect(encoded).toEqual({
        items: [{ kind: 'VALIDATION', validation: { ...metadata, assessment: { outcome, problems, warnings } } }],
      });
      expect(yield* decode(encoded)).toEqual(page);
    }),
  );

  it('accepts READY history and rejects invalid verdicts', () => {
    const decode = Schema.decodeUnknownOption(ConfigurationRevisionsPageSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    const problems = ['PROFILE_GENERATION_REQUIRED'];
    expect(Option.getOrUndefined(decode(validationHistoryPage('READY', [])))).toMatchObject({
      items: [
        {
          validation: {
            assessment: { outcome: 'READY', problems: [], warnings: [] },
          },
        },
      ],
    });
    expect(Option.isNone(decode(validationHistoryPage('BLOCKED', [])))).toBe(true);
    expect(Option.isNone(decode(validationHistoryPage('READY', problems)))).toBe(true);
    expect(Option.isNone(decode(validationHistoryPage('BLOCKED', ['NOT_A_VALIDATION_CODE'])))).toBe(true);
    expect(
      Option.isNone(decode(validationHistoryPage('BLOCKED', problems, ['Czech lexicon coverage is seed-only']))),
    ).toBe(true);
  });

  it('separates configured options, supported bounds, installed data and current scoped usability', () => {
    const decode = Schema.decodeUnknownOption(CapabilitiesViewSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    const morphology = 'morphology.cs';
    const lexicon = commerceSearchCapabilityStates[morphology];
    expect(lexicon).toMatchObject({
      data: { coverage: expect.any(String), version: expect.any(String) },
      kind: 'installed',
    });
    expect(Option.getOrUndefined(decode(capabilityView))).toMatchObject({
      configured: { morphologyEnabled: true, typoBudgets: { long: 1, medium: 0 } },
      installed: { [morphology]: lexicon },
      supported: { typoBudgets: { long: [0, 1, 2], medium: [0, 1] } },
      usableNow: { capabilities: { [morphology]: false } },
    });
    expect(
      Option.isNone(
        decode({
          ...capabilityView,
          supported: { ...capabilityView.supported, typoBudgets: { long: [0, 1, 2], medium: [0, 1, 2] } },
        }),
      ),
    ).toBe(true);
    for (const autocompleteLimits of [
      { ...suggestionBounds, products: { maximum: 25, minimum: 0 } },
      { ...suggestionBounds, total: { maximum: 73, minimum: 0 } },
      nonNegative,
    ]) {
      expect(
        Option.isNone(decode({ ...capabilityView, supported: { ...capabilityView.supported, autocompleteLimits } })),
      ).toBe(true);
    }
  });

  it('reports requested lanes without runs and the reconciliation schedule independently of the heartbeat', () => {
    const decode = Schema.decodeUnknownOption(ProjectionStatusSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    const next = '2026-12-04T10:15:00.000Z';
    const serving = { laneId: recordId, profileFingerprint: 'profile-a', state: 'SERVING' };
    const requested = { laneId: tenantId, profileFingerprint: 'profile-b', state: 'REQUESTED' };
    const slice = {
      ...tuple,
      freshness: 'READY',
      lanes: [serving, requested],
      runs: [{ laneId: serving.laneId, runId: recordId, startedAt: instant, status: 'ACTIVATED' }],
      servingLaneId: serving.laneId,
      sliceId: recordId,
      state: 'ACTIVE',
    };
    const status = {
      groupUnits: [],
      nextReconciliationAt: next,
      reconciliationIntervalMs: 900_000,
      runnerHeartbeatAt: instant,
      slices: [slice],
    };
    const result = decode(status);
    expect(Option.getOrUndefined(result)).toMatchObject({
      reconciliationIntervalMs: 900_000,
      slices: [
        {
          lanes: [serving, requested],
          runs: [{ laneId: serving.laneId }],
          servingLaneId: serving.laneId,
        },
      ],
    });
    if (Option.isSome(result)) {
      expect(result.value.runnerHeartbeatAt && DateTime.formatIso(result.value.runnerHeartbeatAt)).toBe(instant);
      expect(result.value.nextReconciliationAt && DateTime.formatIso(result.value.nextReconciliationAt)).toBe(next);
    }
    expect(Option.isNone(decode({ ...status, reconciliationIntervalMs: 0 }))).toBe(true);
    expect(
      Option.isNone(decode({ ...status, slices: [{ ...slice, lanes: [serving, { ...requested, state: 'QUEUED' }] }] })),
    ).toBe(true);
  });

  it('detects an optional JSON declaration nested inside a struct', () => {
    expect(checkConcrete(nested(Schema.Json).ast, new Set())).toBe(false);
    expect(checkConcrete(nested(Schema.String).ast, new Set())).toBe(true);
  });

  it('uses concrete schemas throughout public request and response trees', () => {
    for (const { ast } of [
      ActivationStatusSchema,
      CapabilitiesViewSchema,
      ConfigurationRevisionsPageSchema,
      ConfigurationViewSchema,
      ProjectionStatusSchema,
      RequestSearchProjectionWorkPayloadSchema,
      RequestSearchProjectionWorkResultSchema,
      StorefrontFullSearchRequestSchema,
      StorefrontFullSearchResponseSchema,
      StorefrontListingRequestSchema,
      StorefrontListingResponseSchema,
      StorefrontSuggestionsRequestSchema,
      StorefrontSuggestionsResponseSchema,
    ]) {
      expect(checkConcrete(ast, new Set())).toBe(true);
    }
  });
});
