import { TrustedPrincipalContextSchema, trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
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
import type { ConfigurationRecordIdSchema } from '../../shared/actions/save-search-configuration-draft.ts';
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
} from '../../shared/storefront-search-contracts.ts';

import {
  commerceSearchCapabilitiesRevision,
  commerceSearchCapabilityKeys,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { fingerprintConfigurationSection } from '../../src/configuration/lifecycle/fingerprint.ts';
import { makeConfigurationRepository } from '../../src/configuration/persistence/configuration-persistence.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';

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
const capabilityView = {
  ...effectiveDefaults,
  capabilitiesRevision: commerceSearchCapabilitiesRevision,
  configured: { ...discoveryDefaultsV1.options, morphologyEnabled: true, typoBudgets: { long: 1, medium: 0 } },
  installed: commerceSearchCapabilityStates,
  supported: {
    autocompleteEnabled: toggles,
    autocompleteLimits: nonNegative,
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
    for (const decode of [full, listing]) {
      for (const pageSize of [1, 24]) {
        expect(decode({ ...request, pageSize })._tag).toBe('Some');
      }
      for (const pageSize of [0, 25, 1.5]) {
        expect(decode({ ...request, pageSize })._tag).toBe('None');
      }
    }
    expect(full({ ...request, tenantId: 'another tenant' })._tag).toBe('None');
    expect(listing({ ...request, sort: 'PRICE_ASC' })._tag).toBe('None');
    expect(listing({ ...request, sort: 'TITLE_ASC' })._tag).toBe('Some');
    const suggest = Schema.decodeUnknownOption(StorefrontSuggestionsRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    expect(suggest(request)._tag).toBe('Some');
    expect(suggest({ ...request, query: '' })._tag).toBe('None');
    expect(suggest({ ...request, query: 'a'.repeat(201) })._tag).toBe('None');
  });

  it('requires a nonempty filter for queryless browse', () => {
    const decode = Schema.decodeUnknownOption(StorefrontListingRequestSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const category = catalogRef('commerce.catalog.product-category');
    expect(decode({ languageTag })._tag).toBe('None');
    expect(decode({ filters: { attributes: [], brands: [], categories: [] }, languageTag })._tag).toBe('None');
    expect(decode({ languageTag, query: '' })).toMatchObject({ _tag: 'Some', value: { query: '' } });
    expect(decode({ filters: { brands: [catalogRef('commerce.catalog.brand')] }, languageTag })._tag).toBe('Some');
    const attribute = {
      definitionRef: catalogRef('commerce.catalog.attribute-definition'),
      values: [{ kind: 'text', text: 'ocel' }],
    };
    expect(decode({ filters: { attributes: [attribute] }, languageTag })._tag).toBe('Some');
    expect(decode({ filters: { categories: [category] }, languageTag })._tag).toBe('Some');
    expect(decode({ filters: { categories: [{ ...category, label: 'Nářadí' }] }, languageTag })._tag).toBe('None');
  });

  it('keeps state, exact totals and cursor restarts truthful', () => {
    const full = Schema.decodeUnknownOption(StorefrontFullSearchResponseSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const listing = Schema.decodeUnknownOption(StorefrontListingResponseSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const products = { hits: [hit], state: 'ready' };
    const result = {
      categories: { state: 'disabled' },
      content: { hits: [], state: 'ready' },
      products,
      state: 'results',
    };
    expect(full(result)._tag).toBe('Some');
    expect(full({ ...result, products: { ...products, total: { kind: 'exact', value: 1 } } })._tag).toBe('Some');
    expect(full({ ...result, categories: { state: 'unavailable' } })._tag).toBe('None');
    expect(full({ ...result, categories: { setting: 'TENANT', state: 'disabled' } })._tag).toBe('None');
    expect(full({ ...result, content: { state: 'forced_off' } })._tag).toBe('None');
    for (const decode of [full, listing]) {
      expect(decode({ state: 'restart_required' })._tag).toBe('Some');
      expect(decode({ reason: 'generation changed', state: 'restart_required' })._tag).toBe('None');
    }
    expect(listing({ appliedSort: 'RELEVANCE', products: { hits: [hit] }, state: 'results' })._tag).toBe('Some');
  });

  it('only accepts explicitly scoped projection work and returns its request ID', () => {
    const decode = Schema.decodeUnknownOption(RequestSearchProjectionWorkPayloadSchema, PROJECTION_WORK_PARSE_OPTIONS);
    for (const kind of ['ENROLL', 'REBUILD', 'RECONCILE', 'RECOVER', 'RETIRE']) {
      expect(decode({ ...tuple, kind })._tag).toBe('Some');
      expect(decode({ ...tuple, kind, query: request.query })._tag).toBe('None');
    }
    expect(decode({ ...tuple, kind: 'PLAN' })._tag).toBe('None');
    const result = Schema.decodeUnknownOption(RequestSearchProjectionWorkResultSchema, PROJECTION_WORK_PARSE_OPTIONS);
    const payload = { ...tuple, kind: 'ENROLL' };
    for (const field of ['languageTag', 'marketId', 'storefrontAppId'] as const) {
      const { [field]: omitted, ...withoutField } = payload;
      expect(decode(withoutField)._tag, `omitted ${omitted}`).toBe('None');
    }
    expect(decode({ ...payload, channel: 'B2C' })._tag, 'caller supplied channel').toBe('None');
    for (const field of ['sellingLegalEntityId', 'tenantId']) {
      expect(decode({ ...payload, [field]: tenantId })._tag, `caller supplied ${field}`).toBe('None');
    }
    type RequestId = (typeof RequestSearchProjectionWorkResultSchema.Type)['requestId'];
    type IsConfigurationId = RequestId extends typeof ConfigurationRecordIdSchema.Type ? true : false;
    expect(false satisfies IsConfigurationId).toBe(false);
    expect(result({ requestId: recordId })._tag).toBe('Some');
    expect(result({ requestId: recordId.toUpperCase() })._tag).toBe('None');
  });

  it('preserves opaque enrollment Markets and rejects text that PostgreSQL cannot represent', () => {
    const decode = Schema.decodeUnknownOption(RequestSearchProjectionWorkPayloadSchema, PROJECTION_WORK_PARSE_OPTIONS);
    const payload = { ...tuple, kind: 'ENROLL', marketId: 'CZ:Retail/🛍️' };
    expect(decode(payload)).toEqual(Option.some(payload));
    for (const marketId of ['Retail\u0000CZ', 'Retail\uD800', ' Retail ']) {
      expect(decode({ ...payload, marketId })._tag).toBe('None');
    }
    expect(decode({ ...payload, languageTag: 'cs-cz' })._tag).toBe('None');
  });

  it('rejects duplicate suggestion groups but preserves the order of unsuppressed groups', () => {
    const decode = Schema.decodeUnknownOption(StorefrontSuggestionsResponseSchema, STOREFRONT_SEARCH_PARSE_OPTIONS);
    const products = { group: 'PRODUCTS', hits: [hit] };
    const state = 'suggestions';
    expect(decode({ groups: [products, products], state })._tag).toBe('None');
    const groups = [{ group: 'CONTENT', hits: [] }, products];
    expect(decode({ groups, state })).toMatchObject({ _tag: 'Some', value: { groups, state } });
  });

  it('distinguishes defaults-only views from activated revisions independently of draft edits', () => {
    const current = Schema.decodeUnknownOption(ConfigurationViewSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    const capabilities = Schema.decodeUnknownOption(CapabilitiesViewSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    expect(current({ ...currentView, draftVersion: 1 })).toMatchObject({
      _tag: 'Some',
      value: { draftVersion: 1, generation: 0 },
    });
    for (const { decode, view } of [
      { decode: current, view: currentView },
      { decode: capabilities, view: capabilityView },
    ]) {
      expect(decode(view)._tag).toBe('Some');
      expect(decode({ ...view, activationId: recordId })._tag).toBe('None');
      expect(decode({ ...view, revisionId: recordId })._tag).toBe('None');
      expect(decode({ ...view, activationId: recordId, generation: 1 })._tag).toBe('None');
      expect(decode({ ...view, generation: 1, revisionId: recordId })._tag).toBe('None');
      expect(decode({ ...view, activationId: recordId, generation: 1, revisionId: recordId })._tag).toBe('Some');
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
          ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
            authBindingId: row.actionInvocationId,
            authContextRef: 'search-history-test',
            authMethod: 'session',
            principalId: row.principalId,
            tenantId,
          }),
          correlationId: 'search-history-test',
        },
        'a'.repeat(64),
      );
      const connection = testSqlConnection((sql, params) => {
        const role = 'ontos_runtime';
        if (sql === 'select current_user::text as role') {
          return Effect.succeed([{ role }]);
        }
        if (sql.includes("current_setting('ontos.tenant_id'")) {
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
          installOperationalScope(transaction, scope).pipe(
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
    expect(decode(validationHistoryPage('READY', []))).toMatchObject({
      _tag: 'Some',
      value: {
        items: [
          {
            validation: {
              assessment: { outcome: 'READY', problems: [], warnings: [] },
            },
          },
        ],
      },
    });
    expect(decode(validationHistoryPage('BLOCKED', []))._tag).toBe('None');
    expect(decode(validationHistoryPage('READY', problems))._tag).toBe('None');
    expect(decode(validationHistoryPage('BLOCKED', ['NOT_A_VALIDATION_CODE']))._tag).toBe('None');
    expect(decode(validationHistoryPage('BLOCKED', problems, ['Czech lexicon coverage is seed-only']))._tag).toBe(
      'None',
    );
  });

  it('separates configured options, supported bounds, installed data and current scoped usability', () => {
    const decode = Schema.decodeUnknownOption(CapabilitiesViewSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    const morphology = 'morphology.cs';
    const lexicon = commerceSearchCapabilityStates[morphology];
    expect(lexicon).toMatchObject({
      data: { coverage: expect.any(String), version: expect.any(String) },
      kind: 'installed',
    });
    expect(decode(capabilityView)).toMatchObject({
      _tag: 'Some',
      value: {
        configured: { morphologyEnabled: true, typoBudgets: { long: 1, medium: 0 } },
        installed: { [morphology]: lexicon },
        supported: { typoBudgets: { long: [0, 1, 2], medium: [0, 1] } },
        usableNow: { capabilities: { [morphology]: false } },
      },
    });
    expect(
      decode({
        ...capabilityView,
        supported: { ...capabilityView.supported, typoBudgets: { long: [0, 1, 2], medium: [0, 1, 2] } },
      })._tag,
    ).toBe('None');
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
      nextReconciliationAt: next,
      reconciliationIntervalMs: 900_000,
      runnerHeartbeatAt: instant,
      slices: [slice],
    };
    const result = decode(status);
    expect(result).toMatchObject({
      _tag: 'Some',
      value: {
        reconciliationIntervalMs: 900_000,
        slices: [
          {
            lanes: [serving, requested],
            runs: [{ laneId: serving.laneId }],
            servingLaneId: serving.laneId,
          },
        ],
      },
    });
    if (Option.isSome(result)) {
      expect(result.value.runnerHeartbeatAt && DateTime.formatIso(result.value.runnerHeartbeatAt)).toBe(instant);
      expect(result.value.nextReconciliationAt && DateTime.formatIso(result.value.nextReconciliationAt)).toBe(next);
    }
    expect(decode({ ...status, reconciliationIntervalMs: 0 })._tag).toBe('None');
    expect(
      decode({ ...status, slices: [{ ...slice, lanes: [serving, { ...requested, state: 'QUEUED' }] }] })._tag,
    ).toBe('None');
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
