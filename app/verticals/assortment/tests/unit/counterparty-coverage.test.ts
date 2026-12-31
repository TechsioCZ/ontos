import {
  CounterpartyCoverageBuildRequestSchema,
  CounterpartyCoverageVerifyRequestSchema,
} from '@app/assortment-contracts/counterparty-discovery-coverage';
import type {
  CounterpartyCoverageBuildRequest,
  CounterpartyCoverageVerifyRequest,
} from '@app/assortment-contracts/counterparty-discovery-coverage';
import {
  GuestCoverageBuildRequestSchema,
  GuestCoverageProductRefSchema,
  GuestCoverageSealSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type {
  GuestCoveragePageIntervalSchema,
  GuestCoverageSeal,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { DiscoveryClassificationObservationSchema } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  CounterpartyStorefrontDiscoveryContextSchema,
  SignedInStorefrontDiscoveryContextSchema,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { SignedInStorefrontDiscoveryContextResponse } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Exit, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  OperationalScopeTransaction,
  installOperationalScopeFromTransactionService,
} from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';

import type {
  CoverageSliceAnswer,
  GuestBuildCoverAnswer,
  GuestBuildOwnerCalls,
} from '../../src/adapters/guest-build-owner-calls.ts';
import { verifyCounterpartyCoverage } from '../../src/services/counterparty-coverage-verification.ts';
import type { CoverageSlice } from '../../src/services/coverage-audience.ts';
import type { DecisionSetReadTransaction } from '../../src/services/decision-set-reader.ts';
import {
  decideCompanyPublication,
  resolveCounterpartyBuildCoverageWith,
  resolveGuestBuildCoverageWith,
} from '../../src/services/guest-coverage-evaluator.ts';
import type { GuestBuildTransact } from '../../src/services/guest-coverage-evaluator.ts';
import { GuestCoverageRepository } from '../../src/services/guest-coverage-set.repository.ts';
import type {
  CoverageBuildRow,
  CoverageMemberRow,
  CoveragePageRow,
  CoverageSealRow,
} from '../../src/services/guest-coverage-set.repository.ts';
import type { CounterpartyVerificationOwnerReads } from '../../src/services/counterparty-coverage-verification.ts';
import { readCompanyVerificationSnapshot } from '../../src/services/guest-coverage-verification-snapshot.ts';
import { assortmentMeaningFingerprint } from '../../src/services/policy-administration.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (sequence: number) => `018f8b4e-35a2-7b51-8d56-${String(sequence).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const foreignTenantId = id(3);
const marketId = id(4);
/** The Storefront Registry application Customer Context attests for the B2B storefront. */
const storefrontApplicationId = id(5);
const storefrontAppId = 'shop-b2b';
const companyA = id(6);
const companyB = id(7);
const languageTag = 'cs-CZ';
const at = '2026-09-22T10:00:00.000Z';
const policyEpoch = '12';
const classificationRevision = 'assignments:3;hierarchy:2';
const sliceKey = `v1:${'a'.repeat(64)}`;
const buildJob = 'commerce.search.run-search-projection-work';

const scope: OperationalScope = {
  authContextRef: `job:${buildJob}:run:${id(8)}`,
  authMethod: 'system',
  correlationId: 'test-counterparty-build',
  legalEntityId,
  principalId: id(9),
  tenantId,
};

const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: id(10),
  inventoryEpoch: '1',
  locale: languageTag,
  schemaVersion: '1',
  sourceEpoch: '7',
  tenantId,
});
const catalogStamp = catalogSearchBasisStamp(catalogBasis);

const product = (resourceId: string) =>
  Schema.decodeUnknownSync(GuestCoverageProductRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });
/** P1 is shared, P2 belongs to company A only, P3 to company B only, P4 to a Customer Group only. */
const p1 = id(101);
const p2 = id(102);
const p3 = id(103);
const p4 = id(104);

const sliceOf = (counterpartyId: string) =>
  ({ channel: 'B2B', counterpartyId, languageTag, marketId, storefrontAppId }) as const;

const sliceBasis = {
  basisKey: sliceKey,
  interval: {},
  storefrontApplicationId,
  tuple: { channel: 'B2B', languageTag, marketId, sellingLegalEntityId: legalEntityId, storefrontAppId, tenantId },
} as const;

const observation = (resourceId: string) =>
  Schema.decodeUnknownSync(DiscoveryClassificationObservationSchema)({
    completeness: {
      observedAt: at,
      ownerRevision: classificationRevision,
      scope: {
        declaredScopeRef: `tenant-category-classification:${tenantId}`,
        kind: 'SAFELY_BROADER_SCOPE',
        predicateRef: `product-classification:${tenantId}:${resourceId}:effective-at:${at}`,
      },
    },
    effectiveAt: at,
    facts: { ancestors: [], directCategories: [], revision: { assignments: 3, hierarchy: 2 } },
    observedAt: at,
    productRef: product(resourceId),
  });

const [beginSchema, pageSchema, , sealSchema, statusSchema] = CounterpartyCoverageBuildRequestSchema.members;
const beginFor = (buildId: string, counterpartyId: string) =>
  Schema.decodeUnknownSync(beginSchema)({
    buildId,
    buildVersion: 1,
    catalogBasis: catalogStamp,
    slice: sliceOf(counterpartyId),
    step: 'BEGIN',
  });
const pageFor = (
  buildId: string,
  pageOrdinal: number,
  interval: typeof GuestCoveragePageIntervalSchema.Encoded,
  productIds: readonly string[],
) =>
  Schema.decodeUnknownSync(pageSchema)({
    buildId,
    catalogBasis: catalogStamp,
    interval,
    pageOrdinal,
    productRefs: productIds.map(product),
    step: 'PAGE',
  });
const sealFor = (buildId: string, pageCount: number, throughProductId: string) =>
  Schema.decodeUnknownSync(sealSchema)({
    buildId,
    catalogBasis: catalogStamp,
    pageCount,
    step: 'SEAL',
    throughProductId,
  });

/** Transaction-local coverage rows, as in the Guest store tests. */
const memoryStore = () => {
  const builds = new Map<string, CoverageBuildRow>();
  const pages: CoveragePageRow[] = [];
  const members: CoverageMemberRow[] = [];
  const seals = new Map<string, CoverageSealRow>();
  const recordedAt = DateTime.toDateUtc(DateTime.makeUnsafe(at));
  const coverageScope = { legalEntityId, tenantId };
  const buildPages = (buildId: string) =>
    pages.filter((row) => row.buildId === buildId).toSorted((left, right) => left.pageOrdinal - right.pageOrdinal);
  const repo = GuestCoverageRepository.of({
    build: (buildId) => Effect.sync(() => builds.get(buildId)),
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
    latestPage: (buildId) => Effect.sync(() => buildPages(buildId).at(-1)),
    members: (buildId) => Effect.sync(() => members.filter((row) => row.buildId === buildId)),
    page: (buildId, ordinal) =>
      Effect.sync(() => buildPages(buildId).find(({ pageOrdinal }) => pageOrdinal === ordinal)),
    pageMembers: (buildId, ordinal, productIds) =>
      Effect.sync(() => {
        const requested = new Set(productIds);
        return members.filter(
          (row) => row.buildId === buildId && row.pageOrdinal === ordinal && requested.has(row.productRef),
        );
      }),
    pages: (buildId) => Effect.sync(() => buildPages(buildId)),
    read: (identity, productIds) =>
      Effect.sync(() => {
        const found = [...seals.values()].find((row) => row.setId === identity.setId && row.digest === identity.digest);
        const build = found === undefined ? undefined : builds.get(found.buildId);
        if (found === undefined || build === undefined) {
          return [];
        }
        const requested = new Set(productIds);
        const included = members.filter((row) => row.buildId === found.buildId && requested.has(row.productRef));
        return included.length === 0
          ? [{ build, member: null, seal: found }]
          : included.map((member) => ({ build, member, seal: found }));
      }),
    scope: coverageScope,
    seal: (buildId) => Effect.sync(() => seals.get(buildId)),
  });
  return { builds, members, pages, repo, seals };
};

/** One Binding as the ordinary reader selects it. */
const binding = (
  sequence: number,
  selector: { readonly kind: 'ALL' } | { readonly kind: 'PRODUCT'; readonly productId: string },
  audience:
    | { readonly kind: 'SHARED' }
    | { readonly counterpartyId: string; readonly kind: 'SUBJECT' }
    | { readonly kind: 'COMMERCE_CUSTOMER_GROUP' },
  effect: 'ALLOW' | 'DENY' = 'ALLOW',
) => ({
  bindingEnd: null,
  bindingId: id(sequence),
  bindingKind: audience.kind,
  channelResourceId: 'B2B',
  customerGroupResourceId: audience.kind === 'COMMERCE_CUSTOMER_GROUP' ? id(sequence + 3) : null,
  effectiveFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-22T09:00:00.000Z')),
  legalEntityId,
  marketResourceId: null,
  revisionEffect: effect,
  revisionId: id(sequence + 1),
  revisionNumber: 1,
  revisionPurpose: 'VISIBILITY',
  selectorKind: selector.kind,
  selectorOwnerModuleId: selector.kind === 'PRODUCT' ? 'commerce.catalog' : null,
  selectorResourceId: selector.kind === 'PRODUCT' ? selector.productId : null,
  selectorResourceType: selector.kind === 'PRODUCT' ? 'commerce.catalog.product' : null,
  semanticFingerprint: `rule-${sequence}`,
  stableRuleId: id(sequence + 2),
  stableRuleRetiredAt: null,
  storefrontResourceId: null,
  subjectKind: audience.kind === 'SUBJECT' ? 'COUNTERPARTY' : null,
  subjectResourceId: audience.kind === 'SUBJECT' ? audience.counterpartyId : null,
  tenantId,
});
type BindingRow = ReturnType<typeof binding>;

/** A Closed Boundary of one Counterparty admitting exactly the given Products, as the boundary reader selects it. */
const boundaryRows = (counterpartyId: string, admittedProductIds: readonly string[]) => {
  const entries = admittedProductIds.map((productId) => ({ kind: 'PRODUCT', productRef: product(productId) }));
  return admittedProductIds.map((productId, ordinal) => ({
    admissionSetId: id(301),
    boundaryId: id(302),
    channelResourceId: 'B2B',
    collectionCompleteness: 'COMPLETE',
    collectionContentHash: assortmentMeaningFingerprint({ entries }),
    collectionMemberCount: entries.length,
    collectionPurpose: 'VISIBILITY',
    collectionRevisionId: id(303),
    effectiveFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-22T09:00:00.000Z')),
    effectiveTo: null,
    entryKind: 'PRODUCT',
    entryOwnerModuleId: 'commerce.catalog',
    entryResourceId: productId,
    entryResourceType: 'commerce.catalog.product',
    legalEntityId,
    marketResourceId: null,
    ordinal,
    semanticFingerprint: 'boundary',
    setKind: 'ENTRIES',
    storefrontResourceId: null,
    subjectKind: 'COUNTERPARTY',
    subjectResourceId: counterpartyId,
  }));
};

/** What the Counterparty policy window reads find; nothing unless a test states it. */
interface PolicyWindow {
  /** The first later end fact of any Binding of the seller. */
  readonly bindingEndAt?: DateTime.Utc;
  /** A Current Counterparty SUBJECT Binding or Closed Boundary of the seller that exact SQL cannot compare. */
  readonly incomparable?: 'BINDING' | 'BOUNDARY';
  /** The first later retirement of any Rule of the tenant. */
  readonly ruleRetiredAt?: DateTime.Utc;
}

interface Policy {
  bindings: readonly BindingRow[];
  boundaries: Readonly<Record<string, readonly ReturnType<typeof boundaryRows>[number][]>>;
  epoch: string;
  window?: PolicyWindow;
}

/** The window read of one statement: the comparability guards (`!~`) and the first-later-instant reads (`limit`). */
const windowRows = (statement: string, window: PolicyWindow | undefined): readonly object[] => {
  if (statement.includes('!~')) {
    const guarded = statement.includes('"assortment_closed_boundaries"') ? 'BOUNDARY' : 'BINDING';
    return window?.incomparable === guarded ? [{ id: id(990) }] : [];
  }
  let instant: DateTime.Utc | undefined;
  if (statement.includes('"assortment_applicability_binding_end_facts"')) {
    instant = window?.bindingEndAt;
  } else if (statement.includes('"assortment_rule_retirement_facts"')) {
    instant = window?.ruleRetiredAt;
  }
  return instant === undefined ? [] : [{ at: DateTime.toDateUtc(instant) }];
};

const instant = (value: Date | null) => (value === null ? null : value.toISOString());

/** The SHARED population exactly as the owner routine `read_guest_visibility_candidates` states it. */
const routineBinding = (row: BindingRow) => ({
  bindingEnd: instant(row.bindingEnd),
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
  stableRuleRetiredAt: instant(row.stableRuleRetiredAt),
  storefrontResourceId: row.storefrontResourceId,
});

/**
 * Only the SQL transport is scripted, and it answers what the WHERE clause asks for: the ordinary reader asks for SHARED
 * Bindings and the SUBJECT Bindings of exactly the bound Counterparty (and Customer Group Bindings only if it names
 * them), the boundary reader for the Boundaries of exactly that Counterparty. The window reads find what `window` states.
 */
const policyTransaction = Effect.fnUntraced(function* makePolicyTransaction(policy: Policy) {
  const connection = testSqlConnection((statement, params) =>
    Effect.sync(() => {
      if (statement.includes('!~') || statement.includes('limit')) {
        return windowRows(statement, policy.window);
      }
      const bound = new Set(params);
      if (statement.includes('assortment_closed_boundaries')) {
        return Object.entries(policy.boundaries).flatMap(([counterpartyId, rows]) =>
          bound.has(counterpartyId) ? rows : [],
        );
      }
      return policy.bindings.filter(
        (row) =>
          row.bindingKind === 'SHARED' ||
          (row.bindingKind === 'SUBJECT' && bound.has(row.subjectResourceId)) ||
          (row.bindingKind === 'COMMERCE_CUSTOMER_GROUP' && bound.has('COMMERCE_CUSTOMER_GROUP')),
      );
    }),
  );
  const pg = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Effect.provideContext(makeWithDefaults(), pg);
  const transaction: DecisionSetReadTransaction = {
    invoke: (routine) =>
      Effect.suspend(() =>
        Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(
          routine.name === 'lock_decision_set_fence'
            ? [{ generation: policy.epoch }]
            : [
                {
                  payload: {
                    bindings: policy.bindings.filter(({ bindingKind }) => bindingKind === 'SHARED').map(routineBinding),
                    generation: policy.epoch,
                  },
                },
              ],
        ).pipe(Effect.orDie),
      ),
    scope: { legalEntityId, tenantId },
    select: database.select.bind(database),
  };
  return transaction;
});

const coveredAnswer = (
  basis: string,
  interval: Parameters<GuestBuildOwnerCalls['coverPage']>[1],
  productRefs: Parameters<GuestBuildOwnerCalls['coverPage']>[2],
): GuestBuildCoverAnswer => {
  const end = interval.throughProductId === undefined ? {} : { throughProductId: interval.throughProductId };
  return {
    _tag: 'COVERED',
    cover: {
      catalogBasis: basis,
      interval:
        interval.kind === 'root'
          ? { _tag: 'ROOT', ...end }
          : { _tag: 'AFTER', afterProductId: interval.afterProductId, ...end },
      position:
        interval.terminal || interval.throughProductId === undefined
          ? { _tag: 'SUFFIX_EXHAUSTED' }
          : { _tag: 'MORE', cursor: { afterProductId: interval.throughProductId, basis: catalogBasis } },
      productRefs,
    },
  };
};

/** Customer Context attests the B2B storefront tuple; it names no Counterparty and never attests a Guest slice here. */
const sliceAnswer = (slice: CoverageSlice): CoverageSliceAnswer =>
  slice.channel === 'B2B' ? { _tag: 'ELIGIBLE', basis: sliceBasis } : { _tag: 'NOT_APPLICABLE' };

const owners: GuestBuildOwnerCalls = {
  coverPage: (basis, interval, productRefs) => Effect.succeed(coveredAnswer(basis, interval, productRefs)),
  impacted: () => Effect.succeed({ _tag: 'REBUILD' }),
  observe: (_effectiveAt, productRefs) =>
    Effect.succeed({ _tag: 'OBSERVED', observations: productRefs.map(({ resourceId }) => observation(resourceId)) }),
  observeFence: () => Effect.succeed({ _tag: 'FENCE_OBSERVED', classificationBasis: classificationRevision }),
  sliceBasis: (slice) => Effect.succeed(sliceAnswer(slice)),
  verify: () => Effect.succeed({ _tag: 'CURRENT' }),
};

const harness = Effect.fnUntraced(function* makeHarness(initial: Policy) {
  yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
  const store = memoryStore();
  const policy: Policy = { ...initial };
  const transact: GuestBuildTransact<DecisionSetReadTransaction> = (work) =>
    policyTransaction(policy).pipe(Effect.flatMap(work), Effect.scoped);
  const repositoryFor = () => Effect.succeed(store.repo);
  const run = (request: CounterpartyCoverageBuildRequest) =>
    resolveCounterpartyBuildCoverageWith(request, scope, owners, transact, repositoryFor);
  const runGuest = (request: Parameters<typeof resolveGuestBuildCoverageWith>[0]) =>
    resolveGuestBuildCoverageWith(request, scope, owners, transact, repositoryFor);
  /** BEGIN, every page in order, SEAL: the seal and the Products each page proved positive. */
  const sealCompany = Effect.fnUntraced(function* sealCompany(
    buildId: string,
    counterpartyId: string,
    pagesOfIds: readonly (readonly string[])[],
  ) {
    expect(yield* run(beginFor(buildId, counterpartyId))).toMatchObject({ outcome: 'STARTED' });
    const included: string[][] = [];
    for (const [ordinal, productIds] of pagesOfIds.entries()) {
      const last = ordinal === pagesOfIds.length - 1;
      const through = productIds.at(-1) ?? '';
      const interval: typeof GuestCoveragePageIntervalSchema.Encoded =
        ordinal === 0
          ? { kind: 'root', terminal: last, throughProductId: through }
          : {
              afterProductId: pagesOfIds[ordinal - 1]?.at(-1) ?? '',
              kind: 'after',
              terminal: last,
              throughProductId: through,
            };
      const staged = yield* run(pageFor(buildId, ordinal, interval, productIds));
      expect(staged).toMatchObject({ outcome: 'STAGED', pageOrdinal: ordinal });
      included.push(
        'includedProductRefs' in staged ? staged.includedProductRefs.map(({ resourceId }) => resourceId) : [],
      );
    }
    const sealed = yield* run(sealFor(buildId, pagesOfIds.length, pagesOfIds.at(-1)?.at(-1) ?? ''));
    expect(sealed).toMatchObject({ outcome: 'SEALED', step: 'SEAL' });
    if (sealed.step !== 'SEAL' || sealed.outcome !== 'SEALED') {
      return yield* Effect.die('The company set was not sealed');
    }
    return { included, seal: sealed.seal };
  });
  return { policy, run, runGuest, sealCompany, store };
});

const sharedAndOwn: Policy = {
  bindings: [
    binding(1000, { kind: 'PRODUCT', productId: p1 }, { kind: 'SHARED' }),
    binding(1010, { kind: 'PRODUCT', productId: p2 }, { counterpartyId: companyA, kind: 'SUBJECT' }),
    binding(1020, { kind: 'PRODUCT', productId: p3 }, { counterpartyId: companyB, kind: 'SUBJECT' }),
    binding(1030, { kind: 'PRODUCT', productId: p4 }, { kind: 'COMMERCE_CUSTOMER_GROUP' }),
  ],
  boundaries: {},
  epoch: policyEpoch,
};

const sealedIds = (store: ReturnType<typeof memoryStore>, buildId: string) =>
  store.members
    .filter((row) => row.buildId === buildId)
    .map(({ productRef }) => productRef)
    .toSorted();

it.effect("seals a company's own Product into that company's set only, and no Customer Group Product at all", () =>
  Effect.gen(function* ownProducts() {
    const { sealCompany, store } = yield* harness(sharedAndOwn);
    const a = yield* sealCompany(id(201), companyA, [[p1, p2, p3, p4]]);
    const b = yield* sealCompany(id(202), companyB, [[p1, p2, p3, p4]]);
    expect(a.included).toEqual([[p1, p2]]);
    expect(b.included).toEqual([[p1, p3]]);
    expect(sealedIds(store, id(201))).toEqual([p1, p2]);
    expect(sealedIds(store, id(202))).toEqual([p1, p3]);
    // Each set binds its company: the same Products, policy and bases never give two companies one seal.
    expect(a.seal.digest).not.toBe(b.seal.digest);
    expect(store.builds.get(id(201))).toMatchObject({ channel: 'B2B', counterpartyId: companyA });
    expect(store.builds.get(id(202))).toMatchObject({ channel: 'B2B', counterpartyId: companyB });
    expect(a.seal.policyEpoch).toBe(policyEpoch);
  }).pipe(withStandInDatabaseClock),
);

it.effect("drops a Product the company's own Closed Boundary does not admit", () =>
  Effect.gen(function* closedBoundary() {
    const { sealCompany, store } = yield* harness({
      ...sharedAndOwn,
      boundaries: { [companyA]: boundaryRows(companyA, [p1]) },
    });
    yield* sealCompany(id(201), companyA, [[p1, p2, p3]]);
    yield* sealCompany(id(202), companyB, [[p1, p2, p3]]);
    expect(sealedIds(store, id(201))).toEqual([p1]);
    expect(sealedIds(store, id(202))).toEqual([p1, p3]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('pages more than 30 Products and seals every one exactly once', () =>
  Effect.gen(function* paging() {
    const { run, sealCompany, store } = yield* harness({
      bindings: [binding(1000, { kind: 'ALL' }, { kind: 'SHARED' })],
      boundaries: {},
      epoch: policyEpoch,
    });
    const all = Array.from({ length: 35 }, (_, index) => id(500 + index));
    const pages = [all.slice(0, 30), all.slice(30)];
    const { included, seal } = yield* sealCompany(id(201), companyA, pages);
    expect(included.map((page) => page.length)).toEqual([30, 5]);
    // A page staged again (a retried worker) answers the same Products and stores none twice.
    expect(
      yield* run(
        pageFor(
          id(201),
          1,
          { afterProductId: all[29] ?? '', kind: 'after', terminal: true, throughProductId: all[34] ?? '' },
          pages[1] ?? [],
        ),
      ),
    ).toMatchObject({
      outcome: 'STAGED',
    });
    expect(sealedIds(store, id(201))).toEqual(all);
    expect(new Set(sealedIds(store, id(201))).size).toBe(35);
    expect(store.seals.get(id(201))).toMatchObject({ memberCount: 35, pageCount: 2, setId: seal.setId });
    // More than one page of Products never fits one page request.
    const oversized = {
      buildId: id(201),
      catalogBasis: catalogStamp,
      interval: { kind: 'root', terminal: true, throughProductId: all[30] },
      pageOrdinal: 0,
      productRefs: all.slice(0, 31).map((resourceId) => ({ ...product(resourceId) })),
      step: 'PAGE',
    };
    expect(Exit.isFailure(Schema.decodeUnknownExit(pageSchema)(oversized))).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

it.effect('never lets the Guest entrypoint continue, read or reuse a company set', () =>
  Effect.gen(function* audiences() {
    const { run, runGuest, sealCompany } = yield* harness(sharedAndOwn);
    const { seal } = yield* sealCompany(id(201), companyA, [[p1, p2]]);
    const [, guestPage, , guestSeal, guestStatus] = GuestCoverageBuildRequestSchema.members;
    const reference = { digest: seal.digest, setId: seal.setId };
    expect(
      yield* runGuest(
        yield* Schema.decodeUnknownEffect(guestPage)({
          buildId: id(201),
          catalogBasis: catalogStamp,
          interval: { kind: 'root', terminal: true, throughProductId: p2 },
          pageOrdinal: 0,
          productRefs: [product(p1), product(p2)],
          step: 'PAGE',
        }),
      ),
    ).toEqual({ outcome: 'REJECTED', reason: 'BUILD_UNKNOWN', step: 'PAGE' });
    expect(
      yield* runGuest(
        yield* Schema.decodeUnknownEffect(guestSeal)({
          buildId: id(201),
          catalogBasis: catalogStamp,
          pageCount: 1,
          step: 'SEAL',
          throughProductId: p2,
        }),
      ),
    ).toEqual({ outcome: 'REJECTED', reason: 'BUILD_UNKNOWN', step: 'SEAL' });
    expect(
      yield* runGuest(
        yield* Schema.decodeUnknownEffect(guestStatus)({
          seal: reference,
          slice: { channel: 'B2C', languageTag, marketId, storefrontAppId },
          step: 'STATUS',
        }),
      ),
    ).toEqual({ outcome: 'UNVERIFIABLE', step: 'STATUS' });
    // The company's own STATUS is CURRENT; the same seal asked for another company is UNVERIFIABLE.
    expect(
      yield* run(
        yield* Schema.decodeUnknownEffect(statusSchema)({ seal: reference, slice: sliceOf(companyA), step: 'STATUS' }),
      ),
    ).toMatchObject({
      outcome: 'CURRENT',
    });
    expect(
      yield* run(
        yield* Schema.decodeUnknownEffect(statusSchema)({ seal: reference, slice: sliceOf(companyB), step: 'STATUS' }),
      ),
    ).toEqual({
      outcome: 'UNVERIFIABLE',
      step: 'STATUS',
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('reports STALE once any Assortment policy change follows the seal', () =>
  Effect.gen(function* statusAfterPolicyChange() {
    const { policy, run, sealCompany } = yield* harness(sharedAndOwn);
    const { seal } = yield* sealCompany(id(201), companyA, [[p1, p2]]);
    policy.epoch = '13';
    expect(
      yield* run(
        yield* Schema.decodeUnknownEffect(statusSchema)({
          seal: { digest: seal.digest, setId: seal.setId },
          slice: sliceOf(companyA),
          step: 'STATUS',
        }),
      ),
    ).toEqual({ outcome: 'STALE', step: 'STATUS' });
  }).pipe(withStandInDatabaseClock),
);

// Verification for a buyer: the admission, Catalog and the owner snapshot routine are scripted, the decision is real.

const discoveryProof = `ccc:discovery:v1:${'a'.repeat(16)}.${'b'.repeat(24)}`;
const admission = (
  counterpartyId: string,
  overrides: Partial<Record<'marketId' | 'nextApplicabilityBoundary' | 'tenantId', string>> = {},
) =>
  Schema.decodeUnknownSync(CounterpartyStorefrontDiscoveryContextSchema)({
    channel: 'B2B',
    evaluatedAt: at,
    evidenceRef: `v1:${'c'.repeat(64)}`,
    languageTag,
    marketId,
    // Customer Context's live B2B basis of the admitted tuple: the basis the company set was sealed on.
    materialBasis: {
      ...sliceBasis,
      revisions: {
        marketAssociationId: id(402),
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: id(403),
        registryOwnerRevision: 'registry-revision-1',
      },
    },
    nextApplicabilityBoundary: '2026-09-22T11:00:00.000Z',
    principalId: id(400),
    sellingLegalEntityId: legalEntityId,
    storefrontAppId,
    storefrontApplicationId,
    subject: { counterpartyId, kind: 'COUNTERPARTY', profileId: id(401) },
    tenantId,
    ...overrides,
  });

const iso = (value: Date) => value.toISOString();

const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authContextRef: 'job:counterparty-coverage-verification:run:1',
  authMethod: 'system',
  principalId: id(9),
  tenantId,
});

/** The scoped verification routine and the bounded lookup of all members under the seal. */
const snapshotTransaction = Effect.fnUntraced(function* makeSnapshotTransaction(
  payload: Schema.Json,
  ids: readonly string[],
  memberCount: number,
) {
  const connection = testSqlConnection(() => Effect.succeed(ids.map((productId) => ({ id: productId, memberCount }))));
  const pg = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Effect.provideContext(makeWithDefaults(), pg);
  return yield* installOperationalScopeFromTransactionService({
    ...principal,
    correlationId: 'counterparty-coverage-verification',
    legalEntityId,
    tenantId,
  }).pipe(
    Effect.provideService(OperationalScopeTransaction, {
      delete: database.delete.bind(database),
      insert: database.insert.bind(database),
      install: () => Effect.succeed('session_setting' as const),
      scopedRoutineInvoker: () => ({
        invoke: (routine) =>
          Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ payload }]).pipe(Effect.orDie),
      }),
      select: database.select.bind(database),
      update: database.update.bind(database),
      verify: Effect.succeed(Option.some({ legal_entity_id: legalEntityId, tenant_id: tenantId })),
    }),
  );
});

const verificationPayload = (
  store: ReturnType<typeof memoryStore>,
  seal: GuestCoverageSeal,
  productIds: readonly string[],
  generation: string,
) => {
  const row = [...store.seals.values()].find(({ setId }) => setId === seal.setId);
  const requested = new Set(productIds);
  const build = row === undefined ? undefined : store.builds.get(row.buildId);
  if (row === undefined || build === undefined) {
    return { generation, sealed: null };
  }
  return {
    generation,
    sealed: {
      build: {
        buildId: build.buildId,
        channel: build.channel,
        counterpartyId: build.counterpartyId,
        languageTag: build.languageTag,
        legalEntityId: build.legalEntityId,
        marketId: build.marketId,
        storefrontAppId: build.storefrontAppId,
        storefrontApplicationId: build.storefrontApplicationId,
        tenantId: build.tenantId,
      },
      members: store.members
        .filter((member) => member.buildId === row.buildId && requested.has(member.productRef))
        .map((member) => ({
          buildId: member.buildId,
          classificationBasis: member.classificationBasis,
          coverageRef: member.coverageRef,
          pageOrdinal: member.pageOrdinal,
          policyEpoch: member.policyEpoch,
          productRef: member.productRef,
          sliceBasisKey: member.sliceBasisKey,
          tenantId: member.tenantId,
          validFrom: iso(member.validFrom),
          validUntil: iso(member.validUntil),
        })),
      seal: {
        buildId: row.buildId,
        catalogBasis: row.catalogBasis,
        classificationBasis: row.classificationBasis,
        digest: row.digest,
        policyEpoch: row.policyEpoch,
        setId: row.setId,
        sliceBasisKey: row.sliceBasisKey,
        validFrom: iso(row.validFrom),
        validUntil: iso(row.validUntil),
      },
    },
  };
};

const verifier = (
  store: ReturnType<typeof memoryStore>,
  options: {
    readonly admitted?: SignedInStorefrontDiscoveryContextResponse;
    readonly generation?: string;
    readonly live?: Policy;
    readonly memberCount?: number;
  } = {},
) => ({
  admit: () =>
    Effect.succeed<SignedInStorefrontDiscoveryContextResponse>(
      options.admitted ?? { context: admission(companyA), outcome: 'ADMITTED' },
    ),
  classificationFence: () =>
    Effect.succeed({ classificationBasis: classificationRevision, searchBasis: 'CURRENT' as const }),
  decide: ((basis, company, time, refs) =>
    options.live === undefined
      ? Effect.succeedNone
      : policyTransaction(options.live).pipe(
          Effect.flatMap((transaction) => decideCompanyPublication(transaction, basis, company, time, refs)),
          Effect.scoped,
          Effect.orDie,
        )) satisfies CounterpartyVerificationOwnerReads<never>['decide'],
  snapshot: (seal: GuestCoverageSeal, productIds: readonly string[]) => {
    const record = [...store.seals.values()].find(({ setId }) => setId === seal.setId);
    const ids = record === undefined || options.live === undefined ? [] : sealedIds(store, record.buildId);
    return snapshotTransaction(
      verificationPayload(
        store,
        seal,
        options.live === undefined ? productIds : ids,
        options.generation ?? policyEpoch,
      ),
      ids,
      options.memberCount ?? record?.memberCount ?? 0,
    ).pipe(
      Effect.flatMap((transaction) => readCompanyVerificationSnapshot(transaction, seal, productIds)),
      Effect.scoped,
      Effect.orDie,
    );
  },
});

const verifyRequest = (
  seal: GuestCoverageSeal,
  counterpartyId: string,
  productIds: readonly string[],
  productTenantId = tenantId,
): CounterpartyCoverageVerifyRequest =>
  Schema.decodeUnknownSync(CounterpartyCoverageVerifyRequestSchema)({
    channel: 'B2B',
    counterpartyId,
    discoveryProof,
    languageTag,
    marketId,
    productRefs: productIds.map((resourceId) => ({
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType: 'commerce.catalog.product',
      tenantId: productTenantId,
    })),
    seal: Schema.encodeSync(GuestCoverageSealSchema)(seal),
  });

const actor = { legalEntityId, storefrontAppId, tenantId, trustedStorefrontResourceId: storefrontApplicationId };

it.effect('verifies a company set CURRENT for its own admitted buyer, and fails closed once the policy moved', () =>
  Effect.gen(function* verifyCurrent() {
    const { sealCompany, store } = yield* harness(sharedAndOwn);
    const { seal } = yield* sealCompany(id(201), companyA, [[p1, p2, p3]]);
    expect(
      yield* verifyCounterpartyCoverage(verifyRequest(seal, companyA, [p1, p2]), actor, verifier(store)),
    ).toMatchObject({
      status: 'CURRENT',
    });
    // A zero-hit answer is an answer about the whole set.
    expect(yield* verifyCounterpartyCoverage(verifyRequest(seal, companyA, []), actor, verifier(store))).toMatchObject({
      status: 'CURRENT',
    });
    // A Product the set does not prove for this company is never served under it.
    expect(yield* verifyCounterpartyCoverage(verifyRequest(seal, companyA, [p3]), actor, verifier(store))).toEqual({
      status: 'STALE',
    });
    // An epoch alone cannot establish a live subset.
    expect(
      yield* verifyCounterpartyCoverage(
        verifyRequest(seal, companyA, [p1, p2]),
        actor,
        verifier(store, { generation: '13' }),
      ),
    ).toEqual({ status: 'STALE' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('proves a whole company withdrawal even on an empty page, refusing additions and a racing epoch', () =>
  Effect.gen(function* verifyWithdrawal() {
    const { sealCompany, store } = yield* harness(sharedAndOwn);
    const { seal } = yield* sealCompany(id(201), companyA, [[p1, p2, p3]]);
    const denied = binding(1100, { kind: 'PRODUCT', productId: p1 }, { kind: 'SHARED' }, 'DENY');
    const live = { ...sharedAndOwn, bindings: [denied, ...sharedAndOwn.bindings.slice(1)], epoch: '13' };
    const run = (policy: Policy) =>
      verifyCounterpartyCoverage(
        verifyRequest(seal, companyA, []),
        actor,
        verifier(store, { generation: '13', live: policy }),
      );
    expect(yield* run(live)).toMatchObject({
      eligible: [{ resourceId: p2 }],
      policyEpoch: '13',
      published: [{ resourceId: p1 }, { resourceId: p2 }],
      status: 'RESTRICTED',
    });
    expect(
      yield* verifyCounterpartyCoverage(
        verifyRequest(seal, companyA, [p2]),
        actor,
        verifier(store, { generation: '13', live, memberCount: 3 }),
      ),
    ).toEqual({ status: 'STALE' });
    expect(yield* run({ ...live, epoch: '14' })).toEqual({ status: 'STALE' });
    for (const extra of [
      binding(1200, { kind: 'PRODUCT', productId: p3 }, { kind: 'SHARED' }),
      binding(1200, { kind: 'ALL' }, { kind: 'SHARED' }),
    ]) {
      expect(yield* run({ ...live, bindings: [...live.bindings, extra] })).toEqual({ status: 'STALE' });
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('never verifies a company set for another company, a revoked buyer, another tenant or a Guest', () =>
  Effect.gen(function* verifyForeign() {
    const { sealCompany, store } = yield* harness(sharedAndOwn);
    const a = yield* sealCompany(id(201), companyA, [[p1, p2]]);
    const unverifiable = { status: 'UNVERIFIABLE' };
    // Company B's buyer presenting A's seal, either naming A or naming B.
    const buyerOfB = { admitted: { context: admission(companyB), outcome: 'ADMITTED' } } as const;
    expect(
      yield* verifyCounterpartyCoverage(verifyRequest(a.seal, companyA, [p1]), actor, verifier(store, buyerOfB)),
    ).toEqual(unverifiable);
    expect(
      yield* verifyCounterpartyCoverage(verifyRequest(a.seal, companyB, [p1]), actor, verifier(store, buyerOfB)),
    ).toEqual(unverifiable);
    // A revoked grant: Customer Context denies the buyer, so nothing sealed speaks for the request.
    expect(
      yield* verifyCounterpartyCoverage(
        verifyRequest(a.seal, companyA, [p1]),
        actor,
        verifier(store, { admitted: { outcome: 'DENIED' } }),
      ),
    ).toEqual(unverifiable);
    // An outage of Customer Context fails the read instead of answering.
    expect(
      Exit.isFailure(
        yield* Effect.exit(
          verifyCounterpartyCoverage(
            verifyRequest(a.seal, companyA, [p1]),
            actor,
            verifier(store, { admitted: { outcome: 'UNAVAILABLE', retryable: true } }),
          ),
        ),
      ),
    ).toBe(true);
    // Another tenant's storefront actor, and Products of another tenant.
    expect(
      yield* verifyCounterpartyCoverage(
        verifyRequest(a.seal, companyA, [p1]),
        { ...actor, tenantId: foreignTenantId },
        verifier(store),
      ),
    ).toEqual(unverifiable);
    expect(
      yield* verifyCounterpartyCoverage(verifyRequest(a.seal, companyA, [p1], foreignTenantId), actor, verifier(store)),
    ).toEqual(unverifiable);
    // An altered seal names no stored set.
    expect(
      yield* verifyCounterpartyCoverage(
        verifyRequest({ ...a.seal, digest: `v1-${'f'.repeat(64)}` }, companyA, [p1]),
        actor,
        verifier(store),
      ),
    ).toEqual(unverifiable);
    // A retail buyer is no company buyer.
    const retailContext = yield* Schema.decodeUnknownEffect(SignedInStorefrontDiscoveryContextSchema)({
      channel: 'B2C',
      evaluatedAt: at,
      evidenceRef: `v1:${'c'.repeat(64)}`,
      languageTag,
      marketId,
      nextApplicabilityBoundary: '2026-09-22T11:00:00.000Z',
      principalId: id(400),
      retailProfileId: id(401),
      sellingLegalEntityId: legalEntityId,
      storefrontAppId,
      storefrontApplicationId,
      subject: { bindingId: id(402), kind: 'RETAIL', profileId: id(401) },
      tenantId,
      visibility: 'PUBLIC',
    });
    const retail = { admitted: { context: retailContext, outcome: 'ADMITTED' } } as const;
    expect(
      yield* verifyCounterpartyCoverage(verifyRequest(a.seal, companyA, [p1]), actor, verifier(store, retail)),
    ).toEqual(unverifiable);
  }).pipe(withStandInDatabaseClock),
);

// The policy window: a scheduled start or end, or a Rule retirement, changes the decision without moving the fence.

it.effect("ends a company set at the seller's first later Binding end, and fails closed from that instant", () =>
  Effect.gen(function* bindingEnd() {
    const end = '2026-09-22T11:00:00.000Z';
    const endAt = DateTime.makeUnsafe(end);
    const { run, sealCompany, store } = yield* harness({ ...sharedAndOwn, window: { bindingEndAt: endAt } });
    const { seal } = yield* sealCompany(id(201), companyA, [[p1, p2]]);
    expect(DateTime.formatIso(seal.validUntil)).toBe(end);
    expect(store.members.filter(({ buildId }) => buildId === id(201)).map(({ validUntil }) => iso(validUntil))).toEqual(
      [end, end],
    );
    // The buyer's admission outlives the Binding end, so only the policy window ends the answer.
    const admitted = {
      admitted: {
        context: admission(companyA, { nextApplicabilityBoundary: '2026-09-22T12:00:00.000Z' }),
        outcome: 'ADMITTED',
      },
    } as const;
    const status = yield* Schema.decodeUnknownEffect(statusSchema)({
      seal: { digest: seal.digest, setId: seal.setId },
      slice: sliceOf(companyA),
      step: 'STATUS',
    });
    yield* TestClock.setTime(DateTime.toEpochMillis(endAt) - 1);
    const before = yield* verifyCounterpartyCoverage(
      verifyRequest(seal, companyA, [p1, p2]),
      actor,
      verifier(store, admitted),
    );
    expect(before.status).toBe('CURRENT');
    expect(before.status === 'CURRENT' ? DateTime.formatIso(before.validUntil) : undefined).toBe(end);
    expect(yield* run(status)).toMatchObject({ outcome: 'CURRENT' });
    // The end arrives with the policy generation unchanged: the set is no longer current for anyone.
    yield* TestClock.setTime(DateTime.toEpochMillis(endAt));
    expect(
      yield* verifyCounterpartyCoverage(verifyRequest(seal, companyA, [p1, p2]), actor, verifier(store, admitted)),
    ).toEqual({ status: 'STALE' });
    expect(yield* run(status)).toEqual({ outcome: 'STALE', step: 'STATUS' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('ends a company set at the first later Rule retirement when it comes before any Binding end', () =>
  Effect.gen(function* ruleRetirement() {
    const retired = '2026-09-22T10:30:00.000Z';
    const { sealCompany } = yield* harness({
      ...sharedAndOwn,
      window: {
        bindingEndAt: DateTime.makeUnsafe('2026-09-22T11:00:00.000Z'),
        ruleRetiredAt: DateTime.makeUnsafe(retired),
      },
    });
    const { seal } = yield* sealCompany(id(201), companyA, [[p1, p2]]);
    expect(DateTime.formatIso(seal.validUntil)).toBe(retired);
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses a company page when a Counterparty Binding or Boundary of the seller cannot be compared', () =>
  Effect.gen(function* incomparable() {
    for (const [ordinal, kind] of (['BINDING', 'BOUNDARY'] as const).entries()) {
      const { run } = yield* harness({ ...sharedAndOwn, window: { incomparable: kind } });
      const buildId = id(210 + ordinal);
      expect(yield* run(beginFor(buildId, companyA))).toMatchObject({ outcome: 'STARTED' });
      expect(yield* run(pageFor(buildId, 0, { kind: 'root', terminal: true, throughProductId: p2 }, [p1, p2]))).toEqual(
        { outcome: 'REJECTED', reason: 'POLICY_UNAVAILABLE', step: 'PAGE' },
      );
    }
  }).pipe(withStandInDatabaseClock),
);
