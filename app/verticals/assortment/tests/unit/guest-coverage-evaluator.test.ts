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
import { executeDiscoveryClassificationsWithAuthorization } from '@app/catalog-selection-contracts/discovery-classifications/client';
import {
  DiscoveryClassificationObservationSchema,
  DiscoveryCoverRequestSchema,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { DiscoveryClassificationsResponse } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { GuestDiscoverySliceBasisResponseSchema } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { executeGuestDiscoverySliceBasisWithAuthorization } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis/client';
import { OntosRegisteredWorkloadCallSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Exit, Layer, Match, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { FetchHttpClient } from 'effect/http';
import { expect, it, rs } from 'effect-rstest';

import {
  REVIEWED_REGISTERED_WORKLOAD_CALLS,
  canonicalRegisteredWorkloadCall,
} from '../../../../scripts/registered-workload-callers.mts';
import {
  GuestBuildCoverAnswerSchema,
  GuestBuildOwnerUnavailable,
  counterpartyBuildWorkloadCalls,
  guestBuildOperationRequirements,
  guestBuildOwnerCalls,
  guestBuildWorkloadCalls,
} from '../../src/adapters/guest-build-owner-calls.ts';
import type {
  GuestBuildCoverAnswer,
  GuestBuildFenceAnswer,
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
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a11';
const legalEntityId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a12';
const foreignTenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a13';
const buildId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b02';
const patchId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b03';
const otherPatchId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b04';
const a = '018f8b4e-35a2-7b51-8d56-91a4f37d6c01';
const b = '018f8b4e-35a2-7b51-8d56-91a4f37d6c02';
const c = '018f8b4e-35a2-7b51-8d56-91a4f37d6c03';
const marketId = '018f8b4e-35a2-7b51-8d56-91a4f37d6f01';
/** Two Storefront Registry applications of the same seller and Market; the slice names either by the same slug. */
const storeA = '018f8b4e-35a2-7b51-8d56-91a4f37d6f0a';
const storeB = '018f8b4e-35a2-7b51-8d56-91a4f37d6f0b';
const locale = 'cs-CZ';
const at = '2026-09-22T10:00:00.000Z';
const compositionRevision = 'c'.repeat(64);
const buildJob = 'commerce.search.run-search-projection-work';
const classificationRevision = 'assignments:3;hierarchy:2';
const changedClassificationRevision = 'assignments:4;hierarchy:2';
const fenceObserved = { _tag: 'FENCE_OBSERVED', classificationBasis: classificationRevision } as const;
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
const slice = { channel: 'B2C', languageTag: locale, marketId, storefrontAppId: 'shop-cz' } as const;

const sliceBasisWire = (basisKey: string, validUntil?: string, storefrontApplicationId = storeA) => ({
  basisKey,
  interval: validUntil === undefined ? {} : { validUntil },
  revisions: {
    marketAssociationId: 'association-1',
    marketAssociationRevision: 1,
    marketDefinitionRevisionId: 'definition-1',
    registryOwnerRevision: 'registry-1',
  },
  storefrontApplicationId,
  tuple: { ...slice, sellingLegalEntityId: legalEntityId, tenantId },
});
const sliceBasis = (basisKey: string, validUntil?: string, storefrontApplicationId = storeA) =>
  Schema.decodeUnknownSync(GuestDiscoverySliceBasisResponseSchema.members[0].fields.basis)(
    sliceBasisWire(basisKey, validUntil, storefrontApplicationId),
  );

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

const [beginSchema, pageSchema, patchSchema, sealSchema, statusSchema] = GuestCoverageBuildRequestSchema.members;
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

class LookupFailure extends Schema.TaggedError<LookupFailure>()('GuestCoverageStoreUnavailable', {
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

/** Transaction-local coverage rows, as in the store tests. */
const memoryStore = () => {
  const builds = new Map<string, CoverageBuildRow>();
  const pages: CoveragePageRow[] = [];
  const members: CoverageMemberRow[] = [];
  const seals = new Map<string, CoverageSealRow>();
  const lookup = { fail: false };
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
      Effect.suspend(() => {
        if (lookup.fail) {
          return Effect.fail(new LookupFailure({ cause: 'Seal lookup failed' }));
        }
        const found = [...seals.values()].find((row) => row.setId === identity.setId && row.digest === identity.digest);
        const build = found === undefined ? undefined : builds.get(found.buildId);
        if (found === undefined || build === undefined) {
          return Effect.succeed([]);
        }
        const requested = new Set(ids);
        const included = members.filter((row) => row.buildId === found.buildId && requested.has(row.productRef));
        return Effect.succeed(
          included.length === 0
            ? [{ build, member: null, seal: found }]
            : included.map((member) => ({ build, member, seal: found })),
        );
      }),
    scope: coverageScope,
    seal: (id) => Effect.sync(() => seals.get(id)),
  });
  return { builds, lookup, members, pages, repo, seals };
};

/** One shared ALLOW rule per Product, effective before the build instant: every evaluated Product is positive. */
const policyRow = (sequence: number, productId: string, narrowed?: { readonly storefront: string }) => ({
  bindingEnd: null,
  bindingId: `018f8b4e-35a2-7b51-8d56-${String(sequence).padStart(12, '0')}`,
  bindingKind: 'SHARED',
  channelResourceId: slice.channel,
  customerGroupResourceId: null,
  effectiveFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-22T09:00:00.000Z')),
  legalEntityId,
  marketResourceId: null,
  revisionEffect: narrowed === undefined ? 'ALLOW' : 'DENY',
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
  storefrontResourceId: narrowed?.storefront ?? null,
  subjectKind: null,
  subjectResourceId: null,
  tenantId,
});
const policyRows = [policyRow(100, a), policyRow(110, b), policyRow(120, c)];

interface Script {
  /** The Registry application UUID of each next Customer Context answer, then `application`. */
  application: string;
  applications: string[];
  cover?: GuestBuildCoverAnswer;
  coverUnavailable: boolean;
  epochs: string[];
  fences: GuestBuildFenceAnswer[];
  impacted: GuestBuildImpactAnswer;
  inactive: Set<string>;
  observe?: GuestBuildObserveAnswer;
  policy: typeof policyRows;
  sliceEnd?: string;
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

const harness = Effect.fnUntraced(function* makeHarness(policyEnd?: string) {
  yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
  const store = memoryStore();
  const calls: string[] = [];
  const impactedArgs: (readonly [string, string])[] = [];
  const script: Script = {
    application: storeA,
    applications: [],
    coverUnavailable: false,
    epochs: [],
    fences: [],
    impacted: { _tag: 'IMPACTED', productRefs: [product(a), product(b)] },
    inactive: new Set(),
    policy: policyRows,
    sliceKeys: [],
    verify: { _tag: 'CURRENT' },
  };
  let localOnly = false;
  const forbidOwnerAndPolicyReads = () => {
    localOnly = true;
  };
  const record = <A>(call: string, value: () => A) =>
    Effect.suspend(() => {
      calls.push(call);
      return localOnly ? Effect.die(`Unexpected owner call: ${call}`) : Effect.sync(value);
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
    observeFence: () => record('fence', () => script.fences.shift() ?? fenceObserved),
    sliceBasis: () =>
      record('slice', (): GuestBuildSliceAnswer => ({
        _tag: 'ELIGIBLE',
        basis: sliceBasis(
          script.sliceKeys.shift() ?? sliceKey,
          script.sliceEnd,
          script.applications.shift() ?? script.application,
        ),
      })),
    verify: () => record('verify', () => script.verify),
  };
  let policyReads = 0;
  // The build reads policy only through the owner routines, never through the generic SQL reader.
  const connection = testSqlConnection(() => Effect.die('Unexpected policy SELECT'));
  const pg = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Effect.provideContext(makeWithDefaults(), pg);
  /**
   * The decision-set fence answers the next scripted policy epoch on every lock; the SHARED population read that follows
   * the lock answers the rows under that same generation.
   */
  let lockedEpoch = '12';
  const routineBindings = () =>
    script.policy.map((row) => ({
      bindingEnd: policyEnd ?? null,
      bindingId: row.bindingId,
      channelResourceId: row.channelResourceId,
      effectiveFrom: row.effectiveFrom.toISOString(),
      marketResourceId: row.marketResourceId,
      revisionEffect: row.revisionEffect,
      revisionId: row.revisionId,
      revisionNumber: row.revisionNumber,
      revisionPurpose: row.revisionPurpose,
      selectorKind: row.selectorKind,
      selectorOwnerModuleId: row.selectorOwnerModuleId,
      selectorResourceId: row.selectorResourceId,
      selectorResourceType: row.selectorResourceType,
      semanticFingerprint: row.semanticFingerprint,
      stableRuleId: row.stableRuleId,
      stableRuleRetiredAt: row.stableRuleRetiredAt,
      storefrontResourceId: row.storefrontResourceId,
    }));
  const transaction: DecisionSetReadTransaction = {
    invoke: (routine) =>
      Effect.suspend(() => {
        policyReads += 1;
        if (localOnly) {
          return Effect.die('Unexpected policy routine invocation');
        }
        if (routine.name === 'lock_decision_set_fence') {
          lockedEpoch = script.epochs.shift() ?? '12';
          return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ generation: lockedEpoch }]).pipe(
            Effect.orDie,
          );
        }
        return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([
          { payload: { bindings: routineBindings(), generation: lockedEpoch } },
        ]).pipe(Effect.orDie);
      }),
    scope: { legalEntityId, tenantId },
    select: database.select.bind(database),
  };
  const transact: GuestBuildTransact<DecisionSetReadTransaction> = (work) =>
    Effect.suspend(() => {
      calls.push('transaction');
      return work(transaction);
    });
  const run = (request: GuestCoverageBuildRequest, clients = owners, local = transact, activeScope = scope) =>
    resolveGuestBuildCoverageWith(request, activeScope, clients, local, () => Effect.succeed(store.repo));
  return {
    calls,
    forbidOwnerAndPolicyReads,
    impactedArgs,
    policyReads: () => policyReads,
    run,
    script,
    store,
    transact,
  };
});

const stagedRoot = page(0, { kind: 'root', terminal: false, throughProductId: a }, [a]);
const emptyRoot = page(0, { kind: 'root', terminal: true }, []);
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
  }).pipe(withStandInDatabaseClock),
);

it.effect('ignores a Customer Context shaped request: strict decoding refuses it before any owner call', () =>
  Effect.gen(function* callerBasis() {
    const { calls, run, script, store } = yield* harness();
    const encoded = yield* Schema.encodeEffect(beginSchema)(begin);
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
    script.sliceKeys = [movedSliceKey, movedSliceKey, movedSliceKey];
    expect(yield* run(begin)).toEqual({ buildId, outcome: 'STARTED', sliceBasisKey: movedSliceKey, step: 'BEGIN' });
    expect(yield* run(stagedRoot)).toMatchObject({ includedProductRefs: [product(a)], outcome: 'STAGED' });
    expect(store.pages).toMatchObject([{ sliceBasisKey: movedSliceKey }]);
    expect(store.members).toMatchObject([{ productRef: a, sliceBasisKey: movedSliceKey }]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects unavailable or mismatched classification evidence without staging', () =>
  Effect.gen(function* missingClassification() {
    const { run, script, store } = yield* harness();
    yield* run(begin);
    script.observe = { _tag: 'UNAVAILABLE' };
    expect(yield* run(stagedRoot)).toEqual(classificationUnavailable);
    script.observe = { _tag: 'OBSERVED', observations: [observation(a, '2026-09-22T09:00:00.000Z')] };
    expect(yield* run(stagedRoot)).toEqual(classificationUnavailable);
    delete script.observe;
    script.fences = [{ _tag: 'UNAVAILABLE' }];
    expect(yield* run(emptyRoot)).toEqual(classificationUnavailable);
    expect(store.pages).toHaveLength(0);
    expect(yield* run(sealRequest(1, a))).toEqual(refusal('SEAL', 'COVER_INCOMPLETE'));
    expect(store.seals.size).toBe(0);
  }).pipe(withStandInDatabaseClock),
);

it.effect('stages and seals an attested empty terminal root without observing or verifying Products', () =>
  Effect.gen(function* emptyCoverage() {
    const { calls, run, store } = yield* harness();
    yield* run(begin);
    calls.length = 0;
    expect(yield* run(emptyRoot)).toMatchObject({ includedProductRefs: [], outcome: 'STAGED' });
    expect(calls).toEqual(['cover', 'transaction', 'slice', 'fence', 'transaction', 'slice', 'fence', 'transaction']);
    expect(store.pages).toMatchObject([{ classificationBasis: classificationRevision }]);
    expect(yield* run(sealRequest(1))).toMatchObject({
      outcome: 'SEALED',
      seal: { classificationBasis: classificationRevision },
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('stages an all-INACTIVE first page with no positives and a fresh classification stamp', () =>
  Effect.gen(function* inactiveCoverage() {
    const { calls, run, script, store } = yield* harness();
    script.inactive = new Set([a]);
    yield* run(begin);
    expect(yield* run(stagedRoot)).toMatchObject({ includedProductRefs: [], outcome: 'STAGED' });
    expect(store.pages).toMatchObject([{ classificationBasis: classificationRevision }]);
    expect(store.members).toHaveLength(0);
    expect(calls.filter((call) => call === 'fence')).toHaveLength(2);
    expect(calls).not.toContain('verify');
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects an empty part if its fence changes or becomes unavailable during policy work', () =>
  Effect.gen(function* changedFence() {
    const { run, script, store } = yield* harness();
    yield* run(begin);
    script.fences = [fenceObserved, { ...fenceObserved, classificationBasis: changedClassificationRevision }];
    expect(yield* run(emptyRoot)).toEqual(basisChanged);
    script.fences = [fenceObserved, { _tag: 'UNAVAILABLE' }];
    expect(yield* run(emptyRoot)).toEqual(classificationUnavailable);
    expect(store.pages).toHaveLength(0);
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects an empty PATCH that would renew a seal under a different classification stamp', () =>
  Effect.gen(function* patchFence() {
    const { calls, run, script, store } = yield* harness();
    yield* run(begin);
    yield* run(page(0, { kind: 'root', terminal: true, throughProductId: a }, [a]));
    const sealed = yield* run(sealRequest(1, a));
    expect(sealed.outcome).toBe('SEALED');
    if (sealed.outcome !== 'SEALED') {
      return;
    }
    script.impacted = { _tag: 'IMPACTED', productRefs: [] };
    script.fences = [{ ...fenceObserved, classificationBasis: changedClassificationRevision }];
    calls.length = 0;
    const previous = { digest: sealed.seal.digest, setId: sealed.seal.setId };
    expect(yield* run(patchPart(patchId, 0, true, [], previous))).toEqual(refusal('PATCH', 'BASIS_CHANGED'));
    expect(calls).toContain('impacted');
    expect(calls).toContain('fence');
    expect(calls).not.toContain('observe');
    expect(calls).not.toContain('verify');
    expect(store.pages).toHaveLength(1);
    expect(store.seals.size).toBe(1);
  }).pipe(withStandInDatabaseClock),
);

const terminalRoot = page(0, { kind: 'root', terminal: true, throughProductId: a }, [a]);

it.effect('checks stored seal identity, slice and Catalog stamp before reading owners or policy', () =>
  Effect.gen(function* storedSealValidation() {
    const { calls, forbidOwnerAndPolicyReads, policyReads, run, store } = yield* harness();
    yield* run(begin);
    yield* run(terminalRoot);
    expect(yield* run(sealRequest(1, a))).toMatchObject({ outcome: 'SEALED' });
    const row = store.seals.get(buildId);
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    const identity = { digest: row.digest, setId: row.setId };
    const status = yield* Schema.decodeUnknownEffect(statusSchema)({ seal: identity, slice, step: 'STATUS' });
    const unverifiable = { outcome: 'UNVERIFIABLE', step: 'STATUS' };
    expect(yield* run(status)).toMatchObject({ outcome: 'CURRENT' });
    forbidOwnerAndPolicyReads();
    const policyBefore = policyReads();
    const expectLookupOnly = () => {
      expect(calls.every((call) => call === 'transaction')).toBe(true);
      expect(policyReads()).toBe(policyBefore);
      expect(store.pages).toHaveLength(1);
      expect(store.members).toHaveLength(1);
      expect(store.builds.has(patchId)).toBe(false);
    };
    calls.length = 0;
    yield* Effect.forEach(
      ['malformed', foreignStamp],
      (catalogBasis) =>
        Effect.gen(function* refuseStamp() {
          store.seals.set(buildId, { ...row, catalogBasis });
          expect(yield* run(patchPart(patchId, 0, true, [a], identity))).toEqual(
            refusal('PATCH', 'BUILD_INCONSISTENT'),
          );
          expect(yield* run(status)).toEqual(unverifiable);
          expectLookupOnly();
        }),
      { discard: true },
    );
    store.seals.set(buildId, row);
    expect(yield* run({ ...status, slice: { ...status.slice, storefrontAppId: 'other-shop' } })).toEqual(unverifiable);
    store.seals.delete(buildId);
    expect(yield* run(status)).toEqual(unverifiable);
    expect(yield* run(patchPart(patchId, 0, true, [a], identity))).toEqual(refusal('PATCH', 'BUILD_UNKNOWN'));
    store.lookup.fail = true;
    expect(yield* Effect.flip(run(status))).toMatchObject({ cause: { cause: 'Seal lookup failed' } });
    expectLookupOnly();
  }).pipe(withStandInDatabaseClock),
);

it.effect('persists the same exclusive limit on the PAGE receipt, positive and seal', () =>
  Effect.forEach(
    [
      {
        expected: '2026-09-22T11:00:00.000Z',
        policyEnd: '2026-09-22T12:00:00.000Z',
        sliceEnd: '2026-09-22T11:00:00.000Z',
      },
      {
        expected: '2026-09-22T11:00:00.000Z',
        policyEnd: '2026-09-22T11:00:00.000Z',
        sliceEnd: '2026-09-22T12:00:00.000Z',
      },
      { expected: '9999-12-31T23:59:59.999Z' },
    ],
    ({ expected, policyEnd, sliceEnd }) =>
      Effect.gen(function* boundedProof() {
        const { run, script, store } = yield* harness(policyEnd);
        if (sliceEnd !== undefined) {
          script.sliceEnd = sliceEnd;
        }
        yield* run(begin);
        expect(yield* run(terminalRoot)).toMatchObject({ includedProductRefs: [product(a)], outcome: 'STAGED' });
        expect(yield* run(sealRequest(1, a))).toMatchObject({ outcome: 'SEALED' });
        const end = DateTime.toDateUtc(DateTime.makeUnsafe(expected));
        expect(store.pages).toMatchObject([{ validUntil: end }]);
        expect(store.members).toMatchObject([{ validUntil: end }]);
        expect(store.seals.get(buildId)).toMatchObject({ validUntil: end });
      }),
    { discard: true },
  ).pipe(withStandInDatabaseClock),
);

it.effect('does not stage when the exclusive slice boundary equals the operation instant', () =>
  Effect.gen(function* closedProof() {
    const { run, script, store } = yield* harness();
    yield* run(begin);
    script.sliceEnd = at;
    expect(yield* run(terminalRoot)).toEqual(basisChanged);
    expect(store.pages).toHaveLength(0);
    expect(store.members).toHaveLength(0);
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

const storeANarrowedDeny = [policyRow(100, a), policyRow(200, a, { storefront: storeA })];

/** The typed Storefront Registry application ref every policy read and seal applicability must name. */
const registryApplicationRef = (resourceId: string) => ({
  moduleId: 'commerce.storefront-registry',
  resourceId,
  resourceType: 'commerce.storefront-registry.storefront-application',
  tenantId,
});

it.effect('keeps the slug in the slice and the owner application UUID in BEGIN, policy and seal applicability', () =>
  Effect.gen(function* ownerApplications() {
    const decisions = yield* Effect.promise(() => import('../../src/services/discovery-build-decisions.ts'));
    const staging = yield* Effect.promise(() => import('../../src/services/guest-coverage-stage.ts'));
    const spies = {
      batch: rs.spyOn(decisions, 'evaluateGuestBuildBatch'),
      begin: rs.spyOn(staging, 'beginGuestCoverage'),
      seal: rs.spyOn(staging, 'sealGuestCoverage'),
      validity: rs.spyOn(decisions, 'readGuestPolicyValidity'),
    };
    yield* Effect.forEach(
      [
        { application: storeA, included: [] },
        { application: storeB, included: [product(a)] },
      ],
      ({ application, included }) =>
        Effect.gen(function* ownerApplication() {
          spies.batch.mockClear();
          spies.begin.mockClear();
          spies.seal.mockClear();
          spies.validity.mockClear();
          const { run, script, store } = yield* harness();
          script.application = application;
          script.policy = storeANarrowedDeny;
          expect(yield* run(begin)).toMatchObject({ outcome: 'STARTED' });
          expect(spies.begin.mock.calls.map(([request, basis]) => [request.slice.storefrontAppId, basis])).toEqual([
            [slice.storefrontAppId, { basisKey: sliceKey, storefrontApplicationId: application }],
          ]);
          expect(store.builds.get(buildId)).toMatchObject({
            storefrontAppId: slice.storefrontAppId,
            storefrontApplicationId: application,
          });
          expect(yield* run(terminalRoot)).toMatchObject({ includedProductRefs: included, outcome: 'STAGED' });
          expect(yield* run(sealRequest(1, a))).toMatchObject({ outcome: 'SEALED' });
          expect(store.seals.size).toBe(1);
          const policyRefs = [...spies.batch.mock.calls, ...spies.validity.mock.calls].map(
            ([, context]) => context.trustedContext.storefrontRef,
          );
          expect(spies.batch.mock.calls).toHaveLength(1);
          expect(spies.validity.mock.calls).toHaveLength(2);
          expect(policyRefs).toEqual(policyRefs.map(() => registryApplicationRef(application)));
          expect(spies.seal.mock.calls.map(([, basis]) => basis.applicability.storefrontRef)).toEqual([
            registryApplicationRef(application),
          ]);
        }),
      { discard: true },
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          spies.batch.mockRestore();
          spies.begin.mockRestore();
          spies.seal.mockRestore();
          spies.validity.mockRestore();
        }),
      ),
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('never continues or reports coverage of one application under another behind the same slug', () =>
  Effect.gen(function* swappedApplication() {
    const { run, script, store } = yield* harness();
    yield* run(begin);
    script.applications = [storeB];
    expect(yield* run(terminalRoot)).toEqual(basisChanged);
    script.applications = [storeA, storeB];
    expect(yield* run(terminalRoot)).toEqual(basisChanged);
    expect(store.pages).toHaveLength(0);
    expect(yield* run(terminalRoot)).toMatchObject({ outcome: 'STAGED' });
    script.application = storeB;
    expect(yield* run(sealRequest(1, a))).toEqual(refusal('SEAL', 'BASIS_CHANGED'));
    expect(store.seals.size).toBe(0);
    script.application = storeA;
    expect(yield* run(sealRequest(1, a))).toMatchObject({ outcome: 'SEALED' });
    const row = store.seals.get(buildId);
    expect(row).toBeDefined();
    const previous = { digest: row?.digest ?? '', setId: row?.setId ?? '' };
    const status = yield* Schema.decodeUnknownEffect(statusSchema)({ seal: previous, slice, step: 'STATUS' });
    expect(yield* run(status)).toMatchObject({ outcome: 'CURRENT' });
    script.application = storeB;
    expect(yield* run(status)).toEqual({ outcome: 'STALE', step: 'STATUS' });
    expect(yield* run(patchPart(patchId, 0, true, [a, b], previous))).toEqual(refusal('PATCH', 'BASIS_CHANGED'));
    expect(store.builds.has(patchId)).toBe(false);
    expect(store.seals.size).toBe(1);
  }).pipe(withStandInDatabaseClock),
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
const delegatedPorts = (issuedRevision: string, answers: DiscoveryClassificationsResponse[] = []) => {
  const acquired: Parameters<Ports['acquire']>[0][] = [];
  const executed: { readonly credential: string; readonly payload: unknown }[] = [];
  const returned: DiscoveryClassificationsResponse[] = [];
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
        const answer = answers.shift() ?? ({ _tag: 'COVERED' } as const);
        returned.push(answer);
        return answer;
      }),
    sliceBasis: (payload, credential) =>
      Effect.sync(() => {
        executed.push({ credential, payload });
        return { basis: sliceBasis(sliceKey), outcome: 'ELIGIBLE_PROJECTION_BASIS' as const };
      }),
  };
  return { acquired, executed, ports, returned };
};

it('declares exactly the delegated build calls, relayed from the Search build workload without a worker', () => {
  const decodeReviewed = Schema.decodeUnknownSync(Schema.fromJsonString(OntosRegisteredWorkloadCallSchema));
  const decodeBuilt = Schema.decodeUnknownSync(OntosRegisteredWorkloadCallSchema);
  const reviewed = REVIEWED_REGISTERED_WORKLOAD_CALLS.assortment
    .map((row) => decodeReviewed(row))
    .filter(({ workloadKey }) => workloadKey === 'commerce.assortment.discovery-build-facts');
  // The Guest build's Catalog and Guest basis calls, and a company build's own B2B basis call; a company build's
  // Catalog call is the Guest build's registration.
  const actual = [...guestBuildWorkloadCalls, ...counterpartyBuildWorkloadCalls].map((row) =>
    canonicalRegisteredWorkloadCall(decodeBuilt(row)),
  );
  expect(reviewed).toHaveLength(3);
  expect(actual.toSorted()).toEqual(reviewed.map(canonicalRegisteredWorkloadCall).toSorted());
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
    expect(yield* owners.sliceBasis(slice)).toMatchObject({
      basis: { basisKey: sliceKey, storefrontApplicationId: storeA, tuple: { storefrontAppId: slice.storefrontAppId } },
    });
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

const observed = (ids: readonly string[]): DiscoveryClassificationsResponse => ({
  _tag: 'OBSERVED',
  observations: ids.map((id) => observation(id)),
});
const verification = (ids: readonly string[]) => ({ _tag: 'VERIFY', observations: ids.map((id) => observation(id)) });

it.effect('uses the delegated owner adapter to require a terminal cover and complete impact range', () =>
  Effect.gen(function* adapterAttestations() {
    const { run, store } = yield* harness();
    const impacted = { _tag: 'IMPACTED', productRefs: [product(a), product(b)] } as const;
    const current = delegatedPorts(compositionRevision, [
      { _tag: 'COVERED' },
      observed([a]),
      { _tag: 'CURRENT' },
      { _tag: 'NOT_COVERED' },
      { _tag: 'COVERED' },
      fenceObserved,
      fenceObserved,
      impacted,
      observed([a]),
      { _tag: 'CURRENT' },
      impacted,
      observed([a, b]),
      { _tag: 'CURRENT' },
    ]);
    const owners = guestBuildOwnerCalls(verifiedScope, current.ports);
    const evaluate = (request: GuestCoverageBuildRequest) => run(request, owners, undefined, verifiedScope);
    yield* evaluate(begin);
    expect(yield* evaluate(stagedRoot)).toMatchObject({ includedProductRefs: [product(a)], outcome: 'STAGED' });
    expect(yield* evaluate(emptyTerminal)).toEqual(refusal('PAGE', 'BUILD_INCONSISTENT'));
    expect(yield* evaluate(sealRequest(2))).toEqual(refusal('SEAL', 'COVER_INCOMPLETE'));
    expect(store.pages).toHaveLength(1);
    expect(store.seals.size).toBe(0);
    expect(yield* evaluate(emptyTerminal)).toMatchObject({ includedProductRefs: [], outcome: 'STAGED' });
    const sealed = yield* evaluate(sealRequest(2));
    expect(sealed.outcome).toBe('SEALED');
    if (sealed.outcome !== 'SEALED') {
      return;
    }
    const previous = { digest: sealed.seal.digest, setId: sealed.seal.setId };
    expect(yield* evaluate(patchPart(patchId, 0, true, [a], previous))).toEqual(refusal('PATCH', 'COVER_INCOMPLETE'));
    expect(store.seals.size).toBe(1);
    expect(yield* evaluate(patchPart(otherPatchId, 0, true, [a, b], previous))).toMatchObject({
      includedProductRefs: [product(a), product(b)],
      outcome: 'SEALED',
    });
    const coverSuffix = {
      _tag: 'COVER',
      basis: catalogStart,
      interval: { _tag: 'AFTER', afterProductId: a },
      productRefs: [],
      terminal: true,
    };
    const impactRequest = { _tag: 'IMPACTED', basis: catalogNext, previousBasis: catalogStart };
    const observationRequest = (ids: readonly string[]) => ({
      _tag: 'OBSERVE',
      effectiveAt: DateTime.makeUnsafe(at),
      productRefs: ids.map(product),
    });
    const fence = { _tag: 'OBSERVE_FENCE' };
    expect(current.executed.map(({ payload }) => payload)).toEqual([
      slice,
      {
        _tag: 'COVER',
        basis: catalogStart,
        interval: { _tag: 'ROOT', throughProductId: a },
        productRefs: [product(a)],
        terminal: false,
      },
      slice,
      observationRequest([a]),
      slice,
      verification([a]),
      coverSuffix,
      slice,
      coverSuffix,
      slice,
      fence,
      slice,
      fence,
      slice,
      slice,
      impactRequest,
      observationRequest([a]),
      slice,
      verification([a]),
      slice,
      impactRequest,
      observationRequest([a, b]),
      slice,
      verification([a, b]),
    ]);
    expect(current.returned).toEqual([
      { _tag: 'COVERED' },
      observed([a]),
      { _tag: 'CURRENT' },
      { _tag: 'NOT_COVERED' },
      { _tag: 'COVERED' },
      fenceObserved,
      fenceObserved,
      impacted,
      observed([a]),
      { _tag: 'CURRENT' },
      impacted,
      observed([a, b]),
      { _tag: 'CURRENT' },
    ]);
    expect(current.acquired).toHaveLength(current.executed.length);
    expect(current.executed.map(({ credential }) => credential)).toEqual(
      current.acquired.map((_request, index) => `Bearer assertion-${index + 1}`),
    );
    const mismatched = delegatedPorts('d'.repeat(64));
    const refused = guestBuildOwnerCalls(verifiedScope, mismatched.ports);
    expect(yield* Effect.flip(run(stagedRoot, refused, undefined, verifiedScope))).toBeInstanceOf(
      GuestBuildOwnerUnavailable,
    );
    expect(mismatched.acquired).toHaveLength(1);
    expect(mismatched.executed).toHaveLength(0);
  }).pipe(withStandInDatabaseClock),
);

const strictOwnerTransport = Effect.fnUntraced(function* strictOwnerTransport(owner: 'Customer Context' | 'Catalog') {
  const { run, store } = yield* harness();
  const { acquire } = delegatedPorts(compositionRevision).ports;
  const clients = guestBuildOwnerCalls(verifiedScope, {
    acquire,
    classifications: executeDiscoveryClassificationsWithAuthorization,
    sliceBasis: executeGuestDiscoverySliceBasisWithAuthorization,
  });
  const basis = yield* Schema.encodeEffect(GuestDiscoverySliceBasisResponseSchema.members[0].fields.basis)(
    sliceBasis(sliceKey),
  );
  const basisAnswer = { basis, outcome: 'ELIGIBLE_PROJECTION_BASIS' };
  const covered = { _tag: 'COVERED' };
  const malformedCcc = {
    ...basisAnswer,
    basis: { ...basis, tuple: { ...basis.tuple, principalId: scope.principalId } },
  };
  let malformed = true;
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    expect(request.headers.get('authorization')).toMatch(/^Bearer assertion-/u);
    if (new URL(request.url).hostname !== 'catalog.example') {
      return Promise.resolve(Response.json(malformed && owner === 'Customer Context' ? malformedCcc : basisAnswer));
    }
    return request.json().then((payload: { _tag: string }) =>
      Match.value(payload).pipe(
        Match.tag('COVER', () =>
          Response.json(malformed && owner === 'Catalog' ? { ...covered, unexpected: true } : covered),
        ),
        Match.tag('OBSERVE_FENCE', () => Response.json(fenceObserved)),
        Match.orElse(() => new Response(null, { status: 500 })),
      ),
    );
  };
  const evaluate = (request: GuestCoverageBuildRequest) =>
    run(request, clients, undefined, verifiedScope).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  if (owner === 'Customer Context') {
    const invalid = yield* Effect.exit(evaluate(begin));
    expect(Exit.isFailure(invalid)).toBe(true);
    expect(store.builds.size).toBe(0);
    malformed = false;
    expect(yield* evaluate(begin)).toMatchObject({ outcome: 'STARTED' });
  } else {
    expect(yield* evaluate(begin)).toMatchObject({ outcome: 'STARTED' });
    const invalid = yield* Effect.exit(evaluate(emptyRoot));
    expect(Exit.isFailure(invalid)).toBe(true);
    expect(store.pages).toHaveLength(0);
    malformed = false;
    expect(yield* evaluate(emptyRoot)).toMatchObject({ outcome: 'STAGED' });
    expect(store.pages).toHaveLength(1);
  }
});

it.effect('never begins a build on Customer Context material without a valid owner application UUID', () =>
  Effect.gen(function* invalidOwnerApplication() {
    const { run, store } = yield* harness();
    const { acquire } = delegatedPorts(compositionRevision).ports;
    const clients = guestBuildOwnerCalls(verifiedScope, {
      acquire,
      classifications: executeDiscoveryClassificationsWithAuthorization,
      sliceBasis: executeGuestDiscoverySliceBasisWithAuthorization,
    });
    const { storefrontApplicationId: _omitted, ...withoutApplication } = sliceBasisWire(sliceKey);
    type WireBasis = Partial<ReturnType<typeof sliceBasisWire>>;
    const answers: readonly WireBasis[] = [
      withoutApplication,
      sliceBasisWire(sliceKey, undefined, storeA.toUpperCase()),
      sliceBasisWire(sliceKey, undefined, slice.storefrontAppId),
    ];
    const evaluate = (basis: WireBasis) =>
      run(begin, clients, undefined, verifiedScope).pipe(
        Effect.provideService(FetchHttpClient.Fetch, () =>
          Promise.resolve(Response.json({ basis, outcome: 'ELIGIBLE_PROJECTION_BASIS' })),
        ),
        Effect.exit,
      );
    yield* Effect.forEach(
      answers,
      Effect.fnUntraced(function* refuseMaterial(basis) {
        expect(Exit.isFailure(yield* evaluate(basis))).toBe(true);
      }),
      { discard: true },
    );
    expect(store.builds.size).toBe(0);
    const accepted = yield* evaluate(sliceBasisWire(sliceKey, undefined, storeB));
    expect(Exit.isSuccess(accepted)).toBe(true);
    if (Exit.isSuccess(accepted)) {
      expect(accepted.value).toMatchObject({ outcome: 'STARTED' });
    }
    expect(store.builds.get(buildId)).toMatchObject({ storefrontApplicationId: storeB });
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects a raw Customer Context tuple with an unknown key before writing a build', () =>
  strictOwnerTransport('Customer Context').pipe(withStandInDatabaseClock),
);

it.effect('rejects a raw Catalog verdict with an unknown key before writing a PAGE', () =>
  strictOwnerTransport('Catalog').pipe(withStandInDatabaseClock),
);

it.effect('observes the Catalog build fence with a fresh assertion and accepts only fence answers', () =>
  Effect.gen(function* delegatedFence() {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
    const unavailable = { _tag: 'UNAVAILABLE' } as const;
    const { acquired, executed, ports } = delegatedPorts(compositionRevision, [fenceObserved, unavailable]);
    const owners = guestBuildOwnerCalls(verifiedScope, ports);
    const answers = yield* Effect.all([owners.observeFence(), owners.observeFence(), owners.observeFence()], {
      concurrency: 1,
    });
    expect(answers).toEqual([fenceObserved, unavailable, unavailable]);
    expect(acquired.map(({ audience, subject }) => ({ audience, subject }))).toEqual(
      Array.from({ length: 3 }, () => ({
        audience: 'catalog',
        subject: {
          _tag: 'RegisteredAssertion',
          declarationKey: 'commerce.catalog.discovery-classifications.read',
          operationRequirementKey: 'commerce.assortment.requirement.guest-build-classifications',
          scope: verifiedScope,
        },
      })),
    );
    expect(executed).toEqual(
      [1, 2, 3].map((number) => ({ credential: `Bearer assertion-${number}`, payload: { _tag: 'OBSERVE_FENCE' } })),
    );
  }),
);
