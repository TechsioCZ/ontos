// What defining a Price costs while it holds the company, and what it decides there. Real Drizzle SQL against a scripted
// connection; the PostgreSQL suites prove the routines themselves.
import { CatalogSelectionOwnerAssessmentResultSchema } from '@app/catalog/domain/catalog-selection-owner-contract';
import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { DefinePricePayloadSchema } from '../../shared/actions/define-price.ts';
import { applyPriceDefinition, definePriceServicesOnOwners } from '../../src/actions/define-price.action.ts';
import type { DefinePriceActionServices, DefinePriceTrustedContext } from '../../src/actions/define-price.action.ts';
import { ExternalPriceInputBoundaryFactoryLive } from '../../src/services/external-price-input-boundary.service.ts';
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

const ownerRevision = (resourceId: string, resourceType: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const { productRef, variantRef } = key.catalogSelection;
const catalogAssessment = Schema.decodeUnknownSync(CatalogSelectionOwnerAssessmentResultSchema)({
  assessedAt: observedAt,
  basis: [
    { role: 'PRODUCT', source: { resourceRef: productRef, revision: 1 } },
    { role: 'VARIANT', source: { resourceRef: variantRef, revision: 1 } },
    {
      role: 'PRODUCT_TYPE',
      source: { resourceRef: ownerRevision(id(18), 'commerce.catalog.product-type'), revision: 1 },
    },
  ],
  membership: {
    attestationId: 'catalog-membership-v1',
    observedAt,
    productRef,
    source: 'CATALOG_OWNER_CURRENT_READ',
    variant: { resourceRef: variantRef, revision: 1 },
  },
  purpose: 'PRICE_SOURCE_ASSERTION',
  selection: key.catalogSelection,
  status: 'VALID',
});
/** Both owners said yes before the transaction; what they answer is not what this file is about. */
const owners: Pick<DefinePriceActionServices, 'assessCatalogSelection' | 'assessCommercialContext'> = {
  assessCatalogSelection: () => Effect.succeed(catalogAssessment),
  assessCommercialContext: () =>
    Effect.succeed({
      commercialScope: payload.identityKey.commercialScope,
      completenessEvidence: {
        observedAt: DateTime.makeUnsafe(observedAt),
        ownerRevision: 'commerce.market-catalog.current:v1:generation:7',
        scope: { kind: 'EXACT_PREDICATE', predicateRef: 'tenant-seller-current-markets' },
      },
      marketDefinitionRevisionRef: {
        moduleId: 'commerce.market-catalog',
        resourceId: 'market-revision-7',
        resourceType: 'commerce.market-catalog.market-definition-revision',
        tenantId,
      },
      observedAt: DateTime.makeUnsafe(observedAt),
      status: 'VALID',
    }),
};

interface World {
  authority: 'ENDED' | 'IN_FORCE';
  currencies: readonly string[];
  scheduleRevisionId: string;
}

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

const ROUTINES = [
  'read_tenant_currency_support_v1',
  'assess_external_price_source_authority_v1',
  'catalog_page_currency_proof_v1',
  'define_price_v3',
] as const;

/**
 * One attempt as Core runs it: the preparation, then the services and the handler's own work under the lock.
 * `meanwhile` commits between the two. Without `prepared` the same services do everything under the lock.
 */
const attempt = Effect.fn('DefinePriceTenantLockTest.attempt')(function* attempt(options: {
  readonly meanwhile?: (world: World) => void;
  readonly payload?: typeof payload;
  readonly prepared: boolean;
}) {
  const requested = options.payload ?? payload;
  const current: World = { authority: 'IN_FORCE', currencies: ['CZK'], scheduleRevisionId: id(20) };
  const statements: string[] = [];
  const database = yield* makeTestDatabase((statement, params) => {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)/u.test(statement)) {
      return Effect.succeed([]);
    }
    if (statement.startsWith('select current_user') || statement.includes('set_config')) {
      return Effect.succeed([{ legal_entity_id: legalEntityId, role: 'ontos_runtime', tenant_id: tenantId }]);
    }
    const routine = ROUTINES.find((name) => statement.includes(name)) ?? statement;
    return Effect.sync((): readonly object[] => {
      statements.push(routine);
      if (routine === 'read_tenant_currency_support_v1') {
        return [[current.scheduleRevisionId, support(current.currencies)]];
      }
      if (routine === 'assess_external_price_source_authority_v1') {
        if (!statement.includes('currency_support_schedule_heads')) {
          return [{ payload: authorityAnswer(current) }];
        }
        return params.includes(current.scheduleRevisionId) ? [[authorityAnswer(current)]] : [];
      }
      return routine === 'catalog_page_currency_proof_v1'
        ? [currencyProof(current.currencies)]
        : [{ payload: createdFrom(decodeDefineParameters(params)[2].value) }];
    });
  });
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
    trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(observedAt)),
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
      return { before, outcome, under: statements };
    }),
  );
});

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

  suite.effect('prepares again when the currency schedule moved before the lock, and writes nothing', () =>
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
