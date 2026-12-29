import { SecureRandom } from 'effect/crypto';
import { randomUUID } from 'node:crypto';

import { Effect, Layer, Redacted } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import {
  activateDiscoveryContentField,
  activateDiscoveryProductsOnly,
  restoreDiscoveryDefaults,
  discoveryMaximumRevision,
  discoveryContentFieldRevision,
  discoveryConfigurationRevision,
  isDiscoveryRefusedPolicyProof,
} from '../integration/support/commerce-search-discovery-configuration.mts';
import { discoveryOwnerActionLayer } from '../integration/support/commerce-search-discovery-owner-facts.mts';
import {
  compositionRevision,
  exercise,
  exerciseRefusal,
  exerciseActivation,
  maximumRevisionId,
  restoredRevisionId,
  maximumValidationId,
  restoredValidationId,
  optionsRevisionId,
  privateRevisionId,
  privateValidationId,
  revisionId,
  storefrontAppId,
  validationId,
} from './support/commerce-search-discovery-configuration.spec.mts';

const draftActions = [
  'save-storefront-search-configuration-draft',
  'validate-storefront-search-configuration',
  'activate-storefront-search-configuration',
];
const target = { kind: 'STOREFRONT', storefrontAppId };
const metricOptions = {
  allowedSorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC', 'PRICE_ASC', 'PRICE_DESC'],
  facetSelections: [{ enabled: true, key: { kind: 'PRICE' } }],
} as const;
it.layer(Layer.merge(discoveryOwnerActionLayer, SecureRandom.layerWebCrypto))(
  'Maximum query policy and default restoration',
  (suite) => {
    suite.effect('publishes two fresh query-only drafts before products-only', () =>
      Effect.gen(function* verifyMaximum() {
        const { calls, run } = exercise();
        yield* run;
        const common = {
          autocompleteEnabled: true,
          fullSearch: { categories: true, content: true, products: true },
          morphologyEnabled: true,
          semanticEnabled: false,
          synonymsEnabled: true,
          tierOrder: ['exact_title', 'direct', 'morphology', 'synonym', 'typo', 'historical_code', 'semantic_only'],
          typoBudgets: { long: 2, medium: 1 },
          typoEnabled: true,
          wordPrefixEnabled: true,
        };
        for (const [generation, id, validation, options] of [
          [
            0,
            maximumRevisionId,
            maximumValidationId,
            {
              ...common,
              autocompleteLimits: { categories: 24, content: 24, products: 24 },
              classWeights: { A: 1000, B: 1000, C: 1000, D: 1000 },
              priceAvailabilityPolicy: 'MATCHING_SELECTIONS',
              variantPolicy: 'BROAD_PRODUCT',
            },
          ],
          [
            1,
            restoredRevisionId,
            restoredValidationId,
            {
              ...common,
              ...metricOptions,
              autocompleteLimits: { categories: 2, content: 2, products: 5 },
              classWeights: { A: 1000, B: 400, C: 200, D: 100 },
              priceAvailabilityPolicy: 'MATCHING_SELECTIONS',
              variantPolicy: 'STRICT_COMPATIBILITY',
            },
          ],
        ] as const) {
          const batch = calls.slice(generation * 3, generation * 3 + 3);
          expect(batch.map(({ url }) => new URL(url).pathname.split('/').at(-1))).toStrictEqual(draftActions);
          expect(batch.map(({ body }) => body)).toStrictEqual([
            { expectedDraftVersion: generation, options: [{ ...target, options }], target },
            { expectedGeneration: generation, revisionId: id, target },
            {
              expectedGeneration: generation,
              operation: { kind: 'ACTIVATE', revisionId: id, validationId: validation },
              storefrontAppId,
            },
          ]);
        }
      }),
    );
    suite.effect('rejects copied, substituted and out-of-scope activations', () =>
      Effect.gen(function* verifyBinding() {
        const projection = `${randomUUID()}:2:4:0`;
        const { access, groupsProof, maximumProof, restoredProof } = yield* exerciseActivation(projection);
        const other = yield* exerciseActivation(projection);
        expect(discoveryMaximumRevision(maximumProof, restoredProof, groupsProof, access)).toMatch(/^[a-f0-9]{64}$/u);
        for (const [maximum, restored] of [
          [{ ...maximumProof }, restoredProof],
          [maximumProof, { ...restoredProof }],
          [restoredProof, maximumProof],
          [other.maximumProof, restoredProof],
          [maximumProof, other.restoredProof],
        ] as const) {
          expect(discoveryMaximumRevision(maximum, restored, groupsProof, access)).toBeNull();
        }
        expect(discoveryMaximumRevision(maximumProof, restoredProof, other.groupsProof, access)).toBeNull();
        for (const key of ['tenantId', 'storefrontAppId', 'compositionRevision'] as const) {
          expect(
            discoveryMaximumRevision(maximumProof, restoredProof, groupsProof, { ...access, [key]: 'other' }),
          ).toBeNull();
        }
        const mismatch = {
          ...access,
          groupsProof: other.groupsProof,
          ownerBaseUrl: () => {
            throw new Error('unexpected owner call');
          },
        };
        yield* Effect.flip(restoreDiscoveryDefaults({ ...mismatch, maximumProof }));
        yield* Effect.flip(activateDiscoveryProductsOnly({ ...mismatch, restoredProof }));
      }),
    );
  },
);

describe('Products-only discovery configuration', () => {
  it.effect('activates only the fresh validated storefront draft and issues a non-copyable proof', () =>
    Effect.gen(function* verify() {
      const { calls, run } = exercise();
      const { configurationProof: proof, groupsProof } = yield* run;
      expect(discoveryConfigurationRevision(proof, groupsProof, compositionRevision)).toMatch(/^[a-f0-9]{64}$/u);
      expect(discoveryConfigurationRevision(proof, groupsProof, 'other')).toBeNull();
      expect(discoveryConfigurationRevision(proof, { ...groupsProof }, compositionRevision)).toBeNull();
      expect(Reflect.ownKeys(proof)).toStrictEqual([]);
      expect(discoveryConfigurationRevision({ ...proof }, groupsProof, compositionRevision)).toBeNull();
      expect(calls.slice(6).map(({ url }) => url)).toStrictEqual(
        [
          'save-storefront-search-configuration-draft',
          'save-storefront-search-lexicon-draft',
          'validate-storefront-search-configuration',
          'activate-storefront-search-configuration',
        ].map((action) => `https://fixture.invalid/commerce-search-api/commerce-search/actions/${action}`),
      );
      expect(calls.slice(6).map(({ body }) => body)).toStrictEqual([
        {
          expectedDraftVersion: 2,
          options: [
            {
              ...target,
              options: {
                ...metricOptions,
                autocompleteLimits: { categories: 0, content: 0, products: 1 },
                fullSearch: { categories: false, content: false },
                priceAvailabilityPolicy: 'PRODUCT_LEVEL',
                variantPolicy: 'BROAD_PRODUCT',
              },
            },
          ],
          target,
        },
        {
          changes: [
            {
              kind: 'ADD',
              rule: {
                from: 'TV',
                kind: 'ONE_WAY',
                languageTag: 'cs-CZ',
                revision: '1',
                ruleId: 'discovery-cs-screen',
                to: ['televizor'],
              },
            },
            {
              kind: 'ADD',
              rule: {
                from: 'golden',
                kind: 'ONE_WAY',
                languageTag: 'en-US',
                revision: '1',
                ruleId: 'discovery-en-gold',
                to: ['yellow'],
              },
            },
            {
              kind: 'ADD',
              rule: {
                from: 'stolu',
                kind: 'ONE_WAY',
                languageTag: 'cs-CZ',
                revision: '1',
                ruleId: 'discovery-cs-board',
                to: ['desky'],
              },
            },
          ],
          expectedDraftVersion: 3,
          target,
        },
        { expectedGeneration: 2, revisionId, target },
        { expectedGeneration: 2, operation: { kind: 'ACTIVATE', revisionId, validationId }, storefrontAppId },
      ]);
      for (const [index, { headers }] of calls.entries()) {
        expect(headers.get('authorization')).toBe(`Bearer commerce-search-false-${index + 1}`);
        expect(headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
      }
    }),
  );
  it.effect('rejects invalid targets and stops on stale, blocked or mismatched receipts without retrying', () =>
    Effect.gen(function* reject() {
      const refused = exercise({
        at: 7,
        patch: {
          _tag: 'SaveStorefrontSearchLexiconDraftActionConflictProblem',
          code: 'stale_draft',
          detail: 'The Action conflicts with current state.',
          status: 409,
          title: 'Action conflict',
          type: 'https://ontos.dev/problems/action-conflict',
        },
        status: 409,
      });
      yield* Effect.flip(refused.run);
      expect(refused.calls).toHaveLength(8);
      const invalid = exercise(undefined, 'Bad target');
      yield* Effect.flip(invalid.run);
      expect(invalid.calls).toHaveLength(0);
      for (const [at, patch] of [
        [0, { draftVersion: 2 }],
        [1, { observedGeneration: 1 }],
        [1, { outcome: 'BLOCKED', problems: ['NO_ACTIVE_SLICE'] }],
        [2, { generation: 2 }],
        [3, { draftVersion: 1 }],
        [3, { revisionId: maximumRevisionId }],
        [4, { validationId: maximumValidationId }],
        [4, { observedGeneration: 0 }],
        [4, { revisionId: maximumRevisionId }],
        [5, { generation: 1 }],
        [5, { revisionId: maximumRevisionId }],
        [6, { revisionId: restoredRevisionId }],
        [7, { revisionId: restoredRevisionId }],
        [8, { validationId: restoredValidationId }],
        [6, { draftVersion: 2 }],
        [6, { storefrontAppId: 'other' }],
        [7, { draftVersion: 1 }],
        [7, { revisionId: optionsRevisionId }],
        [8, { observedGeneration: 1 }],
        [8, { outcome: 'BLOCKED', problems: ['NO_ACTIVE_SLICE'] }],
        [8, { revisionId: randomUUID() }],
        [8, { validationId: null }],
        [9, { generation: 2 }],
        [9, { revisionId: randomUUID() }],
        [9, { activationId: null }],
      ] as const) {
        const { calls, run } = exercise({ at, patch });
        yield* Effect.flip(run);
        expect(calls).toHaveLength(at + 1);
      }
    }),
  );
});

describe('Private discovery policy refusal', () => {
  it.effect('binds the refused draft to its activation and attempts exactly the blocked validation', () =>
    Effect.gen(function* verifyRefusal() {
      const { calls, definitionRef, run } = exerciseRefusal();
      const { configurationProof, refusedPolicyProof } = yield* run;
      const other = yield* exercise().run;
      expect(isDiscoveryRefusedPolicyProof(refusedPolicyProof, configurationProof)).toBe(true);
      expect(Reflect.ownKeys(refusedPolicyProof)).toStrictEqual([]);
      expect(isDiscoveryRefusedPolicyProof({ ...refusedPolicyProof }, configurationProof)).toBe(false);
      expect(isDiscoveryRefusedPolicyProof(refusedPolicyProof, other.configurationProof)).toBe(false);
      expect(calls.slice(10).map(({ url }) => url)).toStrictEqual(calls.slice(0, 3).map(({ url }) => url));
      expect(calls.slice(10).map(({ body }) => body)).toStrictEqual([
        {
          expectedDraftVersion: 4,
          options: [
            {
              ...target,
              options: {
                autocompleteLimits: { categories: 0, content: 0, products: 1 },
                fields: [{ enabled: true, key: { definitionRef, kind: 'ATTRIBUTE' }, typo: false, weightClass: 'C' }],
                fullSearch: { categories: false, content: false },
                priceAvailabilityPolicy: 'PRODUCT_LEVEL',
                variantPolicy: 'BROAD_PRODUCT',
              },
            },
          ],
          target,
        },
        { expectedGeneration: 3, revisionId: privateRevisionId, target },
        {
          expectedGeneration: 3,
          operation: { kind: 'ACTIVATE', revisionId: privateRevisionId, validationId: privateValidationId },
          storefrontAppId,
        },
      ]);
    }),
  );
  it.effect('rejects stale receipts, other decisions, malformed conflicts and successful activation', () =>
    Effect.gen(function* rejectRefusal() {
      for (const override of [
        { at: 10, patch: { draftVersion: 2 } },
        { at: 10, patch: { revisionId } },
        { at: 11, patch: { revisionId } },
        { at: 11, patch: { observedGeneration: 0 } },
        { at: 11, patch: { validationId } },
        { at: 11, patch: { outcome: 'READY', problems: [] } },
        { at: 11, patch: { problems: ['NO_ACTIVE_SLICE'] } },
        { at: 11, patch: { problems: ['PROFILE_GENERATION_REQUIRED'] } },
        { at: 11, patch: { problems: ['CATALOG_USE_NOT_GRANTED'] } },
        { at: 11, patch: { problems: ['CATALOG_USE_NOT_GRANTED', 'NO_ACTIVE_SLICE'] } },
        { at: 11, patch: { warnings: ['unexpected'] } },
        { at: 12, patch: { code: 'action_request_hash_conflict' } },
        { at: 12, patch: { _tag: 'SaveStorefrontSearchConfigurationDraftActionConflictProblem' } },
        { at: 12, patch: { excess: true } },
        { at: 12, patch: {}, status: 422 },
        { at: 12, patch: { activationId: randomUUID(), generation: 4, revisionId: privateRevisionId }, status: 200 },
      ]) {
        const { calls, run } = exerciseRefusal(undefined, undefined, override);
        yield* Effect.flip(run);
        expect(calls.length).toBeLessThanOrEqual(override.at + 1);
        expect(calls.length).toBeGreaterThan(override.at);
      }
    }),
  );
});

const contentScope = { compositionRevision, storefrontAppId, tenantId: randomUUID() };
const refusedRevisionId = randomUUID();
const refusedValidationId = randomUUID();
const staleValidation = {
  _tag: 'ActivateStorefrontSearchConfigurationActionConflictProblem',
  code: 'stale_validation',
  detail: 'The Action conflicts with current state.',
  status: 409,
  title: 'Action conflict',
  type: 'https://ontos.dev/problems/action-conflict',
};
const exerciseContent = (override?: { at: number; patch: object; status?: number }) => {
  const replies = [
    { draftVersion: 1, revisionId: refusedRevisionId },
    {
      observedGeneration: 0,
      outcome: 'BLOCKED',
      problems: ['UNMATCHABLE_GROUP'],
      revisionId: refusedRevisionId,
      validationId: refusedValidationId,
      warnings: [],
    },
    staleValidation,
    { draftVersion: 2, revisionId },
    { observedGeneration: 0, outcome: 'READY', problems: [], revisionId, validationId, warnings: [] },
    { activationId: randomUUID(), generation: 1, revisionId },
  ];
  const calls: Request[] = [];
  const run = activateDiscoveryContentField({
    ...contentScope,
    ownerBaseUrl: () => 'https://fixture.invalid',
    signBuyer: (audience, legalEntity) =>
      Effect.succeed(Redacted.make(`Bearer ${audience}-${String(legalEntity)}-${calls.length}`)),
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
      const index = calls.length;
      calls.push(new Request(input, init));
      // The refused activation answers 409. An override with its own status replaces the reply entirely.
      const status = index === 2 ? 409 : 200;
      if (override?.at !== index) {
        return Promise.resolve(Response.json(replies[index], { status }));
      }
      return Promise.resolve(
        override.status === undefined
          ? Response.json({ ...replies[index], ...override.patch }, { status })
          : Response.json(override.patch, { status: override.status }),
      );
    }),
  );
  return { calls, run };
};

it.layer(discoveryOwnerActionLayer)('Content title discovery configuration', (suite) => {
  suite.effect(
    'refuses Content title off with the Content group on, then disables both and binds the activation to one deployment and storefront',
    () =>
      Effect.gen(function* verifyContent() {
        const { calls, run } = exerciseContent();
        const proof = yield* run;
        expect(discoveryContentFieldRevision(proof, contentScope)).toMatch(/^[a-f0-9]{64}$/u);
        expect(Reflect.ownKeys(proof)).toStrictEqual([]);
        expect(discoveryContentFieldRevision({ ...proof }, contentScope)).toBeNull();
        for (const key of Object.keys(contentScope)) {
          expect(discoveryContentFieldRevision(proof, { ...contentScope, [key]: 'other' })).toBeNull();
        }
        expect(calls.map(({ url }) => new URL(url).pathname.split('/').at(-1))).toStrictEqual([
          ...draftActions,
          ...draftActions,
        ]);
        for (const [index, request] of calls.entries()) {
          expect(request.headers.get('authorization')).toBe(`Bearer commerce-search-false-${index}`);
          expect(request.headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
        }
        const bodies = yield* Effect.promise(() => Promise.all(calls.map((request) => request.json())));
        // A new Tenant's current defaults search the Content title and text: only both off leave the group unmatchable.
        const titleOff = {
          fields: [
            { enabled: false, key: { kind: 'CONTENT_TITLE' } },
            { enabled: false, key: { kind: 'CONTENT_TEXT' } },
          ],
        };
        expect(bodies).toStrictEqual([
          { expectedDraftVersion: 0, options: [{ ...target, options: titleOff }], target },
          { expectedGeneration: 0, revisionId: refusedRevisionId, target },
          {
            expectedGeneration: 0,
            operation: { kind: 'ACTIVATE', revisionId: refusedRevisionId, validationId: refusedValidationId },
            storefrontAppId,
          },
          {
            expectedDraftVersion: 1,
            options: [
              {
                ...target,
                options: { ...titleOff, autocompleteLimits: { content: 0 }, fullSearch: { content: false } },
              },
            ],
            target,
          },
          { expectedGeneration: 0, revisionId, target },
          { expectedGeneration: 0, operation: { kind: 'ACTIVATE', revisionId, validationId }, storefrontAppId },
        ]);
      }),
  );
  suite.effect('stops at the first stale, blocked, accepted-unmatchable or mismatched content receipt', () =>
    Effect.gen(function* rejectContent() {
      for (const [at, patch, status] of [
        [0, { draftVersion: 2 }],
        [0, { extra: true }],
        [1, { outcome: 'READY', problems: [] }],
        [1, { problems: ['UNMATCHABLE_GROUP', 'NO_ACTIVE_SLICE'] }],
        [1, { revisionId: randomUUID() }],
        [2, { activationId: randomUUID(), generation: 1, revisionId: refusedRevisionId }, 200],
        [2, { code: 'stale_generation' }],
        [3, { draftVersion: 3 }],
        [4, { observedGeneration: 1 }],
        [4, { outcome: 'BLOCKED', problems: ['NO_ACTIVE_SLICE'] }],
        [4, { revisionId: randomUUID() }],
        [5, { generation: 2 }],
        [5, { revisionId: randomUUID() }],
        [5, { activationId: null }],
      ] as const) {
        const { calls, run } = exerciseContent(status === undefined ? { at, patch } : { at, patch, status });
        yield* Effect.flip(run);
        expect(calls).toHaveLength(at + 1);
      }
    }),
  );
});
