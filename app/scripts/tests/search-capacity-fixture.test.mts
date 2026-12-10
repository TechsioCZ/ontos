import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { buildCapacityManifest } from '../bench/search-foundation/fixture.mts';
import type { CapacitySeedFacts, SeededRecord } from '../bench/search-foundation/fixture.mts';
import { capacityCohorts, decodeCapacityFixtureManifest } from '../bench/search-foundation/manifest.mts';

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

const record = (kind: string, moduleId: string, resourceType: string, ordinal: number): SeededRecord => ({
  kind,
  marker: `alfazkabc${String.fromCodePoint(0x61 + ordinal)}a`,
  moduleId,
  ordinal,
  resourceId: id(ordinal),
  resourceType,
});

const party = record('party', 'party.registry', 'party.registry.party', 0);
const project = record('project', 'projects', 'projects.project', 1);
const product = record('product', 'commerce.catalog', 'commerce.catalog.product', 2);
const leaf = record('category', 'commerce.catalog', 'commerce.catalog.product-category', 3);

const facts: CapacitySeedFacts = {
  deep: {
    categoryIds: [id(10), id(11), leaf.resourceId],
    leaf,
    product: { marker: 'alfazkabczz', productId: id(20), title: 'Hluboko' },
  },
  languageTag: 'cs-CZ',
  legalEntityId: id(30),
  ownerEmail: 'owner@example.test',
  records: [party, project, product],
  restrictedEmail: 'restricted@example.test',
  rootCategoryId: id(12),
  storefrontAppId: id(31),
  storefrontProducts: [
    { marker: product.marker, productId: product.resourceId, title: `Ochranné brýle ${product.marker}` },
  ],
  tenantId: id(32),
  token: 'zkabc',
  worstCase: {
    codes: {
      currentGtin: '0000000000017',
      currentSku: 'ZKABC-0000-B',
      historicalGtin: '0000000000000',
      historicalSku: 'ZKABC-0000-A',
    },
    members: 1000,
    productId: id(40),
  },
};

describe('Search capacity fixture manifest', () => {
  it.effect(
    'decodes as the job reads it, asks every cohort and never requires a hidden record of the restricted caller',
    () =>
      Effect.gen(function* manifestOfSeeding() {
        const text = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          yield* buildCapacityManifest(facts),
        );
        const manifest = yield* decodeCapacityFixtureManifest(text);
        expect(new Set(manifest.questions.map(({ cohort }) => cohort))).toEqual(new Set(capacityCohorts));
        const restricted = manifest.questions.flatMap((question) =>
          'account' in question && question.account === 'restricted' && 'expect' in question ? [question.expect] : [],
        );
        const hidden = new Set([party.resourceId, project.resourceId]);
        expect(
          restricted.flatMap(({ requiredRefs = [] }) => requiredRefs).some(({ resourceId }) => hidden.has(resourceId)),
        ).toBe(false);
        expect(
          restricted.flatMap(({ forbiddenRefs = [] }) => forbiddenRefs).map(({ resourceId }) => resourceId),
        ).toContain(party.resourceId);
        expect(manifest.storefront.storefrontAppId).toBe(facts.storefrontAppId);
      }),
  );
});
