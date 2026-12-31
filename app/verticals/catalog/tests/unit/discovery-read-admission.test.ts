import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { CatalogSearchSourceRequestSchema } from '@app/catalog-selection-contracts/catalog-search-source';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { ReadRunContext, NoReadCalls, NoAccessQuestions } from '@app/core-runtime/sdk/read';
import { GuestProductClassificationRequestSchema } from '@app/catalog-selection-contracts/guest-product-classification';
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
import { OperationContextUnavailable, ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import type { AccessPrincipalKind } from '@app/core-runtime/access/enforcement';
import { AccessScopeIdSchema, LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import {
  RegisteredGatewayWorkloadSchema,
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Layer, Match, Option, pipe, Schema } from 'effect';
import { HttpApi } from 'effect/http-api';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { bindScopedWorkloadAdmission } from '../../../../packages/core-runtime/src/access/enforcement/workload-admission.ts';
import { getReadRun } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { catalogApi } from '../../shared/api.ts';
import {
  catalogSearchCurrentnessForScope,
  catalogSearchCurrentnessRead,
  runCatalogSearchCurrentness,
} from '../../src/api/catalog-search-currentness.read.ts';
import {
  discoveryClassificationsRead,
  runDiscoveryClassifications,
} from '../../src/api/discovery-classifications.read.ts';
import {
  guestProductClassificationRead,
  runGuestProductClassification,
} from '../../src/api/guest-product-classification.read.ts';
import { readDiscoveryImpacted, verifyDiscoveryCover } from '../../src/persistence/discovery-cover.ts';
import { discoveryClassificationsForScope } from '../../src/persistence/discovery-classifications.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
const role = 'ontos_runtime';
const catalogModule = 'commerce.catalog';
const assortmentApp = 'assortment';
const searchApp = 'commerce-search';
const assortmentBuild = 'commerce.assortment.discovery-build-facts';
const searchBuild = 'commerce.search.discovery-projection';
const storefrontClient = 'commerce.storefront-client';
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
/** One closure row of the fixture, as the walker's statements are answered from it. */
interface ClosureFixtureRow {
  readonly categoryId: string | null;
  readonly directId: string | null;
  readonly lifecycle: string | null;
  readonly parentId: string | null;
  readonly productId: string;
  readonly productLifecycle: string;
}
interface Script {
  readonly closure?: readonly ClosureFixtureRow[];
  readonly fail?: boolean;
  readonly fence?: readonly unknown[];
  readonly fenceTenant?: string;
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
const scopedRows = (sql: string, installedTenant: string, installedSeller: string) => {
  if (sql.includes("set_config('ontos.tenant_id'")) {
    return [{ legal_entity_id: installedSeller, role, tenant_id: installedTenant }];
  }
  return sql.includes('current_user') ? [{ role }] : [];
};

const fenceRows = (params: readonly unknown[], script: Script): readonly unknown[] =>
  script.fenceTenant !== undefined && !params.includes(script.fenceTenant) ? [] : (script.fence ?? [revision]);

/** The direct statement's rows: one per assignment, or one bare row for a Product without an ACTIVE assignment. */
const directRowsOf = (closure: readonly ClosureFixtureRow[]) => {
  const seen = new Set<string>();
  return closure.flatMap(({ directId, productId, productLifecycle }) => {
    const key = `${productId}/${directId ?? ''}`;
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    return [{ directId, productId, productLifecycle }];
  });
};
const categoryNodeOf = (categoryId: string, closure: readonly ClosureFixtureRow[]) => {
  const entry = closure.find((row) => row.categoryId === categoryId);
  return { categoryId, lifecycle: entry?.lifecycle ?? null, parentId: entry?.parentId ?? null };
};

const rowsFor = (
  sql: string,
  params: readonly unknown[],
  script: Script,
  installedTenant: string,
): readonly object[] => {
  if (sql.includes('guest_search_fence_v2')) {
    // The Guest fence: one jsonb row of the session Tenant with the basis, the fence (null when the Tenant has
    // none) and the impacted Products, null because these reads present no Product ids.
    const [fence = null] = fenceRows([installedTenant], script);
    const [ownerIncarnation, inventoryEpoch, nextBoundary, sourceEpoch] = script.verdict ?? ownerBasis;
    return [
      positional([{ fence, impacts: null, incarnation: ownerIncarnation, inventoryEpoch, nextBoundary, sourceEpoch }]),
    ];
  }
  if (sql.includes('search_source_basis')) {
    return [positional(script.verdict ?? ownerBasis)];
  }
  if (sql.includes('product_category_hierarchy_revisions')) {
    return fenceRows(params, script).map((row) => positional([row]));
  }
  if (sql.includes('product_category_assignments')) {
    return directRowsOf(script.closure ?? pageRows).map((row) => positional([row]));
  }
  if (sql.includes('"product_categories"')) {
    const ids = Schema.decodeUnknownSync(Schema.Array(Schema.String))(params.find((param) => Array.isArray(param)));
    return ids.map((id) => positional([categoryNodeOf(id, script.closure ?? pageRows)]));
  }
  return [positional([instant])];
};

const fixture = (script: Script = {}) => {
  const owned: Statement[] = [];
  const statements: Statement[] = [];
  let installedTenant = tenantId;
  let installedSeller = '';
  const execute = (sql: string, params: readonly unknown[]) => {
    statements.push({ params, sql });
    if (sql.includes('set_config')) {
      [installedTenant, installedSeller] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String]))(
        params,
      );
    }
    if (!sql.includes('"catalog"') && !sql.includes('clock_timestamp')) {
      return Effect.succeed(scopedRows(sql, installedTenant, installedSeller));
    }
    owned.push({ params, sql });
    return script.fail === true
      ? Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'Injected persistence fault' }) }))
      : Effect.succeed(rowsFor(sql, params, script, installedTenant));
  };
  return {
    layer: scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    owned,
    statements,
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

const scoped = <A, E, R>(
  script: ReturnType<typeof fixture>,
  run: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E, R>,
  scope: OperationalScope = executorScope,
) =>
  Effect.gen(function* transact() {
    const databaseContext = yield* Layer.build(script.layer);
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(run)),
    );
  }).pipe(Effect.scoped);

const withoutStatements = <A, E, R>(script: ReturnType<typeof fixture>, run: () => Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const setup = script.statements.length;
    return run().pipe(Effect.ensuring(Effect.sync(() => expect(script.statements.slice(setup)).toEqual([]))));
  });

const answer = (
  request: DiscoveryClassificationsRequest,
  script: ReturnType<typeof fixture>,
  scope: OperationalScope = executorScope,
  expectNoStatements = false,
) =>
  scoped(
    script,
    (executor) => {
      const run = () =>
        discoveryClassificationsForScope(executor).pipe(Effect.flatMap((binding) => binding.answer(request)));
      return expectNoStatements ? withoutStatements(script, run) : run().pipe(withStandInDatabaseClock);
    },
    scope,
  ).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        expect(discoveryClassificationsMatchRequest(request, result)).toBe(true);
      }),
    ),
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
  readonly workerKey?: string | null;
  readonly workloadKey?: string;
}

/** A Shell-verified workload claim for this read, built like the Customer Context build-basis test. */
const workloadScope = (
  { workerKey = jobKey, ...claim }: ClaimOverrides = {},
  scope: Partial<OperationalScope> = {},
) => {
  const fields = workerKey === null ? claim : { ...claim, workerKey };
  return trustVerifiedGatewayPrincipalContext(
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
      ...fields,
    }),
  );
};

const staffScope: OperationalScope = {
  authBindingId: uuid('a7777777', 1),
  authContextRef: 'better-auth-session:staff',
  authMethod: 'session',
  correlationId: 'discovery-read-admission-test',
  legalEntityId: seller,
  principalId,
  tenantId,
};

/** A storefront client relayed by a verified app, as Core seals it for an admitted Guest. */
const relayedScope = (appId: string, scope: Partial<OperationalScope> = {}) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: uuid('a8888888', 1),
        authContextRef: 'better-auth-api-key:storefront',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        principalId,
        tenantId,
        ...scope,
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

const isObserved = Schema.is(ContractClassificationsResponseSchema.members[0]);
const isInactive = Schema.is(DiscoveryClassificationInactiveSchema);
const observationsOf = (response: DiscoveryClassificationsResponse): readonly DiscoveryClassificationObservation[] =>
  isObserved(response) ? response.observations.flatMap((item) => (isInactive(item) ? [] : [item])) : [];

const current = { _tag: 'CURRENT' };
const stale = { _tag: 'STALE' };
const unavailable = { _tag: 'UNAVAILABLE' };
const permissionDenied = ReadPermissionDenied;

const transactionFailure = <E>(error: E | SqlError | OperationContextUnavailable) =>
  Schema.is(SqlError)(error) || Schema.is(OperationContextUnavailable)(error)
    ? new TransactionAborted({ reason: 'database_unavailable' })
    : error;

/** Core's main decision for one read, sealed onto its scoped executor exactly as the read runtime seals it. */
interface Admission {
  readonly carrier: Parameters<typeof bindScopedWorkloadAdmission>[1]['carrier'];
  readonly decision: Parameters<typeof bindScopedWorkloadAdmission>[2];
}

/** The registered run's scoped callback installs the exact caller before building its services. */
const transactionFor =
  <Services>(
    scope: OperationalScope,
    script: ReturnType<typeof fixture>,
    factory: (
      executor: ScopedTransactionExecutor,
      scope: OperationalScope,
      revision: string,
    ) => Effect.Effect<Services, OperationContextUnavailable>,
    admission?: Admission,
  ): ReadRunContext<Services, NoReadCalls, NoAccessQuestions>['transaction'] =>
  (work) =>
    scoped(
      script,
      (executor) =>
        factory(
          admission === undefined
            ? executor
            : bindScopedWorkloadAdmission(executor, { carrier: admission.carrier, scope }, admission.decision)
                .transaction,
          scope,
          compositionRevision,
        ).pipe(
          Effect.flatMap((services) => work(services, { operationAt: DateTime.makeUnsafe(instant), sequence: 1 })),
          withStandInDatabaseClock,
        ),
      scope,
    ).pipe(Effect.mapError((failure) => transactionFailure(failure)));

const classificationsRead = (
  scope: OperationalScope,
  script: ReturnType<typeof fixture>,
  input = observe(emptyProduct),
) =>
  runDiscoveryClassifications(decodeRequest(Schema.encodeUnknownSync(DiscoveryClassificationsRequestSchema)(input)), {
    scope,
    transaction: transactionFor(scope, script, getReadServiceFactory(discoveryClassificationsRead)),
  });

const currentnessRead = (
  scope: OperationalScope,
  script: ReturnType<typeof fixture>,
  decision?: Admission['decision'],
) =>
  runCatalogSearchCurrentness(
    { expectedBasis: basis },
    {
      scope,
      transaction: transactionFor(scope, script, getReadServiceFactory(catalogSearchCurrentnessRead), {
        carrier: catalogSearchCurrentnessRead.descriptor,
        decision,
      }),
    },
  );

const currentnessOf = (expectedBasis: typeof basis, script: ReturnType<typeof fixture>, expectNoStatements = false) =>
  scoped(script, (executor) => {
    const sealed = bindScopedWorkloadAdmission(executor, {
      carrier: catalogSearchCurrentnessRead.descriptor,
      scope: executorScope,
    }).transaction;
    const run = () =>
      catalogSearchCurrentnessForScope(sealed, executorScope).pipe(
        Effect.flatMap((binding) => binding.verify({ expectedBasis })),
      );
    return expectNoStatements ? withoutStatements(script, run) : run().pipe(withStandInDatabaseClock);
  });

describe('discovery read descriptors', () => {
  it('registers the run handlers exercised with the scoped service factories', () => {
    expect(getReadRun(discoveryClassificationsRead)).toBe(runDiscoveryClassifications);
    expect(getReadRun(catalogSearchCurrentnessRead)).toBe(runCatalogSearchCurrentness);
    expect(getReadRun(guestProductClassificationRead)).toBe(runGuestProductClassification);
  });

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
      subjectWorkloads: [storefrontClient],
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

  it('enumerates nothing: only the bounded build requests, and a currentness exchange without any listing field', () => {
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
      { _tag: 'BY_REFS', locale: 'cs', productRefs: [ref(activeProduct)] },
      { _tag: 'IMPACT_SINCE', afterImpactSeq: '0', basis, limit: 10 },
    ];
    const decodeSource = Schema.decodeUnknownOption(CatalogSearchSourceRequestSchema, { onExcessProperty: 'error' });
    expect(enumerations.every((input) => Option.isSome(decodeSource(input)))).toBe(true);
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
      const script = fixture();
      const read = yield* classificationsRead(workloadScope(), script, mixedPage);
      expect(observationsOf(read.result)).toHaveLength(2);
      expect(read.result).toMatchObject({
        observations: expect.arrayContaining([expect.objectContaining({ _tag: 'INACTIVE' })]),
      });
      expect(read.evidence.resultCount).toBe(3);
      expect(script.owned.length).toBeGreaterThan(0);
    }),
  );

  it.effect('refuses every other caller before any statement', () =>
    Effect.gen(function* refuses() {
      const refused: readonly OperationalScope[] = [
        staffScope,
        workloadScope({ sourceAppId: searchApp, workerKey: jobKey, workloadKey: searchBuild }),
        workloadScope({ workerKey: null }),
        workloadScope({ workerKey: 'wrong-worker' }),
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
            expect(script.statements).toEqual([]);
          }),
        { concurrency: 1 },
      );
    }),
  );
});

/**
 * Core's actor gate for the currentness carrier: the subject's principal kind, its active workload keys and
 * (for a human) its tenant membership are scripted; everything else is the real gate. A tenant member is
 * admitted on its identity alone, without any enrollment, so only the gate's sealed branch tells them apart.
 */
const currentnessDecision = (scope: OperationalScope, keys: readonly string[], kind: AccessPrincipalKind = 'service') =>
  makeAccessDecisionService({
    authorityFor: () => ({
      readCells: () => Effect.succeed([]),
      readCellsMany: (queries) => Effect.succeed(queries.map(() => [])),
      readCompanyOwnership: () => Effect.succeed(true),
      readConnection: () => Effect.succeedNone,
      readScope: (query) =>
        Effect.succeed(
          query.tenantId === tenantId
            ? Option.some({
                deadlines: [],
                holderDeadlines: [],
                scope: { _tag: 'TenantContext', tenantId: query.tenantId },
                scopeId: AccessScopeIdSchema.make(uuid('abbbbbbb', 1)),
                tenantId: query.tenantId,
              })
            : Option.none(),
        ),
      readTeamIds: () => Effect.succeed([]),
    }),
    check: { checkBulk: () => Effect.die('A storefront client subject must not request human grants') },
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some(kind)) },
    workloadBindings: {
      readWorkloadAuthority: (query) => {
        const registered = query.principalId === principalId && query.tenantId === tenantId;
        const company = query.scope.legalEntityId;
        return Effect.succeed({
          activeCompanyIds: new Set(registered && company !== undefined ? [LegalEntityIdSchema.make(company)] : []),
          workloadKeys: new Set(registered ? keys : []),
        });
      },
    },
  }).decide({
    carrier: catalogSearchCurrentnessRead.descriptor,
    legalEntityScope: catalogSearchCurrentnessRead.descriptor.legalEntityScope,
    now: new Date(instant),
    scope,
  });

const decideCurrentness = (scope: OperationalScope, keys: readonly string[], kind?: AccessPrincipalKind) =>
  currentnessDecision(scope, keys, kind).pipe(Effect.map(({ outcome }) => outcome));

/** The read exactly as Core runs it after its gate allowed the call: the gate's decision sealed on the executor. */
const admittedCurrentnessRead = (
  scope: OperationalScope,
  script: ReturnType<typeof fixture>,
  { keys = [storefrontClient], kind }: { readonly keys?: readonly string[]; readonly kind?: AccessPrincipalKind } = {},
) =>
  Effect.gen(function* admitted() {
    const decision = yield* currentnessDecision(scope, keys, kind);
    expect(decision.outcome).toBe('ALLOWED');
    return yield* currentnessRead(scope, script, decision);
  });

describe('catalog-search-currentness admission', () => {
  it.effect('reaches the binding for Search relaying a storefront client without a seller', () =>
    Effect.gen(function* reaches() {
      const script = fixture();
      const read = yield* admittedCurrentnessRead(relayedScope(searchApp), script);
      expect([read.result, read.evidence.resultCount]).toEqual([current, 0]);
      expect(script.owned).toHaveLength(1);
    }),
  );

  it.effect('reaches only the basis verification for a Guest relay whose seller and storefront Shell dropped', () =>
    Effect.gen(function* tenantOnlyRelay() {
      const guest: OperationalScope = relayedScope(searchApp, {
        legalEntityId: seller,
        trustedStorefrontId: 'search-storefront',
      });
      // Shell's tenant-only delegation (`tenantScopedPrincipal`) strips exactly these two claims.
      const { legalEntityId: _seller, trustedStorefrontId: _storefront, ...tenantPrincipal } = guest;
      const relayed = preserveSystemPrincipalContextTrust(guest, tenantPrincipal);
      expect(['legalEntityId' in relayed, 'trustedStorefrontId' in relayed, relayed.authMethod]).toEqual([
        false,
        false,
        'api_key',
      ]);
      const script = fixture();
      const read = yield* admittedCurrentnessRead(relayed, script);
      expect([read.result, read.evidence.resultCount]).toEqual([current, 0]);
      expect(script.owned).toHaveLength(1);
      expect(normalized(script.owned[0]?.sql ?? '')).toContain('from "catalog"."search_source_basis"() as basis');
    }),
  );

  it.effect('the actor gate admits only Search relaying an enrolled storefront client, tenant-wide', () =>
    Effect.gen(function* gate() {
      expect(
        yield* Effect.forEach(
          [
            decideCurrentness(relayedScope(searchApp), [storefrontClient]),
            decideCurrentness(relayedScope(searchApp), []),
            decideCurrentness(relayedScope(searchApp), [assortmentBuild, searchBuild]),
            decideCurrentness(relayedScope(assortmentApp), [storefrontClient]),
            // Core admits a tenant member's personal API key on its identity alone, enrolled or not.
            decideCurrentness(relayedScope(searchApp), [], 'human'),
            decideCurrentness(relayedScope(assortmentApp), [], 'human'),
          ],
          (decision) => decision,
          { concurrency: 1 },
        ),
      ).toEqual(['ALLOWED', 'DENIED', 'DENIED', 'DENIED', 'ALLOWED', 'DENIED']);
    }),
  );

  it.effect('refuses a relayed tenant member’s API key the gate admitted on identity, before any Catalog query', () =>
    Effect.gen(function* humanRelay() {
      const guest: OperationalScope = relayedScope(searchApp, {
        legalEntityId: seller,
        trustedStorefrontId: 'search-storefront',
      });
      const { legalEntityId: _seller, trustedStorefrontId: _storefront, ...tenantPrincipal } = guest;
      const relayed = preserveSystemPrincipalContextTrust(guest, tenantPrincipal);
      yield* Effect.forEach(
        [relayedScope(searchApp), relayed],
        (scope) =>
          Effect.gen(function* refusal() {
            const human = fixture();
            expect(
              yield* Effect.flip(admittedCurrentnessRead(scope, human, { keys: [], kind: 'human' })),
            ).toBeInstanceOf(permissionDenied);
            expect(human.owned).toEqual([]);
            // An ungated transaction selects no branch either.
            const unsealed = fixture();
            expect(yield* Effect.flip(currentnessRead(scope, unsealed))).toBeInstanceOf(permissionDenied);
            expect(unsealed.owned).toEqual([]);
            // The enrolled service subject through the same relay is the positive control.
            const enrolled = fixture();
            const read = yield* admittedCurrentnessRead(scope, enrolled);
            expect([read.result, enrolled.owned.length]).toEqual([current, 1]);
          }),
        { concurrency: 1 },
      );
    }),
  );

  it.effect(
    'refuses a wrong actor, a session or build subject and seller-bearing currentness before any statement',
    () =>
      Effect.gen(function* refuses() {
        const unrelayed = {
          ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            authBindingId: uuid('a8888888', 1),
            authContextRef: 'better-auth-api-key:storefront',
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            authMethod: 'api_key',
            principalId,
            tenantId,
          })),
          correlationId: 'discovery-read-admission-test',
        };
        const refused: readonly OperationalScope[] = [
          unrelayed,
          relayedScope(assortmentApp),
          relayedScope(searchApp, { authContextRef: 'better-auth-session:storefront', authMethod: 'session' }),
          workloadScope(),
          workloadScope({ sourceAppId: searchApp, workloadKey: searchBuild }),
          staffScope,
          relayedScope(searchApp, { legalEntityId: seller }),
          relayedScope(searchApp, { legalEntityId: seller, trustedStorefrontId: 'search-storefront' }),
        ];
        yield* Effect.forEach(
          refused,
          (scope) =>
            Effect.gen(function* refusal() {
              const script = fixture();
              expect(yield* Effect.flip(currentnessRead(scope, script))).toBeInstanceOf(permissionDenied);
              expect(script.statements).toEqual([]);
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
      const wire = yield* Schema.encodeEffect(DiscoveryClassificationsResponseSchema)(response);
      expect(yield* Schema.decodeUnknownEffect(DiscoveryClassificationsResponseSchema)(wire)).toEqual(response);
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

      // The instant, the fence lock, the direct assignments, then one hierarchy batch per level (first and
      // second, then their shared root): bounded statements, each reading every category once.
      const statements = script.owned.map(({ sql }) => normalized(sql));
      const fence = statements.findIndex((sql) => sql.includes('product_category_hierarchy_revisions'));
      const direct = statements.findIndex((sql) => sql.includes('product_category_assignments'));
      const batches = script.owned.filter(({ sql }) => sql.includes('"product_categories"'));
      expect(statements).toHaveLength(5);
      expect(statements[0]).toContain('clock_timestamp');
      expect([fence, direct]).toEqual([1, 2]);
      expect(statements[fence]).toContain('for share');
      expect(batches.map(({ params }) => params.find((param) => Array.isArray(param)))).toEqual([
        [second, first],
        [root],
      ]);
      for (const statement of statements.slice(direct)) {
        expect(statement).toContain('to_jsonb(x)');
        expect(statement).not.toMatch(/ for share| limit | recursive /u);
      }
    }),
  );

  it.effect('OBSERVE is UNAVAILABLE for an unknown Product, a foreign Tenant and a missing fence', () =>
    Effect.gen(function* refusals() {
      const knownClosure = { closure: classified([second, first]) };
      expect(isObserved(yield* answer(observe(activeProduct), fixture(knownClosure)))).toBe(true);
      const unknown = yield* answer(observe(activeProduct, unknownProduct), fixture(knownClosure));
      const foreignScript = fixture();
      const foreign = yield* answer(
        decodeRequest({ _tag: 'OBSERVE', effectiveAt, productRefs: [ref(activeProduct, foreignTenantId)] }),
        foreignScript,
        executorScope,
        true,
      );
      const unfenced = yield* answer(mixedPage, fixture({ fence: [] }));
      const failing = yield* answer(mixedPage, fixture({ fail: true }));
      expect([unknown, foreign, unfenced, failing]).toEqual([unavailable, unavailable, unavailable, unavailable]);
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

      const foreignObserved = yield* answer(
        decodeRequest({ _tag: 'OBSERVE', effectiveAt, productRefs: [ref(activeProduct, foreignTenantId)] }),
        fixture({ closure: classified([second, first]) }),
        { ...executorScope, tenantId: foreignTenantId },
      );
      const foreignProofs = observationsOf(foreignObserved);
      expect(foreignProofs).toHaveLength(1);
      const foreignRequest = decodeRequest(
        yield* Schema.encodeUnknownEffect(DiscoveryClassificationsRequestSchema)({
          _tag: 'VERIFY',
          observations: foreignProofs,
        }),
      );
      const foreignScript = fixture();
      const foreign = yield* answer(foreignRequest, foreignScript, executorScope, true);
      expect([foreign, yield* answer(request, fixture({ closure: verifyRows, fail: true }))]).toEqual([
        stale,
        unavailable,
      ]);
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
      const coverScript = fixture(coverVerdict);
      const coverDirect = fixture(coverVerdict);
      const bound = yield* answer(cover, coverScript);
      const direct = yield* scoped(coverDirect, (executor) =>
        verifyDiscoveryCover(executor, cover).pipe(withStandInDatabaseClock),
      );
      expect(coverScript.owned).toEqual(coverDirect.owned);
      expect(coverScript.owned[0]?.sql).toContain('"catalog"."products"');
      expect(coverScript.owned[0]?.params).toContainEqual([inactiveProduct, emptyProduct]);
      const notCovered = yield* answer(cover, fixture({ verdict: [...ownerBasis, false, false] }));
      expect({ notCovered }).toEqual({ notCovered: { _tag: 'NOT_COVERED' } });
      expect([bound, direct]).toEqual([{ _tag: 'COVERED' }, { _tag: 'COVERED' }]);

      const impacted: DiscoveryClassificationsRequest = {
        _tag: 'IMPACTED',
        basis,
        previousBasis: { ...basis, sourceEpoch: '38' },
      };
      const impactedVerdict = { verdict: [...ownerBasis, false, [emptyProduct], false] };
      const impactScript = fixture(impactedVerdict);
      const impactDirect = fixture(impactedVerdict);
      const changed = yield* answer(impacted, impactScript);
      const directChanged = yield* scoped(impactDirect, (executor) =>
        readDiscoveryImpacted(executor, impacted).pipe(withStandInDatabaseClock),
      );
      expect([changed, directChanged]).toEqual([
        { _tag: 'IMPACTED', productRefs: [ref(emptyProduct)] },
        { _tag: 'IMPACTED', productRefs: [ref(emptyProduct)] },
      ]);

      expect(impactScript.owned).toEqual(impactDirect.owned);
      expect(impactScript.owned[0]?.sql).toContain('"catalog"."search_source_impacts"');
      expect(impactScript.owned[0]?.params).toEqual(expect.arrayContaining(['38', '41']));
      const otherImpact = fixture({ verdict: [...ownerBasis, false, [inactiveProduct, activeProduct], false] });
      const otherChanged = yield* answer(impacted, otherImpact);
      expect({ otherChanged }).toEqual({
        otherChanged: { _tag: 'IMPACTED', productRefs: [ref(inactiveProduct), ref(activeProduct)] },
      });

      const scope = workloadScope();
      const runImpact = yield* classificationsRead(
        scope,
        fixture({ verdict: [...ownerBasis, false, [inactiveProduct, activeProduct], false] }),
        impacted,
      );
      const runCover = yield* classificationsRead(scope, fixture(coverVerdict), cover);
      expect(runImpact).toMatchObject({
        evidence: { resultCount: 2 },
        result: { _tag: 'IMPACTED', productRefs: [ref(inactiveProduct), ref(activeProduct)] },
      });
      expect(runCover).toMatchObject({ evidence: { resultCount: 0 }, result: { _tag: 'COVERED' } });
      const buildInputs: readonly DiscoveryClassificationsRequest[] = [
        mixedPage,
        { _tag: 'VERIFY', observations: observationsOf(yield* answer(mixedPage, fixture())) },
        cover,
        impacted,
        { _tag: 'OBSERVE_FENCE' },
      ];
      const strictly = { onExcessProperty: 'error' } as const;
      const toWire = Schema.encodeEffect(DiscoveryClassificationsRequestSchema, strictly);
      const wires = yield* pipe(
        buildInputs,
        Effect.forEach((input) => toWire(input)),
      );
      const decodeBuild = Schema.decodeUnknownOption(DiscoveryClassificationsRequestSchema, strictly);
      expect(wires.every((input) => Option.isSome(decodeBuild(input)))).toBe(true);
      expect(
        DiscoveryClassificationsRequestSchema.members.map((member) =>
          wires.flatMap((input, candidate) =>
            Option.isSome(Schema.decodeUnknownOption(member, strictly)(input)) ? [candidate] : [],
          ),
        ),
      ).toEqual([[0], [1], [2], [3], [4]]);
    }),
  );
});

describe('catalog-search-currentness binding', () => {
  it.effect('is CURRENT on an equal basis, STALE for a foreign one and UNAVAILABLE on failure', () =>
    Effect.gen(function* currentness() {
      const foreignScript = fixture();
      const answers = [
        yield* currentnessOf(basis, fixture()),
        yield* currentnessOf({ ...basis, tenantId: foreignTenantId }, foreignScript, true),
        yield* currentnessOf(basis, fixture({ fail: true })),
      ];
      expect(answers).toEqual([current, stale, unavailable]);
    }),
  );
});

const storefrontAppId = 'guest-fence-storefront';
const fenceRequest = decodeRequest({ _tag: 'OBSERVE_FENCE' });
const guestFenceRequestFor = (expectedBasis: typeof basis) =>
  Schema.decodeUnknownSync(GuestProductClassificationRequestSchema)({
    channel: 'B2C',
    request: { expectedBasis, operation: 'OBSERVE_FENCE' },
    storefrontAppId,
  });
const guestScope = (scope: Partial<OperationalScope> = {}) =>
  relayedScope(assortmentApp, {
    legalEntityId: seller,
    trustedStorefrontId: storefrontAppId,
    ...scope,
  });
const guestFenceRead = (scope: OperationalScope, script: ReturnType<typeof fixture>, expectedBasis = basis) =>
  runGuestProductClassification(guestFenceRequestFor(expectedBasis), {
    scope,
    transaction: transactionFor(scope, script, getReadServiceFactory(guestProductClassificationRead)),
  });

/** The Guest fence is one statement: basis and fence together, with no row lock. */
const expectGuestFenceOnly = (script: ReturnType<typeof fixture>) => {
  expect(script.owned).toHaveLength(1);
  const statement = normalized(script.owned[0]?.sql ?? '');
  expect(statement).toContain('"catalog"."guest_search_fence_v2"($1::bigint, null::uuid[])');
  expect(statement).not.toMatch(/ for (?:share|update|no key update|key share)/u);
};

const expectFenceOnly = (script: ReturnType<typeof fixture>) => {
  expect(script.owned).toHaveLength(1);
  expect(script.owned[0]?.params).toEqual([tenantId]);
  expect(normalized(script.owned[0]?.sql ?? '')).toContain(
    'select assignment_revision as assignments, hierarchy_revision as hierarchy from "catalog"."product_category_hierarchy_revisions" where tenant_id = $1::uuid for share',
  );
};

it.effect('reads fresh build and Guest fences without reading any Products, including present zero', () =>
  Effect.forEach(
    [{ assignments: 0, hierarchy: 0 }, revision, { ...revision, hierarchy: 13 }],
    (pair) =>
      Effect.gen(function* observeBoth() {
        const classificationBasis = `assignments:${pair.assignments};hierarchy:${pair.hierarchy}`;
        const build = fixture({ closure: [], fence: [pair], fenceTenant: tenantId });
        const guest = fixture({ closure: [], fence: [pair], fenceTenant: tenantId });
        const built = yield* classificationsRead(workloadScope(), build, fenceRequest);
        const buildBasis = Match.value(built.result).pipe(
          Match.tag('FENCE_OBSERVED', (result) => result.classificationBasis),
          Match.orElse(() => {}),
        );
        expect(buildBasis).toBe(classificationBasis);
        expect(built.evidence.resultCount).toBe(0);
        expect((yield* guestFenceRead(guestScope(), guest)).result).toEqual({
          classificationBasis,
          operation: 'OBSERVE_FENCE',
          searchBasis: 'CURRENT',
          status: 'OBSERVED',
        });
        expectFenceOnly(build);
        expectGuestFenceOnly(guest);
      }),
    { discard: true },
  ).pipe(withStandInDatabaseClock),
);

it.effect('does not substitute zero or a foreign tenant’s fence for missing or invalid evidence', () =>
  Effect.forEach(
    [{ fence: [] }, { fence: [revision], fenceTenant: foreignTenantId }, { fence: [{ ...revision, assignments: -1 }] }],
    (rows) =>
      Effect.gen(function* unavailableForBoth() {
        const build = fixture(rows);
        const guest = fixture(rows);
        const built = yield* classificationsRead(workloadScope(), build, fenceRequest);
        expect(
          Match.value(built.result).pipe(
            Match.tag('UNAVAILABLE', () => true),
            Match.orElse(() => false),
          ),
        ).toBe(true);
        expect((yield* guestFenceRead(guestScope(), guest)).result).toEqual({
          operation: 'OBSERVE_FENCE',
          status: 'UNAVAILABLE',
        });
        expectFenceOnly(build);
        expectGuestFenceOnly(guest);
      }),
    { discard: true },
  ),
);

it.effect('rejects fence calls across Guest and build authorities before executing SQL', () =>
  Effect.gen(function* distinctFenceAuthorities() {
    const script = fixture();
    expect(yield* Effect.flip(classificationsRead(guestScope(), script, fenceRequest))).toBeInstanceOf(
      ReadPermissionDenied,
    );
    expect(yield* Effect.flip(guestFenceRead(workloadScope(), script))).toBeInstanceOf(ReadPermissionDenied);
    expect(
      yield* Effect.flip(guestFenceRead(guestScope({ trustedStorefrontId: 'another-storefront' }), script)),
    ).toBeInstanceOf(ReadPermissionDenied);
    expect(
      yield* Effect.flip(guestFenceRead(guestScope(), script, { ...basis, tenantId: foreignTenantId })),
    ).toBeInstanceOf(ReadPermissionDenied);
    expect(script.statements).toEqual([]);
  }),
);

it.effect(
  'judges the exact presented basis at the fence instant: a changed epoch, incarnation or boundary is STALE',
  () =>
    Effect.forEach(
      [
        { ...basis, sourceEpoch: '42' },
        { ...basis, inventoryEpoch: '8' },
        { ...basis, incarnation: '99999999-9999-4999-8999-999999999999' },
        { ...basis, nextBoundary: '2027-01-01T00:00:00.000000Z' },
      ],
      (presented) =>
        Effect.gen(function* staleBasis() {
          const guest = fixture({ fence: [revision] });
          expect((yield* guestFenceRead(guestScope(), guest, presented)).result).toMatchObject({
            searchBasis: 'STALE',
            status: 'OBSERVED',
          });
          expectGuestFenceOnly(guest);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
);
