import {
  SealGuestDiscoveryCoverageRequestSchema,
  SealGuestDiscoveryCoverageResponseSchema,
  sealGuestDiscoveryCoverageOperation,
} from '@app/assortment-contracts/seal-guest-discovery-coverage';
import type { SealGuestDiscoveryCoverageRequest } from '@app/assortment-contracts/seal-guest-discovery-coverage';
import {
  GUEST_COVERAGE_PARSE_OPTIONS,
  GuestCoverageBuildRequestSchema,
  GuestCoverageBuildResponseSchema,
  GuestCoverageProductRefSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type { GuestCoverageBuildResponse } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { DiscoveryClassificationObservationSchema } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { GuestDiscoverySliceBasisResponseSchema } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { TransactionCapability, TransactionFacts } from '@app/core-runtime/sdk';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Exit, Layer, Schema } from 'effect';
import { HttpApi } from 'effect/http-api';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { assortmentApi } from '../../shared/api.ts';
import { GuestBuildOwnerUnavailable } from '../../src/adapters/guest-build-owner-calls.ts';
import type { GuestBuildOwnerCalls } from '../../src/adapters/guest-build-owner-calls.ts';
import {
  sealGuestDiscoveryCoverageRead,
  serveGuestCoverageBuild,
} from '../../src/api/seal-guest-discovery-coverage.read.ts';
import type { GuestBuildResolution } from '../../src/api/seal-guest-discovery-coverage.read.ts';
import type { DecisionSetReadTransaction } from '../../src/services/decision-set-reader.ts';
import { resolveGuestBuildCoverageWith } from '../../src/services/guest-coverage-evaluator.ts';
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
const otherSeller = '018f8b4e-35a2-7b51-8d56-91a4f37d6a13';
const principalId = '018f8b4e-35a2-7b51-8d56-91a4f37d6d02';
const runReference = '018f8b4e-35a2-7b51-8d56-91a4f37d6d01';
const buildId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b02';
const productId = '018f8b4e-35a2-7b51-8d56-91a4f37d6c01';
const at = '2026-09-22T10:00:00.000Z';
const locale = 'cs-CZ';
const searchWorkload = 'commerce.search.discovery-projection';
const searchJob = 'commerce.search.run-search-projection-work';
const sliceKey = `v1:${'a'.repeat(64)}`;
const classificationRevision = 'assignments:3;hierarchy:2';
const { provider } = sealGuestDiscoveryCoverageOperation;

const scope: OperationalScope = {
  authContextRef: `job:${searchJob}:run:${runReference}`,
  authMethod: 'system',
  correlationId: 'test-seal-guest-discovery-coverage',
  legalEntityId,
  principalId,
  tenantId,
};

type ClaimInput = typeof RegisteredGatewayWorkloadSchema.Encoded;
type ClaimOverrides = { readonly [Field in keyof ClaimInput]?: ClaimInput[Field] | null };

/** A Search worker claim for this exact read; each override replaces a claim field, `null` removes it. */
const claim = (overrides: ClaimOverrides = {}) =>
  Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)(
    Object.fromEntries(
      Object.entries({
        admissionInvocationId: '018f8b4e-35a2-7b51-8d56-91a4f37d6e01',
        bindingIncarnation: legalEntityId,
        declarationKey: 'commerce.assortment.seal-guest-discovery-coverage.read',
        entrypointKey: provider.entrypointKey,
        jobKey: searchJob,
        legalEntityId,
        legalEntityScope: 'required',
        originalOwnerBindingIncarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6e02',
        originalPrincipalId: principalId,
        originalWorkloadBindingIncarnation: '018f8b4e-35a2-7b51-8d56-91a4f37d6e03',
        originalWorkloadKey: searchWorkload,
        runReference,
        schemaVersion: provider.schemaVersion,
        sourceAppId: 'commerce-search',
        sourceBuildMarker: 'test-build',
        sourceMode: 'worker',
        workerKey: searchJob,
        workloadKey: searchWorkload,
        ...overrides,
      }).filter(([, value]) => value !== null),
    ),
  );
const verified = (overrides: ClaimOverrides = {}) =>
  trustVerifiedGatewayPrincipalContext({ ...scope }, 'c'.repeat(64), undefined, undefined, claim(overrides));

const catalogBasis = catalogSearchBasisStamp(
  Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
    incarnation: buildId,
    inventoryEpoch: '1',
    locale,
    schemaVersion: '1',
    sourceEpoch: '7',
    tenantId,
  }),
);
const product = Schema.decodeUnknownSync(GuestCoverageProductRefSchema)({
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const slice = {
  channel: 'B2C',
  languageTag: locale,
  marketId: '018f8b4e-35a2-7b51-8d56-91a4f37d6f01',
  storefrontAppId: 'shop-cz',
} as const;
const decodeRequest = Schema.decodeUnknownSync(SealGuestDiscoveryCoverageRequestSchema);
const begin = decodeRequest({ buildId, buildVersion: 1, catalogBasis, slice, step: 'BEGIN' });
const rootPage = decodeRequest({
  buildId,
  catalogBasis,
  interval: { kind: 'root', terminal: false, throughProductId: productId },
  pageOrdinal: 0,
  productRefs: [product],
  step: 'PAGE',
});
const unsealedStatus = decodeRequest({
  seal: { digest: `v1-${'0'.repeat(64)}`, setId: buildId },
  slice,
  step: 'STATUS',
});
const started: GuestCoverageBuildResponse = Schema.decodeUnknownSync(GuestCoverageBuildResponseSchema)({
  buildId,
  outcome: 'STARTED',
  sliceBasisKey: sliceKey,
  step: 'BEGIN',
});
const decodesRequest = Schema.decodeUnknownExit(sealGuestDiscoveryCoverageOperation.request);

/** Core's transaction capability over one fake transaction, counting every transaction the read opens. */
const capability = <Transaction>(transaction: Transaction, abort = false) => {
  const opened: number[] = [];
  const open: TransactionCapability<{ readonly transaction: Transaction }> = <A, E, R>(
    body: (services: { readonly transaction: Transaction }, facts: TransactionFacts) => Effect.Effect<A, E, R>,
  ) =>
    Effect.suspend((): Effect.Effect<A, E | TransactionAborted, R> => {
      opened.push(opened.length + 1);
      return abort
        ? Effect.fail(new TransactionAborted({ reason: 'database_unavailable' }))
        : body({ transaction }, { operationAt: DateTime.makeUnsafe(at), sequence: opened.length });
    });
  return { open, opened };
};

/** A resolution that records each request it is handed and answers STARTED. */
const recordingResolution = () => {
  const resolved: SealGuestDiscoveryCoverageRequest[] = [];
  const resolve: GuestBuildResolution<string> = (request) =>
    Effect.sync(() => {
      resolved.push(request);
      return started;
    });
  return { resolve, resolved };
};

it('declares the worker-only read under the identity of the published operation', () => {
  const { descriptor } = sealGuestDiscoveryCoverageRead;
  expect(provider.entrypointKey).toBe('commerce.assortment.api.seal-guest-discovery-coverage');
  expect(descriptor.accessWorkload?.workloads).toEqual([searchWorkload]);
  expect(descriptor.accessActor).toBeUndefined();
  expect(descriptor.legalEntityScope).toBe('required');
  expect(descriptor.owningModuleKey).toBe(provider.moduleId);
  expect(descriptor.readKey).toBe(provider.entrypointKey);
  expect(descriptor.schemaVersion).toBe(provider.schemaVersion);
  expect(descriptor.entrypoint.entrypointKey).toBe(descriptor.readKey);
  expect(descriptor.inputSchema).toBe(SealGuestDiscoveryCoverageRequestSchema);
  expect(descriptor.resultSchema).toBe(GuestCoverageBuildResponseSchema);
});

it('publishes the coverage domain schemas, strict on the wire, for exactly the five build steps', () => {
  expect(SealGuestDiscoveryCoverageResponseSchema).toBe(GuestCoverageBuildResponseSchema);
  expect(sealGuestDiscoveryCoverageOperation.request).toBe(SealGuestDiscoveryCoverageRequestSchema);
  expect(SealGuestDiscoveryCoverageRequestSchema).toBe(GuestCoverageBuildRequestSchema);
  expect(sealGuestDiscoveryCoverageOperation.response).toBe(GuestCoverageBuildResponseSchema);
  expect(SealGuestDiscoveryCoverageRequestSchema.ast.annotations?.['parseOptions']).toBe(GUEST_COVERAGE_PARSE_OPTIONS);
  expect(Context.getOrUndefined(assortmentApi.annotations, HttpApi.ParseOptions)).toEqual(GUEST_COVERAGE_PARSE_OPTIONS);
  expect(
    SealGuestDiscoveryCoverageRequestSchema.members.map((member) => member.fields.step.literal).toSorted(),
  ).toEqual(['BEGIN', 'PAGE', 'PATCH', 'SEAL', 'STATUS']);
  const encodedBegin = Schema.encodeSync(SealGuestDiscoveryCoverageRequestSchema)(begin);
  const encode = Schema.encodeSync(GuestCoverageBuildRequestSchema);
  const decode = Schema.decodeUnknownSync(sealGuestDiscoveryCoverageOperation.request);
  const previous = { digest: `v1-${'b'.repeat(64)}`, setId: runReference };
  const patch = {
    buildVersion: 2,
    catalogBasis,
    partOrdinal: 1,
    patchId: buildId,
    previous,
    productRefs: [product],
    slice,
    step: 'PATCH',
    terminal: true,
  };
  const seal = { buildId, catalogBasis, pageCount: 2, step: 'SEAL', throughProductId: productId };
  expect(decode(encodedBegin, GUEST_COVERAGE_PARSE_OPTIONS)).toEqual(begin);
  expect(decode(encode(rootPage), GUEST_COVERAGE_PARSE_OPTIONS)).toEqual(rootPage);
  expect(decode(patch, GUEST_COVERAGE_PARSE_OPTIONS)).toEqual(patch);
  expect(decode(seal, GUEST_COVERAGE_PARSE_OPTIONS)).toEqual(seal);
  expect(decode(encode(unsealedStatus), GUEST_COVERAGE_PARSE_OPTIONS)).toEqual(unsealedStatus);
  expect(Exit.isSuccess(decodesRequest({ ...encodedBegin, step: 'VERIFY' }, GUEST_COVERAGE_PARSE_OPTIONS))).toBe(false);
  expect(
    Exit.isSuccess(decodesRequest({ ...encodedBegin, sliceBasisKey: sliceKey }, GUEST_COVERAGE_PARSE_OPTIONS)),
  ).toBe(false);
});

it.effect('hands a verified Search worker build to the binding and counts no Products for a start', () =>
  Effect.gen(function* admitted() {
    const { resolve, resolved } = recordingResolution();
    const answer = yield* serveGuestCoverageBuild(
      begin,
      { scope: verified(), transaction: capability('unused').open },
      resolve,
    );
    expect(resolved).toEqual([begin]);
    expect(answer).toEqual({ evidence: { resultCount: 0 }, result: started });
  }),
);

it.effect('maps a retryable owner, store or transaction failure to an unavailable read', () =>
  Effect.gen(function* unavailable() {
    const ownerDown = yield* Effect.flip(
      serveGuestCoverageBuild(begin, { scope: verified(), transaction: capability('unused').open }, () =>
        Effect.fail(new GuestBuildOwnerUnavailable({ reason: 'Catalog is unavailable' })),
      ),
    );
    expect(Schema.is(ReadHandlerUnavailable)(ownerDown)).toBe(true);
    const aborted = capability('unused', true);
    const transactionDown = yield* Effect.flip(
      serveGuestCoverageBuild(begin, { scope: verified(), transaction: aborted.open }, (_request, _scope, transact) =>
        transact(() => Effect.succeed(started)),
      ),
    );
    expect(Schema.is(ReadHandlerUnavailable)(transactionDown)).toBe(true);
    expect(aborted.opened).toEqual([1]);
  }),
);

/** Transaction-local coverage rows of one seller, as in the store tests. */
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
  return { pages, repo, seals };
};

/** One SHARED ALLOW Binding for the Product, effective before the build instant, as the owner routine states it. */
const policyBinding = {
  bindingEnd: null,
  bindingId: '018f8b4e-35a2-7b51-8d56-000000000100',
  channelResourceId: slice.channel,
  effectiveFrom: '2026-09-22T09:00:00.000Z',
  marketResourceId: null,
  revisionEffect: 'ALLOW',
  revisionId: '018f8b4e-35a2-7b51-8d56-000000000101',
  revisionNumber: 1,
  revisionPurpose: 'VISIBILITY',
  selectorKind: 'PRODUCT',
  selectorOwnerModuleId: 'commerce.catalog',
  selectorResourceId: productId,
  selectorResourceType: 'commerce.catalog.product',
  semanticFingerprint: 'rule-100',
  stableRuleId: '018f8b4e-35a2-7b51-8d56-000000000102',
  stableRuleRetiredAt: null,
  storefrontResourceId: null,
};

/** Owners that attest the page, the slice and a current classification of every requested Product. */
const owners: GuestBuildOwnerCalls = {
  coverPage: (stamp, interval, productRefs) =>
    Effect.succeed({
      _tag: 'COVERED',
      cover: {
        catalogBasis: stamp,
        interval: { _tag: 'ROOT', throughProductId: productId },
        position: {
          _tag: 'MORE',
          cursor: {
            afterProductId: interval.throughProductId ?? productId,
            basis: Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
              incarnation: buildId,
              inventoryEpoch: '1',
              locale,
              schemaVersion: '1',
              sourceEpoch: '7',
              tenantId,
            }),
          },
        },
        productRefs,
      },
    }),
  impacted: () => Effect.succeed({ _tag: 'REBUILD' }),
  observe: (_effectiveAt, productRefs) =>
    Effect.succeed({
      _tag: 'OBSERVED',
      observations: productRefs.map(({ resourceId }) =>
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
          productRef: product,
        }),
      ),
    }),
  observeFence: () => Effect.succeed({ _tag: 'FENCE_OBSERVED', classificationBasis: classificationRevision }),
  sliceBasis: () =>
    Effect.succeed({
      _tag: 'ELIGIBLE',
      basis: Schema.decodeUnknownSync(GuestDiscoverySliceBasisResponseSchema.members[0].fields.basis)({
        basisKey: sliceKey,
        interval: {},
        revisions: {
          marketAssociationId: 'association-1',
          marketAssociationRevision: 1,
          marketDefinitionRevisionId: 'definition-1',
          registryOwnerRevision: 'registry-1',
        },
        storefrontApplicationId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a15',
        tuple: { ...slice, sellingLegalEntityId: legalEntityId, tenantId },
      }),
    }),
  verify: () => Effect.succeed({ _tag: 'CURRENT' }),
};

it.effect('refuses every caller but the verified Search worker before any owner call or statement', () =>
  Effect.gen(function* refused() {
    const staff: OperationalScope = { ...scope, authContextRef: 'session-1', authMethod: 'session' };
    const storefrontActor = trustVerifiedGatewayPrincipalContext(
      { ...scope, authBindingId: principalId, authContextRef: 'storefront-key', authMethod: 'api_key' },
      'c'.repeat(64),
      undefined,
      { appId: 'commerce-search', buildMarker: 'test-build', principalId },
    );
    const recovery = {
      originalActionInvocationId: '018f8b4e-35a2-7b51-8d56-91a4f37d6e04',
      originalActionKey: 'commerce.search.unrelated-action',
      originalAuthContextRef: 'session-1',
      originalIdempotencyKey: 'build-1',
      originalPrincipalId: principalId,
      originalRequestHash: 'a'.repeat(64),
      requestHash: 'b'.repeat(64),
    };
    const callers = [
      staff,
      storefrontActor,
      verified({
        sourceAppId: 'assortment',
        workerKey: null,
        workloadKey: 'commerce.assortment.discovery-build-facts',
      }),
      verified({ sourceAppId: 'commerce-customer-context', workloadKey: 'commerce.customer-context.guest-projection' }),
      verified({ recovery }),
      verified({ workerKey: null }),
      verified({ workerKey: 'commerce.search.other-worker' }),
      verified({ jobKey: 'commerce.search.other-job' }),
      verified({ sourceMode: 'admission' }),
      verified({ bindingIncarnation: otherSeller, legalEntityId: otherSeller }),
      verified({ legalEntityScope: 'optional' }),
      verified({ declarationKey: 'commerce.assortment.discovery-disclosure.read' }),
      scope,
    ];
    const { resolve, resolved } = recordingResolution();
    const transactions = capability('unused');
    const ownerCalls: string[] = [];
    const resolveWithOwner: GuestBuildResolution<string> = (request, caller, transact) =>
      resolve(request, caller, transact).pipe(
        Effect.tap(() =>
          Effect.sync(() => ownerCalls.push('sliceBasis')).pipe(Effect.andThen(() => owners.sliceBasis(slice))),
        ),
      );
    const refusals = yield* Effect.forEach(
      callers,
      (caller) =>
        Effect.flip(
          serveGuestCoverageBuild(begin, { scope: caller, transaction: transactions.open }, resolveWithOwner),
        ),
      { concurrency: 1 },
    );
    expect(refusals.map((refusal) => Schema.is(ReadPermissionDenied)(refusal))).toEqual(callers.map(() => true));
    expect(resolved).toEqual([]);
    expect(ownerCalls).toEqual([]);
    expect(transactions.opened).toEqual([]);
  }),
);

it.effect('stages a page through the read, yet nothing is usable before SEAL', () =>
  Effect.gen(function* unsealed() {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at)));
    const store = memoryStore();
    const connection = testSqlConnection(() => Effect.die('Unexpected policy SELECT'));
    const pg = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* Effect.provideContext(makeWithDefaults(), pg);
    const transaction: DecisionSetReadTransaction = {
      invoke: (routine) =>
        Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([
          routine.name === 'lock_decision_set_fence'
            ? { generation: '12' }
            : { payload: { bindings: [policyBinding], generation: '12' } },
        ]).pipe(Effect.orDie),
      scope: { legalEntityId, tenantId },
      select: database.select.bind(database),
    };
    const transactions = capability(transaction);
    const context = { scope: verified(), transaction: transactions.open };
    const run = (request: SealGuestDiscoveryCoverageRequest) =>
      serveGuestCoverageBuild(request, context, (input, caller, transact) =>
        resolveGuestBuildCoverageWith(input, caller, owners, transact, () => Effect.succeed(store.repo)),
      );
    expect((yield* run(begin)).result).toEqual(started);
    const staged = yield* run(rootPage);
    expect(staged).toEqual({
      evidence: { resultCount: 1 },
      result: { buildId, includedProductRefs: [product], outcome: 'STAGED', pageOrdinal: 0, step: 'PAGE' },
    });
    expect(store.pages).toHaveLength(1);
    expect(store.seals.size).toBe(0);
    const status = yield* run(unsealedStatus);
    expect(status.result.outcome).not.toBe('CURRENT');
    expect(status).toEqual({ evidence: { resultCount: 0 }, result: { outcome: 'UNVERIFIABLE', step: 'STATUS' } });
    expect(transactions.opened.length).toBeGreaterThan(0);
  }).pipe(withStandInDatabaseClock),
);
