import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CatalogSearchSourceRequestSchema,
  CatalogSearchSourceResponseSchema,
} from '@app/catalog-selection-contracts/catalog-search-source';
import {
  CatalogSearchSourceRequestSchema as ContractSourceRequestSchema,
  CatalogSearchSourceResponseSchema as ContractSourceResponseSchema,
  CatalogSearchUnavailableSchema,
  catalogSearchSourceResponseMatchesRequest,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import type {
  CatalogSearchSourceRequest,
  CatalogSearchSourceResponse,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Match, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { catalogSearchSourceRead, readCatalogSearchSourceAnswer } from '../../src/api/catalog-search-source.read.ts';

const uuid = (prefix: string, suffix: number) => `${prefix}-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid('a1111111', 1);
const foreignTenantId = uuid('b1111111', 1);
const principalId = uuid('c1111111', 1);
const seller = uuid('d1111111', 1);
const otherSeller = uuid('d1111111', 2);
const incarnation = uuid('e1111111', 1);
const product = (suffix: number) => uuid('f1111111', suffix);
const boundary = '2027-01-01T00:00:00.123456Z';
const instant = '2026-12-04T10:11:12.345Z';
const role = 'ontos_runtime';
const searchApp = 'commerce-search';
const assortmentApp = 'assortment';
const searchBuild = 'commerce.search.discovery-projection';
const assortmentBuild = 'commerce.assortment.discovery-build-facts';
const jobKey = 'commerce.search.run-search-projection-work';
const compositionRevision = 'c'.repeat(64);
const correlationId = 'catalog-search-source-contract-test';
const draft = 'DRAFT';
const sourceEpoch = '41';
const impactKind = 'PRODUCT';
const impactEntries = [
  { epoch: sourceEpoch, impactSeq: '1', kind: impactKind, productId: product(1) },
  { epoch: sourceEpoch, impactSeq: '2', kind: impactKind, productId: product(2) },
];

const ref = (resourceId: string, tenant = tenantId) =>
  ({ moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId: tenant }) as const;

/* --------------------------------------------------------------------------------------------- */
/* Recording executor                                                                             */

interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

const normalized = (text: string) => text.replaceAll(/\s+/gu, ' ');
const positional = (values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
const familyOf = (sql: string) => /\/\* catalog-search-source (?<family>[\w.]+) \*\//u.exec(sql)?.groups?.['family'];
const idParam = (params: readonly unknown[]) =>
  Schema.decodeUnknownSync(Schema.Array(Schema.String))(params.find((param) => Array.isArray(param)) ?? []);
const headRow = (productId: string) => ({
  brandClaim: null,
  brandComplete: true,
  brandHeadRevision: null,
  brandId: null,
  brandLifecycle: null,
  brandRevision: null,
  description: null,
  localizedComplete: true,
  localizedRevision: null,
  localizedState: null,
  name: null,
  productId,
});

/** Inventory of DRAFT Products, so every enumerated identity is a NOT_CANDIDATE row and no fact family runs. */
const fixture = (inventory: readonly string[] = []) => {
  const statements: Statement[] = [];
  const measured: Statement[] = [];
  const answer = (text: string, params: readonly unknown[]): readonly object[] => {
    const family = familyOf(text);
    if (family !== undefined) {
      return family === 'heads' ? idParam(params).map((id) => positional([headRow(id)])) : [];
    }
    if (text.includes('inventory_anchor')) {
      return inventory.length === 0
        ? [positional([null, '7', null, null])]
        : inventory.map((id) => positional([1, '7', draft, id]));
    }
    if (text.includes('with ordinality')) {
      return idParam(params).map((id) => positional([1, draft, id, id]));
    }
    if (text.includes('search_source_impacts')) {
      return [positional([false, incarnation, '7', impactEntries, boundary, true, sourceEpoch])];
    }
    return text.includes('search_source_basis')
      ? [positional([incarnation, '7', boundary, sourceEpoch])]
      : [positional([instant])];
  };
  const execute = (sql: string, params: readonly unknown[]) => {
    const text = normalized(sql);
    statements.push({ params, sql: text });
    if (text.includes("set_config('ontos.tenant_id'")) {
      const [installedTenantId, installedSeller] = params;
      return Effect.succeed([{ legal_entity_id: installedSeller, role, tenant_id: installedTenantId }]);
    }
    if (text.includes('current_user')) {
      return Effect.succeed([{ role }]);
    }
    if (!text.includes('"catalog"') && !text.includes('clock_timestamp') && !text.includes('unnest')) {
      return Effect.succeed([]);
    }
    return Effect.succeed(answer(text, params));
  };
  return {
    execute,
    layer: scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    measured,
    statements,
  };
};

const measure = <A, E>(
  script: ReturnType<typeof fixture>,
  scope: OperationalScope,
  run: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E>,
  executor: ScopedTransactionExecutor,
) => {
  const { legalEntityId, tenantId: installedTenantId } = scope;
  expect(executor.scope).toEqual(
    legalEntityId === undefined ? { tenantId: installedTenantId } : { legalEntityId, tenantId: installedTenantId },
  );
  const start = script.statements.length;
  return Effect.suspend(() => run(executor)).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        const end = script.statements.length;
        script.measured.push(...script.statements.slice(start, end));
      }),
    ),
  );
};

const scoped = <A, E>(
  script: ReturnType<typeof fixture>,
  scope: OperationalScope,
  run: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* transact() {
    const databaseContext = yield* Layer.build(script.layer);
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => measure(script, scope, run, executor)),
      ),
    );
  }).pipe(Effect.scoped);

const kindOf = (statement: Statement): string | undefined => {
  const family = familyOf(statement.sql);
  if (family !== undefined) {
    return family;
  }
  if (statement.sql.includes('inventory_anchor')) {
    return 'page';
  }
  if (statement.sql.includes('with ordinality')) {
    return 'refs';
  }
  if (statement.sql.includes('search_source_impacts')) {
    return 'impacts';
  }
  if (statement.sql.includes('search_source_basis')) {
    return 'basis';
  }
  return statement.sql.includes('clock_timestamp') ? 'instant' : undefined;
};

/* --------------------------------------------------------------------------------------------- */
/* Scopes                                                                                         */

const systemScope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${uuid('a2222222', 1)}`,
  authMethod: 'system',
  correlationId,
  legalEntityId: seller,
  principalId,
  tenantId,
};

const recovery = {
  originalActionInvocationId: uuid('a3333333', 1),
  originalActionKey: 'commerce.search.run-search-projection',
  originalAuthContextRef: 'job:original:run:1',
  originalIdempotencyKey: 'original-idempotency-key',
  originalPrincipalId: principalId,
  originalRequestHash: 'a'.repeat(64),
  requestHash: 'b'.repeat(64),
};

interface ClaimOverrides {
  readonly recovery?: typeof recovery;
  readonly sourceAppId?: string;
  readonly workerKey?: string | null;
  readonly workloadKey?: string;
}

/** A Shell-verified Search worker claim for this read; an override of `null` removes the key. */
const workloadScope = (claim: ClaimOverrides = {}, scope: Partial<OperationalScope> = {}) =>
  trustVerifiedGatewayPrincipalContext(
    { ...systemScope, ...scope },
    compositionRevision,
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)(
      Object.fromEntries(
        Object.entries({
          admissionInvocationId: uuid('a4444444', 1),
          bindingIncarnation: seller,
          declarationKey: 'commerce.catalog.catalog-search-source.read',
          entrypointKey: 'commerce.catalog.api.catalog-search-source',
          jobKey,
          legalEntityId: seller,
          legalEntityScope: 'required',
          originalOwnerBindingIncarnation: uuid('a5555555', 1),
          originalPrincipalId: principalId,
          originalWorkloadBindingIncarnation: uuid('a6666666', 1),
          originalWorkloadKey: searchBuild,
          runReference: uuid('a2222222', 1),
          schemaVersion: '1',
          sourceAppId: searchApp,
          sourceBuildMarker: 'test-build',
          sourceMode: 'worker',
          workerKey: jobKey,
          workloadKey: searchBuild,
          ...claim,
        }).filter(([, value]) => value !== null),
      ),
    ),
  );

const staffScope: OperationalScope = {
  authBindingId: uuid('a7777777', 1),
  authContextRef: 'better-auth-session:staff',
  authMethod: 'session',
  correlationId,
  legalEntityId: seller,
  principalId,
  tenantId,
};

/** A storefront client relayed by Search, as Core seals it for an admitted Guest. */
const relayedGuest = (sellerScope: { readonly legalEntityId?: string } = {}) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: uuid('a8888888', 1),
        authContextRef: 'better-auth-api-key:storefront',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        principalId,
        tenantId,
        ...sellerScope,
      }),
      correlationId,
    },
    compositionRevision,
    undefined,
    { appId: searchApp, buildMarker: 'caller-build', principalId: uuid('a9999999', 1) },
  );

/* --------------------------------------------------------------------------------------------- */
/* Requests                                                                                       */

const decodeRequest = Schema.decodeUnknownSync(CatalogSearchSourceRequestSchema);
const basis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation,
  inventoryEpoch: '7',
  locale: 'cs',
  nextBoundary: boundary,
  schemaVersion: '1',
  sourceEpoch,
  tenantId,
});
const foreignBasis: CatalogSearchBasis = { ...basis, tenantId: foreignTenantId };
const root = decodeRequest({ _tag: 'ROOT', limit: 30, locale: 'cs' });
const foreignRequests = [
  decodeRequest({ _tag: 'AFTER', afterProductId: product(1), basis: foreignBasis, limit: 30 }),
  decodeRequest({ _tag: 'BY_REFS', locale: 'cs', productRefs: [ref(product(1), foreignTenantId)] }),
  decodeRequest({ _tag: 'IMPACT_SINCE', afterImpactSeq: '0', basis: foreignBasis, limit: 30 }),
];
const isUnavailable = Schema.is(CatalogSearchUnavailableSchema);

/** The registered read exactly as Core runs it: its own service factory, then its `{ load }` handler. */
const sourceRead = (input: CatalogSearchSourceRequest, scope: OperationalScope, script: ReturnType<typeof fixture>) =>
  scoped(script, scope, (executor) =>
    getReadServiceFactory(catalogSearchSourceRead)(executor, scope, compositionRevision).pipe(
      Effect.flatMap((services) =>
        getReadHandler(catalogSearchSourceRead)(input, {
          readKey: catalogSearchSourceRead.descriptor.readKey,
          scope,
          services,
        }),
      ),
    ),
  );

const pageRowsOf = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('PAGE', ({ rows }) => rows),
    Match.orElse(() => expect.unreachable('Expected a PAGE')),
  );

describe('catalog-search-source descriptor', () => {
  it('admits only the Search projection workload, seller-scoped, with metadata evidence over the domain schemas', () => {
    const { descriptor } = catalogSearchSourceRead;
    expect(descriptor.accessWorkload?.workloads).toEqual([searchBuild]);
    expect(descriptor.accessActor).toBeUndefined();
    expect(descriptor.legalEntityScope).toBe('required');
    expect(descriptor.evidencePolicy).toEqual({
      captureMode: 'metadata_only',
      policyKey: 'commerce.catalog.api.catalog-search-source.evidence.v1',
    });
    expect(CatalogSearchSourceRequestSchema).toBe(ContractSourceRequestSchema);
    expect(CatalogSearchSourceResponseSchema).toBe(ContractSourceResponseSchema);
    expect(descriptor.inputSchema).toBe(ContractSourceRequestSchema);
    expect(descriptor.resultSchema).toBe(ContractSourceResponseSchema);
  });
});

describe('catalog-search-source admission', () => {
  it.effect('reaches the batch reader for the verified seller-scoped Search worker claim', () =>
    Effect.gen(function* reaches() {
      const script = fixture();
      const read = yield* sourceRead(root, workloadScope(), script);
      expect(pageRowsOf(read.result)).toEqual([]);
      expect(read.evidence.resultCount).toBe(0);
      expect(script.measured.map(kindOf)).toEqual(['instant', 'basis', 'page', 'basis']);
    }),
  );

  it.effect('refuses a relayed Guest and every other caller before any statement', () =>
    Effect.gen(function* refuses() {
      const refused: readonly OperationalScope[] = [
        relayedGuest(),
        relayedGuest({ legalEntityId: seller }),
        workloadScope({ sourceAppId: assortmentApp, workerKey: null, workloadKey: assortmentBuild }),
        staffScope,
        workloadScope({ recovery }),
        workloadScope({ workerKey: null }),
        workloadScope({}, { legalEntityId: otherSeller }),
        systemScope,
      ];
      yield* Effect.forEach(
        refused,
        (scope) =>
          Effect.gen(function* refusal() {
            const script = fixture();
            expect(yield* Effect.flip(sourceRead(root, scope, script))).toBeInstanceOf(ReadPermissionDenied);
            expect(script.measured).toEqual([]);
          }),
        { concurrency: 1 },
      );
    }),
  );
});

describe('catalog-search-source binding', () => {
  it.effect('answers ROOT through the batch reader on the scoped executor with the row count as evidence', () =>
    Effect.gen(function* rootPage() {
      const script = fixture([product(1), product(2)]);
      const read = yield* sourceRead(root, workloadScope(), script);
      const rows = pageRowsOf(read.result);
      expect(rows.map(({ productRef }) => productRef)).toEqual([ref(product(1)), ref(product(2))]);
      expect(read.evidence.resultCount).toBe(rows.length);
      expect(catalogSearchSourceResponseMatchesRequest(root, read.result)).toBe(true);
      expect(script.measured.map(kindOf)).toEqual(['instant', 'basis', 'page', 'heads', 'basis']);
      expect(script.measured.find((statement) => kindOf(statement) === 'page')?.params).toContain(tenantId);
    }),
  );

  it.effect('records neutral SQL inside the measured window without setup or teardown', () =>
    Effect.gen(function* neutralStatement() {
      const script = fixture();
      const sql = 'SELECT 1';
      yield* scoped(script, workloadScope(), () => script.execute(sql, []));
      expect(script.measured).toEqual([{ params: [], sql }]);
    }),
  );

  it.effect('counts the rows of a successful BY_REFS verdict', () =>
    Effect.gen(function* refs() {
      const productRefs = [ref(product(1))];
      const input = decodeRequest({ _tag: 'BY_REFS', locale: 'cs', productRefs });
      const script = fixture([product(1)]);
      const read = yield* sourceRead(input, workloadScope(), script);
      const rows = Match.value(read.result).pipe(
        Match.tag('REFS', (answer) => answer.rows),
        Match.orElse(() => expect.unreachable('Expected REFS')),
      );
      expect(rows.map(({ productRef }) => productRef)).toEqual(productRefs);
      expect(read.evidence.resultCount).toBe(1);
      expect(catalogSearchSourceResponseMatchesRequest(input, read.result)).toBe(true);
      expect(script.measured.map(kindOf)).toEqual(['instant', 'basis', 'refs', 'heads', 'basis']);
    }),
  );

  it.effect('counts the impacts of a successful IMPACT_SINCE verdict', () =>
    Effect.gen(function* impacts() {
      const input = decodeRequest({
        _tag: 'IMPACT_SINCE',
        afterImpactSeq: '0',
        basis: { ...basis, sourceEpoch: '40' },
        limit: 30,
      });
      const script = fixture();
      const read = yield* sourceRead(input, workloadScope(), script);
      const delivered = Match.value(read.result).pipe(
        Match.tag('IMPACTS', (answer) => answer.impacts),
        Match.orElse(() => expect.unreachable('Expected IMPACTS')),
      );
      expect(delivered).toEqual(
        impactEntries.map(({ epoch, impactSeq, kind, productId }) => ({
          _tag: kind,
          impactSeq,
          productRef: ref(productId),
          sourceEpoch: epoch,
        })),
      );
      expect(read.evidence.resultCount).toBe(2);
      expect(catalogSearchSourceResponseMatchesRequest(input, read.result)).toBe(true);
      expect(script.measured.map(kindOf)).toEqual(['impacts']);
    }),
  );

  it.effect('answers AFTER, BY_REFS and IMPACT_SINCE of another Tenant UNAVAILABLE without a statement', () =>
    Effect.gen(function* foreign() {
      yield* Effect.forEach(
        foreignRequests,
        (input) =>
          Effect.gen(function* foreignRequest() {
            const script = fixture([product(1)]);
            const read = yield* sourceRead(input, workloadScope(), script);
            expect([isUnavailable(read.result), read.evidence.resultCount]).toEqual([true, 0]);
            expect(script.measured).toEqual([]);
          }),
        { concurrency: 1 },
      );
    }),
  );

  it.effect('replaces an answer that does not match its request by UNAVAILABLE', () =>
    Effect.gen(function* mismatch() {
      const page = (yield* sourceRead(root, workloadScope(), fixture([product(1)]))).result;
      const byRefs = decodeRequest({ _tag: 'BY_REFS', locale: 'cs', productRefs: [ref(product(1))] });
      expect(catalogSearchSourceResponseMatchesRequest(byRefs, page)).toBe(false);
      const answer = yield* readCatalogSearchSourceAnswer(byRefs, workloadScope(), {
        read: () => Effect.succeed(page),
      });
      expect(isUnavailable(answer)).toBe(true);
    }),
  );
});
