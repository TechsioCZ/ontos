import { createHash } from 'node:crypto';

import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { AccessPersonSchema } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import type { StorefrontSearchProduct } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { judgeCapacity } from '../bench/search-foundation/acceptance.mts';
import { buildCapacitySchedule } from '../bench/search-foundation/schedule.mts';
import type { MeasuredAttempt } from '../bench/search-foundation/measure.mts';
import { buildCapacityManifest } from '../bench/search-foundation/fixture.mts';
import type { CapacitySeedFacts, SeededRecord } from '../bench/search-foundation/fixture.mts';
import {
  capacityCohorts,
  catalogEvidence,
  decodeCapacityFixtureManifest,
} from '../bench/search-foundation/manifest.mts';
import type { CapacityQuestion } from '../bench/search-foundation/manifest.mts';
import { judgeAnswer } from '../bench/search-foundation/oracles.mts';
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
const STAFF_FULL = 'staff.full';
const STOREFRONT_FULL = 'storefront.full';
const WRONG_ANSWER = 'wrong-answer';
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
    variantId: id(103),
  },
};

const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const decodedManifest = Effect.gen(function* decodedManifest() {
  const text = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* buildCapacityManifest(facts));
  return yield* decodeCapacityFixtureManifest(text);
});

const questionOf = (questions: readonly CapacityQuestion[], questionId: string) =>
  questions.find((question) => question.id === questionId);

describe('Search capacity fixture manifest', () => {
  it.effect('checks the filtered Product and exact total even when the response has ready facets', () =>
    Effect.gen(function* filteredListing() {
      const { questions } = yield* decodedManifest;
      const browse = yield* Effect.fromNullishOr(questionOf(questions, 'sf.listing.deep.root-browse'));
      const page = (productId: string, total: number) =>
        judgeAnswer(
          browse,
          JSON.stringify({
            facets: { items: [], state: 'ready' },
            items: [{ link: unavailableLink, matches: [], name: 'Test', productId }],
            sort: 'TITLE_DESC',
            state: 'results',
            total,
          }),
        ).kind;
      expect(page(facts.deep.product.productId, 1)).toBe('answered');
      expect(page(product.resourceId, 1)).toBe(WRONG_ANSWER);
      expect(page(facts.deep.product.productId, 2)).toBe(WRONG_ANSWER);
    }),
  );

  it.effect('rejects a stale projection or a serving lane for a different storefront or locale', () =>
    Effect.gen(function* projection() {
      const { questions } = yield* decodedManifest;
      const question = yield* Effect.fromNullishOr(questionOf(questions, 'operator.projection-status'));
      const slice = {
        freshness: 'READY',
        lanes: [{ laneId: id(1), profileFingerprint: 'profile', state: 'SERVING' }],
        languageTag: facts.languageTag,
        marketId: 'market',
        runs: [],
        servingLaneId: id(1),
        sliceId: id(2),
        state: 'ACTIVE',
        storefrontAppId: facts.storefrontAppId,
      };
      const check = (patch: Partial<typeof slice>) =>
        judgeAnswer(
          question,
          JSON.stringify({ groupUnits: [], reconciliationIntervalMs: 1000, slices: [{ ...slice, ...patch }] }),
        ).kind;
      expect(check({})).toBe('answered');
      for (const patch of [
        { storefrontAppId: id(10) },
        { languageTag: 'en' },
        { freshness: 'STALE' },
        { servingLaneId: id(3) },
      ]) {
        expect(check(patch)).toBe(WRONG_ANSWER);
      }
    }),
  );

  it.effect('checks the current code and exact Variant, not just the first Product identity', () =>
    Effect.gen(function* exactCode() {
      const { questions } = yield* decodedManifest;
      const { productId, variantId } = facts.worstCase;
      const exactTarget = { kind: 'variant', variantId } as const;
      for (const code of ['SKU', 'GTIN'] as const) {
        const question = yield* Effect.fromNullishOr(
          questionOf(questions, `sf.full.variants.${code.toLowerCase()}-current`),
        );
        const answer = (patch: Partial<StorefrontSearchProduct>) =>
          judgeAnswer(
            question,
            JSON.stringify({
              categories: { items: [], state: 'ready' },
              content: { items: [], state: 'ready' },
              groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
              products: {
                items: [
                  {
                    exactTarget,
                    link: unavailableLink,
                    matches: [{ code, historical: false, kind: 'code' }],
                    name: 'Test',
                    productId,
                    ...patch,
                  },
                ],
              },
              state: 'results',
            }),
          ).kind;
        expect(answer({})).toBe('answered');
        for (const patch of [
          { exactTarget: { ...exactTarget, variantId: id(105) } },
          { matches: [{ code, historical: true, kind: 'code' }] },
        ] as const) {
          expect(answer(patch)).toBe(WRONG_ANSWER);
        }
      }
    }),
  );

  it.effect('counts distinct tenant-scoped owner identities, not supplied totals or unrelated Catalog records', () =>
    Effect.gen(function* readback() {
      const fixture = yield* decodedManifest;
      const { tenantId } = facts;
      const parent = (resourceId: string, member: number) => ({
        productRef: { moduleId: CATALOG, resourceId, resourceType: 'commerce.catalog.product', tenantId },
        revision: 1,
        variants: [
          {
            revision: 1,
            variantRef: {
              moduleId: CATALOG,
              resourceId: id(member),
              resourceType: 'commerce.catalog.variant',
              tenantId,
            },
          },
        ],
      });
      const ordinary = parent(product.resourceId, 101);
      const deep = parent(facts.deep.product.productId, 102);
      const worst = parent(facts.worstCase.productId, 103);
      const products = [ordinary, deep, worst];
      const json = JSON.stringify({ products, tenantId });
      expect(yield* catalogEvidence(json, fixture)).toEqual({
        digest: createHash('sha256').update(json).digest('hex'),
        maxVariantsPerProduct: 1,
        products: 3,
        searchableCodes: 0,
        searchableVariants: 0,
        validUntilEpochMs: null,
        variants: 3,
      });
      for (const invalid of [
        { products: 100_000, tenantId, variants: 500_000 },
        { products, tenantId: id(1) },
        { products: [ordinary, deep, parent(id(99), 103)], tenantId },
        { products: [...products, ordinary], tenantId },
        { products: [ordinary, deep, { ...worst, variants: deep.variants }], tenantId },
        { products: [ordinary, deep, { ...worst, productRef: { ...worst.productRef, tenantId: id(1) } }], tenantId },
      ]) {
        expect(yield* Effect.isFailure(catalogEvidence(JSON.stringify(invalid), fixture))).toBe(true);
      }
    }),
  );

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
      expect(full?.class === STOREFRONT_FULL ? full.expect : undefined).toMatchObject({
        requiredContentIds: [content.resourceId],
        servedGroups: ['categories', 'content'],
      });
      const suggested = questionOf(questions, `sf.suggestions.ordinary.category-${String(category.ordinal)}`);
      expect(suggested?.class === 'storefront.suggestions' ? suggested.expect : undefined).toMatchObject({
        requiredCategoryIds: [category.resourceId],
      });
      const deep = questionOf(questions, 'sf.full.deep.leaf-category');
      expect(deep?.class === STOREFRONT_FULL ? deep.expect : undefined).toMatchObject({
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
    const plan = {
      attemptsPerClass: {
        operator: 300,
        'staff.full': 1000,
        'staff.suggestions': 1000,
        'storefront.full': 1000,
        'storefront.listing': 1000,
        'storefront.suggestions': 1000,
      },
      interleaveSeed: 1599,
      questions: fixture.questions,
      sustainedAttemptsPerClass: 500,
    };
    const schedule = buildCapacitySchedule(plan);
    const samplesOf = (workload: typeof schedule) =>
      workload.windows.flat().flatMap(({ attempts }) =>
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
          startOrdinal: sequence,
          startsAtFinish: sequence - (sequence % 50) + 50,
          window,
        })),
      );
    const records = samplesOf(schedule);
    const catalog = {
      digest: 'offline',
      maxVariantsPerProduct: 1000,
      products: 100_000,
      searchableCodes: 4000,
      searchableVariants: 1000,
      validUntilEpochMs: null,
      variants: 500_000,
    };
    const evidence = { catalog, endedAtEpochMs: 2000, failedSignOuts: 0, failedTokenRenewals: 0 };
    const judge = (samples: readonly MeasuredAttempt[]) => judgeCapacity(complete, schedule, samples, null, evidence);
    expect(records).toHaveLength(24_900);
    expect(judge(records).outcome).toBe('PASS');
    for (const reduction of [
      { attemptsPerClass: { ...plan.attemptsPerClass, 'staff.full': 950 } },
      { attemptsPerClass: { ...plan.attemptsPerClass, operator: 250 } },
      { sustainedAttemptsPerClass: 450 },
    ]) {
      const reduced = buildCapacitySchedule({ ...plan, ...reduction });
      const result = judgeCapacity(complete, reduced, samplesOf(reduced), null, evidence);
      expect(result.outcome).toBe('BLOCKED');
      expect(result.missing.some((reason) => reason.includes('insufficient'))).toBe(true);
    }
    const serialTail = judge(
      records.map((sample) =>
        sample.phase === 'sustained' &&
        sample.window === 1 &&
        sample.capacityClass === STAFF_FULL &&
        sample.startOrdinal >= 50
          ? { ...sample, inFlightAtStart: 1, startsAtFinish: sample.startOrdinal + 1 }
          : sample,
      ),
    );
    expect(serialTail.outcome).toBe('BLOCKED');
    expect(serialTail.windows[1]?.segments.find(({ label }) => label === STAFF_FULL)).toMatchObject({
      atFullLoad: 50,
      completed: 500,
      peakInFlight: 50,
    });
    // A worker can start later than its place in the plan. Only the actual timed intervals establish overlap.
    const rolling = records.map((sample, index) => {
      if (index >= 5300) {
        return sample;
      }
      const startOrdinal = sample.sequence < 2 ? 1 - sample.sequence : sample.sequence;
      return {
        ...sample,
        inFlightAtStart: Math.min(startOrdinal + 1, 50),
        startOrdinal,
        startsAtFinish: Math.min(startOrdinal + 50, 5300),
      };
    });
    expect(judge(rolling).outcome).toBe('PASS');
    for (const patch of [{ startOrdinal: 1 }, { startsAtFinish: 1 }, { startsAtFinish: 5301 }]) {
      expect(judge(records.map((sample, index) => (index === 0 ? { ...sample, ...patch } : sample))).outcome).toBe(
        'BLOCKED',
      );
    }
    const bounded = { ...evidence, catalog: { ...catalog, validUntilEpochMs: 2000 } };
    expect(judgeCapacity(complete, schedule, records, null, { ...bounded, endedAtEpochMs: 1999 }).outcome).toBe('PASS');
    expect(judgeCapacity(complete, schedule, records, null, bounded).outcome).toBe('BLOCKED');
    expect(judgeCapacity(complete, schedule, records, null, { ...bounded, endedAtEpochMs: 2001 }).outcome).toBe(
      'BLOCKED',
    );
    const changed = judgeCapacity(
      complete,
      schedule,
      records,
      {
        boundary: 'after',
        outcome: 'edge-unverified',
        window: 2,
      },
      evidence,
    );
    expect(changed.outcome).toBe('FAIL');
    expect(changed.windows.map(({ complete: verified }) => verified)).toEqual([true, true, false]);
    expect(changed.missing).toContain('DEV installation and storefront edge not confirmed after window 3');
    expect(judgeCapacity(complete, schedule, records, null, { ...evidence, failedSignOuts: 1 }).outcome).toBe('FAIL');
    for (const omitted of ['identity', 'total', 'both'] as const) {
      const questions = fixture.questions.map((question): CapacityQuestion => {
        if (question.class !== 'storefront.listing' || question.expect.state !== 'results') {
          return question;
        }
        const base = { facets: 'present', state: 'results' } as const;
        if (omitted === 'identity') {
          return { ...question, expect: { ...base, total: { exact: 1 } } };
        }
        if (omitted === 'total') {
          return { ...question, expect: { ...base, requiredProductIds: question.expect.requiredProductIds ?? [] } };
        }
        return { ...question, expect: base };
      });
      const unverified = buildCapacitySchedule({ ...plan, questions });
      const result = judgeCapacity({ ...complete, questions }, unverified, samplesOf(unverified), null, evidence);
      expect(result.outcome).toBe('BLOCKED');
      expect(result.missing).toContain('sustained: insufficient storefront.listing attempts in at least one window');
    }
    const unanchored = complete.questions.filter(
      (q) => q.class !== STOREFRONT_FULL || q.expect.state !== 'results' || q.expect.products.firstCode === undefined,
    );
    const withoutProbes = buildCapacitySchedule({ ...plan, questions: unanchored });
    expect(
      judgeCapacity({ ...complete, questions: unanchored }, withoutProbes, samplesOf(withoutProbes), null, evidence)
        .outcome,
    ).toBe('BLOCKED');
    for (const receipt of [
      null,
      { ...catalog, products: 99_999 },
      { ...catalog, variants: 499_999 },
      { ...catalog, searchableCodes: 3999 },
      { ...catalog, searchableVariants: 999 },
    ]) {
      expect(judgeCapacity(complete, schedule, records, null, { ...evidence, catalog: receipt }).outcome).toBe(
        'BLOCKED',
      );
    }
    expect(judgeCapacity(complete, schedule, records, null, { ...evidence, failedTokenRenewals: 1 }).outcome).toBe(
      'FAIL',
    );
    expect(judge([...records.slice(1, 2), ...records.slice(1)]).outcome).toBe('BLOCKED');
    expect(judge(records.map((sample) => ({ ...sample, inFlightAtStart: 1 }))).outcome).toBe('BLOCKED');
    for (const phase of ['mixed', 'sustained'] as const) {
      const short = judge(
        records.map((sample) =>
          sample.window === 1 && sample.phase === phase && (phase === 'mixed' || sample.capacityClass === STAFF_FULL)
            ? { ...sample, inFlightAtStart: Math.min(49, sample.inFlightAtStart) }
            : sample,
        ),
      );
      expect(short.outcome).toBe('BLOCKED');
      expect(short.windows.map(({ complete: measured }) => measured)).toEqual([true, false, true]);
      expect(
        short.windows[1]?.segments.find(({ label }) => label === (phase === 'mixed' ? 'mixed' : STAFF_FULL))
          ?.peakInFlight,
      ).toBe(49);
    }
    // Losing just one mixed attempt leaves >50 samples and the full peak, but not the agreed schedule.
    const truncated = judge(records.slice(1));
    expect(truncated.outcome).toBe('BLOCKED');
    expect(truncated.windows[0]).toMatchObject({ complete: false, omitted: 1 });
    expect(
      judgeCapacity({ ...complete, population: fixture.population }, schedule, records, null, evidence).outcome,
    ).toBe('BLOCKED');
    expect(
      judgeCapacity({ ...complete, unmeasured: fixture.unmeasured }, schedule, records, null, evidence).outcome,
    ).toBe('BLOCKED');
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
        evidence,
      ).outcome,
    ).toBe('FAIL');
  }),
);
