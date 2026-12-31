// What defining a Price costs while it holds the company, and what it decides there. Real Drizzle SQL against a scripted
// connection; the PostgreSQL suites prove the routines themselves.
import {
  ActionAuthorizationPreflightDatabaseLive,
  TrustedClock,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  getActionAccessAmountResolver,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Option, Result, Schema } from 'effect';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../../../packages/core-runtime/src/db/database-identities.ts';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { DefinePricePayloadSchema } from '../../shared/actions/define-price.ts';
import { applyPriceDefinition, definePriceServicesOnOwners } from '../../src/actions/define-price.action.ts';
import type { DefinePriceTrustedContext } from '../../src/actions/define-price.action.ts';
import {
  DefinePricesBulkPayloadSchema,
  definePricesBulkAction,
  definePricesBulkServicesOnOwners,
  handleDefinePricesBulk,
} from '../../src/actions/define-prices-bulk.action.ts';
import { ExternalPriceInputBoundaryFactoryLive } from '../../src/services/external-price-input-boundary.service.ts';
import type { DefinePricesBulkServices } from '../../src/actions/define-prices-bulk.action.ts';
import { PricePersistenceUnavailable } from '../../src/services/price-persistence.service.ts';
import { PriceItemSavepointsLive } from '../../src/services/price-item-savepoints.service.ts';
import { agreeingPriceOwners } from '../support/agreeing-price-owners.fixture.ts';
import {
  policyTerms,
  priceGroupRef,
  priceKey,
  sourceAssertionFor,
} from '../support/standing-price-source-policy.fixture.ts';

const id = (index: number) => `f3000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const world = { legalEntityId, tenantId, unitId: id(3) };
const effectiveFrom = '2026-11-10T00:00:00.000Z';
const observedAt = '2026-11-20T00:00:00.000Z';
/** What the database's clock says while the Price is defined; the clock of this process is far from it. */
const databaseNow = '2026-11-21T09:30:00.123Z';
const revision = 'a'.repeat(64);
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: id(4),
    authContextRef: 'session:define-price-tenant-lock',
    authMethod: 'session',
    legalEntityId,
    principalId: id(5),
    tenantId,
  }),
  correlationId: 'define-price-tenant-lock',
};
const key = priceKey(world, { productId: id(6), variantId: id(7) });
const payloadOf = (identityKey: typeof key) =>
  Schema.decodeSync(DefinePricePayloadSchema)({
    effectiveFrom,
    identityKey,
    monetaryAmount: { amount: '199.90', currencyCode: 'CZK' },
    priceRef: { moduleId: 'commerce.pricing', resourceId: id(8), resourceType: 'commerce.pricing.price', tenantId },
    reason: 'Import the ERP Price.',
    sourceAssertion: sourceAssertionFor(identityKey, { effectiveAt: effectiveFrom, sourceAssertionId: id(9) }),
  });
const payload = payloadOf(key);

/** Both owners said yes before the transaction; what they answer is not what this file is about. */
const owners = agreeingPriceOwners(key, observedAt);

interface World {
  authority: 'ENDED' | 'IN_FORCE';
  currencies: readonly string[];
  /** The Prices the store fails to write. */
  failing: ReadonlySet<string>;
  /** A scripted transient failure for one write call of a Price. */
  failOnCall?: (priceRef: string, call: number) => boolean;
  scheduleRevisionId: string;
}

const inForce = (): World => ({
  authority: 'IN_FORCE',
  currencies: ['CZK'],
  failing: new Set(),
  scheduleRevisionId: id(20),
});

const support = (currencies: readonly string[]) => {
  const current = {
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveTo: null,
    generation: 1,
    pricingRevision: 'currency-support:1',
    supportedCurrencies: currencies,
    supportRevisionId: id(11),
  };
  return {
    activeRevisionCount: 1,
    current,
    evaluatedAt: effectiveFrom,
    evaluationMode: 'HISTORICAL_AS_OF',
    observedAt,
    outcome: 'CURRENCY_SUPPORT_CURRENT',
    schedule: { current, future: [], revisions: [current] },
    scheduleRevision: 1,
    supportId: id(10),
  };
};
const currencyProof = (currencies: readonly string[]) => {
  const historical = support(currencies);
  const verificationRef = `commerce.pricing.currency-support-proof:${id(12)}`;
  return {
    historical,
    proof: {
      effectiveAt: effectiveFrom,
      effectivePeriod: { effectiveFrom: historical.current.effectiveFrom, effectiveTo: null },
      factProofs: [{ factRef: id(10), factRevisionRef: id(11), verificationRef }],
      generation: 1,
      observedAt,
      outcome: 'CURRENCY_SUPPORT_PROOF_ISSUED',
      predicateRef: 'commerce.pricing.current-supported-currencies',
      pricingRevision: historical.current.pricingRevision,
      scheduleRevision: 1,
      supportedCurrencies: currencies,
      supportId: id(10),
      supportRevisionId: id(11),
      tenantId,
      verificationRef,
    },
    revalidated: {
      ...historical,
      evaluatedAt: observedAt,
      evaluationMode: 'CURRENT_WITH_REVALIDATION',
      revalidatedAt: observedAt,
    },
  };
};
const authorityAnswer = ({ authority }: World) =>
  authority === 'ENDED'
    ? { outcome: 'AUTHORITY_UNRESOLVED', reason: 'AUTHORITY' }
    : {
        outcome: 'AUTHORITY_COVERED_BY_POLICY',
        policy: {
          ...policyTerms(world),
          family: 'PRICE',
          ownerModuleId: 'commerce.pricing',
          policyId: id(13),
          schemaVersion: '1',
          verificationRef: 'policy:proof',
          verifiedAt: '2026-11-01T00:00:00.000Z',
        },
      };

/** The parameters of `define_price_v3`: the scope, then the command as a jsonb parameter. */
const decodeDefineParameters = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.Struct({
      value: Schema.Struct({
        identityKey: Schema.Json,
        monetaryAmount: Schema.Json,
        priceRef: Schema.Json,
        sourceEvidence: Schema.Json,
      }),
    }),
  ]),
);
type DefineCommand = ReturnType<typeof decodeDefineParameters>[2]['value'];
const createdFrom = (command: DefineCommand) => {
  const stored = {
    effectiveFrom,
    monetaryAmount: command.monetaryAmount,
    monetaryBoundary: 'PRE_TAX',
    revision: 1,
    revisionId: id(14),
  };
  return {
    definition: { identityKey: command.identityKey, priceRef: command.priceRef, revision: stored },
    outcome: 'CREATED',
    provenance: {
      canonicalLink: { ...stored, identityKey: command.identityKey, priceRef: command.priceRef },
      evidence: command.sourceEvidence,
      provenanceRef: id(15),
    },
  };
};

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const ROUTINES = [
  'read_tenant_currency_support_v1',
  'assess_external_price_source_authority_v1',
  'catalog_page_currency_proof_v1',
  'define_price_v3',
] as const;

const decodeQuestions = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));
/** The questions a statement asks as one JSON list, one answer row each. */
const questionsOf = (params: readonly unknown[]) =>
  params.flatMap((param) => Option.toArray(decodeQuestions(param))).flat();

/** Whether the statement asks for the rows of this Tenant only. Without that it also gets those of another one. */
const ofThisTenant = (statement: string, params: readonly unknown[]) =>
  [...statement.matchAll(/"tenant_id" = \$(?<bound>\d+)/gu)].some(
    ({ groups }) => params[Number(groups?.['bound']) - 1] === tenantId,
  );
/** The company whose authority the statement asks about. */
const companyAskedAbout = (statement: string, params: readonly unknown[]) =>
  params[Number(/"tenant_id", \$(?<bound>\d+)::uuid/u.exec(statement)?.groups?.['bound']) - 1];

/** Pricing's tables as `current` has them, beside those of another Tenant whose company supports no currency here. Every statement but the transaction's own ends up in `statements`. */
const scriptedPricing = (current: World, statements: string[], authorityQuestions: string[]) => {
  const writeCalls = new Map<string, number>();
  return makeTestDatabase((statement, params) => {
    if (/^(?:BEGIN|COMMIT|ROLLBACK$)/u.test(statement)) {
      return Effect.succeed([]);
    }
    if (statement.startsWith('select current_user') || statement.includes('set_config')) {
      return Effect.succeed([{ legal_entity_id: legalEntityId, role: 'ontos_runtime', tenant_id: tenantId }]);
    }
    const routine = ROUTINES.find((name) => statement.includes(name)) ?? statement;
    return Effect.suspend((): Effect.Effect<readonly object[], SqlError> => {
      statements.push(routine);
      if (/savepoint/iu.test(routine)) {
        return Effect.succeed([]);
      }
      if (routine === 'read_tenant_currency_support_v1') {
        const own = questionsOf(params).map(() => [current.scheduleRevisionId, support(current.currencies)]);
        const foreign = questionsOf(params).map(() => [id(22), support(['USD'])]);
        return Effect.succeed(ofThisTenant(statement, params) ? own : [...foreign, ...own]);
      }
      if (routine === 'assess_external_price_source_authority_v1') {
        authorityQuestions.push(encodeJson(params));
        if (!statement.includes('currency_support_schedule_heads')) {
          return Effect.succeed([{ payload: authorityAnswer(current) }]);
        }
        const answer = authorityAnswer(
          companyAskedAbout(statement, params) === legalEntityId ? current : { ...current, authority: 'ENDED' },
        );
        const own = params.includes(current.scheduleRevisionId) ? questionsOf(params).map(() => [answer]) : [];
        const foreign = ofThisTenant(statement, params) ? [] : questionsOf(params).map(() => [answer]);
        return Effect.succeed([...foreign, ...own]);
      }
      if (routine === 'catalog_page_currency_proof_v1') {
        return Effect.succeed([currencyProof(current.currencies)]);
      }
      const command = decodeDefineParameters(params)[2].value;
      const priceRef = encodeJson(command.priceRef);
      const writeCall = (writeCalls.get(priceRef) ?? 0) + 1;
      writeCalls.set(priceRef, writeCall);
      return [...current.failing].some((priceId) => priceRef.includes(priceId)) ||
        current.failOnCall?.(priceRef, writeCall) === true
        ? Effect.fail(
            new SqlError({ reason: new UnknownError({ cause: new Error('the Price could not be written') }) }),
          )
        : Effect.succeed([{ payload: createdFrom(command) }]);
    });
  });
};
const atDatabaseTime = Effect.provideService(TrustedClock, Effect.succeed(DateTime.makeUnsafe(databaseNow)));

/**
 * One attempt as Core runs it: the preparation, then the services and the handler's own work under the lock.
 * `meanwhile` commits between the two. Without `prepared` the same services do everything under the lock.
 */
const attempt = Effect.fn('DefinePriceTenantLockTest.attempt')(function* attempt(options: {
  readonly meanwhile?: (world: World) => void;
  readonly payload?: typeof payload;
  readonly prepared: boolean;
  readonly trustedAt?: string;
}) {
  const requested = options.payload ?? payload;
  const current = inForce();
  const statements: string[] = [];
  const authorityQuestions: string[] = [];
  const database = yield* scriptedPricing(current, statements, authorityQuestions);
  const factory = definePriceServicesOnOwners(
    { context: { compositionRevision: revision, scope }, payload: requested },
    owners,
  );
  const trusted: DefinePriceTrustedContext = {
    actingPrincipalId: scope.principalId,
    actionInvocationId: id(16),
    legalEntityId,
    requestCorrelationId: scope.correlationId,
    tenantId,
    trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(options.trustedAt ?? observedAt)),
  };
  return yield* database.transaction((raw) =>
    Effect.gen(function* invocation() {
      const transaction = yield* installOperationalScope(raw, scope, defineDatabaseIdentityEnrollment([]));
      const locked = options.prepared
        ? yield* factory.beforeTenantLock({ scope: transaction.scope, select: transaction.select }, scope, revision)
        : factory;
      const before = statements.splice(0);
      options.meanwhile?.(current);
      const outcome = yield* locked(transaction, scope, revision).pipe(
        Effect.flatMap((services) => applyPriceDefinition(requested, trusted, services)),
        Effect.result,
      );
      return { authorityQuestions, before, outcome, under: statements };
    }).pipe(atDatabaseTime),
  );
});

type Item = (typeof DefinePricesBulkPayloadSchema.Type)['items'][number];
/** The Price of one Variant, under an id of its own. */
const item = (index: number, overrides: { readonly amount?: string; readonly company?: string } = {}) => {
  const { amount = '199.90', company = legalEntityId } = overrides;
  const identityKey = priceKey(
    { ...world, legalEntityId: company },
    { productId: id(100 + index), variantId: id(200 + index) },
  );
  const asserted = sourceAssertionFor(identityKey, { effectiveAt: effectiveFrom, sourceAssertionId: id(300 + index) });
  const monetaryAmount = { amount, currencyCode: identityKey.currencyCode };
  return {
    itemKey: BulkOwnerActionItemKeySchema.make(`price-${index}`),
    payload: Schema.decodeSync(DefinePricePayloadSchema)({
      ...payload,
      identityKey,
      monetaryAmount,
      priceRef: { ...payload.priceRef, resourceId: id(400 + index) },
      sourceAssertion: { ...asserted, originalAssertion: { ...asserted.originalAssertion, monetaryAmount } },
    }),
  };
};
const items = (count: number): readonly Item[] => Array.from({ length: count }, (_, index) => item(index));

type AuditEvidence = Readonly<Record<string, Schema.Json>>;
/** What the bulk handler is run with; `evidence` receives its audit record, `announced` the messages it adds. */
const bulkContext = (
  services: DefinePricesBulkServices,
  evidence: AuditEvidence[],
  announced: unknown[],
): Parameters<typeof handleDefinePricesBulk>[1] => ({
  actionInvocationId: id(16),
  addDomainEvent: () => Effect.sync(() => Object.create(null)),
  addOutboxMessage: (_event, { payloadJson }) =>
    Effect.sync(() => {
      announced.push(payloadJson);
    }),
  compositionRevision: revision,
  recordAuditEvidence: (recorded: AuditEvidence) =>
    Effect.sync(() => {
      evidence.push(recorded);
    }),
  recordDataAccess: () => Effect.void,
  scope,
  services,
});

/** One bulk attempt as Core runs it, with the statements of its preparation and of the time it holds the company. */
const attemptBulk = Effect.fn('DefinePriceTenantLockTest.attemptBulk')(function* attemptBulk(
  prices: readonly Item[],
  meanwhile: (world: World) => void = () => {},
) {
  const requested = yield* Schema.decodeUnknownEffect(DefinePricesBulkPayloadSchema)({ items: prices });
  const current = inForce();
  const statements: string[] = [];
  const authorityQuestions: string[] = [];
  const evidence: AuditEvidence[] = [];
  const announced: unknown[] = [];
  const database = yield* scriptedPricing(current, statements, authorityQuestions);
  const factory = definePricesBulkServicesOnOwners(
    { context: { compositionRevision: revision, scope }, payload: requested },
    {
      assessCatalogSelection: (selection) =>
        agreeingPriceOwners({ ...key, catalogSelection: selection }, observedAt).assessCatalogSelection(selection),
      assessCommercialContext: owners.assessCommercialContext,
    },
  );
  const savepoints = yield* PriceItemSavepointsLive.pipe(
    Layer.provide(ActionAuthorizationPreflightDatabaseLive),
    Layer.provide(Layer.succeed(CoreDatabase, { executor: database })),
    Layer.provide(Layer.succeed(DatabaseIdentityEnrollmentContext, defineDatabaseIdentityEnrollment([]))),
    Layer.build,
  );
  return yield* database
    .transaction((raw) =>
      Effect.gen(function* invocation() {
        const transaction = yield* installOperationalScope(raw, scope, defineDatabaseIdentityEnrollment([]));
        const locked = yield* factory.beforeTenantLock(
          { scope: transaction.scope, select: transaction.select },
          scope,
          revision,
        );
        const before = statements.splice(0);
        meanwhile(current);
        const outcome = yield* locked(transaction, scope, revision).pipe(
          Effect.flatMap((services) => handleDefinePricesBulk(requested, bulkContext(services, evidence, announced))),
          Effect.result,
        );
        return { announced, authorityQuestions, before, evidence, outcome, under: statements };
      }).pipe(atDatabaseTime),
    )
    .pipe(Effect.provideContext(savepoints));
}, Effect.scoped);
const isSavepoint = (statement: string) => /savepoint/iu.test(statement);
const outcomesOf = ({ outcome }: Effect.Success<ReturnType<typeof attemptBulk>>) =>
  Result.getOrThrow(outcome).items.map((answer) => answer.outcome);

const layers = Layer.merge(NodeCrypto.layer, ExternalPriceInputBoundaryFactoryLive);

it.layer(layers, { excludeTestServices: true })('defining a Price under the company lock', (suite) => {
  suite.effect('reads the currency support before the lock and leaves two statements under it instead of three', () =>
    Effect.gen(function* preparedDefinition() {
      const direct = yield* attempt({ prepared: false });
      const prepared = yield* attempt({ prepared: true });
      expect(Result.getOrThrow(direct.outcome)).toMatchObject({
        change: 'CREATED',
        outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED',
      });
      expect(prepared.outcome).toEqual(direct.outcome);
      expect(direct.under).toEqual([
        'assess_external_price_source_authority_v1',
        'catalog_page_currency_proof_v1',
        'define_price_v3',
      ]);
      expect(prepared.before).toEqual(['read_tenant_currency_support_v1']);
      expect(prepared.under).toEqual(['assess_external_price_source_authority_v1', 'define_price_v3']);
    }),
  );

  suite.effect('says so before it writes anything when the currency schedule moved before the lock', () =>
    Effect.gen(function* movedSchedule() {
      const { outcome, under } = yield* attempt({
        meanwhile: (current) => {
          current.currencies = ['EUR'];
          current.scheduleRevisionId = id(21);
        },
        prepared: true,
      });
      expect(Option.getOrThrow(Result.getFailure(outcome))).toMatchObject({
        reason: 'What the Action prepared changed before it held the Tenant lock',
      });
      expect(under).toEqual(['assess_external_price_source_authority_v1']);
    }),
  );

  suite.effect('decides the source authority under the lock: one that ended meanwhile admits no Price', () =>
    Effect.gen(function* endedAuthority() {
      const { outcome, under } = yield* attempt({
        meanwhile: (current) => {
          current.authority = 'ENDED';
        },
        prepared: true,
      });
      expect(Result.getOrThrow(outcome)).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'SOURCE_AUTHORITY_UNRESOLVED',
      });
      expect(under).not.toContain('define_price_v3');
    }),
  );

  suite.effect('decides the source authority at the time of the database, not of this process', () =>
    Effect.gen(function* databaseTime() {
      const { authorityQuestions } = yield* attempt({ prepared: true });
      expect(authorityQuestions).toHaveLength(1);
      expect(authorityQuestions[0]).toContain(databaseNow);
    }),
  );

  suite.effect('writes no Price another company sells, prepared or not', () =>
    Effect.gen(function* foreignCompany() {
      const foreign = payloadOf(priceKey({ ...world, legalEntityId: id(18) }, { productId: id(6), variantId: id(7) }));
      for (const prepared of [false, true]) {
        const { before, outcome, under } = yield* attempt({ payload: foreign, prepared });
        expect(Option.getOrThrow(Result.getFailure(outcome))).toMatchObject({ code: 'define_price_scope_mismatch' });
        expect([...before, ...under]).not.toContain('define_price_v3');
      }
    }),
  );

  suite.effect('refuses a key no authority can name without asking the database, prepared or not', () =>
    Effect.gen(function* foreignKey() {
      const upperCase = payloadOf({
        ...key,
        priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: priceGroupRef(tenantId, id(17).toUpperCase()) },
      });
      for (const prepared of [false, true]) {
        const { before, outcome, under } = yield* attempt({ payload: upperCase, prepared });
        expect(Result.getOrThrow(outcome)).toMatchObject({
          outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID',
          reason: 'MAPPING_REJECTED',
        });
        expect([...before, ...under]).toEqual([]);
      }
    }),
  );
});

it.layer(layers, { excludeTestServices: true })('defining several Prices under the company lock', (suite) => {
  suite.effect('confirms and decides all of them in one statement and then writes each once', () =>
    Effect.gen(function* oneDecision() {
      for (const count of [1, 8, 16]) {
        const bulk = yield* attemptBulk(items(count));
        expect(outcomesOf(bulk)).toEqual(Array.from({ length: count }, () => 'COMPLETED'));
        expect(bulk.before).toEqual(['read_tenant_currency_support_v1']);
        // Two statements a Price when each is sent alone; here one for all of them and one a Price.
        expect(bulk.under.filter((statement) => !isSavepoint(statement))).toEqual([
          'assess_external_price_source_authority_v1',
          ...Array.from({ length: count }, () => 'define_price_v3'),
        ]);
        // The savepoint of Core's nested transaction, opened and released, and one for each Price.
        expect(bulk.under.filter(isSavepoint)).toHaveLength(count + 2);
        expect(bulk.authorityQuestions[0]).toContain(databaseNow);
      }
    }),
  );

  suite.effect('answers a Price as the single command does', () =>
    Effect.gen(function* sameAnswer() {
      const [only] = items(1);
      const single = yield* attempt({
        payload: only?.payload ?? payload,
        prepared: true,
        trustedAt: databaseNow,
      });
      const bulk = yield* attemptBulk(items(1));
      const [answer] = Result.getOrThrow(bulk.outcome).items;
      expect(answer).toEqual({
        itemKey: 'price-0',
        outcome: 'COMPLETED',
        result: Result.getOrThrow(single.outcome),
      });
    }),
  );

  suite.effect('says so before it writes anything when the currency schedule moved before the lock', () =>
    Effect.gen(function* movedSchedule() {
      const { outcome, under } = yield* attemptBulk(items(3), (current) => {
        current.currencies = ['EUR'];
        current.scheduleRevisionId = id(21);
      });
      expect(Option.getOrThrow(Result.getFailure(outcome))).toMatchObject({
        reason: 'What the Action prepared changed before it held the Tenant lock',
      });
      expect(under).toEqual(['assess_external_price_source_authority_v1']);
    }),
  );

  suite.effect('decides every source authority under the lock: one that ended meanwhile admits no Price', () =>
    Effect.gen(function* endedAuthority() {
      const { announced, outcome, under } = yield* attemptBulk(items(2), (current) => {
        current.authority = 'ENDED';
      });
      expect(announced).toEqual([]);
      expect(Result.getOrThrow(outcome).items).toMatchObject(
        [0, 1].map((index) => ({
          itemKey: `price-${index}`,
          outcome: 'COMPLETED',
          result: { outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD', reason: 'SOURCE_AUTHORITY_UNRESOLVED' },
        })),
      );
      expect(under).not.toContain('define_price_v3');
    }),
  );

  suite.effect('ends each Price on its own: refused, rolled back and written side by side', () =>
    Effect.gen(function* partialResult() {
      const bulk = yield* attemptBulk([item(0), item(1, { company: id(99) }), item(2), item(3)], (current) => {
        current.failing = new Set([id(402)]);
      });
      expect(outcomesOf(bulk)).toEqual(['COMPLETED', 'REFUSED', 'UNAVAILABLE', 'COMPLETED']);
      // The shop hears of the two that were kept, and only of them.
      expect(bulk.announced).toMatchObject(
        [100, 103].map((index) => ({
          _tag: 'PRODUCT',
          currentAt: [effectiveFrom],
          productRef: { resourceId: id(index) },
          sellingLegalEntityId: legalEntityId,
          tenantId,
        })),
      );
      expect(bulk.under.filter((statement) => statement === 'savepoint price_bulk_item')).toHaveLength(4);
      expect(bulk.under.filter((statement) => statement === 'rollback to savepoint price_bulk_item')).toHaveLength(2);
      expect(bulk.under.filter((statement) => statement === 'define_price_v3')).toHaveLength(3);
      // Another company's Price is not even asked about.
      expect(bulk.authorityQuestions).toHaveLength(1);
      expect(bulk.authorityQuestions[0]).not.toContain(id(99));
      expect(bulk.evidence).toEqual([
        expect.objectContaining({ completed: 2, itemCount: 4, refused: 1, unavailable: 1 }),
      ]);
    }),
  );

  suite.effect('refuses a Price of another company without writing the others twice', () =>
    Effect.gen(function* refusedAlone() {
      const bulk = yield* attemptBulk([item(0), item(1, { company: id(99) }), item(2)]);
      expect(outcomesOf(bulk)).toEqual(['COMPLETED', 'REFUSED', 'COMPLETED']);
      expect(bulk.under.filter((statement) => statement === 'define_price_v3')).toHaveLength(2);
      // Core's nested transaction opens and releases one, each Price opens its own, and only the refused one is rolled back.
      expect(bulk.under.filter((statement) => statement === 'savepoint price_bulk_item')).toHaveLength(3);
      expect(bulk.under.filter((statement) => statement === 'rollback to savepoint price_bulk_item')).toHaveLength(1);
      expect(bulk.under.filter(isSavepoint)).toHaveLength(2 + 3 + 1);
    }),
  );

  suite.effect(
    'keeps an earlier accepted Price when a later Price fails after writing, even if a second write would fail',
    () =>
      Effect.gen(function* replayFailure() {
        const bulk = yield* attemptBulk(items(3), (current) => {
          current.failing = new Set([id(401)]);
          current.failOnCall = (priceRef, call) => priceRef.includes(id(400)) && call === 2;
        });

        expect({
          announced: bulk.announced.length,
          evidence: bulk.evidence,
          outcomes: outcomesOf(bulk),
        }).toEqual({
          announced: 2,
          evidence: [expect.objectContaining({ completed: 2, itemCount: 3, unavailable: 1 })],
          outcomes: ['COMPLETED', 'UNAVAILABLE', 'COMPLETED'],
        });
      }),
  );

  suite.effect('fails as a whole when no Price was settled, so that the call may be sent again', () =>
    Effect.gen(function* nothingSettled() {
      const { evidence, outcome } = yield* attemptBulk(items(2), (current) => {
        current.failing = new Set([id(400), id(401)]);
      });
      expect(Schema.is(PricePersistenceUnavailable)(Option.getOrThrow(Result.getFailure(outcome)))).toBe(true);
      expect(evidence).toEqual([]);
    }),
  );
});

it('takes the Prices of one currency and is authorized by the highest of them', () => {
  const decode = Schema.decodeUnknownOption(DefinePricesBulkPayloadSchema);
  const euro = item(1);
  const { payload: euroPayload } = euro;
  const inEuro = {
    ...euro,
    payload: { ...euroPayload, monetaryAmount: { ...euroPayload.monetaryAmount, currencyCode: 'EUR' } },
  };
  expect(Option.isNone(decode({ items: [item(0), inEuro] }))).toBe(true);
  expect(Option.isNone(decode({ items: items(17) }))).toBe(true);
  expect(Option.isNone(decode({ items: [item(0), item(0)] }))).toBe(true);
  const accepted = Option.getOrThrow(
    decode({ items: [item(0, { amount: '20.00' }), item(1, { amount: '900.00' }), item(2, { amount: '3.00' })] }),
  );
  expect(getActionAccessAmountResolver(definePricesBulkAction)?.(accepted, scope)).toMatchObject({ minor: 90_000 });
});
