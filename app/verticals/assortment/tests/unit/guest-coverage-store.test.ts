import type { GuestCoveragePageIntervalSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  GuestCoverageBuildRequestSchema,
  GuestCoverageProductRefSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  CatalogSearchCursorSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  GuestCoverageApplicabilitySchema,
  GuestCoverageBuildIdSchema,
  GuestCoverageMemberSchema,
  guestCoverageProofId,
} from '../../shared/domain/guest-coverage-set.ts';
import {
  GuestCoverageRepository,
  guestCoveragePageMemberPredicate,
  guestCoverageSealJoin,
  readGuestCoverageSeal,
} from '../../src/services/guest-coverage-set.repository.ts';
import type {
  CoverageBuildRow,
  CoverageMemberRow,
  CoveragePageRow,
  CoverageSealRow,
} from '../../src/services/guest-coverage-set.repository.ts';
import {
  beginGuestCoverage,
  patchGuestCoverage,
  sealGuestCoverage,
  stageGuestCoveragePage,
} from '../../src/services/guest-coverage-stage.ts';
import type { GuestCoverageBuildBasis } from '../../src/services/guest-coverage-basis.ts';

const scope = {
  legalEntityId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a12',
  tenantId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a11',
};
const id = Schema.decodeUnknownSync(GuestCoverageBuildIdSchema)('018f8b4e-35a2-7b51-8d56-91a4f37d6b02');
const patchId = Schema.decodeUnknownSync(GuestCoverageBuildIdSchema)('018f8b4e-35a2-7b51-8d56-91a4f37d6b03');
const a = '018f8b4e-35a2-7b51-8d56-91a4f37d6c01';
const b = '018f8b4e-35a2-7b51-8d56-91a4f37d6c02';
const c = '018f8b4e-35a2-7b51-8d56-91a4f37d6c03';
const market = 'market-cz';
const storefront = 'storefront-1';
const storefrontApplicationId = '60000000-0000-4000-8000-000000000001';
const substitutedApplicationId = '60000000-0000-4000-8000-000000000002';
const locale = 'cs-CZ';
const catalogStart = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: id,
  inventoryEpoch: '1',
  locale,
  schemaVersion: '1',
  sourceEpoch: '7',
  tenantId: scope.tenantId,
});
const catalogNext = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  ...catalogStart,
  nextBoundary: '2026-09-22T12:00:00.000000Z',
  sourceEpoch: '8',
});
const initialBasis = catalogSearchBasisStamp(catalogStart);
const nextBasis = catalogSearchBasisStamp(catalogNext);
const sliceKey = 'slice-basis-1';
const material = { basisKey: sliceKey, storefrontApplicationId };
const validFrom = '2026-09-22T10:00:00.000Z';
const validUntil = '2026-09-22T11:00:00.000Z';
const recordedAt = DateTime.toDateUtc(DateTime.makeUnsafe(validFrom));
const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: scope.tenantId,
});
const product = (resourceId: string) =>
  Schema.decodeUnknownSync(GuestCoverageProductRefSchema)(
    ref('commerce.catalog', 'commerce.catalog.product', resourceId),
  );
const slice = { channel: 'B2C', languageTag: locale, marketId: market, storefrontAppId: storefront };
const applicability = Schema.decodeUnknownSync(GuestCoverageApplicabilitySchema)({
  channelRef: ref('commerce.channel', 'commerce.channel.channel', slice.channel),
  commerceMarketRef: ref('commerce.market-catalog', 'commerce.market-catalog.market', market),
  decisionPurpose: 'VISIBILITY',
  sellingLegalEntityRef: ref('core.identity', 'core.identity.legal-entity', scope.legalEntityId),
  storefrontRef: ref(
    'commerce.storefront-registry',
    'commerce.storefront-registry.storefront-application',
    storefrontApplicationId,
  ),
  subjectClass: 'GUEST',
  tenantId: scope.tenantId,
});
const positive = Schema.decodeUnknownSync(GuestCoverageMemberSchema)({
  buildId: id,
  classificationBasis: 'classification-1',
  coverageRef: ref('commerce.assortment', 'commerce.assortment.guest-coverage-proof', guestCoverageProofId(id, a)),
  pageOrdinal: 0,
  policyEpoch: 'policy-1',
  productRef: product(a),
  sliceBasisKey: sliceKey,
  validFrom,
  validUntil,
});
const basis: GuestCoverageBuildBasis = {
  applicability,
  buildId: id,
  catalogBasis: initialBasis,
  classificationBasis: positive.classificationBasis,
  policyEpoch: positive.policyEpoch,
  sliceBasisKey: positive.sliceBasisKey,
  validFrom: positive.validFrom,
  validUntil: positive.validUntil,
};
const begin = Schema.decodeUnknownSync(GuestCoverageBuildRequestSchema.members[0])({
  buildId: id,
  buildVersion: 1,
  catalogBasis: initialBasis,
  slice,
  step: 'BEGIN',
});
const page = (
  pageOrdinal: number,
  interval: typeof GuestCoveragePageIntervalSchema.Encoded,
  productRefs: readonly ReturnType<typeof product>[],
) =>
  Schema.decodeUnknownSync(GuestCoverageBuildRequestSchema.members[1])({
    buildId: id,
    catalogBasis: initialBasis,
    interval,
    pageOrdinal,
    productRefs,
    step: 'PAGE',
  });
const seal = (throughProductId: string, pageCount = 2) =>
  Schema.decodeUnknownSync(GuestCoverageBuildRequestSchema.members[3])({
    buildId: id,
    catalogBasis: initialBasis,
    pageCount,
    step: 'SEAL',
    throughProductId,
  });
const firstPage = page(0, { kind: 'root', terminal: false, throughProductId: a }, [product(a)]);
const secondPage = page(1, { afterProductId: a, kind: 'after', terminal: true, throughProductId: b }, [product(b)]);
const cursor = Schema.decodeUnknownSync(CatalogSearchCursorSchema)({
  afterProductId: a,
  basis: catalogStart,
});
const root = {
  catalogBasis: initialBasis,
  interval: { _tag: 'ROOT', throughProductId: cursor.afterProductId },
  position: { _tag: 'MORE', cursor },
  productRefs: firstPage.productRefs,
} as const;
const suffix = {
  catalogBasis: initialBasis,
  interval: {
    _tag: 'AFTER',
    afterProductId: cursor.afterProductId,
    throughProductId: Schema.decodeUnknownSync(CatalogSearchCursorSchema.fields.afterProductId)(b),
  },
  position: { _tag: 'SUFFIX_EXHAUSTED' },
  productRefs: secondPage.productRefs,
} as const;

/** Transaction-local rows for the pure staging tests. The SQL predicates are rendered separately. */
const fixture = () => {
  const builds = new Map<string, CoverageBuildRow>();
  const pages: CoveragePageRow[] = [];
  const members: CoverageMemberRow[] = [];
  const seals = new Map<string, CoverageSealRow>();
  const buildPages = (buildId: string) => pages.filter((row) => row.buildId === buildId);
  const pageReads: { buildId: string; ordinal: number; productIds: readonly string[] }[] = [];
  const conflicts = { missingSeal: false, page: false, pageInserts: 0, reread: false, seal: false, sealInserts: 0 };
  const repo = GuestCoverageRepository.of({
    build: (buildId) => Effect.sync(() => builds.get(buildId)),
    insertBuild: (value) =>
      Effect.sync((): CoverageBuildRow | undefined => {
        let row: CoverageBuildRow | undefined;
        if (!builds.has(value.buildId)) {
          row = {
            ...value,
            ...scope,
            counterpartyId: value.counterpartyId ?? null,
            previousDigest: value.previousDigest ?? null,
            previousSetId: value.previousSetId ?? null,
            recordedAt,
          };
          builds.set(value.buildId, row);
        }
        return row;
      }),
    insertMembers: (values) =>
      Effect.sync(() => {
        members.push(...values.map((value) => ({ ...value, ...scope, recordedAt })));
      }),
    insertPage: (value) =>
      Effect.sync((): CoveragePageRow | undefined => {
        conflicts.pageInserts += 1;
        conflicts.page = false;
        let row: CoveragePageRow | undefined;
        if (!buildPages(value.buildId).some(({ pageOrdinal }) => pageOrdinal === value.pageOrdinal)) {
          row = {
            ...value,
            ...scope,
            afterProductId: value.afterProductId ?? null,
            changedProductIds: value.changedProductIds ?? null,
            recordedAt,
            throughProductId: value.throughProductId ?? null,
          };
          pages.push(row);
        }
        return row;
      }),
    insertSeal: (value) =>
      Effect.sync((): CoverageSealRow | undefined => {
        conflicts.sealInserts += 1;
        conflicts.seal = false;
        let row: CoverageSealRow | undefined;
        if (!conflicts.missingSeal && !seals.has(value.buildId)) {
          row = { ...value, ...scope, sealedAt: recordedAt };
          seals.set(value.buildId, row);
        }
        return row;
      }),
    latestPage: (buildId) => Effect.sync(() => (conflicts.page ? undefined : buildPages(buildId).at(-1))),
    members: (buildId) => Effect.sync(() => members.filter((row) => row.buildId === buildId)),
    page: (buildId, ordinal) =>
      Effect.sync(() => {
        const hidden = conflicts.page || conflicts.reread;
        conflicts.reread = false;
        return hidden ? undefined : buildPages(buildId).find(({ pageOrdinal }) => pageOrdinal === ordinal);
      }),
    pageMembers: (buildId, ordinal, productIds) =>
      Effect.sync(() => {
        pageReads.push({ buildId, ordinal, productIds });
        return members.filter(
          (row) => row.buildId === buildId && row.pageOrdinal === ordinal && productIds.includes(row.productRef),
        );
      }),
    pages: (buildId) => Effect.sync(() => buildPages(buildId)),
    read: (identity, ids) =>
      Effect.sync(() => {
        const found = [...seals.values()].find((row) => row.setId === identity.setId && row.digest === identity.digest);
        const build = found === undefined ? undefined : builds.get(found.buildId);
        if (found === undefined || build === undefined) {
          return [];
        }
        const requested = new Set(ids);
        const included = members.filter((row) => row.buildId === found.buildId && requested.has(row.productRef));
        if (included.length === 0) {
          return [{ build, member: null, seal: found }];
        }
        return included.map((member) => ({ build, member, seal: found }));
      }),
    scope,
    seal: (buildId) => Effect.sync(() => (conflicts.seal ? undefined : seals.get(buildId))),
  });
  return { builds, conflicts, members, pageReads, pages, repo, seals };
};

const first = stageGuestCoveragePage(firstPage, { basis, positives: [positive] }, root);
const second = stageGuestCoveragePage(secondPage, { basis, positives: [] }, suffix);

it.effect('records an empty-positive interval, rejects holes and forged ends, and replays without writes', () => {
  const { members, pages, repo } = fixture();
  return Effect.gen(function* scenario() {
    const started = yield* beginGuestCoverage(begin, material);
    expect(yield* beginGuestCoverage(begin, material)).toEqual(started);
    expect(yield* Effect.flip(second)).toMatchObject({ reason: 'PAGE_OUT_OF_ORDER' });
    const inserted = yield* first;
    expect(yield* first).toEqual(inserted);
    expect(members).toHaveLength(1);
    expect(yield* second).toEqual([]);
    expect(pages).toHaveLength(2);
    expect(pages[1]).toMatchObject({ afterProductId: a, terminal: true, throughProductId: b });
    expect(yield* Effect.flip(sealGuestCoverage(seal(a), basis))).toMatchObject({ reason: 'COVER_INCOMPLETE' });
    expect(yield* Effect.flip(sealGuestCoverage(seal(b), { ...basis, policyEpoch: 'policy-2' }))).toMatchObject({
      reason: 'BASIS_CHANGED',
    });
    const sealed = yield* sealGuestCoverage(seal(b), basis);
    expect(yield* sealGuestCoverage(seal(b), basis)).toEqual(sealed);
    expect(yield* first).toEqual(inserted);
    expect(
      yield* Effect.flip(
        stageGuestCoveragePage(
          page(2, { afterProductId: b, kind: 'after', terminal: true }, []),
          { basis, positives: [] },
          {
            catalogBasis: initialBasis,
            interval: { _tag: 'AFTER', afterProductId: suffix.interval.throughProductId },
            position: suffix.position,
            productRefs: [],
          },
        ),
      ),
    ).toMatchObject({ reason: 'PAGE_OUT_OF_ORDER' });
    expect(pages).toHaveLength(2);
    expect(yield* readGuestCoverageSeal(sealed, [])).toMatchObject({ members: [], seal: sealed });
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

const moved = { ...basis, policyEpoch: 'policy-2' };
const later = DateTime.makeUnsafe('2026-09-22T10:30:00.000Z');
const decodeApplicability = Schema.decodeUnknownSync(GuestCoverageApplicabilitySchema);
const decodeOwnerRef = Schema.decodeUnknownSync(GuestCoverageApplicabilitySchema.fields.channelRef);
const withApplication = (resourceId: string) =>
  decodeApplicability({ ...applicability, storefrontRef: { ...applicability.storefrontRef, resourceId } });
const substituted = withApplication(substitutedApplicationId);
const invalidApplicabilities = [
  withApplication('storefront-2'),
  withApplication(storefront),
  substituted,
  decodeApplicability({ ...applicability, channelRef: { ...applicability.channelRef, resourceId: 'other-channel' } }),
  decodeApplicability({
    ...applicability,
    storefrontRef: { ...applicability.storefrontRef, moduleId: 'commerce.catalog' },
  }),
  decodeApplicability({
    ...applicability,
    sellingLegalEntityRef: { ...applicability.sellingLegalEntityRef, resourceType: 'other-type' },
  }),
  { ...applicability, channelRef: decodeOwnerRef({ ...applicability.channelRef, tenantId: scope.legalEntityId }) },
];
const stageFirst = (fresh: GuestCoverageBuildBasis, positives: readonly (typeof positive)[]) =>
  stageGuestCoveragePage(firstPage, { basis: fresh, positives }, root);
const wrongPage = (wrong: typeof applicability) => stageFirst({ ...basis, applicability: wrong }, [positive]);
const refs = (rows: readonly CoverageMemberRow[] | undefined) =>
  rows?.map(({ coverageRef, productRef }) => [productRef, coverageRef]).toSorted();
const each = Effect.forEach;

it.effect('rejects a wrong applicability for new pages, replays, and a COVER seal', () => {
  const { members, pages, repo, seals } = fixture();
  return Effect.gen(function* scenario() {
    yield* beginGuestCoverage(begin, material);
    yield* each(invalidApplicabilities, (wrong) =>
      Effect.flip(wrongPage(wrong)).pipe(
        Effect.tap((error) => Effect.sync(() => expect(error).toMatchObject({ reason: 'BASIS_CHANGED' }))),
      ),
    );
    expect(pages).toHaveLength(0);
    expect(members).toHaveLength(0);
    yield* first;
    yield* second;
    yield* each(invalidApplicabilities, (wrong) =>
      Effect.gen(function* rejectWrong() {
        expect(yield* Effect.flip(wrongPage(wrong))).toMatchObject({ reason: 'BASIS_CHANGED' });
        expect(yield* Effect.flip(sealGuestCoverage(seal(b), { ...basis, applicability: wrong }))).toMatchObject({
          reason: 'BASIS_CHANGED',
        });
      }),
    );
    expect(pages).toHaveLength(2);
    expect(members).toHaveLength(1);
    expect(seals.size).toBe(0);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it.effect('validates replay stamps, exact positives, and half-open evidence, including insert conflicts', () => {
  const { conflicts, members, pages, repo } = fixture();
  return Effect.gen(function* scenario() {
    yield* beginGuestCoverage(begin, material);
    const original = yield* first;
    const touching = { validFrom: basis.validUntil, validUntil: DateTime.add(basis.validUntil, { hours: 1 }) };
    yield* each(['direct', 'reread', 'insert'], (race) =>
      Effect.gen(function* replayCases() {
        conflicts.page = race === 'insert';
        conflicts.reread = race === 'reread';
        expect(yield* Effect.flip(stageFirst(moved, []))).toMatchObject({ reason: 'BASIS_CHANGED' });
        conflicts.page = race === 'insert';
        conflicts.reread = race === 'reread';
        expect(yield* Effect.flip(stageFirst(basis, []))).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
        conflicts.page = race === 'insert';
        conflicts.reread = race === 'reread';
        expect(yield* Effect.flip(stageFirst({ ...basis, ...touching }, [{ ...positive, ...touching }]))).toMatchObject(
          {
            reason: 'NO_COMMON_INTERVAL',
          },
        );
        conflicts.page = race === 'insert';
        conflicts.reread = race === 'reread';
        expect(yield* stageFirst({ ...basis, validFrom: later }, [{ ...positive, validFrom: later }])).toEqual(
          original,
        );
      }),
    );
    expect(conflicts.pageInserts).toBe(5);
    expect(pages).toHaveLength(1);
    expect(members).toEqual(original);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it.effect('rejects a real gap, forged terminal and Product claims, and a moved page basis', () => {
  const { members, pages, repo, seals } = fixture();
  return Effect.gen(function* scenario() {
    yield* beginGuestCoverage(begin, material);
    const afterB = {
      ...suffix,
      interval: { _tag: suffix.interval._tag, afterProductId: suffix.interval.throughProductId },
      productRefs: [],
    };
    const gap = page(1, { afterProductId: b, kind: 'after', terminal: true }, []);
    expect(
      yield* Effect.flip(
        stageGuestCoveragePage(
          page(0, { ...firstPage.interval, terminal: true }, firstPage.productRefs),
          { basis, positives: [] },
          root,
        ),
      ),
    ).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
    expect(
      yield* Effect.flip(stageGuestCoveragePage(page(0, firstPage.interval, []), { basis, positives: [] }, root)),
    ).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
    expect(pages).toHaveLength(0);
    yield* first;
    expect(yield* Effect.flip(stageGuestCoveragePage(gap, { basis, positives: [] }, afterB))).toMatchObject({
      reason: 'PAGE_OUT_OF_ORDER',
    });
    expect(
      yield* Effect.flip(stageGuestCoveragePage(secondPage, { basis: moved, positives: [] }, suffix)),
    ).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(pages).toHaveLength(1);
    expect(members).toHaveLength(1);
    expect(seals.size).toBe(0);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it.effect(
  'returns the concurrent seal winner with its original interval and rejects missing or conflicting winners',
  () => {
    const { conflicts, repo, seals } = fixture();
    return Effect.gen(function* scenario() {
      yield* beginGuestCoverage(begin, material);
      yield* first;
      yield* second;
      conflicts.missingSeal = true;
      expect(yield* Effect.flip(sealGuestCoverage(seal(b), basis))).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
      expect(seals.size).toBe(0);
      conflicts.missingSeal = false;
      const winner = yield* sealGuestCoverage(seal(b), { ...basis, validFrom: later });
      const retry = sealGuestCoverage(seal(b), basis);
      conflicts.seal = true;
      expect(yield* retry).toEqual(winner);
      expect(winner.validFrom).toEqual(DateTime.toDateUtc(later));
      expect(seals.size).toBe(1);
      yield* each([{ memberCount: 2 }, { classificationBasis: 'classification-conflict' }], (change) =>
        Effect.gen(function* incompatible() {
          seals.set(id, { ...winner, ...change });
          conflicts.seal = true;
          expect(yield* Effect.flip(retry)).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
        }),
      );
      expect(conflicts.sealInserts).toBe(5);
    }).pipe(Effect.provideService(GuestCoverageRepository, repo));
  },
);

const makePositive = (buildId: typeof id, pageOrdinal: number, productId: string) =>
  Schema.decodeUnknownSync(GuestCoverageMemberSchema)({
    ...positive,
    buildId,
    coverageRef: { ...positive.coverageRef, resourceId: guestCoverageProofId(buildId, productId) },
    pageOrdinal,
    productRef: product(productId),
    validFrom,
    validUntil,
  });
const preparePatch = Effect.fn('GuestCoverageStoreTest.preparePatch')(function* preparePatch() {
  yield* beginGuestCoverage(begin, material);
  yield* first;
  const last = page(1, { afterProductId: a, kind: 'after', terminal: true, throughProductId: c }, [
    product(b),
    product(c),
  ]);
  yield* stageGuestCoveragePage(
    last,
    { basis, positives: [makePositive(id, 1, c)] },
    {
      ...suffix,
      interval: {
        ...suffix.interval,
        throughProductId: yield* Schema.decodeUnknownEffect(CatalogSearchCursorSchema.fields.afterProductId)(c),
      },
      productRefs: last.productRefs,
    },
  );
  const previous = yield* sealGuestCoverage(seal(c), basis);
  const updated = { ...basis, buildId: patchId, catalogBasis: nextBasis };
  const cover = { catalogBasis: nextBasis, previousCatalogBasis: initialBasis, productRefs: [product(a), product(b)] };
  const part = (partOrdinal: number, terminal: boolean, productRefs: typeof cover.productRefs) =>
    Schema.decodeUnknownSync(GuestCoverageBuildRequestSchema.members[2])({
      buildVersion: 2,
      catalogBasis: nextBasis,
      partOrdinal,
      patchId,
      previous: { digest: previous.digest, setId: previous.setId },
      productRefs,
      slice,
      step: 'PATCH',
      terminal,
    });
  return { cover, part, previous, updated };
});

it.effect('removes A, adds B, and carries C under the new seal; terminal replay only reads B', () => {
  const { conflicts, members, pageReads, pages, repo, seals } = fixture();
  return Effect.gen(function* scenario() {
    const { cover, part, previous, updated } = yield* preparePatch();
    const firstPart = part(0, false, [product(a)]);
    const lastPart = part(1, true, [product(b)]);
    const add = { basis: updated, positives: [makePositive(patchId, 1, b)] };
    const wrong = (app: typeof applicability) =>
      patchGuestCoverage(firstPart, { basis: { ...updated, applicability: app }, positives: [] }, cover, updated);
    yield* each(invalidApplicabilities, (app) =>
      Effect.gen(function* wrongScope() {
        expect(yield* Effect.flip(wrong(app))).toMatchObject({ reason: 'BASIS_CHANGED' });
      }),
    );
    expect(pages).toHaveLength(2);
    expect(members).toHaveLength(2);
    const stale = { ...updated, classificationBasis: 'classification-2' };
    expect(
      yield* Effect.flip(patchGuestCoverage(firstPart, { basis: stale, positives: [] }, cover, stale)),
    ).toMatchObject({ reason: 'BASIS_CHANGED' });
    const remove = patchGuestCoverage(firstPart, { basis: updated, positives: [] }, cover, updated);
    expect(yield* remove).toEqual({ included: [], seal: null });
    expect(seals.size).toBe(1);
    expect(
      yield* Effect.flip(patchGuestCoverage(lastPart, add, { ...cover, productRefs: [product(a)] }, updated)),
    ).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
    const apply = patchGuestCoverage(lastPart, add, cover, updated);
    const result = yield* apply;
    expect(result.seal).toMatchObject({ buildId: patchId, memberCount: 2 });
    if (result.seal === null) {
      yield* Effect.die('Expected a sealed PATCH');
      return;
    }
    expect(result.seal.setId).not.toBe(previous.setId);
    yield* each(invalidApplicabilities, (app) =>
      Effect.gen(function* wrongScope() {
        expect(yield* Effect.flip(wrong(app))).toMatchObject({ reason: 'BASIS_CHANGED' });
        expect(
          yield* Effect.flip(
            patchGuestCoverage(lastPart, { ...add, basis: { ...updated, applicability: app } }, cover, updated),
          ),
        ).toMatchObject({ reason: 'BASIS_CHANGED' });
      }),
    );
    const writes = conflicts.pageInserts;
    expect(yield* remove).toEqual({ included: [], seal: null });
    expect(yield* apply).toEqual(result);
    expect(conflicts.pageInserts).toBe(writes);
    expect(pageReads.at(-1)).toEqual({ buildId: patchId, ordinal: 1, productIds: [b] });
    expect(result.included.map(({ productRef }) => productRef)).toEqual([b]);
    expect(pages).toHaveLength(4);
    expect(members).toHaveLength(4);
    expect(refs((yield* readGuestCoverageSeal(previous, [a, b, c]))?.members)).toEqual([
      [a, guestCoverageProofId(id, a)],
      [c, guestCoverageProofId(id, c)],
    ]);
    expect(refs((yield* readGuestCoverageSeal(result.seal, [a, b, c]))?.members)).toEqual([
      [b, guestCoverageProofId(patchId, b)],
      [c, guestCoverageProofId(patchId, c)],
    ]);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it.effect('rejects repeated changes and malformed receipts; missing changes alone are incomplete', () => {
  const { conflicts, members, pages, repo, seals } = fixture();
  return Effect.gen(function* scenario() {
    const { cover, part, updated } = yield* preparePatch();
    const firstPart = part(0, false, [product(a)]);
    const keep = patchGuestCoverage(
      firstPart,
      { basis: updated, positives: [makePositive(patchId, 0, a)] },
      cover,
      updated,
    );
    expect(yield* keep).toEqual(yield* keep);
    yield* each([[], [makePositive(patchId, 1, a)]], (positives) =>
      Effect.gen(function* duplicate() {
        const attempt = patchGuestCoverage(part(1, true, [product(a)]), { basis: updated, positives }, cover, updated);
        expect(yield* Effect.flip(attempt)).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
      }),
    );
    expect(conflicts.pageInserts).toBe(3);
    expect(members).toHaveLength(3);
    const prior = pages.at(2);
    const missing = patchGuestCoverage(part(1, true, []), { basis: updated, positives: [] }, cover, updated);
    if (prior === undefined) {
      yield* Effect.die('Expected the staged part');
      return;
    }
    yield* each(
      [{ changedProductIds: null }, { terminal: true }, { changedProductIds: [c] }, { pageOrdinal: 3 }],
      (change) =>
        Effect.gen(function* malformed() {
          pages[2] = { ...prior, ...change };
          expect(yield* Effect.flip(missing)).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
          expect(pages).toHaveLength(3);
        }),
    );
    pages[2] = prior;
    expect(yield* Effect.flip(missing)).toMatchObject({ reason: 'COVER_INCOMPLETE' });
    expect(seals.size).toBe(1);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it.effect('rejects a nonterminal PATCH replay when the cover omits an earlier staged Product', () => {
  const { conflicts, members, pageReads, repo, seals } = fixture();
  return Effect.gen(function* scenario() {
    const { cover, part, updated } = yield* preparePatch();
    const complete = { ...cover, productRefs: [...cover.productRefs, product(c)] };
    yield* patchGuestCoverage(part(0, false, [product(a)]), { basis: updated, positives: [] }, complete, updated);
    const secondPart = part(1, false, [product(b)]);
    const evaluation = { basis: updated, positives: [makePositive(patchId, 1, b)] };
    const stage = patchGuestCoverage(secondPart, evaluation, complete, updated);
    const original = yield* stage;
    expect(original.included.map(({ productRef }) => productRef)).toEqual([b]);
    expect(yield* stage).toEqual(original);
    const reads = pageReads.length;
    const writes = conflicts.pageInserts;
    const narrowed = { ...complete, productRefs: [product(b), product(c)] };
    expect(yield* Effect.flip(patchGuestCoverage(secondPart, evaluation, narrowed, updated))).toMatchObject({
      reason: 'BUILD_INCONSISTENT',
    });
    expect(pageReads).toHaveLength(reads);
    expect(conflicts.pageInserts).toBe(writes);
    expect(members).toHaveLength(3);
    expect(seals.size).toBe(1);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it.effect('validates later PATCH receipts before releasing an early replay', () => {
  const { conflicts, members, pageReads, pages, repo, seals } = fixture();
  return Effect.gen(function* scenario() {
    const { cover, part, updated } = yield* preparePatch();
    const early = part(0, false, [product(a)]);
    const evaluation = { basis: updated, positives: [makePositive(patchId, 0, a)] };
    const apply = patchGuestCoverage(early, evaluation, cover, updated);
    const original = yield* apply;
    yield* patchGuestCoverage(part(1, false, [product(b)]), { basis: updated, positives: [] }, cover, updated);
    expect(yield* apply).toEqual(original);
    expect(pageReads.at(-1)).toEqual({ buildId: patchId, ordinal: 0, productIds: [a] });
    const reads = pageReads.length;
    const writes = { ...conflicts };
    const narrowed = { ...cover, productRefs: [product(a)] };
    expect(yield* Effect.flip(patchGuestCoverage(early, evaluation, narrowed, updated))).toMatchObject({
      reason: 'BUILD_INCONSISTENT',
    });
    expect(pageReads).toHaveLength(reads);
    expect(conflicts).toEqual(writes);

    conflicts.page = true;
    expect(yield* Effect.flip(patchGuestCoverage(early, evaluation, narrowed, updated))).toMatchObject({
      reason: 'BUILD_INCONSISTENT',
    });
    expect(conflicts).toEqual({ ...writes, pageInserts: writes.pageInserts + 1 });
    expect(pageReads).toHaveLength(reads);
    expect(pages).toHaveLength(4);
    expect(members).toHaveLength(3);
    expect(seals.size).toBe(1);

    const terminal = yield* patchGuestCoverage(part(2, true, []), { basis: updated, positives: [] }, cover, updated);
    expect(terminal.seal).toMatchObject({ buildId: patchId });
    expect(yield* apply).toEqual(original);
    const sealedReads = pageReads.length;
    const sealedWrites = { ...conflicts };
    const expanded = { ...cover, productRefs: [...cover.productRefs, product(c)] };
    expect(yield* Effect.flip(patchGuestCoverage(early, evaluation, expanded, updated))).toMatchObject({
      reason: 'COVER_INCOMPLETE',
    });
    expect(pageReads).toHaveLength(sealedReads);
    expect(conflicts).toEqual(sealedWrites);
    expect(pages).toHaveLength(5);
    expect(members).toHaveLength(4);
    expect(seals.size).toBe(2);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it.effect('does not query page members for an empty request, including replay', () => {
  const { pageReads, pages, repo } = fixture();
  return Effect.gen(function* scenario() {
    yield* beginGuestCoverage(begin, material);
    const empty = stageGuestCoveragePage(
      page(0, { kind: 'root', terminal: true }, []),
      { basis, positives: [] },
      {
        ...root,
        interval: { _tag: 'ROOT' },
        position: suffix.position,
        productRefs: [],
      },
    );
    expect(yield* empty).toEqual([]);
    expect(yield* empty).toEqual([]);
    expect(pageReads).toEqual([]);
    expect(pages).toHaveLength(1);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

const storeCounts = (store: ReturnType<typeof fixture>) => ({
  builds: store.builds.size,
  members: store.members.length,
  pages: store.pages.length,
  seals: store.seals.size,
});

it.effect('replays identical BEGIN and PATCH; a substituted application UUID cannot replay or continue', () => {
  const store = fixture();
  const { builds, repo } = store;
  return Effect.gen(function* scenario() {
    const { cover, part, updated } = yield* preparePatch();
    const started = builds.get(id);
    expect(started).toMatchObject({ storefrontAppId: storefront, storefrontApplicationId });
    expect(yield* beginGuestCoverage(begin, material)).toEqual(started);
    const sealedCover = storeCounts(store);
    expect(
      yield* Effect.flip(beginGuestCoverage(begin, { ...material, storefrontApplicationId: substitutedApplicationId })),
    ).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
    expect(builds.get(id)).toEqual(started);
    const forged = { ...updated, applicability: substituted };
    const firstPart = part(0, false, [product(a)]);
    const forge = (request: typeof firstPart) =>
      patchGuestCoverage(request, { basis: forged, positives: [] }, cover, forged);
    expect(yield* Effect.flip(forge(firstPart))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(storeCounts(store)).toEqual(sealedCover);
    const keep = patchGuestCoverage(firstPart, { basis: updated, positives: [] }, cover, updated);
    const kept = yield* keep;
    expect(yield* keep).toEqual(kept);
    const patched = builds.get(patchId);
    expect(patched).toMatchObject({ storefrontAppId: storefront, storefrontApplicationId });
    const staged = storeCounts(store);
    expect(yield* Effect.flip(forge(firstPart))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(yield* Effect.flip(forge(part(1, true, [product(b)])))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(storeCounts(store)).toEqual(staged);
    if (patched === undefined) {
      yield* Effect.die('Expected the staged PATCH build');
      return;
    }
    builds.set(patchId, { ...patched, storefrontApplicationId: substitutedApplicationId });
    expect(yield* Effect.flip(keep)).toMatchObject({ reason: 'BUILD_INCONSISTENT' });
    expect(storeCounts(store)).toEqual(staged);
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it.effect('seals under an application UUID distinct from the slug; a changed UUID never stages or seals', () => {
  const store = fixture();
  const { builds, repo, seals } = store;
  const forged = { ...basis, applicability: substituted };
  const emptyCover = { ...root, interval: { _tag: 'ROOT' }, position: suffix.position, productRefs: [] } as const;
  const empty = (fresh: GuestCoverageBuildBasis) =>
    stageGuestCoveragePage(page(0, { kind: 'root', terminal: true }, []), { basis: fresh, positives: [] }, emptyCover);
  const emptySeal = Schema.decodeUnknownSync(GuestCoverageBuildRequestSchema.members[3])({
    buildId: id,
    catalogBasis: initialBasis,
    pageCount: 1,
    step: 'SEAL',
  });
  return Effect.gen(function* scenario() {
    const started = yield* beginGuestCoverage(begin, material);
    expect(started.storefrontAppId).not.toBe(started.storefrontApplicationId);
    expect(yield* Effect.flip(empty(forged))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(storeCounts(store)).toMatchObject({ pages: 0 });
    expect(yield* empty(basis)).toEqual([]);
    expect(yield* Effect.flip(empty(forged))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(yield* Effect.flip(sealGuestCoverage(emptySeal, forged))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(seals.size).toBe(0);
    const sealed = yield* sealGuestCoverage(emptySeal, basis);
    expect(sealed).toMatchObject({ memberCount: 0, pageCount: 1 });
    expect(yield* Effect.flip(sealGuestCoverage(emptySeal, forged))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(yield* sealGuestCoverage(emptySeal, basis)).toEqual(sealed);
    builds.set(id, { ...started, storefrontApplicationId: substitutedApplicationId });
    expect(yield* Effect.flip(sealGuestCoverage(emptySeal, basis))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect(yield* Effect.flip(empty(basis))).toMatchObject({ reason: 'BASIS_CHANGED' });
    expect([...seals.values()]).toEqual([sealed]);
    expect(storeCounts(store)).toEqual({ builds: 1, members: 0, pages: 1, seals: 1 });
  }).pipe(Effect.provideService(GuestCoverageRepository, repo));
});

it('renders a seller-scoped seal lookup and a build/product member join', () => {
  const dialect = new PgDialect();
  const identity = { digest: `v1-${'a'.repeat(64)}`, setId: id };
  const query = guestCoverageSealJoin(scope, identity, [a]);
  expect(query.seal && dialect.sqlToQuery(query.seal).params).toEqual([
    scope.tenantId,
    scope.legalEntityId,
    id,
    identity.digest,
  ]);
  expect(query.member && dialect.sqlToQuery(query.member)).toMatchObject({
    params: [a],
    sql: expect.stringMatching(/build_id.*product_ref/u),
  });
  const predicate = guestCoveragePageMemberPredicate(scope, id, 2, [a, b]);
  expect(predicate && dialect.sqlToQuery(predicate)).toMatchObject({
    params: [scope.tenantId, scope.legalEntityId, id, a, b, 2],
    sql: expect.stringMatching(/build_id.*product_ref.*page_ordinal/u),
  });
  const zero = guestCoverageSealJoin(scope, identity, []);
  expect(zero.member && dialect.sqlToQuery(zero.member).sql).toContain('and (false)');
});
