import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  discoveryConfigurationRevision,
  isDiscoveryRefusedPolicyProof,
} from '../integration/support/commerce-search-discovery-configuration.mts';
import {
  compositionRevision,
  exercise,
  exerciseRefusal,
  optionsRevisionId,
  privateRevisionId,
  privateValidationId,
  revisionId,
  storefrontAppId,
  validationId,
} from './support/commerce-search-discovery-configuration.spec.mts';

const target = { kind: 'STOREFRONT', storefrontAppId };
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
      expect(calls.map(({ url }) => url)).toStrictEqual(
        [
          'save-search-configuration-draft',
          'save-search-lexicon-draft',
          'validate-search-configuration',
          'activate-storefront-search-configuration',
        ].map((action) => `https://fixture.invalid/commerce-search-api/commerce-search/actions/${action}`),
      );
      expect(calls.map(({ body }) => body)).toStrictEqual([
        {
          expectedDraftVersion: 0,
          options: [
            {
              ...target,
              options: {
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
          expectedDraftVersion: 1,
          target,
        },
        { expectedGeneration: 0, revisionId, target },
        { expectedGeneration: 0, operation: { kind: 'ACTIVATE', revisionId, validationId }, storefrontAppId },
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
        at: 1,
        patch: {
          _tag: 'SaveSearchLexiconDraftActionConflictProblem',
          code: 'stale_draft',
          detail: 'The Action conflicts with current state.',
          status: 409,
          title: 'Action conflict',
          type: 'https://ontos.dev/problems/action-conflict',
        },
        status: 409,
      });
      yield* Effect.flip(refused.run);
      expect(refused.calls).toHaveLength(2);
      const invalid = exercise(undefined, 'Bad target');
      yield* Effect.flip(invalid.run);
      expect(invalid.calls).toHaveLength(0);
      for (const [at, patch] of [
        [0, { draftVersion: 2 }],
        [0, { storefrontAppId: 'other' }],
        [1, { draftVersion: 1 }],
        [1, { revisionId: optionsRevisionId }],
        [2, { observedGeneration: 1 }],
        [2, { outcome: 'BLOCKED', problems: ['NO_ACTIVE_SLICE'] }],
        [2, { revisionId: randomUUID() }],
        [2, { validationId: null }],
        [3, { generation: 2 }],
        [3, { revisionId: randomUUID() }],
        [3, { activationId: null }],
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
      expect(calls.slice(4).map(({ url }) => url)).toStrictEqual(
        calls.filter((_, index) => index < 4 && index !== 1).map(({ url }) => url),
      );
      expect(calls.slice(4).map(({ body }) => body)).toStrictEqual([
        {
          expectedDraftVersion: 2,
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
        { expectedGeneration: 1, revisionId: privateRevisionId, target },
        {
          expectedGeneration: 1,
          operation: { kind: 'ACTIVATE', revisionId: privateRevisionId, validationId: privateValidationId },
          storefrontAppId,
        },
      ]);
    }),
  );
  it.effect('rejects stale receipts, other decisions, malformed conflicts and successful activation', () =>
    Effect.gen(function* rejectRefusal() {
      for (const override of [
        { at: 4, patch: { draftVersion: 2 } },
        { at: 4, patch: { revisionId } },
        { at: 5, patch: { revisionId } },
        { at: 5, patch: { observedGeneration: 0 } },
        { at: 5, patch: { validationId } },
        { at: 5, patch: { outcome: 'READY', problems: [] } },
        { at: 5, patch: { problems: ['NO_ACTIVE_SLICE'] } },
        { at: 5, patch: { problems: ['PROFILE_GENERATION_REQUIRED'] } },
        { at: 5, patch: { problems: ['CATALOG_USE_NOT_GRANTED'] } },
        { at: 5, patch: { problems: ['CATALOG_USE_NOT_GRANTED', 'NO_ACTIVE_SLICE'] } },
        { at: 5, patch: { warnings: ['unexpected'] } },
        { at: 6, patch: { code: 'action_request_hash_conflict' } },
        { at: 6, patch: { _tag: 'SaveSearchConfigurationDraftActionConflictProblem' } },
        { at: 6, patch: { excess: true } },
        { at: 6, patch: {}, status: 422 },
        { at: 6, patch: { activationId: randomUUID(), generation: 2, revisionId: privateRevisionId }, status: 200 },
      ]) {
        const { calls, run } = exerciseRefusal(undefined, undefined, override);
        yield* Effect.flip(run);
        expect(calls.length).toBeLessThanOrEqual(override.at === 6 ? 7 : 6);
        expect(calls.length).toBeGreaterThan(override.at);
      }
    }),
  );
});
