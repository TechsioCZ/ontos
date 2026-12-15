import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { AccessPersonSchema } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { judgeCapacity } from '../bench/search-foundation/acceptance.mts';
import { buildCapacitySchedule } from '../bench/search-foundation/schedule.mts';
import type { MeasuredAttempt } from '../bench/search-foundation/measure.mts';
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
const CATALOG = 'commerce.catalog';
const CATEGORY_TYPE = 'commerce.catalog.product-category';
const product = record('product', CATALOG, 'commerce.catalog.product', 2);
const leaf = record('category', CATALOG, CATEGORY_TYPE, 3);
const category = record('category', CATALOG, CATEGORY_TYPE, 4);
const content = record('content', 'commerce.content', 'commerce.content.content', 5);

const facts: CapacitySeedFacts = {
  deep: {
    categoryIds: [id(10), id(11), leaf.resourceId],
    leaf,
    product: { marker: 'alfazkabczz', productId: id(20), title: 'Hluboko' },
  },
  languageTag: 'cs-CZ',
  legalEntityId: id(30),
  ownerEmail: 'owner@example.test',
  records: [party, project, product, category, content],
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

  it.effect('names only the 4,000 codes as an unmeasured gate', () =>
    Effect.gen(function* unmeasured() {
      const manifest = yield* decodedManifest;
      expect(manifest.unmeasured.map(({ gate }) => gate)).toEqual(['4000 searchable codes on one Product']);
      expect(manifest.population.maxCodesPerProduct).toBe(3);
    }),
  );

  it.effect('asks every seeded Category and Content unit in its own served group of Full Search and suggestions', () =>
    Effect.gen(function* groups() {
      const { questions } = yield* decodedManifest;
      const full = questionOf(questions, `sf.full.ordinary.content-${String(content.ordinal)}`);
      expect(full?.class === 'storefront.full' ? full.expect : undefined).toMatchObject({
        requiredContentIds: [content.resourceId],
        servedGroups: ['categories', 'content'],
      });
      const suggested = questionOf(questions, `sf.suggestions.ordinary.category-${String(category.ordinal)}`);
      expect(suggested?.class === 'storefront.suggestions' ? suggested.expect : undefined).toMatchObject({
        requiredCategoryIds: [category.resourceId],
      });
      const deep = questionOf(questions, 'sf.full.deep.leaf-category');
      expect(deep?.class === 'storefront.full' ? deep.expect : undefined).toMatchObject({
        requiredCategoryIds: [leaf.resourceId],
      });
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

it.effect('requires a complete population, measured opens and sustained windows before reporting capacity', () =>
  Effect.gen(function* coverage() {
    const fixture = yield* decodedManifest;
    const complete = {
      ...fixture,
      population: { ...fixture.population, maxCodesPerProduct: 4000, products: 100_000, variants: 500_000 },
      unmeasured: [],
    };
    const schedule = buildCapacitySchedule({
      attemptsPerClass: {
        operator: 50,
        'staff.full': 50,
        'staff.suggestions': 50,
        'storefront.full': 50,
        'storefront.listing': 50,
        'storefront.suggestions': 50,
      },
      interleaveSeed: 1599,
      questions: fixture.questions,
      sustainedAttemptsPerClass: 50,
    });
    const records = schedule.windows.flat().flatMap(({ attempts }) =>
      attempts.map(({ cohort, phase, question, sequence, window }): MeasuredAttempt => ({
        capacityClass: question.class,
        cohort,
        elapsedMs: 20,
        inFlightAtStart: (sequence % 50) + 1,
        outcome: { kind: 'answered' },
        phase,
        questionId: question.id,
        route: question.class,
        sequence,
        window,
      })),
    );
    const judge = (samples: readonly MeasuredAttempt[]) => judgeCapacity(complete, schedule, samples, null);
    expect(judge(records).outcome).toBe('PASS');
    expect(judge(records.map((sample) => ({ ...sample, inFlightAtStart: 1 }))).outcome).toBe('BLOCKED');
    for (const phase of ['mixed', 'sustained'] as const) {
      const short = judge(
        records.map((sample) =>
          sample.window === 1 && sample.phase === phase && (phase === 'mixed' || sample.capacityClass === 'staff.full')
            ? { ...sample, inFlightAtStart: Math.min(49, sample.inFlightAtStart) }
            : sample,
        ),
      );
      expect(short.outcome).toBe('BLOCKED');
      expect(short.windows.map(({ complete: measured }) => measured)).toEqual([true, false, true]);
      expect(
        short.windows[1]?.segments.find(({ label }) => label === (phase === 'mixed' ? 'mixed' : 'staff.full'))
          ?.peakInFlight,
      ).toBe(49);
    }
    // Losing just one mixed attempt leaves >50 samples and the full peak, but not the agreed schedule.
    const truncated = judge(records.slice(1));
    expect(truncated.outcome).toBe('BLOCKED');
    expect(truncated.windows[0]).toMatchObject({ complete: false, omitted: 1 });
    expect(judgeCapacity({ ...complete, population: fixture.population }, schedule, records, null).outcome).toBe(
      'BLOCKED',
    );
    expect(judgeCapacity({ ...complete, unmeasured: fixture.unmeasured }, schedule, records, null).outcome).toBe(
      'BLOCKED',
    );
    const noOpens = records.map((attempt) =>
      attempt.questionId.startsWith('operator.open-hit.')
        ? { ...attempt, questionId: 'operator.projection-status' }
        : attempt,
    );
    expect(judge(noOpens).outcome).toBe('BLOCKED');
    expect(judge(records.filter(({ phase }) => phase === 'mixed')).outcome).toBe('BLOCKED');
    expect(
      judgeCapacity(
        fixture,
        schedule,
        records.map((attempt) => ({ ...attempt, elapsedMs: 2000 })),
        null,
      ).outcome,
    ).toBe('FAIL');
  }),
);
