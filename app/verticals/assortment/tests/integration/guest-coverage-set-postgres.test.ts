import { randomUUID } from 'node:crypto';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import {
  GUEST_COVERAGE_PARSE_OPTIONS,
  GuestCoverageProductRefSchema,
  GuestCoverageSealSchema,
  GuestCoverageVerifyRequestSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type { GuestCoverageVerifyRequest } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  SealGuestDiscoveryCoverageRequestSchema,
  sealGuestDiscoveryCoverageOperation,
} from '@app/assortment-contracts/seal-guest-discovery-coverage';
import {
  CATALOG_SEARCH_REF_LIMIT,
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { DiscoveryClassificationObservationSchema } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { GuestDiscoverySliceBasisResponseSchema } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { GuestStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  SHARED_RUNTIME_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  findPostgresFailure,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { TransactionCapability, TransactionFacts } from '@app/core-runtime/sdk';
import {
  addTestGatewayScopeGrantCleanup,
  registerTestGatewayScopeGrant,
} from '@app/core-runtime/testing/gateway-scope-grant';
import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { and, eq, sql } from 'drizzle-orm';
import { Array as Arr, DateTime, Deferred, Effect, Fiber, Option, Ref, Schema } from 'effect';
import { Statement } from 'effect/sql';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import type { GuestBuildOwnerCalls } from '../../src/adapters/guest-build-owner-calls.ts';
import { serveGuestCoverageBuild } from '../../src/api/seal-guest-discovery-coverage.read.ts';
import {
  guestCoverageBuilds,
  guestCoverageMembers,
  guestCoveragePages,
  guestCoverageSeals,
} from '../../src/database/schema.ts';
import { resolveGuestBuildCoverage } from '../../src/services/guest-coverage-evaluator.ts';
import { verifyGuestCoverage } from '../../src/services/guest-coverage-verification.ts';
import { readGuestCoverageVerificationSnapshot } from '../../src/services/guest-coverage-verification-snapshot.ts';
import { assortmentPolicyPersistenceForScope } from '../../src/services/policy-administration.service.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';

const audience = 'assortment';
const searchWorkload = 'commerce.search.discovery-projection';
const searchJob = 'commerce.search.run-search-projection-work';
/** Market Catalog names a Market by its UUID; Assortment compares a Market reference only in that canonical form. */
const slice = { channel: 'B2C', languageTag: 'cs-CZ', marketId: randomUUID(), storefrontAppId: 'shop-cz' } as const;
const classificationBasis = 'assignments:3;hierarchy:2';
const basisKey = `v1:${'a'.repeat(64)}`;
/** The Registry UUID of the active Storefront Application the Customer Context material names; the slice keeps the slug. */
const storefrontApplicationId = randomUUID();
const before = '2020-01-01T00:00:00.000Z';
const transitionAt = DateTime.makeUnsafe('2090-01-01T00:00:00.000Z');
const candidateDigest = `v1-${'0'.repeat(64)}`;
const unavailable = { status: 'UNVERIFIABLE' } as const;
const decodeBuild = Schema.decodeUnknownSync(SealGuestDiscoveryCoverageRequestSchema);
const decodeVerify = Schema.decodeUnknownSync(Schema.toType(GuestCoverageVerifyRequestSchema));

type Seller = OperationalScope & { readonly legalEntityId: string };
type Database = TestDatabaseFromClient<typeof coreRelations>;
const seller = (tenantId: string, principalId: string): Seller => {
  const runReference = randomUUID();
  return {
    authContextRef: `job:${searchJob}:run:${runReference}`,
    authMethod: 'system',
    correlationId: runReference,
    legalEntityId: randomUUID(),
    principalId,
    tenantId,
  };
};

const inScope = <A, E, R>(
  database: Database,
  scope: Seller,
  work: (tx: ScopedTransactionExecutor) => Effect.Effect<A, E, R>,
) =>
  database.transaction((tx) =>
    installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(work)),
  );

const seedIdentity = Effect.fnUntraced(function* seedIdentity(
  client: PgClient.PgClient,
  scope: Seller,
  newTenant: boolean,
) {
  const { legalEntityId, principalId, tenantId } = scope;
  if (newTenant) {
    const slug = `coverage-${tenantId}`;
    yield* client`insert into core.tenants (tenant_id, slug, name, status, default_locale)
      values (${tenantId}::uuid, ${slug}, 'Coverage fixture', 'active', 'cs')`;
    yield* client`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
      values (${principalId}::uuid, ${tenantId}::uuid, 'human', 'Coverage fixture', 'active')`;
  }
  yield* client`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
    values (${legalEntityId}::uuid, ${tenantId}::uuid, 'Coverage seller', 'CZ', ${legalEntityId}, 'active')`;
});

const workerScope = Effect.fnUntraced(function* workerScope(issuer: PgClient.PgClient, scope: Seller) {
  const { assertion } = yield* registerTestGatewayScopeGrant(
    issuer,
    { ...scope, audience },
    defineDatabaseIdentityEnrollment([]),
  );
  const { provider } = sealGuestDiscoveryCoverageOperation;
  const claim = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    admissionInvocationId: randomUUID(),
    bindingIncarnation: randomUUID(),
    declarationKey: 'commerce.assortment.seal-guest-discovery-coverage.read',
    entrypointKey: provider.entrypointKey,
    jobKey: searchJob,
    legalEntityId: scope.legalEntityId,
    legalEntityScope: 'required',
    originalOwnerBindingIncarnation: randomUUID(),
    originalPrincipalId: scope.principalId,
    originalWorkloadBindingIncarnation: randomUUID(),
    originalWorkloadKey: searchWorkload,
    runReference: scope.correlationId,
    schemaVersion: provider.schemaVersion,
    sourceAppId: 'commerce-search',
    sourceBuildMarker: 'coverage-postgres',
    sourceMode: 'worker',
    workerKey: searchJob,
    workloadKey: searchWorkload,
  });
  return trustVerifiedGatewayPrincipalContext(scope, 'c'.repeat(64), { assertion, audience }, undefined, claim);
});

const seedPolicy = (admin: Database, scope: Seller, effect: 'ALLOW' | 'DENY', effectiveFrom = before) =>
  inScope(admin, scope, (tx) =>
    Effect.gen(function* seedPolicyRows() {
      const { legalEntityId, principalId, tenantId } = scope;
      const actor = { actorPrincipalId: principalId, tenantId };
      const store = assortmentPolicyPersistenceForScope(tx, scope);
      const metadata = { provenanceRef: 'guest-coverage-postgres', reason: 'Seed a seller-scoped discovery policy' };
      const created = yield* store.createRule({
        ...Schema.decodeUnknownSync(CreateRulePayloadSchema)({
          ...metadata,
          effect,
          purpose: 'VISIBILITY',
          selector: { kind: 'ALL' },
          stableCode: `coverage.${legalEntityId}.${effect.toLowerCase()}`,
        }),
        ...actor,
        actionInvocationId: randomUUID(),
      });
      if (!('initialRuleRevisionId' in created)) {
        expect.unreachable('Expected a new rule revision');
      }
      const bound = yield* store.createBinding({
        ...Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
          ...metadata,
          audience: { kind: 'SHARED' },
          commercialScope: {
            channelRef: {
              moduleId: 'commerce.channel',
              resourceId: slice.channel,
              resourceType: 'commerce.channel.channel',
              tenantId,
            },
            sellingLegalEntityRef: {
              moduleId: 'core.identity',
              resourceId: legalEntityId,
              resourceType: 'core.identity.legal-entity',
              tenantId,
            },
          },
          effectiveFrom,
          ruleRevisionRef: {
            ownerModuleId: 'commerce.assortment',
            revision: '1',
            sourceRef: {
              moduleId: 'commerce.assortment',
              resourceId: created.initialRuleRevisionId,
              resourceType: 'commerce.assortment.rule-revision',
              tenantId,
            },
          },
        }),
        ...actor,
        actionInvocationId: randomUUID(),
        legalEntityId,
      });
      if (!('bindingId' in bound)) {
        expect.unreachable('Expected a new Applicability Binding');
      }
      return bound.bindingId;
    }),
  );

const materialFor = (scope: Seller, applicationId = storefrontApplicationId) =>
  Schema.decodeUnknownSync(GuestDiscoverySliceBasisResponseSchema.members[0].fields.basis)({
    basisKey,
    interval: {},
    revisions: {
      marketAssociationId: 'association-1',
      marketAssociationRevision: 1,
      marketDefinitionRevisionId: 'definition-1',
      registryOwnerRevision: 'registry-1',
    },
    storefrontApplicationId: applicationId,
    tuple: { ...slice, sellingLegalEntityId: scope.legalEntityId, tenantId: scope.tenantId },
  });

// Only remote owner answers are fixtures. The read's evaluator, policy queries and coverage writes are real.
const buildOwners = (scope: Seller, basis: CatalogSearchBasis): GuestBuildOwnerCalls => ({
  coverPage: (catalogBasis, interval, productRefs) => {
    const throughProductId = interval.throughProductId ?? expect.unreachable('Expected a bounded page');
    return Effect.succeed({
      _tag: 'COVERED',
      cover: {
        catalogBasis,
        interval:
          interval.kind === 'root'
            ? { _tag: 'ROOT', throughProductId }
            : { _tag: 'AFTER', afterProductId: interval.afterProductId, throughProductId },
        position: interval.terminal
          ? { _tag: 'SUFFIX_EXHAUSTED' }
          : { _tag: 'MORE', cursor: { afterProductId: throughProductId, basis } },
        productRefs,
      },
    });
  },
  impacted: () => Effect.succeed({ _tag: 'REBUILD' }),
  observe: (effectiveAt, productRefs) => {
    const at = DateTime.formatIso(effectiveAt);
    return Effect.succeed({
      _tag: 'OBSERVED',
      observations: productRefs.map((productRef) =>
        Schema.decodeUnknownSync(DiscoveryClassificationObservationSchema)({
          completeness: {
            observedAt: at,
            ownerRevision: classificationBasis,
            scope: {
              declaredScopeRef: `tenant-category-classification:${scope.tenantId}`,
              kind: 'SAFELY_BROADER_SCOPE',
              predicateRef: `product-classification:${scope.tenantId}:${productRef.resourceId}:effective-at:${at}`,
            },
          },
          effectiveAt: at,
          facts: { ancestors: [], directCategories: [], revision: { assignments: 3, hierarchy: 2 } },
          observedAt: at,
          productRef,
        }),
      ),
    });
  },
  observeFence: () => Effect.succeed({ _tag: 'FENCE_OBSERVED', classificationBasis }),
  sliceBasis: () => Effect.succeed({ _tag: 'ELIGIBLE', basis: materialFor(scope) }),
  verify: () => Effect.succeed({ _tag: 'CURRENT' }),
});

const transactionUnavailable = () => new TransactionAborted({ reason: 'database_unavailable' });

const runBuildBody =
  <A, E, R>(
    work: (
      services: { readonly transaction: ScopedTransactionExecutor },
      facts: TransactionFacts,
    ) => Effect.Effect<A, E, R>,
  ) =>
  (transaction: ScopedTransactionExecutor) =>
    DateTime.now.pipe(Effect.flatMap((operationAt) => work({ transaction }, { operationAt, sequence: 1 })));

const buildTransaction =
  (runtime: Database, scope: Seller): TransactionCapability<{ readonly transaction: ScopedTransactionExecutor }> =>
  (work) =>
    runtime
      .transaction((tx) =>
        installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.mapError(transactionUnavailable),
          Effect.flatMap(runBuildBody(work)),
        ),
      )
      .pipe(Effect.catchTag('SqlError', () => Effect.fail(transactionUnavailable())));

const verificationRequest = (
  seal: GuestCoverageVerifyRequest['seal'],
  productRefs: GuestCoverageVerifyRequest['productRefs'] = [],
) =>
  decodeVerify(
    {
      channel: slice.channel,
      languageTag: slice.languageTag,
      marketId: slice.marketId,
      productRefs,
      seal,
    },
    GUEST_COVERAGE_PARSE_OPTIONS,
  );

const verify = (
  runtime: Database,
  scope: Seller,
  request: GuestCoverageVerifyRequest,
  at?: DateTime.Utc,
  applicationId = storefrontApplicationId,
) =>
  Effect.gen(function* verifyInDatabase() {
    const actor = {
      legalEntityId: scope.legalEntityId,
      storefrontAppId: slice.storefrontAppId,
      tenantId: scope.tenantId,
    };
    const context = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema)({
      ...slice,
      evaluatedAt: DateTime.formatIso(yield* DateTime.now),
      guestEvidence: {
        evidenceRef: {
          moduleId: 'commerce.customer-context',
          resourceId: basisKey,
          resourceType: 'commerce.customer-context.guest-storefront-discovery-admission',
          tenantId: scope.tenantId,
        },
        ownerModuleId: 'commerce.customer-context',
      },
      materialBasis: Schema.encodeSync(GuestDiscoverySliceBasisResponseSchema.members[0].fields.basis)(
        materialFor(scope, applicationId),
      ),
      sellingLegalEntityId: scope.legalEntityId,
      subject: { kind: 'GUEST', subjectRef: basisKey },
      tenantId: scope.tenantId,
    });
    return yield* verifyGuestCoverage(request, actor, {
      admit: () => Effect.succeed({ context, outcome: 'ADMITTED' }),
      classificationFence: () => Effect.succeed({ classificationBasis, searchBasis: 'CURRENT' as const }),
      guestPolicy: () => Effect.die('No policy write happens between a seal and its verification in this suite'),
      snapshot: (seal, ids) => {
        const read = inScope(runtime, scope, (tx) => readGuestCoverageVerificationSnapshot(tx, seal, ids));
        return at === undefined
          ? read
          : TestClock.setTime(DateTime.toEpochMillis(at)).pipe(Effect.andThen(read), Effect.provide(TestClock.layer()));
      },
    });
  });

const buildCoverage = Effect.fnUntraced(function* buildCoverage(
  runtime: Database,
  scope: Seller,
  count: number,
  expected: number,
) {
  const buildId = randomUUID();
  const basis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
    incarnation: buildId,
    inventoryEpoch: '1',
    locale: slice.languageTag,
    schemaVersion: '1',
    sourceEpoch: '7',
    tenantId: scope.tenantId,
  });
  const catalogBasis = catalogSearchBasisStamp(basis);
  const productRefs = Array.from({ length: count }, () => randomUUID())
    .toSorted()
    .map((resourceId) =>
      Schema.decodeUnknownSync(GuestCoverageProductRefSchema)({
        moduleId: 'commerce.catalog',
        resourceId,
        resourceType: 'commerce.catalog.product',
        tenantId: scope.tenantId,
      }),
    );
  const throughProductId = productRefs.at(-1)?.resourceId ?? expect.unreachable('Expected Catalog Products');
  const transaction = buildTransaction(runtime, scope);
  const run = (input: typeof SealGuestDiscoveryCoverageRequestSchema.Encoded) =>
    serveGuestCoverageBuild(
      decodeBuild(input, GUEST_COVERAGE_PARSE_OPTIONS),
      { scope, transaction },
      (request, caller, transact) => resolveGuestBuildCoverage(request, caller, buildOwners(scope, basis), transact),
    );
  const build = { buildId, catalogBasis };
  expect((yield* run({ ...build, buildVersion: 1, slice, step: 'BEGIN' })).result.outcome).toBe('STARTED');
  // BEGIN persists both storefront identities: the slug the caller selected and the Registry UUID of the material.
  expect(
    yield* inScope(runtime, scope, (tx) =>
      tx
        .select({
          storefrontAppId: guestCoverageBuilds.storefrontAppId,
          storefrontApplicationId: guestCoverageBuilds.storefrontApplicationId,
        })
        .from(guestCoverageBuilds)
        .where(eq(guestCoverageBuilds.buildId, buildId)),
    ),
  ).toEqual([{ storefrontAppId: slice.storefrontAppId, storefrontApplicationId }]);
  const pages = Arr.chunksOf(productRefs, CATALOG_SEARCH_REF_LIMIT);
  const sealInput = { ...build, pageCount: pages.length, step: 'SEAL' as const, throughProductId };
  expect((yield* run(sealInput)).result).toMatchObject({ outcome: 'REJECTED', reason: 'COVER_INCOMPLETE' });
  yield* Effect.forEach(
    pages,
    (refs, pageOrdinal) => {
      const end = refs.at(-1)?.resourceId ?? expect.unreachable('Expected a nonempty page');
      const afterProductId = pages[pageOrdinal - 1]?.at(-1)?.resourceId;
      const bounds = { terminal: pageOrdinal === pages.length - 1, throughProductId: end };
      const interval =
        afterProductId === undefined
          ? { ...bounds, kind: 'root' as const }
          : { ...bounds, afterProductId, kind: 'after' as const };
      return Effect.gen(function* stagePage() {
        const { result } = yield* run({ ...build, interval, pageOrdinal, productRefs: refs, step: 'PAGE' });
        expect(result).toMatchObject({
          includedProductRefs: refs.slice(0, Math.max(0, expected - pageOrdinal * CATALOG_SEARCH_REF_LIMIT)),
          outcome: 'STAGED',
        });
      });
    },
    { discard: true },
  );
  expect(
    yield* inScope(runtime, scope, (tx) =>
      tx.select().from(guestCoverageSeals).where(eq(guestCoverageSeals.buildId, buildId)),
    ),
  ).toEqual([]);
  if (expected > 0) {
    const [page] = yield* inScope(runtime, scope, (tx) =>
      tx
        .select()
        .from(guestCoveragePages)
        .where(and(eq(guestCoveragePages.buildId, buildId), eq(guestCoveragePages.pageOrdinal, 0))),
    );
    const receipt = page ?? expect.unreachable('Expected a committed PAGE receipt');
    const candidate = Schema.decodeUnknownSync(Schema.toType(GuestCoverageSealSchema))(
      {
        catalogBasis: receipt.catalogBasis,
        classificationBasis: receipt.classificationBasis,
        digest: candidateDigest,
        policyEpoch: receipt.policyEpoch,
        setId: buildId,
        sliceBasisKey: receipt.sliceBasisKey,
        validFrom: DateTime.fromDateUnsafe(receipt.validFrom),
        validUntil: DateTime.fromDateUnsafe(receipt.validUntil),
      },
      GUEST_COVERAGE_PARSE_OPTIONS,
    );
    expect(yield* verify(runtime, scope, verificationRequest(candidate, productRefs.slice(0, 1)))).toEqual(unavailable);
  }
  const { result } = yield* run(sealInput);
  if (result.step !== 'SEAL' || result.outcome !== 'SEALED') {
    return expect.unreachable(`Expected sealed coverage, got ${result.outcome}`);
  }
  expect(
    (yield* run({ seal: { digest: result.seal.digest, setId: result.seal.setId }, slice, step: 'STATUS' })).result
      .outcome,
  ).toBe('CURRENT');
  return { buildId, productRefs, seal: result.seal };
});

const visibility = (runtime: Database, scope: Seller, id: string) =>
  inScope(runtime, scope, (tx) =>
    Effect.all(
      [
        tx.select().from(guestCoverageBuilds).where(eq(guestCoverageBuilds.buildId, id)),
        tx.select().from(guestCoveragePages).where(eq(guestCoveragePages.buildId, id)),
        tx.select().from(guestCoverageMembers).where(eq(guestCoverageMembers.buildId, id)),
        tx.select().from(guestCoverageSeals).where(eq(guestCoverageSeals.buildId, id)),
      ],
      { concurrency: 1 },
    ).pipe(Effect.map((rows) => rows.map((table) => table.length))),
  );

interface RecordedJoin {
  readonly params: readonly unknown[];
  readonly text: string;
}

const recordJoins = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* captureJoinStatements() {
    const joins = yield* Ref.make<readonly RecordedJoin[]>([]);
    const value = yield* Effect.provideService(work, Statement.CurrentTransformer, (statement) => {
      const [text, params] = statement.compile();
      return (
        /"guest_coverage_(?:builds|members|pages|seals)"|read_guest_coverage_verification/u.test(text)
          ? Ref.update(joins, (entries) => [...entries, { params, text }])
          : Effect.void
      ).pipe(Effect.as(statement));
    });
    return { joins: yield* Ref.get(joins), value };
  });

interface RoutineTarget {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

/** One owner routine call, by its exact signature: the statement takes the target Tenant and Seller first. */
interface OwnerRoutineCall {
  readonly parameters: (target: RoutineTarget) => readonly string[];
  readonly signature: string;
  readonly statement: string;
}

const insufficientPrivilege = '42501';
const browseOperationTime = '2030-01-01T00:00:00.000Z';
const browseContextId = `v1-${'b'.repeat(64)}`;
const evidenceFingerprint = 'e'.repeat(64);

const browseRoutine = (name: string, payload: string, values: readonly string[]): OwnerRoutineCall => ({
  parameters: ({ legalEntityId, tenantId }) => [tenantId, legalEntityId, ...values],
  signature: `assortment.${name}(uuid,uuid,jsonb)`,
  statement: `select payload from assortment.${name}($1::uuid, $2::uuid, ${payload})`,
});

/** D24 browsing reads current candidates only and takes no fence lock. */
const candidateRead = browseRoutine(
  'read_guest_visibility_candidates',
  `jsonb_build_object('operationTime', $3::text)`,
  [browseOperationTime],
);

/** The three D24 storefront browse routines with a payload each one accepts. */
const browseRoutines: readonly OwnerRoutineCall[] = [
  candidateRead,
  browseRoutine(
    'record_guest_browse_context',
    `jsonb_build_object('channelResourceId', 'B2C', 'guestBrowseContextId', $3::text, 'marketAssociationRevision', 1,
      'marketDefinitionRevisionResourceId', $4::text, 'marketOwnerRevision', $4::text, 'marketResourceId', $4::text,
      'storefrontAppId', 'guest-shop', 'storefrontOwnerRevision', $4::text, 'storefrontResourceId', $5::text)`,
    [browseContextId, randomUUID(), storefrontApplicationId],
  ),
  browseRoutine(
    'record_guest_visibility_decision_evidence',
    `jsonb_build_object('decisionJson', '{}'::jsonb, 'materialFingerprint', $3::text, 'outcome', 'ELIGIBLE',
      'requestFingerprint', $3::text, 'requestJson', jsonb_build_object('decisionPurpose', 'VISIBILITY',
      'subject', jsonb_build_object('kind', 'GUEST_PURCHASE_CONTEXT')))`,
    [evidenceFingerprint],
  ),
];

/**
 * The build fence lock, the live coverage verification and the three browse routines: the signatures only the
 * Assortment request login runs.
 */
const ownerRoutines: readonly OwnerRoutineCall[] = [
  {
    parameters: ({ tenantId }) => [tenantId],
    signature: 'assortment.lock_decision_set_fence(uuid)',
    statement: 'select generation from assortment.lock_decision_set_fence($1::uuid)',
  },
  browseRoutine(
    'read_guest_coverage_verification',
    `jsonb_build_object('digest', $3::text, 'productRefs', '[]'::jsonb, 'setId', $4::text)`,
    [`v1-${'c'.repeat(64)}`, randomUUID()],
  ),
  ...browseRoutines,
];

const ApplicabilityBindingIdSchema = Schema.String.pipe(Schema.brand('ApplicabilityBindingId'));
const CandidateRowsSchema = Schema.Array(
  Schema.Struct({
    payload: Schema.Struct({ bindings: Schema.Array(Schema.Struct({ bindingId: ApplicabilityBindingIdSchema })) }),
  }),
);

/**
 * Call `routine` for `target` as the Assortment request login inside the scope sealed for `fixture`, after the
 * caller has pointed the writable session settings at `settings`. Only the sealed scope may decide.
 */
const underSealedScope = (
  client: PgClient.PgClient,
  fixture: GuestVisibilityFixture,
  settings: RoutineTarget,
  target: RoutineTarget,
  routine: OwnerRoutineCall,
) =>
  fixture.asRuntime(() =>
    Effect.gen(function* conflictingSettings() {
      yield* client`select set_config('ontos.tenant_id', ${settings.tenantId}, true), set_config('ontos.legal_entity_id', ${settings.legalEntityId}, true)`;
      return yield* client.unsafe<{ readonly payload: unknown }>(routine.statement, routine.parameters(target));
    }),
  );

/** The SQLSTATE the database refused `attempt` with. */
const refusalState = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
  Effect.flip(attempt).pipe(Effect.map((failure) => Option.map(findPostgresFailure(failure), ({ code }) => code)));

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('stages and verifies seller-scoped Guest coverage with one indexed join for 30 Products', () =>
    Effect.scoped(
      Effect.gen(function* coveragePostgres() {
        const connections = yield* loadDatabaseIdentityConnections({
          enrollment: defineDatabaseIdentityEnrollment([]),
          envPath: '/dev/null',
        });
        const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
        const issuer = yield* makeTestPgClient(
          yield* identityConnectionString(connections, SHELL_GATEWAY_ISSUER_IDENTITY),
        );
        const client = yield* makeTestPgClient(
          yield* identityConnectionString(connections, ASSORTMENT_REQUEST_IDENTITY),
        );
        expect(yield* client`select session_user as role`).toEqual([{ role: ASSORTMENT_REQUEST_IDENTITY.role }]);
        const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
        const runtime = yield* makeTestDatabaseFromClient(client, coreRelations);
        const own = seller(randomUUID(), randomUUID());
        const other = seller(own.tenantId, own.principalId);
        const foreign = seller(randomUUID(), randomUUID());
        yield* seedIdentity(adminClient, own, true);
        yield* seedIdentity(adminClient, other, false);
        yield* seedIdentity(adminClient, foreign, true);
        yield* addTestGatewayScopeGrantCleanup(adminClient, [own.tenantId, foreign.tenantId]);
        const currentAllow = yield* seedPolicy(admin, own, 'ALLOW');
        const scheduledDeny = yield* seedPolicy(admin, own, 'DENY', DateTime.formatIso(transitionAt));
        yield* seedPolicy(admin, other, 'DENY');
        yield* seedPolicy(admin, foreign, 'ALLOW');
        const primary = yield* workerScope(issuer, own);
        // D24 browsing at an instant inside the current ALLOW, before the scheduled DENY starts, sees only the Bindings
        // current then; the build below must still end its validity at the scheduled start.
        expect(DateTime.isLessThan(DateTime.makeUnsafe(browseOperationTime), transitionAt)).toBe(true);
        const browsed = Schema.decodeUnknownSync(CandidateRowsSchema)(
          yield* inScope(runtime, primary, () => client.unsafe(candidateRead.statement, candidateRead.parameters(own))),
        );
        const browsedIds = browsed.flatMap(({ payload }) => payload.bindings.map(({ bindingId }) => bindingId));
        expect(browsedIds).toEqual([currentAllow]);
        expect(browsedIds).not.toContain(scheduledDeny);
        const sameTenant = yield* workerScope(issuer, other);
        const differentTenant = yield* workerScope(issuer, foreign);
        const full = yield* buildCoverage(runtime, primary, CATALOG_SEARCH_REF_LIMIT + 1, CATALOG_SEARCH_REF_LIMIT + 1);
        const empty = yield* buildCoverage(runtime, sameTenant, 1, 0);
        expect(yield* visibility(runtime, sameTenant, empty.buildId)).toEqual([1, 1, 0, 1]);
        expect((yield* verify(runtime, sameTenant, verificationRequest(empty.seal))).status).toBe('CURRENT');
        expect(yield* verify(runtime, sameTenant, verificationRequest(empty.seal, empty.productRefs))).toEqual({
          status: 'STALE',
        });
        const subset = full.productRefs.slice(0, CATALOG_SEARCH_REF_LIMIT);
        const productIds = subset.map(({ resourceId }) => resourceId);
        const changedSeal = verificationRequest(
          {
            ...full.seal,
            digest: full.seal.digest === candidateDigest ? `v1-${'1'.repeat(64)}` : candidateDigest,
          },
          subset,
        );
        const changedSnapshot = yield* inScope(runtime, primary, (tx) =>
          readGuestCoverageVerificationSnapshot(tx, changedSeal.seal, productIds),
        );
        expect(changedSnapshot.joined).toBeUndefined();
        expect(yield* verify(runtime, primary, changedSeal)).toEqual(unavailable);
        expect(yield* verify(runtime, sameTenant, verificationRequest(full.seal))).toEqual(unavailable);
        expect(yield* visibility(runtime, primary, full.buildId)).toEqual([1, 2, CATALOG_SEARCH_REF_LIMIT + 1, 1]);
        expect(yield* visibility(runtime, sameTenant, full.buildId)).toEqual([0, 0, 0, 0]);
        expect(yield* visibility(runtime, differentTenant, full.buildId)).toEqual([0, 0, 0, 0]);
        expect(yield* verify(runtime, differentTenant, verificationRequest(full.seal))).toEqual(unavailable);
        const foreignRefs = subset.map((ref) => ({ ...ref, tenantId: foreign.tenantId }));
        expect(yield* verify(runtime, differentTenant, verificationRequest(full.seal, foreignRefs))).toEqual(
          unavailable,
        );

        const issued = verificationRequest(full.seal, subset);
        expect(full.seal.validUntil).toEqual(transitionAt);
        const immediatelyBefore = DateTime.makeUnsafe(DateTime.toEpochMillis(transitionAt) - 1);
        expect((yield* verify(runtime, primary, issued, immediatelyBefore)).status).toBe('CURRENT');
        expect(yield* verify(runtime, primary, issued, transitionAt)).toEqual({ status: 'STALE' });
        // Renewed material for another Storefront Application under the same slug speaks for nothing this seal covers.
        expect(yield* verify(runtime, primary, issued, undefined, randomUUID())).toEqual(unavailable);
        expect(yield* verify(runtime, sameTenant, verificationRequest(empty.seal), undefined, randomUUID())).toEqual(
          unavailable,
        );

        // One local statement: the verification routine, with no row-lock clause and no separate fence lock.
        const { joins, value } = yield* recordJoins(verify(runtime, primary, issued));
        expect(value.status).toBe('CURRENT');
        expect(joins).toHaveLength(1);
        const join = joins[0] ?? expect.unreachable('Expected the actual verification statement');
        expect(join.text).toContain('read_guest_coverage_verification');
        expect(join.text).not.toMatch(/\bfor\s+(?:share|update|no\s+key\s+update|key\s+share)\b/iu);

        // A policy writer holds the decision-set fence row of an uncommitted change. The live verification completes
        // under a 50 ms lock timeout beside it and sees the last committed generation; after the commit the next
        // read sees the new one.
        const committed = yield* inScope(runtime, primary, (tx) =>
          readGuestCoverageVerificationSnapshot(tx, issued.seal, productIds),
        );
        const writerStarted = yield* Deferred.make<boolean>();
        const writerRelease = yield* Deferred.make<boolean>();
        const writer = yield* adminClient
          .withTransaction(
            Effect.gen(function* holdPolicyFence() {
              yield* adminClient`update assortment.assortment_decision_set_fences
                set generation = gen_random_uuid(), updated_at = now() where tenant_id = ${own.tenantId}::uuid`;
              yield* Deferred.succeed(writerStarted, true);
              yield* Deferred.await(writerRelease);
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(writerStarted);
        const beside = yield* runtime.transaction((tx) =>
          tx.execute(sql`set local lock_timeout = '50ms'`).pipe(
            Effect.andThen(installOperationalScope(tx, primary, defineDatabaseIdentityEnrollment([]))),
            Effect.flatMap((scoped) => readGuestCoverageVerificationSnapshot(scoped, issued.seal, productIds)),
          ),
        );
        expect(beside.policyEpoch).toBe(committed.policyEpoch);
        yield* Deferred.succeed(writerRelease, true);
        yield* Fiber.join(writer);
        const after = yield* inScope(runtime, primary, (tx) =>
          readGuestCoverageVerificationSnapshot(tx, issued.seal, productIds),
        );
        expect(after.policyEpoch).not.toBe(committed.policyEpoch);
      }),
    ),
  );

  suite.effect(
    'runs the D24 browse routines only as the Assortment request login, in its sealed Tenant and Seller',
    () =>
      Effect.scoped(
        Effect.gen(function* browseRoutinesPostgres() {
          const connections = yield* loadDatabaseIdentityConnections({
            enrollment: defineDatabaseIdentityEnrollment([]),
            envPath: '/dev/null',
          });
          const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
          const issuer = yield* makeTestPgClient(
            yield* identityConnectionString(connections, SHELL_GATEWAY_ISSUER_IDENTITY),
          );
          const client = yield* makeTestPgClient(
            yield* identityConnectionString(connections, ASSORTMENT_REQUEST_IDENTITY),
          );
          const shared = yield* makeTestPgClient(yield* identityConnectionString(connections, SHARED_RUNTIME_IDENTITY));
          expect(yield* client`select session_user as role`).toEqual([{ role: ASSORTMENT_REQUEST_IDENTITY.role }]);
          expect(yield* shared`select session_user as role`).toEqual([{ role: SHARED_RUNTIME_IDENTITY.role }]);
          const databases: GuestVisibilityDatabases = {
            admin: yield* makeTestDatabaseFromClient(adminClient, coreRelations),
            gateway: { admin: adminClient, issuer },
            runtime: yield* makeTestDatabaseFromClient(client, coreRelations),
          };
          const own = guestVisibilityFixture(databases, { storefrontApplicationId });
          const sameTenant = guestVisibilityFixture(databases, { storefrontApplicationId, tenantId: own.tenantId });
          const foreign = guestVisibilityFixture(databases, { storefrontApplicationId });
          yield* addTestGatewayScopeGrantCleanup(adminClient, [own.tenantId]);
          const allowed = yield* own.bind({ effect: 'ALLOW' });
          yield* sameTenant.bind({ effect: 'DENY' });
          yield* foreign.bind({ effect: 'DENY' });

          // EXECUTE, as the bootstrap left it: exactly the owner and the request login; no PUBLIC, no shared runtime.
          yield* Effect.forEach(
            ownerRoutines,
            (routine) =>
              Effect.gen(function* executors() {
                expect(
                  yield* adminClient`select distinct case when acl.grantee = 0 then 'PUBLIC' else pg_get_userbyid(acl.grantee)::text end as grantee,
                    acl.grantee = routine.proowner as owner
                  from pg_proc as routine
                  cross join lateral aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner))) as acl
                  where routine.oid = ${routine.signature}::regprocedure and acl.privilege_type = 'EXECUTE'
                  order by owner desc`,
                ).toEqual([
                  { grantee: expect.any(String), owner: true },
                  { grantee: ASSORTMENT_REQUEST_IDENTITY.role, owner: false },
                ]);
                expect(
                  yield* adminClient`select
                  has_function_privilege(${SHARED_RUNTIME_IDENTITY.role}::name, ${routine.signature}::regprocedure::oid, 'EXECUTE') as shared,
                  has_function_privilege(${ASSORTMENT_REQUEST_IDENTITY.role}::name, ${routine.signature}::regprocedure::oid, 'EXECUTE') as request`,
                ).toEqual([{ request: true, shared: false }]);
                expect(yield* refusalState(shared.unsafe(routine.statement, routine.parameters(own)))).toEqual(
                  Option.some(insufficientPrivilege),
                );
              }),
            { concurrency: 1, discard: true },
          );

          // The caller points the writable settings at another Seller of the same Tenant, at another Tenant, or at
          // another Tenant under the sealed Seller's ID: the routines must check the sealed Tenant, not only the Seller.
          const ownSeller = { legalEntityId: own.legalEntityId, tenantId: own.tenantId };
          const others = [
            ...[sameTenant, foreign].map(({ legalEntityId, tenantId }) => ({ legalEntityId, tenantId })),
            { legalEntityId: own.legalEntityId, tenantId: foreign.tenantId },
          ];
          yield* Effect.forEach(
            browseRoutines.flatMap((routine) => others.map((other) => ({ other, routine }))),
            ({ other, routine }) =>
              Effect.gen(function* sealedScope() {
                expect(yield* underSealedScope(client, own, other, ownSeller, routine)).toHaveLength(1);
                expect(yield* refusalState(underSealedScope(client, own, other, other, routine))).toEqual(
                  Option.some(insufficientPrivilege),
                );
              }),
            { concurrency: 1, discard: true },
          );
          // Only the sealed Seller's Bindings are candidates, whatever the settings name.
          const candidates = Schema.decodeUnknownSync(CandidateRowsSchema)(
            yield* underSealedScope(
              client,
              own,
              { legalEntityId: sameTenant.legalEntityId, tenantId: own.tenantId },
              ownSeller,
              candidateRead,
            ),
          );
          expect(candidates.flatMap(({ payload }) => payload.bindings.map(({ bindingId }) => bindingId))).toEqual([
            allowed.bindingId,
          ]);
        }),
      ),
  );
});
