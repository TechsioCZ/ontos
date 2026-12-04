import {
  CatalogSearchCurrentnessRequestSchema,
  CatalogSearchCurrentnessResponseSchema,
} from '@app/catalog-selection-contracts/catalog-search-currentness';
import {
  CatalogSearchBasisSchema,
  CatalogSearchCurrentnessRequestSchema as ContractCurrentnessRequestSchema,
  CatalogSearchCurrentnessResponseSchema as ContractCurrentnessResponseSchema,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  DiscoveryClassificationsRequestSchema,
  DiscoveryClassificationsResponseSchema,
} from '@app/catalog-selection-contracts/discovery-classifications';
import {
  DiscoveryClassificationInactiveSchema,
  DiscoveryClassificationsRequestSchema as ContractClassificationsRequestSchema,
  DiscoveryClassificationsResponseSchema as ContractClassificationsResponseSchema,
  discoveryClassificationsMatchRequest,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type {
  DiscoveryClassificationObservation,
  DiscoveryClassificationsRequest,
  DiscoveryClassificationsResponse,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { HttpApi } from 'effect/http-api';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { catalogApi } from '../../shared/api.ts';
import {
  catalogSearchCurrentnessForScope,
  catalogSearchCurrentnessRead,
} from '../../src/api/catalog-search-currentness.read.ts';
import { discoveryClassificationsRead } from '../../src/api/discovery-classifications.read.ts';
import { readDiscoveryImpacted, verifyDiscoveryCover } from '../../src/persistence/discovery-cover.ts';
import { discoveryClassificationsForScope } from '../../src/persistence/discovery-classifications.ts';

const uuid = (prefix: string, suffix: number) => `${prefix}-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid('a1111111', 1);
const foreignTenantId = uuid('b1111111', 1);
const principalId = uuid('c1111111', 1);
const seller = uuid('d1111111', 1);
const otherSeller = uuid('d1111111', 2);
const incarnation = uuid('e1111111', 1);
const product = (suffix: number) => uuid('f1111111', suffix);
const category = (suffix: number) => uuid('f2222222', suffix);
const [activeProduct, inactiveProduct, emptyProduct, unknownProduct] = [product(3), product(1), product(2), product(9)];
const [first, second, third, root] = [category(1), category(2), category(3), category(9)];
const boundary = '2027-01-01T00:00:00.123456Z';
const instant = '2026-12-04T10:11:12.345Z';
const effectiveAt = '2026-12-04T12:00:00.000Z';
const role = 'catalog_test_admin';
const catalogModule = 'commerce.catalog';
const assortmentApp = 'assortment';
const searchApp = 'commerce-search';
const assortmentBuild = 'commerce.assortment.discovery-build-facts';
const searchBuild = 'commerce.search.discovery-projection';
const guestDiscovery = 'commerce.storefront.guest-discovery';
const jobKey = 'commerce.search.run-search-projection-work';
const active = 'ACTIVE';
const compositionRevision = 'c'.repeat(64);

const ref = (resourceId: string, tenant = tenantId) =>
  ({ moduleId: catalogModule, resourceId, resourceType: 'commerce.catalog.product', tenantId: tenant }) as const;

/* --------------------------------------------------------------------------------------------- */
/* Recording executor                                                                             */

interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}
interface Script {
  readonly closure?: readonly unknown[];
  readonly fail?: boolean;
  readonly fence?: readonly unknown[];
  readonly verdict?: readonly unknown[];
}

const revision = { assignments: 8, hierarchy: 12 };
const closureRow = (productId: string, directId: string, categoryId: string, parentId: string | null) => ({
  categoryId,
  directId,
  lifecycle: active,
  parentId,
  productId,
  productLifecycle: active,
});
const bare = (productId: string, productLifecycle: string) => ({
  categoryId: null,
  directId: null,
  lifecycle: null,
  parentId: null,
  productId,
  productLifecycle,
});
const classified = (direct: readonly string[]) =>
  direct.flatMap((id) => [closureRow(activeProduct, id, id, root), closureRow(activeProduct, id, root, null)]);
const pageRows = [...classified([second, first]), bare(inactiveProduct, 'RETIRED'), bare(emptyProduct, active)];
/** The rows of the VERIFY page: the two ACTIVE Products observed from the mixed page. */
const verifyRows = [...classified([second, first]), bare(emptyProduct, active)];
const ownerBasis = [incarnation, '7', boundary, '41'];

const positional = (values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
const scopedRows = (sql: string) => {
  if (sql.includes('current_setting')) {
    return [{ legal_entity_id: '', role, tenant_id: tenantId }];
  }
  return sql.includes('current_user') ? [{ role }] : [];
};

const rowsFor = (sql: string, script: Script): readonly object[] => {
  if (sql.includes('search_source_basis')) {
    return [positional(script.verdict ?? ownerBasis)];
  }
  if (sql.includes('product_category_hierarchy_revisions')) {
    return (script.fence ?? [revision]).map((row) => positional([row]));
  }
  if (sql.includes('product_category_assignments')) {
    return (script.closure ?? pageRows).map((row) => positional([row]));
  }
  return [positional([instant])];
};

const fixture = (script: Script = {}) => {
  const owned: Statement[] = [];
  const execute = (sql: string, params: readonly unknown[]) => {
    if (!sql.includes('"catalog"') && !sql.includes('clock_timestamp')) {
      return Effect.succeed(scopedRows(sql));
    }
    owned.push({ params, sql });
    return script.fail === true
      ? Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'Injected persistence fault' }) }))
      : Effect.succeed(rowsFor(sql, script));
  };
  return {
    layer: scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    owned,
  };
};

const executorScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:discovery-read-admission-test:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'discovery-read-admission-test',
};

const scoped = <A, E>(
  script: ReturnType<typeof fixture>,
  run: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* transact() {
    const db = yield* makeWithDefaults();
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, executorScope).pipe(Effect.flatMap(run)),
    );
  }).pipe(Effect.provide(script.layer));

const answer = (request: DiscoveryClassificationsRequest, script: ReturnType<typeof fixture>) =>
  scoped(script, (executor) =>
    discoveryClassificationsForScope(executor).pipe(Effect.flatMap((binding) => binding.answer(request))),
  );

const normalized = (text: string) => text.replaceAll(/\s+/gu, ' ');

/* --------------------------------------------------------------------------------------------- */
/* Scopes                                                                                         */

const systemScope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${uuid('a2222222', 1)}`,
  authMethod: 'system',
  correlationId: 'discovery-read-admission-test',
  legalEntityId: seller,
  principalId,
  tenantId,
};

const recovery = {
  originalActionInvocationId: uuid('a3333333', 1),
  originalActionKey: 'commerce.assortment.build-discovery-coverage',
  originalAuthContextRef: 'job:original:run:1',
  originalIdempotencyKey: 'original-idempotency-key',
  originalPrincipalId: principalId,
  originalRequestHash: 'a'.repeat(64),
  requestHash: 'b'.repeat(64),
};

interface ClaimOverrides {
  readonly declarationKey?: string;
  readonly legalEntityScope?: 'optional' | 'required';
  readonly recovery?: typeof recovery;
  readonly sourceAppId?: string;
  readonly workerKey?: string;
  readonly workloadKey?: string;
}

/** A Shell-verified workload claim for this read, built like the Customer Context build-basis test. */
const workloadScope = (claim: ClaimOverrides = {}, scope: Partial<OperationalScope> = {}) =>
  trustVerifiedGatewayPrincipalContext(
    { ...systemScope, ...scope },
    compositionRevision,
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: uuid('a4444444', 1),
      bindingIncarnation: seller,
      declarationKey: 'commerce.catalog.discovery-classifications.read',
      entrypointKey: 'commerce.catalog.api.discovery-classifications',
      jobKey,
      legalEntityId: seller,
      legalEntityScope: 'required',
      originalOwnerBindingIncarnation: uuid('a5555555', 1),
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: uuid('a6666666', 1),
      originalWorkloadKey: searchBuild,
      runReference: uuid('a2222222', 1),
      schemaVersion: '1',
      sourceAppId: assortmentApp,
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workloadKey: assortmentBuild,
      ...claim,
    }),
  );

const staffScope: OperationalScope = {
  authBindingId: uuid('a7777777', 1),
  authContextRef: 'better-auth-session:staff',
  authMethod: 'session',
  correlationId: 'discovery-read-admission-test',
  legalEntityId: seller,
  principalId,
  tenantId,
};

/** A storefront OAuth client relayed by a verified app, as Core seals it for an admitted Guest. */
const relayedScope = (appId: string, sellerScope: { readonly legalEntityId?: string } = {}) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: uuid('a8888888', 1),
        authContextRef: 'better-auth-oauth-client:storefront',
        authenticationNamespaceId: STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'oauth_client',
        principalId,
        tenantId,
        ...sellerScope,
      }),
      correlationId: 'discovery-read-admission-test',
    },
    compositionRevision,
    undefined,
    { appId, buildMarker: 'caller-build', principalId: uuid('a9999999', 1) },
  );

/* --------------------------------------------------------------------------------------------- */
/* Requests and answers                                                                           */

const decodeRequest = Schema.decodeUnknownSync(DiscoveryClassificationsRequestSchema);
const observe = (...ids: readonly string[]) =>
  decodeRequest({ _tag: 'OBSERVE', effectiveAt, productRefs: ids.map((id) => ref(id)) });
const mixedPage = observe(activeProduct, inactiveProduct, emptyProduct);

const basis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation,
  inventoryEpoch: '7',
  locale: 'cs',
  nextBoundary: boundary,
  schemaVersion: '1',
  sourceEpoch: '41',
  tenantId,
});

const [observedAnswer] = ContractClassificationsResponseSchema.members;
const isObserved = Schema.is(observedAnswer);
const isInactive = Schema.is(DiscoveryClassificationInactiveSchema);
const observationsOf = (response: DiscoveryClassificationsResponse): readonly DiscoveryClassificationObservation[] =>
  isObserved(response) ? response.observations.flatMap((item) => (isInactive(item) ? [] : [item])) : [];

const current = { _tag: 'CURRENT' };
const stale = { _tag: 'STALE' };
const unavailable = { _tag: 'UNAVAILABLE' };
const permissionDenied = ReadPermissionDenied;

/** The registered read exactly as Core runs it: its own service factory, then its `{ load }` handler. */
const classificationsRead = (scope: OperationalScope, script: ReturnType<typeof fixture>) =>
  scoped(script, (executor) =>
    getReadServiceFactory(discoveryClassificationsRead)(executor, executorScope, compositionRevision).pipe(
      Effect.flatMap((services) =>
        getReadHandler(discoveryClassificationsRead)(observe(emptyProduct), {
          readKey: discoveryClassificationsRead.descriptor.readKey,
          scope,
          services,
        }),
      ),
    ),
  );

const currentnessRead = (scope: OperationalScope, script: ReturnType<typeof fixture>) =>
  scoped(script, (executor) =>
    getReadServiceFactory(catalogSearchCurrentnessRead)(executor, executorScope, compositionRevision).pipe(
      Effect.flatMap((services) =>
        getReadHandler(catalogSearchCurrentnessRead)(
          { expectedBasis: basis },
          { readKey: catalogSearchCurrentnessRead.descriptor.readKey, scope, services },
        ),
      ),
    ),
  );

const currentnessOf = (expectedBasis: typeof basis, script: ReturnType<typeof fixture>) =>
  scoped(script, (executor) =>
    catalogSearchCurrentnessForScope(executor, executorScope).pipe(
      Effect.flatMap((binding) => binding.verify({ expectedBasis })),
    ),
  );

describe('discovery read descriptors', () => {
  it('admits Assortment’s build workload to classifications and relayed Search to currentness only', () => {
    const classifications = discoveryClassificationsRead.descriptor;
    const currentness = catalogSearchCurrentnessRead.descriptor;
    expect(classifications.accessWorkload?.workloads).toEqual([assortmentBuild]);
    expect(classifications.accessActor).toBeUndefined();
    expect(classifications.legalEntityScope).toBe('required');
    expect(currentness.accessActor).toEqual({
      callers: [searchApp],
      reason: expect.any(String),
      subject: 'identity',
      subjectWorkloads: [guestDiscovery],
    });
    expect(currentness.accessWorkload).toBeUndefined();
    expect(currentness.legalEntityScope).toBe('forbidden');
    expect([classifications.evidencePolicy, currentness.evidencePolicy]).toEqual([
      {
        captureMode: 'metadata_only',
        policyKey: 'commerce.catalog.api.discovery-classifications.evidence.v1',
      },
      {
        captureMode: 'metadata_only',
        policyKey: 'commerce.catalog.api.catalog-search-currentness.evidence.v1',
      },
    ]);
  });

  it('enumerates nothing: only the four build tags, and a currentness exchange without any listing field', () => {
    expect(DiscoveryClassificationsRequestSchema).toBe(ContractClassificationsRequestSchema);
    expect(DiscoveryClassificationsResponseSchema).toBe(ContractClassificationsResponseSchema);
    expect(CatalogSearchCurrentnessResponseSchema).toBe(ContractCurrentnessResponseSchema);
    expect(CatalogSearchCurrentnessRequestSchema.fields).toBe(ContractCurrentnessRequestSchema.fields);
    expect(Context.getOrUndefined(catalogApi.annotations, HttpApi.ParseOptions)).toEqual({ onExcessProperty: 'error' });

    const decodeClassifications = Schema.decodeUnknownOption(DiscoveryClassificationsRequestSchema);
    expect(
      Option.isSome(decodeClassifications({ _tag: 'OBSERVE', effectiveAt, productRefs: [ref(activeProduct)] })),
    ).toBe(true);
    const enumerations = [
      { _tag: 'ROOT', limit: 10, locale: 'cs' },
      { _tag: 'AFTER', afterProductId: activeProduct, basis, limit: 10 },
      { _tag: 'BY_REFS', basis, productRefs: [ref(activeProduct)] },
      { _tag: 'IMPACT_SINCE', basis, limit: 10 },
    ];
    expect(enumerations.map((input) => Option.isNone(decodeClassifications(input)))).toEqual([true, true, true, true]);

    // The API and the request schema both carry strict parse options; decode as the wire does.
    expect(CatalogSearchCurrentnessRequestSchema.ast.annotations).toMatchObject({
      parseOptions: { onExcessProperty: 'error' },
    });
    const decodeCurrentness = Schema.decodeUnknownOption(CatalogSearchCurrentnessRequestSchema, {
      onExcessProperty: 'error',
    });
    const expectedBasis = Schema.encodeSync(CatalogSearchBasisSchema)(basis);
    expect(Option.isSome(decodeCurrentness({ expectedBasis }))).toBe(true);
    expect(Option.isNone(decodeCurrentness({ expectedBasis, products: [ref(activeProduct)] }))).toBe(true);
    expect(Option.isNone(decodeCurrentness({ expectedBasis, limit: 10 }))).toBe(true);

    const decodeVerdict = Schema.decodeUnknownOption(CatalogSearchCurrentnessResponseSchema, {
      onExcessProperty: 'error',
    });
    expect(['CURRENT', 'STALE', 'UNAVAILABLE'].map((tag) => Option.isSome(decodeVerdict({ _tag: tag })))).toEqual([
      true,
      true,
      true,
    ]);
    expect(
      [
        { _tag: 'CURRENT', productRefs: [ref(activeProduct)] },
        { _tag: 'STALE', currentBasis: expectedBasis },
        { _tag: 'UNAVAILABLE', observedAt: instant },
        { _tag: 'CURRENT', cursor: activeProduct },
      ].map((verdict) => Option.isNone(decodeVerdict(verdict))),
    ).toEqual([true, true, true, true]);
  });
});

describe('discovery-classifications admission', () => {
  it.effect('reaches the binding only for the verified Assortment discovery build claim', () =>
    Effect.gen(function* reaches() {
      const script = fixture({ closure: [bare(emptyProduct, active)] });
      const read = yield* classificationsRead(workloadScope(), script);
      expect(observationsOf(read.result)).toHaveLength(1);
      expect(read.evidence.resultCount).toBe(1);
      expect(script.owned.length).toBeGreaterThan(0);
    }),
  );

  it.effect('refuses every other caller before any statement', () =>
    Effect.gen(function* refuses() {
      const refused: readonly OperationalScope[] = [
        staffScope,
        workloadScope({ sourceAppId: searchApp, workerKey: jobKey, workloadKey: searchBuild }),
        workloadScope({ workerKey: jobKey }),
        workloadScope({ recovery }),
        workloadScope({ legalEntityScope: 'optional' }),
        workloadScope({}, { legalEntityId: otherSeller }),
        systemScope,
        workloadScope({ declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read' }),
        relayedScope(assortmentApp, { legalEntityId: seller }),
      ];
      yield* Effect.forEach(
        refused,
        (scope) =>
          Effect.gen(function* refusal() {
            const script = fixture();
            expect(yield* Effect.flip(classificationsRead(scope, script))).toBeInstanceOf(permissionDenied);
            expect(script.owned).toEqual([]);
          }),
        { concurrency: 1 },
      );
    }),
  );
});

describe('catalog-search-currentness admission', () => {
  it.effect('reaches the binding for Search relaying a storefront client without a seller', () =>
    Effect.gen(function* reaches() {
      const script = fixture();
      const read = yield* currentnessRead(relayedScope(searchApp), script);
      expect([read.result, read.evidence.resultCount]).toEqual([current, 0]);
      expect(script.owned).toHaveLength(1);
    }),
  );

  it.effect('refuses Assortment, a system workload, a staff session and a seller scope before any statement', () =>
    Effect.gen(function* refuses() {
      const refused: readonly OperationalScope[] = [
        relayedScope(assortmentApp),
        workloadScope(),
        staffScope,
        relayedScope(searchApp, { legalEntityId: seller }),
      ];
      yield* Effect.forEach(
        refused,
        (scope) =>
          Effect.gen(function* refusal() {
            const script = fixture();
            expect(yield* Effect.flip(currentnessRead(scope, script))).toBeInstanceOf(permissionDenied);
            expect(script.owned).toEqual([]);
          }),
        { concurrency: 1 },
      );
    }),
  );
});

describe('discovery-classifications binding', () => {
  it.effect('OBSERVE answers a mixed page in request order with observations and INACTIVE', () =>
    Effect.gen(function* observed() {
      const script = fixture();
      const response = yield* answer(mixedPage, script);
      expect(isObserved(response)).toBe(true);
      const items = isObserved(response) ? response.observations : [];
      expect(items.map(({ productRef }) => productRef.resourceId)).toEqual([
        activeProduct,
        inactiveProduct,
        emptyProduct,
      ]);
      expect(items.map((item) => isInactive(item))).toEqual([false, true, false]);
      const observations = observationsOf(response);
      expect(observations).toHaveLength(2);
      const decodeAnswer = Schema.decodeUnknownOption(DiscoveryClassificationsResponseSchema);
      const wire = Schema.encodeOption(DiscoveryClassificationsResponseSchema)(response);
      expect(Option.isSome(wire.pipe(Option.flatMap((encoded) => decodeAnswer(encoded))))).toBe(true);
      expect(
        observations.map((item) => [DateTime.formatIso(item.effectiveAt), DateTime.formatIso(item.observedAt)]),
      ).toEqual([
        [effectiveAt, instant],
        [effectiveAt, instant],
      ]);
      const [classifiedProduct, emptyClassification] = observations;
      expect(classifiedProduct?.facts.directCategories.map(({ resourceId }) => resourceId)).toEqual([first, second]);
      expect(classifiedProduct?.facts.ancestors).toEqual([
        {
          ancestorRef: expect.objectContaining({ resourceId: root }),
          viaDirectCategories: [
            expect.objectContaining({ resourceId: first }),
            expect.objectContaining({ resourceId: second }),
          ],
        },
      ]);
      expect(classifiedProduct?.completeness).toMatchObject({
        ownerRevision: 'assignments:8;hierarchy:12',
        scope: {
          declaredScopeRef: `tenant-category-classification:${tenantId}`,
          kind: 'SAFELY_BROADER_SCOPE',
          predicateRef: `product-classification:${tenantId}:${activeProduct}:effective-at:${effectiveAt}`,
        },
      });
      expect(emptyClassification?.facts).toEqual({ ancestors: [], directCategories: [], revision });

      const statements = script.owned.map(({ sql }) => normalized(sql));
      const fence = statements.findIndex((sql) => sql.includes('product_category_hierarchy_revisions'));
      const closure = statements.findIndex((sql) => sql.includes('product_category_assignments'));
      expect(statements).toHaveLength(3);
      expect(statements[0]).toContain('clock_timestamp');
      expect([fence, closure]).toEqual([1, 2]);
      expect(statements[fence]).toContain('for share');
      expect(statements[fence]).toContain('to_jsonb(x)');
      expect(statements[closure]).toContain('to_jsonb(x)');
    }),
  );

  it.effect('OBSERVE is UNAVAILABLE for an unknown Product, a foreign Tenant and a missing fence', () =>
    Effect.gen(function* refusals() {
      const unknown = yield* answer(observe(activeProduct, unknownProduct), fixture());
      const foreignScript = fixture();
      const foreign = yield* answer(
        decodeRequest({ _tag: 'OBSERVE', effectiveAt, productRefs: [ref(activeProduct, foreignTenantId)] }),
        foreignScript,
      );
      const unfenced = yield* answer(mixedPage, fixture({ fence: [] }));
      const failing = yield* answer(mixedPage, fixture({ fail: true }));
      expect([unknown, foreign, unfenced, failing]).toEqual([unavailable, unavailable, unavailable, unavailable]);
      expect(foreignScript.owned).toEqual([]);
    }),
  );

  it.effect('VERIFY is CURRENT on unchanged rows and STALE on any change', () =>
    Effect.gen(function* verified() {
      const observations = observationsOf(yield* answer(mixedPage, fixture()));
      expect(observations).toHaveLength(2);
      const request: DiscoveryClassificationsRequest = { _tag: 'VERIFY', observations };
      const unchanged = yield* answer(request, fixture({ closure: verifyRows }));
      const movedCategory = yield* answer(
        request,
        fixture({ closure: [...classified([first, third]), bare(emptyProduct, active)] }),
      );
      const movedHierarchy = yield* answer(
        request,
        fixture({ closure: verifyRows, fence: [{ ...revision, hierarchy: 13 }] }),
      );
      const retired = yield* answer(
        request,
        fixture({ closure: [bare(activeProduct, 'RETIRED'), bare(emptyProduct, active)] }),
      );
      expect([unchanged, movedCategory, movedHierarchy, retired]).toEqual([current, stale, stale, stale]);

      const foreignScript = fixture();
      const foreign = yield* answer(
        {
          _tag: 'VERIFY',
          observations: observations.map((item) => ({
            ...item,
            productRef: { ...item.productRef, tenantId: foreignTenantId },
          })),
        },
        foreignScript,
      );
      expect([foreign, yield* answer(request, fixture({ closure: verifyRows, fail: true }))]).toEqual([
        stale,
        unavailable,
      ]);
      expect(foreignScript.owned).toEqual([]);
    }),
  );

  it.effect('COVER and IMPACTED reach the owner verdicts on the scoped executor unchanged', () =>
    Effect.gen(function* verdicts() {
      const cover: DiscoveryClassificationsRequest = {
        _tag: 'COVER',
        basis,
        interval: { _tag: 'ROOT', throughProductId: emptyProduct },
        productRefs: [ref(inactiveProduct), ref(emptyProduct)],
        terminal: true,
      };
      const coverVerdict = { verdict: [...ownerBasis, false, true] };
      const bound = yield* answer(cover, fixture(coverVerdict));
      const direct = yield* scoped(fixture(coverVerdict), (executor) => verifyDiscoveryCover(executor, cover));
      expect([bound, direct]).toEqual([{ _tag: 'COVERED' }, { _tag: 'COVERED' }]);

      const impacted: DiscoveryClassificationsRequest = {
        _tag: 'IMPACTED',
        basis,
        previousBasis: { ...basis, sourceEpoch: '38' },
      };
      const impactedVerdict = { verdict: [...ownerBasis, false, [emptyProduct], false] };
      const changed = yield* answer(impacted, fixture(impactedVerdict));
      const directChanged = yield* scoped(fixture(impactedVerdict), (executor) =>
        readDiscoveryImpacted(executor, impacted),
      );
      expect([changed, directChanged]).toEqual([
        { _tag: 'IMPACTED', productRefs: [ref(emptyProduct)] },
        { _tag: 'IMPACTED', productRefs: [ref(emptyProduct)] },
      ]);

      const observed = yield* answer(mixedPage, fixture());
      const verify: DiscoveryClassificationsRequest = { _tag: 'VERIFY', observations: observationsOf(observed) };
      const pairs: readonly (readonly [DiscoveryClassificationsRequest, DiscoveryClassificationsResponse])[] = [
        [mixedPage, observed],
        [observe(activeProduct, unknownProduct), yield* answer(observe(activeProduct, unknownProduct), fixture())],
        [verify, yield* answer(verify, fixture({ closure: verifyRows }))],
        [verify, yield* answer(verify, fixture({ closure: verifyRows, fence: [{ ...revision, hierarchy: 13 }] }))],
        [cover, bound],
        [impacted, changed],
      ];
      expect(pairs.map(([request, response]) => discoveryClassificationsMatchRequest(request, response))).toEqual(
        pairs.map(() => true),
      );
    }),
  );
});

describe('catalog-search-currentness binding', () => {
  it.effect('is CURRENT on an equal basis, STALE for a foreign one and UNAVAILABLE on failure', () =>
    Effect.gen(function* currentness() {
      const foreignScript = fixture();
      const answers = [
        yield* currentnessOf(basis, fixture()),
        yield* currentnessOf({ ...basis, tenantId: foreignTenantId }, foreignScript),
        yield* currentnessOf(basis, fixture({ fail: true })),
      ];
      expect(answers).toEqual([current, stale, unavailable]);
      expect(foreignScript.owned).toEqual([]);
    }),
  );
});
