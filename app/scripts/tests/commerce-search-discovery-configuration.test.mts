import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { discoveryConfigurationRevision } from '../integration/support/commerce-search-discovery-configuration.mts';
import {
  compositionRevision,
  exercise,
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
              },
            },
          ],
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
      const invalid = exercise(undefined, 'Bad target');
      yield* Effect.flip(invalid.run);
      expect(invalid.calls).toHaveLength(0);
      for (const [at, patch] of [
        [0, { draftVersion: 2 }],
        [0, { storefrontAppId: 'other' }],
        [1, { observedGeneration: 1 }],
        [1, { outcome: 'BLOCKED', problems: ['NO_ACTIVE_SLICE'] }],
        [1, { revisionId: randomUUID() }],
        [1, { validationId: null }],
        [2, { generation: 2 }],
        [2, { revisionId: randomUUID() }],
        [2, { activationId: null }],
      ] as const) {
        const { calls, run } = exercise({ at, patch });
        yield* Effect.flip(run);
        expect(calls).toHaveLength(at + 1);
      }
    }),
  );
});
