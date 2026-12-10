import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { AccessPersonSchema } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { buildCapacityManifest } from '../bench/search-foundation/fixture.mts';
import type { CapacitySeedFacts, SeededRecord } from '../bench/search-foundation/fixture.mts';
import { capacityCohorts, decodeCapacityFixtureManifest } from '../bench/search-foundation/manifest.mts';
import type { CapacityQuestion } from '../bench/search-foundation/manifest.mts';
import { categoryDiscoveryBatches, heldAccess } from '../bench/search-foundation/seed.mts';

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
  restrictedAssignmentId: id(33),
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

const decodedManifest = Effect.gen(function* decodedManifest() {
  const text = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* buildCapacityManifest(facts));
  return yield* decodeCapacityFixtureManifest(text);
});

const questionOf = (questions: readonly CapacityQuestion[], questionId: string) =>
  questions.find((question) => question.id === questionId);

describe('Search capacity fixture manifest', () => {
  it.effect('expects the retired GTIN to leave the storefront while the historical SKU still finds its Product', () =>
    Effect.gen(function* retiredGtin() {
      const { questions } = yield* decodedManifest;
      const expectOf = (questionId: string) => {
        const asked = questionOf(questions, questionId);
        return asked?.class === 'storefront.listing' ? asked.expect : undefined;
      };
      expect(expectOf('sf.listing.variants.sku-historical')).toMatchObject({
        requiredProductIds: [facts.worstCase.productId],
      });
      const retired = expectOf('sf.listing.variants.gtin-retired');
      expect(retired).toMatchObject({ excludedProductIds: [facts.worstCase.productId] });
      expect(retired).not.toHaveProperty('requiredProductIds');
    }),
  );

  it.effect('names the 4,000 codes and the Category and Content groups as unmeasured gates', () =>
    Effect.gen(function* unmeasured() {
      const manifest = yield* decodedManifest;
      expect(manifest.unmeasured.map(({ gate }) => gate)).toEqual([
        '4000 searchable codes on one Product',
        'Category and Content groups of storefront Full Search and suggestions',
      ]);
      expect(manifest.population.maxCodesPerProduct).toBe(3);
    }),
  );

  it.effect('keeps the restricted run role assignment for cleanup', () =>
    Effect.gen(function* restrictedAssignment() {
      const manifest = yield* decodedManifest;
      expect(manifest.staff.accounts.find(({ key }) => key === 'restricted')?.runAssignmentId).toBe(id(33));
    }),
  );

  it.effect('refuses a restricted person that already holds a role, so its grants are exactly the run role', () =>
    Effect.gen(function* dedicatedPerson() {
      const decodePerson = Schema.decodeUnknownEffect(AccessPersonSchema);
      const person = {
        assignments: [],
        delegations: [],
        displayName: 'Benchmark',
        memberships: [],
        ownership: { administersScopes: [], soleAdministratorScopes: [] },
        principalId: id(50),
        suspended: false,
        teams: [],
      };
      expect(heldAccess(yield* decodePerson(person))).toEqual([]);
      const assignment = {
        incarnationId: id(51),
        principalId: id(50),
        roleId: id(52),
        roleName: 'Plný přístup',
        scope: { kind: 'tenant' },
        status: 'active',
        validFrom: '2026-01-01T00:00:00.000Z',
        validUntil: null,
      };
      expect(heldAccess(yield* decodePerson({ ...person, assignments: [assignment] }))).toEqual(['role Plný přístup']);
    }),
  );

  it.effect('grants every browsed Category identity for guest facets in batches Catalog accepts', () =>
    Effect.gen(function* categoryGrants() {
      const categoryIds = Array.from({ length: 30 }, (_, index) => id(100 + index));
      const batches = categoryDiscoveryBatches({
        categoryIds,
        effectiveFrom: '2026-12-10T00:00:00.000Z',
        evidenceRef: 'search-capacity:run',
        tenantId: facts.tenantId,
      });
      const decodePayload = Schema.decodeUnknownEffect(GovernDiscoveryAuthorityPayloadSchema);
      const decoded = yield* Effect.all(batches.map((changes) => decodePayload({ changes, reason: 'capacity' })));
      const faceted = decoded.flatMap(({ changes }) =>
        changes.flatMap((change) =>
          change.kind === 'FIELD_GRANT' && change.decision.use === 'FACET' ? [change.decision.target.resourceId] : [],
        ),
      );
      expect(faceted).toEqual(categoryIds);
    }),
  );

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
