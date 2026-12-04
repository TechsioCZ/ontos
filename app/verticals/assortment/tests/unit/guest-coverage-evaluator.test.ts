import type {
  GuestCoveragePageIntervalSchema,
  GuestCoverageBuildRequest,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  GUEST_COVERAGE_PARSE_OPTIONS,
  GuestCoverageBuildRequestSchema,
  GuestCoverageProductRefSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  DiscoveryClassificationObservationSchema,
  DiscoveryCoverRequestSchema,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { DiscoveryClassificationsResponse } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { GuestDiscoverySliceBasisResponseSchema } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Exit, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  GuestBuildCoverAnswerSchema,
  GuestBuildOwnerUnavailable,
  guestBuildOperationRequirements,
  guestBuildOwnerCalls,
  guestBuildWorkloadCalls,
} from '../../src/adapters/guest-build-owner-calls.ts';
import type {
  GuestBuildCoverAnswer,
  GuestBuildImpactAnswer,
  GuestBuildObserveAnswer,
  GuestBuildOwnerCalls,
  GuestBuildSliceAnswer,
  GuestBuildVerifyAnswer,
} from '../../src/adapters/guest-build-owner-calls.ts';
import type { DecisionSetReadTransaction } from '../../src/services/decision-set-reader.ts';
import { resolveGuestBuildCoverageWith } from '../../src/services/guest-coverage-evaluator.ts';
import type { GuestBuildTransact } from '../../src/services/guest-coverage-evaluator.ts';
import { GuestCoverageRepository } from '../../src/services/guest-coverage-set.repository.ts';
import type {
  CoverageBuildRow,
  CoverageMemberRow,
  CoveragePageRow,
  CoverageSealRow,
} from '../../src/services/guest-coverage-set.repository.ts';

const tenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a11';
const legalEntityId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a12';
const foreignTenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a13';
const buildId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b02';
const patchId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b03';
const otherPatchId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b04';
const a = '018f8b4e-35a2-7b51-8d56-91a4f37d6c01';
const b = '018f8b4e-35a2-7b51-8d56-91a4f37d6c02';
const c = '018f8b4e-35a2-7b51-8d56-91a4f37d6c03';
const locale = 'cs-CZ';
const at = '2026-09-22T10:00:00.000Z';
const compositionRevision = 'c'.repeat(64);
const buildJob = 'commerce.search.run-search-projection-work';
const classificationRevision = 'assignments:3;hierarchy:2';
const sliceKey = `v1:${'a'.repeat(64)}`;
const movedSliceKey = `v1:${'b'.repeat(64)}`;
const scope: OperationalScope = {
  authContextRef: `job:${buildJob}:run:018f8b4e-35a2-7b51-8d56-91a4f37d6d01`,
  authMethod: 'system',
  correlationId: 'test-guest-build',
  legalEntityId,
  principalId: '018f8b4e-35a2-7b51-8d56-91a4f37d6d02',
  tenantId,
};

const catalogStart = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: buildId,
  inventoryEpoch: '1',
  locale,
  schemaVersion: '1',
  sourceEpoch: '7',
  tenantId,
});
const catalogNext = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({ ...catalogStart, sourceEpoch: '8' });
const initialStamp = catalogSearchBasisStamp(catalogStart);
const nextStamp = catalogSearchBasisStamp(catalogNext);
const foreignStamp = catalogSearchBasisStamp({ ...catalogStart, tenantId: foreignTenantId });

const product = (resourceId: string) =>
  Schema.decodeUnknownSync(GuestCoverageProductRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });
const slice = { channel: 'B2C', languageTag: locale, marketId: 'market-cz', storefrontAppId: 'shop-cz' } as const;

const sliceBasis = (basisKey: string) =>
  Schema.decodeUnknownSync(GuestDiscoverySliceBasisResponseSchema.members[0].fields.basis)({
    basisKey,
    interval: {},
    revisions: {
      marketAssociationId: 'association-1',
      marketAssociationRevision: 1,
      marketDefinitionRevisionId: 'definition-1',
      registryOwnerRevision: 'registry-1',
    },
    tuple: { ...slice, sellingLegalEntityId: legalEntityId, tenantId },
  });

const observation = (resourceId: string, effectiveAt = at) =>
  Schema.decodeUnknownSync(DiscoveryClassificationObservationSchema)({
    completeness: {
      observedAt: effectiveAt,
      ownerRevision: classificationRevision,
      scope: {
        declaredScopeRef: `tenant-category-classification:${tenantId}`,
        kind: 'SAFELY_BROADER_SCOPE',
        predicateRef: `product-classification:${tenantId}:${resourceId}:effective-at:${effectiveAt}`,
      },
    },
    effectiveAt,
    facts: { ancestors: [], directCategories: [], revision: { assignments: 3, hierarchy: 2 } },
    observedAt: effectiveAt,
    productRef: product(resourceId),
  });

const [beginSchema, pageSchema, patchSchema, sealSchema] = GuestCoverageBuildRequestSchema.members;
const begin = Schema.decodeUnknownSync(beginSchema)({
  buildId,
  buildVersion: 1,
  catalogBasis: initialStamp,
  slice,
  step: 'BEGIN',
});
const page = (
  pageOrdinal: number,
  interval: typeof GuestCoveragePageIntervalSchema.Encoded,
  productIds: readonly string[],
  catalogBasis = initialStamp,
) =>
  Schema.decodeUnknownSync(pageSchema)({
    buildId,
    catalogBasis,
    interval,
    pageOrdinal,
    productRefs: productIds.map(product),
    step: 'PAGE',
  });
const sealFields = (pageCount: number) => ({ buildId, catalogBasis: initialStamp, pageCount, step: 'SEAL' });
const sealRequest = (pageCount: number, throughProductId?: string) =>
  Schema.decodeUnknownSync(sealSchema)(
    throughProductId === undefined ? sealFields(pageCount) : { ...sealFields(pageCount), throughProductId },
  );
const patchPart = (
  id: string,
  partOrdinal: number,
  terminal: boolean,
  productIds: readonly string[],
  previous: { readonly digest: string; readonly setId: string },
) =>
  Schema.decodeUnknownSync(patchSchema)({
    buildVersion: 2,
    catalogBasis: nextStamp,
    partOrdinal,
    patchId: id,
    previous,
    productRefs: productIds.map(product),
    slice,
    step: 'PATCH',
    terminal,
  });

/** Transaction-local coverage rows, as in the store tests. */
const memoryStore = () => {
  const builds = new Map<string, CoverageBuildRow>();
  const pages: CoveragePageRow[] = [];
  const members: CoverageMemberRow[] = [];
  const seals = new Map<string, CoverageSealRow>();
  const recordedAt = DateTime.toDateUtc(DateTime.makeUnsafe(at));
  const coverageScope = { legalEntityId, tenantId };
  const buildPages = (id: string) =>
    pages.filter((row) => row.buildId === id).toSorted((left, right) => left.pageOrdinal - right.pageOrdinal);
  const repo = GuestCoverageRepository.of({
    build: (id) => Effect.sync(() => builds.get(id)),
    insertBuild: (value) =>
      Effect.sync(() => {
        let row: CoverageBuildRow | undefined;
        if (!builds.has(value.buildId)) {
          row = {
            ...value,
            ...coverageScope,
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
        members.push(...values.map((value) => ({ ...value, ...coverageScope, recordedAt })));
      }),
    insertPage: (value) =>
      Effect.sync(() => {
        let row: CoveragePageRow | undefined;
        if (!buildPages(value.buildId).some(({ pageOrdinal }) => pageOrdinal === value.pageOrdinal)) {
          row = {
            ...value,
            ...coverageScope,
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
      Effect.sync(() => {
        let row: CoverageSealRow | undefined;
        if (!seals.has(value.buildId)) {
          row = { ...value, ...coverageScope, sealedAt: recordedAt };
          seals.set(value.buildId, row);
        }
        return row;
      }),
    latestPage: (id) => Effect.sync(() => buildPages(id).at(-1)),
    members: (id) => Effect.sync(() => members.filter((row) => row.buildId === id)),
    page: (id, ordinal) => Effect.sync(() => buildPages(id).find(({ pageOrdinal }) => pageOrdinal === ordinal)),
    pageMembers: (id, ordinal, productIds) =>
      Effect.sync(() => {
        const requested = new Set(productIds);
        return members.filter(
          (row) => row.buildId === id && row.pageOrdinal === ordinal && requested.has(row.productRef),
        );
      }),
    pages: (id) => Effect.sync(() => buildPages(id)),
    read: (identity, ids) =>
      Effect.sync(() => {
        const found = [...seals.values()].find((row) => row.setId === identity.setId && row.digest === identity.digest);
        const build = found === undefined ? undefined : builds.get(found.buildId);
        if (found === undefined || build === undefined) {
          return [];
        }
        const requested = new Set(ids);
        const included = members.filter((row) => row.buildId === found.buildId && requested.has(row.productRef));
        return included.length === 0
          ? [{ build, member: null, seal: found }]
          : included.map((member) => ({ build, member, seal: found }));
      }),
    scope: coverageScope,
    seal: (id) => Effect.sync(() => seals.get(id)),
  });
  return { builds, members, pages, repo, seals };
};

/** One shared ALLOW rule per Product, effective before the build instant: every evaluated Product is positive. */
const policyRow = (sequence: number, productId: string) => ({
  bindingEnd: null,
  bindingId: `018f8b4e-35a2-7b51-8d56-${String(sequence).padStart(12, '0')}`,
  bindingKind: 'SHARED',
  channelResourceId: slice.channel,
  customerGroupResourceId: null,
  effectiveFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-22T09:00:00.000Z')),
  legalEntityId,
  marketResourceId: null,
  revisionEffect: 'ALLOW',
  revisionId: `018f8b4e-35a2-7b51-8d56-${String(sequence + 1).padStart(12, '0')}`,
  revisionNumber: 1,
  revisionPurpose: 'VISIBILITY',
  selectorKind: 'PRODUCT',
  selectorOwnerModuleId: 'commerce.catalog',
  selectorResourceId: productId,
  selectorResourceType: 'commerce.catalog.product',
  semanticFingerprint: `rule-${sequence}`,
  stableRuleId: `018f8b4e-35a2-7b51-8d56-${String(sequence + 2).padStart(12, '0')}`,
  stableRuleRetiredAt: null,
  storefrontResourceId: null,
  subjectKind: null,
  subjectResourceId: null,
  tenantId,
});
const policyRows = [policyRow(100, a), policyRow(110, b), policyRow(120, c)];

interface Script {
  cover?: GuestBuildCoverAnswer;
  coverUnavailable: boolean;
  epochs: string[];
  impacted: GuestBuildImpactAnswer;
  inactive: Set<string>;
  observe?: GuestBuildObserveAnswer;
  sliceKeys: string[];
  verify: GuestBuildVerifyAnswer;
}

/** The owner answers the real adapter gives for an attested page. */
const coveredAnswer = (
  catalogBasis: string,
  interval: Parameters<GuestBuildOwnerCalls['coverPage']>[1],
  productRefs: Parameters<GuestBuildOwnerCalls['coverPage']>[2],
): GuestBuildCoverAnswer => {
  const end = interval.throughProductId === undefined ? {} : { throughProductId: interval.throughProductId };
  return {
    _tag: 'COVERED',
    cover: {
      catalogBasis,
      interval:
        interval.kind === 'root'
          ? { _tag: 'ROOT', ...end }
          : { _tag: 'AFTER', afterProductId: interval.afterProductId, ...end },
      position:
        interval.terminal || interval.throughProductId === undefined
          ? { _tag: 'SUFFIX_EXHAUSTED' }
          : { _tag: 'MORE', cursor: { afterProductId: interval.throughProductId, basis: catalogStart } },
      productRefs,
    },
  };
};

const harness = Effect.fnUntraced(function* makeHarness() {
  yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
  const store = memoryStore();
  const calls: string[] = [];
  const impactedArgs: (readonly [string, string])[] = [];
  const script: Script = {
    coverUnavailable: false,
    epochs: [],
    impacted: { _tag: 'IMPACTED', productRefs: [product(a), product(b)] },
    inactive: new Set(),
    sliceKeys: [],
    verify: { _tag: 'CURRENT' },
  };
  const record = <A>(call: string, value: () => A) =>
    Effect.sync(() => {
      calls.push(call);
      return value();
    });
  const owners: GuestBuildOwnerCalls = {
    coverPage: (catalogBasis, interval, productRefs) =>
      record('cover', () => script.cover ?? coveredAnswer(catalogBasis, interval, productRefs)).pipe(
        Effect.filterOrFail(
          () => !script.coverUnavailable,
          () => new GuestBuildOwnerUnavailable({ reason: 'Catalog is unavailable' }),
        ),
      ),
    impacted: (previous, target) =>
      record('impacted', () => {
        impactedArgs.push([previous, target]);
        return script.impacted;
      }),
    observe: (_effectiveAt, productRefs) =>
      record(
        'observe',
        (): GuestBuildObserveAnswer =>
          script.observe ?? {
            _tag: 'OBSERVED',
            observations: productRefs.map(({ resourceId }) =>
              script.inactive.has(resourceId)
                ? { _tag: 'INACTIVE', productRef: product(resourceId) }
                : observation(resourceId),
            ),
          },
      ),
    sliceBasis: () =>
      record('slice', (): GuestBuildSliceAnswer => ({
        _tag: 'ELIGIBLE',
        basis: sliceBasis(script.sliceKeys.shift() ?? sliceKey),
      })),
    verify: () => record('verify', () => script.verify),
  };
  const connection = testSqlConnection(() => Effect.succeed(policyRows));
  const database = yield* makeWithDefaults().pipe(
    Effect.provide(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
  );
  /** The decision-set fence answers the next scripted policy epoch on every lock. */
  const transaction: DecisionSetReadTransaction = {
    invoke: (routine) =>
      Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([
        { generation: script.epochs.shift() ?? '12' },
      ]).pipe(Effect.orDie),
    scope: { legalEntityId, tenantId },
    select: database.select.bind(database),
  };
  const transact: GuestBuildTransact<DecisionSetReadTransaction> = (work) =>
    Effect.suspend(() => {
      calls.push('transaction');
      return work(transaction);
    });
  const run = (request: GuestCoverageBuildRequest) =>
    resolveGuestBuildCoverageWith(request, scope, owners, transact, () => Effect.succeed(store.repo));
  return { calls, impactedArgs, run, script, store };
});

const stagedRoot = page(0, { kind: 'root', terminal: false, throughProductId: a }, [a]);
const emptyTerminal = page(1, { afterProductId: a, kind: 'after', terminal: true }, []);
const refusal = (step: GuestCoverageBuildRequest['step'], reason: string) => ({ outcome: 'REJECTED', reason, step });
const basisChanged = refusal('PAGE', 'BASIS_CHANGED');
const classificationUnavailable = refusal('PAGE', 'CLASSIFICATION_UNAVAILABLE');

it.effect('rejects a page whose classification, slice basis or policy epoch moved during policy work', () =>
  Effect.gen(function* movedStamps() {
    const { calls, run, script, store } = yield* harness();
    yield* run(begin);
    script.verify = { _tag: 'STALE' };
    expect(yield* run(stagedRoot)).toEqual(basisChanged);
    script.verify = { _tag: 'CURRENT' };
    script.sliceKeys = [sliceKey, movedSliceKey];
    expect(yield* run(stagedRoot)).toEqual(basisChanged);
    script.epochs = ['12', '13'];
    expect(yield* run(stagedRoot)).toEqual(basisChanged);
    expect(store.pages).toHaveLength(0);
    expect(store.members).toHaveLength(0);
    calls.length = 0;
    expect(yield* run(stagedRoot)).toEqual({
      buildId,
      includedProductRefs: [product(a)],
      outcome: 'STAGED',
      pageOrdinal: 0,
      step: 'PAGE',
    });
    expect(calls).toEqual([
      'cover',
      'transaction',
      'slice',
      'observe',
      'transaction',
      'slice',
      'verify',
      'transaction',
    ]);
    expect(store.pages).toHaveLength(1);
  }),
);

it.effect('ignores a Customer Context shaped request: strict decoding refuses it before any owner call', () =>
  Effect.gen(function* callerBasis() {
    const { calls, run, store } = yield* harness();
    const encoded = Schema.encodeSync(beginSchema)(begin);
    yield* Effect.forEach(
      [
        ['basis', sliceBasis(movedSliceKey)],
        ['sliceBasisKey', movedSliceKey],
        ['material', { basisKey: movedSliceKey }],
      ] as const,
      ([field, value]) =>
        Effect.gen(function* refuseField() {
          expect(
            Exit.isFailure(
              Schema.decodeUnknownExit(GuestCoverageBuildRequestSchema)(
                { ...encoded, [field]: value },
                GUEST_COVERAGE_PARSE_OPTIONS,
              ),
            ),
          ).toBe(true);
          const withCallerBasis: GuestCoverageBuildRequest = { ...begin, [field]: value };
          expect(yield* run(withCallerBasis)).toEqual(refusal('BEGIN', 'BUILD_INCONSISTENT'));
        }),
      { discard: true },
    );
    expect(calls).toEqual([]);
    expect(store.builds.size).toBe(0);
    expect(yield* run(begin)).toEqual({ buildId, outcome: 'STARTED', sliceBasisKey: sliceKey, step: 'BEGIN' });
    expect(store.builds.get(buildId)?.sliceBasisKey).toBe(sliceKey);
  }),
);

it.effect('never seals without classification: unavailable, mismatched and inactive-only roots stage nothing', () =>
  Effect.gen(function* missingClassification() {
    const { run, script, store } = yield* harness();
    yield* run(begin);
    script.observe = { _tag: 'UNAVAILABLE' };
    expect(yield* run(stagedRoot)).toEqual(classificationUnavailable);
    script.observe = { _tag: 'OBSERVED', observations: [observation(a, '2026-09-22T09:00:00.000Z')] };
    expect(yield* run(stagedRoot)).toEqual(classificationUnavailable);
    delete script.observe;
    script.inactive = new Set([a]);
    expect(yield* run(stagedRoot)).toEqual(classificationUnavailable);
    expect(store.pages).toHaveLength(0);
    expect(yield* run(sealRequest(1, a))).toEqual(refusal('SEAL', 'COVER_INCOMPLETE'));
    expect(store.seals.size).toBe(0);
  }),
);

it.effect('maps Catalog COVER before anything else and seals only an attested empty suffix', () =>
  Effect.gen(function* coverEvidence() {
    const { calls, run, script, store } = yield* harness();
    yield* run(begin);
    const refused = [
      [{ _tag: 'NOT_COVERED' }, refusal('PAGE', 'BUILD_INCONSISTENT')],
      [{ _tag: 'STALE' }, basisChanged],
    ] as const;
    yield* Effect.forEach(
      refused,
      ([answer, expected]) =>
        Effect.gen(function* mapCover() {
          calls.length = 0;
          script.cover = answer;
          expect(yield* run(stagedRoot)).toEqual(expected);
          expect(calls).toEqual(['cover']);
        }),
      { discard: true },
    );
    calls.length = 0;
    script.coverUnavailable = true;
    expect(Schema.is(GuestBuildOwnerUnavailable)(yield* Effect.flip(run(stagedRoot)))).toBe(true);
    expect(calls).toEqual(['cover']);
    script.coverUnavailable = false;
    delete script.cover;
    yield* run(stagedRoot);
    script.cover = { _tag: 'NOT_COVERED' };
    expect(yield* run(emptyTerminal)).toEqual(refusal('PAGE', 'BUILD_INCONSISTENT'));
    expect(yield* run(sealRequest(2))).toEqual(refusal('SEAL', 'COVER_INCOMPLETE'));
    delete script.cover;
    calls.length = 0;
    expect(yield* run(emptyTerminal)).toEqual({
      buildId,
      includedProductRefs: [],
      outcome: 'STAGED',
      pageOrdinal: 1,
      step: 'PAGE',
    });
    expect(calls).not.toContain('observe');
    expect(store.pages.map(({ classificationBasis }) => classificationBasis)).toEqual([
      classificationRevision,
      classificationRevision,
    ]);
    expect(yield* run(sealRequest(2))).toMatchObject({ outcome: 'SEALED', step: 'SEAL' });
    expect(store.seals.size).toBe(1);
  }),
);

it.effect('stages proofs only for observed ACTIVE Products of a mixed page', () =>
  Effect.gen(function* mixedPage() {
    const { run, script, store } = yield* harness();
    yield* run(begin);
    script.inactive = new Set([b]);
    expect(yield* run(page(0, { kind: 'root', terminal: true, throughProductId: c }, [a, b, c]))).toEqual({
      buildId,
      includedProductRefs: [product(a), product(c)],
      outcome: 'STAGED',
      pageOrdinal: 0,
      step: 'PAGE',
    });
    expect(store.members.map(({ productRef }) => productRef).toSorted()).toEqual([a, c]);
  }),
);

it.effect('patches against the stored seal stamp and the complete Catalog impact set', () =>
  Effect.gen(function* patchCover() {
    const { impactedArgs, run, script, store } = yield* harness();
    yield* run(begin);
    yield* run(page(0, { kind: 'root', terminal: true, throughProductId: c }, [a, c]));
    const sealed = yield* run(sealRequest(1, c));
    if (sealed.outcome !== 'SEALED') {
      yield* Effect.die('Expected a sealed build');
      return;
    }
    const previous = { digest: sealed.seal.digest, setId: sealed.seal.setId };
    expect(yield* run(patchPart(patchId, 0, false, [a], previous))).toEqual({
      includedProductRefs: [product(a)],
      outcome: 'STAGED',
      partOrdinal: 0,
      patchId,
      step: 'PATCH',
    });
    expect(impactedArgs).toEqual([[initialStamp, nextStamp]]);
    expect(yield* run(patchPart(patchId, 1, true, [], previous))).toEqual(refusal('PATCH', 'COVER_INCOMPLETE'));
    expect(store.seals.size).toBe(1);
    expect(yield* run(patchPart(patchId, 1, true, [b], previous))).toMatchObject({
      includedProductRefs: [product(b)],
      outcome: 'SEALED',
      step: 'PATCH',
    });
    expect(store.seals.size).toBe(2);
    const pagesBefore = store.pages.length;
    yield* Effect.forEach(
      [{ _tag: 'REBUILD' }, { _tag: 'STALE' }] as const,
      (answer) =>
        Effect.gen(function* refuseImpact() {
          script.impacted = answer;
          expect(yield* run(patchPart(otherPatchId, 0, true, [a], previous))).toEqual(
            refusal('PATCH', 'BASIS_CHANGED'),
          );
        }),
      { discard: true },
    );
    expect(store.pages).toHaveLength(pagesBefore);
  }),
);

it.effect('refuses a malformed or foreign-tenant Catalog stamp without any owner call', () =>
  Effect.gen(function* invalidStamp() {
    const { calls, run } = yield* harness();
    yield* Effect.forEach(
      ['v1|not-a-basis', foreignStamp],
      (stamp) =>
        Effect.gen(function* refuseStamp() {
          expect(yield* run({ ...begin, catalogBasis: stamp })).toEqual(refusal('BEGIN', 'BUILD_INCONSISTENT'));
          expect(yield* run(page(0, { kind: 'root', terminal: true, throughProductId: a }, [a], stamp))).toEqual(
            refusal('PAGE', 'BUILD_INCONSISTENT'),
          );
        }),
      { discard: true },
    );
    expect(calls).toEqual([]);
  }),
);

const verifiedScope = trustVerifiedGatewayPrincipalContext(
  { ...scope },
  compositionRevision,
  undefined,
  undefined,
  Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    admissionInvocationId: '018f8b4e-35a2-7b51-8d56-91a4f37d6e01',
    bindingIncarnation: legalEntityId,
    declarationKey: 'commerce.assortment.seal-guest-discovery-coverage.read',
    entrypointKey: 'commerce.assortment.api.seal-guest-discovery-coverage',
    jobKey: buildJob,
    legalEntityId,
    legalEntityScope: 'required',
    originalOwnerBindingIncarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6e02',
    originalPrincipalId: scope.principalId,
    originalWorkloadBindingIncarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6e03',
    originalWorkloadKey: 'commerce.search.discovery-projection',
    runReference: '018f8b4e-35a2-7b51-8d56-91a4f37d6d01',
    schemaVersion: '1',
    sourceAppId: 'commerce-search',
    sourceBuildMarker: 'test-build',
    sourceMode: 'worker',
    workerKey: buildJob,
    workloadKey: 'commerce.search.discovery-projection',
  }),
);

type Ports = NonNullable<Parameters<typeof guestBuildOwnerCalls>[1]>;
const delegatedPorts = (issuedRevision: string) => {
  const acquired: Parameters<Ports['acquire']>[0][] = [];
  const executed: { readonly credential: string; readonly payload: unknown }[] = [];
  const ports: Ports = {
    acquire: (request) =>
      Effect.sync(() => {
        acquired.push(request);
        return {
          apiBaseUrl: `https://${request.audience}.example`,
          authorization: `Bearer assertion-${acquired.length}` as const,
          compositionRevision: issuedRevision,
          expiresAt: 4_102_444_800,
        };
      }),
    classifications: (payload, credential) =>
      Effect.sync((): DiscoveryClassificationsResponse => {
        executed.push({ credential, payload });
        return { _tag: 'COVERED' };
      }),
    sliceBasis: (payload, credential) =>
      Effect.sync(() => {
        executed.push({ credential, payload });
        return { basis: sliceBasis(sliceKey), outcome: 'ELIGIBLE_PROJECTION_BASIS' as const };
      }),
  };
  return { acquired, executed, ports };
};

it('declares exactly the two delegated build calls, relayed from the Search build workload without a worker', () => {
  const shared = {
    jobKey: buildJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: 'commerce.search.discovery-projection',
    workloadKey: 'commerce.assortment.discovery-build-facts',
  };
  expect(guestBuildWorkloadCalls).toEqual([
    {
      ...shared,
      audience: 'catalog',
      declarationKey: 'commerce.catalog.discovery-classifications.read',
      entrypointKey: 'commerce.catalog.api.discovery-classifications',
    },
    {
      ...shared,
      audience: 'commerce-customer-context',
      declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
      entrypointKey: 'commerce.customer-context.api.guest-discovery-slice-basis',
    },
  ]);
  expect(guestBuildWorkloadCalls.every((call) => !('workerKey' in call))).toBe(true);
  expect(
    guestBuildOperationRequirements.map(({ callers, entrypointKey, evidence, key }) => [
      callers,
      entrypointKey,
      evidence,
      key,
    ]),
  ).toEqual([
    [
      [
        {
          declarationKey: 'commerce.catalog.discovery-classifications.read',
          kind: 'registered',
          legalEntityScope: 'subject',
          pinPrincipal: false,
        },
      ],
      'commerce.assortment.api.seal-guest-discovery-coverage',
      ['commerce.catalog.evidence.discovery-classifications'],
      'commerce.assortment.requirement.guest-build-classifications',
    ],
    [
      [
        {
          declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
          kind: 'registered',
          legalEntityScope: 'subject',
          pinPrincipal: false,
        },
      ],
      'commerce.assortment.api.seal-guest-discovery-coverage',
      ['commerce.customer-context.evidence.guest-discovery-slice-basis'],
      'commerce.assortment.requirement.guest-build-slice-basis',
    ],
  ]);
});

const isInvalidStamp = Schema.is(Schema.TaggedStruct('INVALID_STAMP', {}));

it.effect('issues one fresh delegated assertion per owner call and refuses one of another composition revision', () =>
  Effect.gen(function* delegation() {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
    const current = delegatedPorts(compositionRevision);
    const owners = guestBuildOwnerCalls(verifiedScope, current.ports);
    expect(yield* owners.sliceBasis(slice)).toMatchObject({ basis: { basisKey: sliceKey } });
    expect(yield* owners.sliceBasis(slice)).toMatchObject({ basis: { basisKey: sliceKey } });
    const rootInterval = { kind: 'root', terminal: false, throughProductId: a } as const;
    const covered = yield* owners.coverPage(initialStamp, rootInterval, [product(a)]);
    expect(Schema.is(GuestBuildCoverAnswerSchema.members[0])(covered)).toBe(true);
    expect(covered).toMatchObject({
      cover: {
        catalogBasis: initialStamp,
        interval: { _tag: 'ROOT', throughProductId: a },
        position: { _tag: 'MORE', cursor: { afterProductId: a, basis: catalogStart } },
        productRefs: [product(a)],
      },
    });
    expect(
      current.acquired.map(({ audience, legalEntityScope, subject }) => [audience, legalEntityScope, subject]),
    ).toEqual([
      [
        'commerce-customer-context',
        'subject',
        {
          _tag: 'RegisteredAssertion',
          declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
          operationRequirementKey: 'commerce.assortment.requirement.guest-build-slice-basis',
          scope: verifiedScope,
        },
      ],
      [
        'commerce-customer-context',
        'subject',
        {
          _tag: 'RegisteredAssertion',
          declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
          operationRequirementKey: 'commerce.assortment.requirement.guest-build-slice-basis',
          scope: verifiedScope,
        },
      ],
      [
        'catalog',
        'subject',
        {
          _tag: 'RegisteredAssertion',
          declarationKey: 'commerce.catalog.discovery-classifications.read',
          operationRequirementKey: 'commerce.assortment.requirement.guest-build-classifications',
          scope: verifiedScope,
        },
      ],
    ]);
    expect(current.executed.map(({ credential }) => credential)).toEqual([
      'Bearer assertion-1',
      'Bearer assertion-2',
      'Bearer assertion-3',
    ]);
    const coverRequest = current.executed[2]?.payload;
    expect(Schema.is(DiscoveryCoverRequestSchema)(coverRequest)).toBe(true);
    expect(coverRequest).toMatchObject({
      basis: catalogStart,
      interval: { _tag: 'ROOT', throughProductId: a },
      productRefs: [product(a)],
      terminal: false,
    });
    const foreign = delegatedPorts('d'.repeat(64));
    const refused = guestBuildOwnerCalls(verifiedScope, foreign.ports);
    expect(Schema.is(GuestBuildOwnerUnavailable)(yield* Effect.flip(refused.sliceBasis(slice)))).toBe(true);
    expect(
      Schema.is(GuestBuildOwnerUnavailable)(yield* Effect.flip(refused.observe(DateTime.makeUnsafe(at), [product(a)]))),
    ).toBe(true);
    expect(foreign.acquired).toHaveLength(2);
    expect(foreign.executed).toHaveLength(0);
    const invalid = delegatedPorts(compositionRevision);
    const parsing = guestBuildOwnerCalls(verifiedScope, invalid.ports);
    expect(isInvalidStamp(yield* parsing.coverPage('v1|not-a-basis', rootInterval, [product(a)]))).toBe(true);
    expect(isInvalidStamp(yield* parsing.impacted(foreignStamp, nextStamp))).toBe(true);
    expect(invalid.acquired).toHaveLength(0);
    expect(invalid.executed).toHaveLength(0);
  }),
);
