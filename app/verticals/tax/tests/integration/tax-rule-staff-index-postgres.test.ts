import { NodeCrypto } from '@effect/platform-node';
import { LegalEntityCandidates, makeDrizzleLegalEntityCandidates } from '@app/core-runtime/access/enforcement';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWritersService } from '@app/core-runtime/search/foundation/contracts';
import { and, eq, sql } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations, legalEntities, tenants } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  CorrectTaxRuleRevisionPayloadSchema,
  CreateTaxRulePayloadSchema,
  CreateTaxRuleRevisionPayloadSchema,
} from '../../shared/actions/tax-governance.ts';
import { TaxGovernancePersistenceUnavailable } from '../../shared/domain/tax-governance-errors.ts';
import { taxRuleCorrections, taxRuleRevisionEndFacts, taxRuleRevisions, taxRules } from '../../src/database/schema.ts';
import { taxGovernedReadsForScope } from '../../src/services/tax-governed-read.service.ts';
import { unavailable } from '../../src/services/tax-governance-persistence.ts';
import {
  taxRuleGovernancePersistenceForScope,
  taxRuleGovernanceServiceFactory,
} from '../../src/services/tax-rule-governance.service.ts';
import type { TaxRuleGovernancePersistence } from '../../src/services/tax-rule-governance.service.ts';
import {
  inTaxRuleStaffOwnerTransaction,
  rebuildTaxRuleStaffIndex,
} from '../../src/services/tax-rule-staff-index.service.ts';
import type { TaxRuleStaffTransactions } from '../../src/services/tax-rule-staff-index.service.ts';
import { byCode, byText, resources, TAX_MODULE_ID, taxRuleStaffCorpus } from '../support/tax-rule-staff-corpus.ts';

/*
 * The Tax Rule unit of the OntOS Search staff corpus over PostgreSQL as the runtime role, with
 * forced row security: the rebuild enumerates the sellers of the Tenant from Core's company list
 * and reads each seller's Tax Rules in short seller transactions; the registered Tax Rule
 * governance factory writes each change's entry through the writer bound to its own transaction.
 * The staff corpus is the in-memory oracle of the Core routines.
 */

const STANDARD_CODE = 'cz.vat.standard';
const REDUCED_CODE = 'cz.vat.reduced';
const COMPOSITION_REVISION = 'tax-rule-staff-index-test';

/** Fixed trusted operation time, so lifecycle checks never depend on the wall clock. */
const operationTime = DateTime.toDateUtc(DateTime.makeUnsafe('2026-02-01T00:00:00.000Z'));

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

type CoreTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

const runScoped = <Value, Failure, Requirements>(
  database: CoreTestDatabase,
  scope: OperationalScope,
  operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
) =>
  database.transaction((transaction) =>
    installOperationalScope(transaction, scope).pipe(Effect.flatMap((scoped) => operation(scoped))),
  );

const isUnavailable = Schema.is(TaxGovernancePersistenceUnavailable);

/** Short owner transactions of the runtime role, each with the staff writer bound to it. */
const transactionsOf =
  (runtime: CoreTestDatabase, writers: CoreSearchStaffWritersService): TaxRuleStaffTransactions =>
  (scope, body) =>
    runScoped(runtime, scope, (transaction) => inTaxRuleStaffOwnerTransaction(transaction, scope, body)).pipe(
      Effect.provideService(CoreSearchStaffWriters, writers),
      Effect.mapError((cause) => unavailable(cause)),
    );

const content = (ratePercent: string, effectiveFrom: string) =>
  ({
    compositionKind: 'EXCLUSIVE',
    effectiveFrom,
    jurisdiction: 'CZ_DOMESTIC',
    ratePercent,
    taxClassificationCode: 'cz-standard-goods',
    treatmentCategory: 'TAXABLE',
  }) as const;
const ruleRef = (tenantId: string, resourceId: string) =>
  ({ moduleId: TAX_MODULE_ID, resourceId, resourceType: 'commerce.tax.tax-rule', tenantId }) as const;
const revisionRef = (tenantId: string, resourceId: string) =>
  ({ moduleId: TAX_MODULE_ID, resourceId, resourceType: 'commerce.tax.tax-rule-revision', tenantId }) as const;
const attribution = { provenanceRef: 'acceptance:staff-index', reason: 'Governed tax change' };

const invocation = (scope: OperationalScope) =>
  nextUuid.pipe(
    Effect.map((actionInvocationId) => ({
      actionInvocationId,
      actorPrincipalId: scope.principalId,
      legalEntityId: scope.legalEntityId ?? '',
      operationTime,
      tenantId: scope.tenantId,
    })),
  );

const TaxRuleIdSchema = Schema.String.pipe(Schema.brand('TaxStaffIndexTestRuleId'));
const RevisionIdSchema = Schema.String.pipe(Schema.brand('TaxStaffIndexTestRevisionId'));
const CreatedRuleSchema = Schema.Struct({ initialRevisionId: RevisionIdSchema, taxRuleId: TaxRuleIdSchema });
const CreatedRevisionSchema = Schema.Struct({ revisionId: RevisionIdSchema });

const cleanup = (admin: CoreTestDatabase, tenantId: string) =>
  admin.transaction((transaction) =>
    Effect.gen(function* cleanupStaffIndexRows() {
      // Append-only triggers reject deletes; replica mode is the test-only escape for owned fixture rows.
      yield* transaction.execute(sql`set local session_replication_role = 'replica'`, 'objects');
      yield* transaction.delete(taxRuleCorrections).where(eq(taxRuleCorrections.tenantId, tenantId));
      yield* transaction.delete(taxRuleRevisionEndFacts).where(eq(taxRuleRevisionEndFacts.tenantId, tenantId));
      yield* transaction.delete(taxRuleRevisions).where(eq(taxRuleRevisions.tenantId, tenantId));
      yield* transaction.delete(taxRules).where(eq(taxRules.tenantId, tenantId));
      yield* transaction.delete(legalEntities).where(eq(legalEntities.tenantId, tenantId));
      yield* transaction.delete(tenants).where(eq(tenants.tenantId, tenantId));
    }),
  );

/** A Tenant with two Selling Legal Entities in Core, and the runtime role's database. */
const acquireTenant = Effect.gen(function* acquireStaffIndexTenant() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const [tenantId, sellerA, sellerB, principalId, correlationId] = yield* Effect.all([
    nextUuid,
    nextUuid,
    nextUuid,
    nextUuid,
    nextUuid,
  ]);
  yield* Effect.addFinalizer(() => cleanup(admin, tenantId).pipe(Effect.orDie));
  yield* admin.transaction((transaction) =>
    Effect.gen(function* seedTenant() {
      yield* transaction.insert(tenants).values({
        defaultLocale: 'cs',
        name: 'Tax staff index',
        slug: `tax-staff-index-${tenantId}`,
        status: 'active',
        tenantId,
      });
      yield* transaction.insert(legalEntities).values(
        [sellerA, sellerB].map((legalEntityId) => ({
          legalEntityId,
          legalName: `Seller ${legalEntityId}`,
          registrationCountry: 'CZ',
          registrationNumber: legalEntityId,
          status: 'active',
          tenantId,
        })),
      );
    }),
  );
  const tenantScope: OperationalScope = {
    authContextRef: `better-auth-session:${correlationId}`,
    authMethod: 'session',
    correlationId,
    principalId,
    tenantId,
  };
  const corpusOf = (writerModuleKey: string) =>
    taxRuleStaffCorpus({ legalEntityIds: [sellerA, sellerB], tenantScope, writerModuleKey });
  const rebuild = (transactions: TaxRuleStaffTransactions) =>
    rebuildTaxRuleStaffIndex(transactions, tenantScope).pipe(
      Effect.provideService(LegalEntityCandidates, makeDrizzleLegalEntityCandidates({ executor: runtime })),
    );
  return {
    corpusOf,
    rebuild,
    runtime,
    scopeA: { ...tenantScope, legalEntityId: sellerA },
    scopeB: { ...tenantScope, legalEntityId: sellerB },
    tenantId,
  };
});

/** Creates a Tax Rule with the plain owner persistence: an owner fact that exists before any epoch. */
const existingRule = (runtime: CoreTestDatabase, scope: OperationalScope, stableCode: string, ratePercent: string) =>
  Effect.gen(function* createExistingRule() {
    const payload = yield* Schema.decodeEffect(CreateTaxRulePayloadSchema)({
      ...attribution,
      initialRevision: content(ratePercent, '2026-01-01T00:00:00.000Z'),
      meaningKind: 'VAT_RATE',
      stableCode,
    });
    const input = { ...payload, ...(yield* invocation(scope)) };
    const outcome = yield* runScoped(runtime, scope, (transaction) =>
      taxRuleGovernancePersistenceForScope(transaction, scope).createTaxRule(input),
    );
    return yield* Schema.decodeUnknownEffect(CreatedRuleSchema)(outcome);
  });

/** Runs a Tax Rule change through the registered governance factory with the staff writers bound to its transaction. */
const governed =
  (runtime: CoreTestDatabase, scope: OperationalScope, writers: CoreSearchStaffWritersService) =>
  <Value, Failure>(change: (rules: TaxRuleGovernancePersistence) => Effect.Effect<Value, Failure>) =>
    runScoped(runtime, scope, (transaction) =>
      taxRuleGovernanceServiceFactory(transaction, scope, COMPOSITION_REVISION).pipe(Effect.flatMap(change)),
    ).pipe(Effect.provideService(CoreSearchStaffWriters, writers));

/** The committed Tax Rules of a seller with this stable code, read in a fresh transaction. */
const committedRules = (runtime: CoreTestDatabase, scope: OperationalScope, stableCode: string) =>
  runScoped(runtime, scope, (transaction) =>
    transaction
      .select({ taxRuleId: taxRules.taxRuleId })
      .from(taxRules)
      .where(and(eq(taxRules.tenantId, scope.tenantId), eq(taxRules.stableCode, stableCode))),
  );

/** The current basis of a Tax Rule, read in a fresh transaction. */
const basisOf = (runtime: CoreTestDatabase, scope: OperationalScope, taxRuleId: string) =>
  runScoped(runtime, scope, (transaction) =>
    taxGovernedReadsForScope(transaction, scope).taxRuleHistory({
      taxRuleRef: ruleRef(scope.tenantId, taxRuleId),
    }),
  ).pipe(Effect.map((history) => Option.getOrThrow(history).basisFingerprint));

const nodeCrypto = Layer.build(NodeCrypto.layer).pipe(
  Effect.map((context) => Context.get(context, SecureRandom.SecureRandom)),
);

it.live('rebuilds the Tax Rules of every seller through the runtime role and keeps serving on a failed page', () =>
  Effect.scoped(
    Effect.gen(function* rebuildEverySeller() {
      const { corpusOf, rebuild, runtime, scopeA, scopeB } = yield* acquireTenant;
      // Rules of two sellers exist before the unit has any epoch.
      const standard = yield* existingRule(runtime, scopeA, STANDARD_CODE, '21');
      const reduced = yield* existingRule(runtime, scopeB, REDUCED_CODE, '12');
      const { read, writers } = yield* corpusOf(TAX_MODULE_ID);
      const transactions = transactionsOf(runtime, writers);

      yield* rebuild(transactions);
      expect(resources(yield* read(byCode(STANDARD_CODE)))).toStrictEqual([standard.taxRuleId]);
      expect(resources(yield* read(byCode(REDUCED_CODE)))).toStrictEqual([reduced.taxRuleId]);

      // A seller page that fails leaves the serving epoch served: nothing of either seller is lost.
      const failingSellerB: TaxRuleStaffTransactions = (scope, body) =>
        scope.legalEntityId === scopeB.legalEntityId ? Effect.fail(unavailable()) : transactions(scope, body);
      const failure = yield* Effect.flip(rebuild(failingSellerB));
      expect(isUnavailable(failure)).toBe(true);
      expect(resources(yield* read(byCode(STANDARD_CODE)))).toStrictEqual([standard.taxRuleId]);
      expect(resources(yield* read(byCode(REDUCED_CODE)))).toStrictEqual([reduced.taxRuleId]);

      // A later complete rebuild serves both sellers again.
      yield* rebuild(transactions);
      expect(resources(yield* read(byText('12')))).toStrictEqual([reduced.taxRuleId]);
      expect(resources(yield* read(byText('21')))).toStrictEqual([standard.taxRuleId]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);

it.live('commits each governed Tax Rule change and its staff entry together, and neither when the index refuses', () =>
  Effect.scoped(
    Effect.gen(function* governedChanges() {
      const { corpusOf, rebuild, runtime, scopeA, tenantId } = yield* acquireTenant;
      const { read, writers } = yield* corpusOf(TAX_MODULE_ID);
      yield* rebuild(transactionsOf(runtime, writers));
      const rules = governed(runtime, scopeA, writers);

      const createPayload = yield* Schema.decodeEffect(CreateTaxRulePayloadSchema)({
        ...attribution,
        initialRevision: content('21', '2026-01-01T00:00:00.000Z'),
        meaningKind: 'VAT_RATE',
        stableCode: STANDARD_CODE,
      });
      const createInput = { ...createPayload, ...(yield* invocation(scopeA)) };
      const created = yield* Schema.decodeUnknownEffect(CreatedRuleSchema)(
        yield* rules((persistence) => persistence.createTaxRule(createInput)),
      );
      // Both sides of the commit, observed from fresh transactions.
      expect(yield* committedRules(runtime, scopeA, STANDARD_CODE)).toStrictEqual([{ taxRuleId: created.taxRuleId }]);
      expect(resources(yield* read(byCode(STANDARD_CODE)))).toStrictEqual([created.taxRuleId]);

      const revisionPayload = yield* Schema.decodeEffect(CreateTaxRuleRevisionPayloadSchema)({
        ...attribution,
        content: content('12', '2027-01-01T00:00:00.000Z'),
        expectedBasisFingerprint: yield* basisOf(runtime, scopeA, created.taxRuleId),
        taxRuleRef: ruleRef(tenantId, created.taxRuleId),
      });
      const revisionInput = { ...revisionPayload, ...(yield* invocation(scopeA)) };
      const added = yield* Schema.decodeUnknownEffect(CreatedRevisionSchema)(
        yield* rules((persistence) => persistence.createTaxRuleRevision(revisionInput)),
      );
      expect(resources(yield* read(byText('12')))).toStrictEqual([created.taxRuleId]);

      // A confirmed correction removes the wrong revision's rate in its own commit.
      const correctionPayload = yield* Schema.decodeEffect(CorrectTaxRuleRevisionPayloadSchema)({
        ...attribution,
        confirmedAt: '2026-01-15T00:00:00.000Z',
        correctingContent: content('15', '2027-01-01T00:00:00.000Z'),
        expectedBasisFingerprint: yield* basisOf(runtime, scopeA, created.taxRuleId),
        wrongRevisionRef: revisionRef(tenantId, added.revisionId),
      });
      const correctionInput = { ...correctionPayload, ...(yield* invocation(scopeA)) };
      yield* rules((persistence) => persistence.correctTaxRuleRevision(correctionInput));
      expect(resources(yield* read(byText('12')))).toStrictEqual([]);
      expect(resources(yield* read(byText('15')))).toStrictEqual([created.taxRuleId]);
      expect(resources(yield* read(byText('21')))).toStrictEqual([created.taxRuleId]);

      // The index refuses the entry after the owner inserted the rule: the whole change rolls back.
      const refusing = yield* corpusOf('commerce.order');
      const refusedPayload = yield* Schema.decodeEffect(CreateTaxRulePayloadSchema)({
        ...attribution,
        initialRevision: content('10', '2026-01-01T00:00:00.000Z'),
        meaningKind: 'VAT_RATE',
        stableCode: REDUCED_CODE,
      });
      const refusedInput = { ...refusedPayload, ...(yield* invocation(scopeA)) };
      const refused = yield* Effect.flip(
        governed(runtime, scopeA, refusing.writers)((persistence) => persistence.createTaxRule(refusedInput)),
      );
      expect(isUnavailable(refused)).toBe(true);
      expect(yield* committedRules(runtime, scopeA, REDUCED_CODE)).toStrictEqual([]);
      expect(resources(yield* read(byCode(REDUCED_CODE)))).toStrictEqual([]);
      expect(resources(yield* refusing.read(byCode(REDUCED_CODE)))).toStrictEqual([]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);
