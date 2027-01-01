import { pricingRegistration } from '../../vertical.registration.ts';
import { NodeCrypto } from '@effect/platform-node';
import { ActionAlreadyCommitted, ActionCommitIndeterminate } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { CatalogSelectionOwnerAssessmentResultSchema } from '@app/catalog/domain/catalog-selection-owner-contract';
import { ScheduledPriceRevisionSchema } from '@app/pricing-contracts/domain/price-schedule';
import {
  PriceSourceAssertionInputSchema,
  PriceSourceProvenanceSchema,
} from '@app/pricing-contracts/domain/price-source-provenance';
import { DateTime, Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { PriceResultLookupRequestSchema } from '../../shared/apis/price-result-lookup.ts';
import { mapDefinePriceActionProblem } from '../../api/define-price-action-problems.ts';
import { mapRevisePriceActionProblem } from '../../api/revise-price-action-problems.ts';
import { DefinePricesBulkPayloadSchema, definePricesBulkAction } from '../../src/actions/define-prices-bulk.action.ts';
import type { DefinePricesBulkServices } from '../../src/actions/define-prices-bulk.action.ts';
import { DefinePricePayloadSchema, definePriceAction } from '../../src/actions/define-price.action.ts';
import type { DefinePriceActionServices, DefinePriceHandlerServices } from '../../src/actions/define-price.action.ts';
import {
  RevisePriceAcknowledgementRequired,
  RevisePriceConflict,
  RevisePricePayloadSchema,
  applyPriceRevision,
  revisePriceAction,
} from '../../src/actions/revise-price.action.ts';
import {
  SetSupportedCurrenciesPayloadSchema,
  applySupportedCurrencies,
  setSupportedCurrenciesAction,
} from '../../src/actions/set-supported-currencies.action.ts';
import { executePriceScheduleWithAuthorization } from '../../src/api/price-schedule-client.ts';
import { readPriceResult, resolvePriceResultCommit } from '../../src/api/price-result-lookup.read.ts';
import type { PriceActionCommitResolution } from '../../src/api/price-result-lookup.read.ts';
import type { SetCurrencySupportCommand } from '../../src/persistence/currency-support-persistence.ts';
import type {
  DefinePricePersistenceOutcome,
  PricePersistence,
  RevisePricePersistenceOutcome,
} from '../../src/services/price-persistence.service.ts';
import {
  ExternalPriceInputBoundaryFactory,
  makeExternalPriceInputBoundary,
} from '../../src/services/external-price-input-boundary.service.ts';
import { PriceItemSavepoints } from '../../src/services/price-item-savepoints.service.ts';
import { PricePersistenceUnavailable } from '../../src/services/price-persistence.service.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';
import { PricingCatalogSelectionUnavailable } from '../../shared/domain/pricing-catalog-selection-unavailable.ts';
import { PricingCommercialContextUnavailable } from '../../shared/domain/pricing-commercial-context-unavailable.ts';
import { priceGroupRef } from '../support/standing-price-source-policy.fixture.ts';

/** prepare (Core commit state) then load (the owner result), as the governed Read runs them. */
const lookupPriceResult = (
  input: Parameters<typeof readPriceResult>[0],
  trustedScope: Parameters<typeof resolvePriceResultCommit>[1],
  services: Parameters<typeof readPriceResult>[2] & {
    readonly resolveCommit: (actionInvocationId: string) => Effect.Effect<PriceActionCommitResolution>;
  },
) =>
  resolvePriceResultCommit(input, trustedScope, services.resolveCommit).pipe(
    Effect.flatMap((resolution) => readPriceResult(input, resolution, services)),
  );

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const principalId = '33333333-3333-4333-8333-333333333333';
const operationAt = '2026-09-27T12:00:00.000Z';
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const priceRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'commerce.pricing.price' as const,
  tenantId,
};
const productRef = {
  moduleId: 'commerce.catalog' as const,
  resourceId: '55555555-5555-4555-8555-555555555555',
  resourceType: 'commerce.catalog.product' as const,
  tenantId,
};
const variantRef = {
  moduleId: 'commerce.catalog' as const,
  resourceId: '66666666-6666-4666-8666-666666666666',
  resourceType: 'commerce.catalog.variant' as const,
  tenantId,
};
const unitBasis = {
  quantity: '1',
  unitRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '77777777-7777-4777-8777-777777777777',
    resourceType: 'commerce.catalog.product-unit' as const,
    tenantId,
  },
};
const identityKey = {
  catalogSelection: { productRef, variantRef },
  commercialScope: { channelId: 'B2C' as const, marketId: 'cz-launch', sellingLegalEntityId: legalEntityId },
  currencyCode: 'CZK',
  priceGroupSelector: { kind: 'NO_GROUP' as const },
  unitBasis,
};
const sourceAssertion = Schema.decodeSync(PriceSourceAssertionInputSchema)({
  lineage: { kind: 'INITIAL' },
  mapping: { mappingContractRef: 'erp-price-v2', mappingContractVersion: '2' },
  originalAssertion: {
    monetaryAmount: { amount: '100', currencyCode: 'CZK' },
    monetaryBoundary: 'PRE_TAX',
    unitBasis,
  },
  sourceAssertionId: '88888888-8888-4888-8888-888888888888',
  sourceAuthority: { sourceAuthorityRef: 'pricing-owner', sourceAuthorityVersion: '7' },
  sourceRecord: {
    sourceChangeCorrelation: 'change-797',
    sourceRecordRef: 'price-row-797',
    sourceRecordVersion: '1',
    sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'erp-eu' },
  },
  timing: {
    importedAt: '2026-09-27T12:00:00.500Z',
    ownerBusinessEffectiveAt: operationAt,
    sourceEffectiveAt: '2026-09-27T11:59:00.000Z',
  },
});
const currentPeriod = {
  effectiveFrom: '2026-09-01T00:00:00.000Z',
  effectiveTo: '2026-10-01T00:00:00.000Z',
};
const currentRevision = Schema.decodeSync(ScheduledPriceRevisionSchema)({
  definition: {
    identityKey,
    priceRef,
    revision: {
      effectiveFrom: currentPeriod.effectiveFrom,
      monetaryAmount: { amount: '100', currencyCode: 'CZK' },
      monetaryBoundary: 'PRE_TAX',
      revision: 1,
      revisionId: '99999999-9999-4999-8999-999999999999',
    },
  },
  effectivePeriod: currentPeriod,
  lineage: { correctedRevisionId: null, kind: 'INITIAL', previousRevisionId: null },
});
const futureRevision = Schema.decodeSync(ScheduledPriceRevisionSchema)({
  ...currentRevision,
  definition: {
    ...currentRevision.definition,
    revision: {
      ...currentRevision.definition.revision,
      effectiveFrom: '2026-11-01T00:00:00.000Z',
      monetaryAmount: { amount: '120', currencyCode: 'CZK' },
      revision: 2,
      revisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    },
  },
  effectivePeriod: { effectiveFrom: '2026-11-01T00:00:00.000Z', effectiveTo: null },
  lineage: {
    correctedRevisionId: null,
    kind: 'SCHEDULED',
    previousRevisionId: currentRevision.definition.revision.revisionId,
  },
});
const revisedRevision = Schema.decodeSync(ScheduledPriceRevisionSchema)({
  definition: {
    identityKey,
    priceRef,
    revision: {
      effectiveFrom: operationAt,
      monetaryAmount: { amount: '100', currencyCode: 'CZK' },
      monetaryBoundary: 'PRE_TAX',
      revision: 2,
      revisionId: 'acacacac-acac-4cac-8cac-acacacacacac',
    },
  },
  effectivePeriod: { effectiveFrom: operationAt, effectiveTo: currentPeriod.effectiveTo },
  lineage: {
    correctedRevisionId: null,
    kind: 'VALUE_ONLY_CURRENT',
    previousRevisionId: currentRevision.definition.revision.revisionId,
  },
});
const expectedCurrent = {
  effectivePeriod: currentPeriod,
  priceRef,
  revision: 1,
  revisionId: currentRevision.definition.revision.revisionId,
  scheduleRevision: 7,
};
const revisePayload = Schema.decodeSync(RevisePricePayloadSchema)({
  expectedCurrent,
  intent: 'VALUE_ONLY_CURRENT',
  monetaryAmount: currentRevision.definition.revision.monetaryAmount,
  priceRef,
  reason: 'Reassert the current value only after checking Current state',
  sourceAssertion,
});
const definePayload = Schema.decodeSync(DefinePricePayloadSchema)({
  effectiveFrom: operationAt,
  identityKey,
  monetaryAmount: currentRevision.definition.revision.monetaryAmount,
  priceRef,
  reason: 'Define the exact launch Price',
  sourceAssertion,
});
if (revisePayload.intent !== 'VALUE_ONLY_CURRENT') {
  throw new Error('The acceptance fixture must be a Current value edit');
}
const trusted = {
  actingPrincipalId: principalId,
  actionInvocationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  legalEntityId,
  requestCorrelationId: 'pricing-management-797',
  tenantId,
  trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe(operationAt)),
};
const acknowledgement = {
  actingPrincipalId: principalId,
  fingerprint: 'c'.repeat(64),
  intendedEffectivePeriod: {
    effectiveFrom: operationAt,
    effectiveTo: currentPeriod.effectiveTo,
  },
  intendedMonetaryAmount: revisePayload.monetaryAmount,
  intent: 'VALUE_ONLY_CURRENT' as const,
  presentedFuture: [futureRevision],
  priceRef,
  scheduleRevision: expectedCurrent.scheduleRevision,
  targetRevisionId: expectedCurrent.revisionId,
};
const reviseServices = (revise: PricePersistence['revise']) => ({
  assessExternalPriceInput: (request: Parameters<typeof preparePriceSourceEvidence>[0]) =>
    Effect.succeed(preparePriceSourceEvidence(request)),
  readSchedule: () =>
    Effect.succeed({
      outcome: 'PRICE_SCHEDULE_CURRENT' as const,
      schedule: {
        current: currentRevision,
        future: [futureRevision],
        observedAt: operationAt,
        priceRef,
        revisions: [currentRevision, futureRevision],
        scheduleRevision: expectedCurrent.scheduleRevision,
      },
    }),
  revise,
});

const validCatalogAssessment = Schema.decodeSync(CatalogSelectionOwnerAssessmentResultSchema)({
  assessedAt: operationAt,
  basis: [
    { role: 'PRODUCT', source: { resourceRef: productRef, revision: 1 } },
    { role: 'VARIANT', source: { resourceRef: variantRef, revision: 1 } },
    {
      role: 'PRODUCT_TYPE',
      source: {
        resourceRef: {
          moduleId: 'commerce.catalog',
          resourceId: 'abababab-abab-4bab-8bab-abababababab',
          resourceType: 'commerce.catalog.product-type',
          tenantId,
        },
        revision: 1,
      },
    },
  ],
  membership: {
    attestationId: 'catalog-membership-price-management-v1',
    observedAt: operationAt,
    productRef,
    source: 'CATALOG_OWNER_CURRENT_READ',
    variant: { resourceRef: variantRef, revision: 1 },
  },
  purpose: 'PRICING',
  selection: identityKey.catalogSelection,
  status: 'VALID',
});
const validCommercialContextAssessment = {
  commercialScope: identityKey.commercialScope,
  completenessEvidence: {
    observedAt: DateTime.makeUnsafe(operationAt),
    ownerRevision: 'commerce.market-catalog.current:v1:generation:7',
    scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: 'tenant-seller-current-markets' },
  },
  marketDefinitionRevisionRef: {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: 'market-revision-7',
    resourceType: 'commerce.market-catalog.market-definition-revision' as const,
    tenantId,
  },
  observedAt: DateTime.makeUnsafe(operationAt),
  status: 'VALID' as const,
};

const supportRootRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  resourceType: 'commerce.pricing.currency-support' as const,
  tenantId,
};
const supportRevisionRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  resourceType: 'commerce.pricing.currency-support-revision' as const,
  supportRootId: supportRootRef.resourceId,
  tenantId,
};
const supportCurrent = {
  effectivePeriod: { effectiveFrom: operationAt, effectiveTo: null },
  generation: 1,
  supportedCurrencies: ['CZK'] as const,
  supportRevisionRef,
};
const defineCurrencySupport = {
  currentnessEvidence: {
    evaluatedAt: operationAt,
    evaluationMode: 'CURRENT_WITH_REVALIDATION' as const,
    observedAt: operationAt,
    revalidatedAt: operationAt,
    scheduleRevision: 1,
    supportRevisionRef,
    supportRootRef,
  },
  effectivePeriod: { effectiveFrom: operationAt, effectiveTo: null },
  generation: 1,
  observedAt: operationAt,
  pricingRevision: 'pricing-currency-support:1',
  scheduleRevision: 1,
  supportedCurrencies: ['CZK'] as const,
  supportRevisionRef,
  supportRootRef,
};
const supportResult = {
  changed: true,
  current: supportCurrent,
  scheduleRevision: 1,
  supportRootRef,
};
const supportTrusted = {
  actionInvocationId: trusted.actionInvocationId,
  actorPrincipalId: principalId,
  tenantId,
  trustedOperationAt: trusted.trustedOperationAt,
};
const establishSupport = (supportedCurrencies: readonly string[]) =>
  Schema.decodeSync(SetSupportedCurrenciesPayloadSchema)({
    expectedState: { state: 'ABSENT' },
    intendedEffectivePeriod: supportCurrent.effectivePeriod,
    intent: 'ESTABLISH_CURRENT',
    reason: 'Establish Launch Currency Support',
    schemaVersion: '2',
    supportedCurrencies,
  });
const actionPrincipal = {
  authBindingId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  authContextRef: 'session:pricing-management-797',
  authMethod: 'session' as const,
  principalId,
  tenantId,
};
const priceActionPrincipal = { ...actionPrincipal, legalEntityId };
const supportServices = (onSet?: () => void) => ({
  loadCurrent: () => Effect.die('The management Action does not use the read service'),
  loadForCanonicalAdmission: () => Effect.die('The management Action does not use the read service'),
  setCurrent: () => {
    onSet?.();
    return Effect.succeed({ outcome: 'CREATED' as const, result: supportResult });
  },
});
const defineServices = (define: DefinePriceActionServices['define']): DefinePriceHandlerServices => ({
  assessCatalogSelection: () => Effect.succeed(validCatalogAssessment),
  assessCommercialContext: () => Effect.succeed(validCommercialContextAssessment),
  assessExternalPriceInput: (request) => Effect.succeed(preparePriceSourceEvidence(request)),
  define,
  loadCurrencySupport: () => Effect.succeed({ _tag: 'current', current: defineCurrencySupport }),
  recordRefusal: () => Effect.void,
});

const createdPrice = (
  command: Parameters<DefinePriceActionServices['define']>[0],
  revision = 1,
): DefinePricePersistenceOutcome => {
  const definition = {
    identityKey: command.identityKey,
    priceRef: command.priceRef,
    revision: {
      effectiveFrom: command.effectiveFrom,
      monetaryAmount: command.monetaryAmount,
      monetaryBoundary: 'PRE_TAX' as const,
      revision,
      revisionId: 'adadadad-adad-4dad-8dad-adadadadadad',
    },
  };
  const provenance = Schema.decodeSync(PriceSourceProvenanceSchema)({
    canonicalLink: {
      effectiveFrom: definition.revision.effectiveFrom,
      identityKey: definition.identityKey,
      monetaryAmount: definition.revision.monetaryAmount,
      monetaryBoundary: definition.revision.monetaryBoundary,
      priceRef: definition.priceRef,
      revision: definition.revision.revision,
      revisionId: definition.revision.revisionId,
    },
    evidence: command.sourceEvidence,
    provenanceRef: 'aeaeaeae-aeae-4eae-8eae-aeaeaeaeaeae',
  });
  return { definition, outcome: 'CREATED', provenance };
};
const catalogOutage = new PricingCatalogSelectionUnavailable({
  code: 'pricing_catalog_selection_unavailable',
  reason: 'Catalog did not answer',
  retryable: true,
});
const marketOutage = new PricingCommercialContextUnavailable({
  code: 'pricing_commercial_context_unavailable',
  reason: 'Commerce Market did not answer',
  retryable: true,
});
const storageOutage = new PricePersistenceUnavailable({ reason: 'Price storage did not answer' });

/** One product in four price lists, the base list and three Price Groups, each with an amount of its own. */
const listAmounts = ['25.50', '20.10', '19.20', '18.30'] as const;
const listId = (list: number) => `44444444-4444-4444-8444-44444444444${list}`;
const listPrice = (list: number, amount = listAmounts[list] ?? '') => {
  const monetaryAmount = { amount, currencyCode: 'CZK' };
  return {
    itemKey: `list-${list}`,
    payload: {
      ...definePayload,
      identityKey: {
        ...identityKey,
        priceGroupSelector:
          list === 0
            ? identityKey.priceGroupSelector
            : { kind: 'PRICE_GROUP' as const, priceGroupRef: priceGroupRef(tenantId, listId(list)) },
      },
      monetaryAmount,
      priceRef: { ...priceRef, resourceId: listId(list) },
      sourceAssertion: {
        ...sourceAssertion,
        originalAssertion: { ...sourceAssertion.originalAssertion, monetaryAmount },
        sourceAssertionId: listId(list),
      },
    },
  };
};
const fourLists = listAmounts.map((_amount, list) => listPrice(list));
type DefineCommand = Parameters<DefinePriceActionServices['define']>[0];

/** The bulk define behind Core's runtime. The Prices are in memory and roll back as savepoints and the transaction do. */
const bulkDefine = Effect.fn('PriceManagementActionsTest.bulkDefine')(function* bulkDefine(
  lost: 'before the commit' | 'its acknowledgement',
) {
  const store = { calls: 0, connected: lost !== 'before the commit', unavailable: '', writes: 0 };
  let kept: readonly DefineCommand[] = [];
  const undoing = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.suspend(() => {
      const before = kept;
      const undo = Effect.sync(() => {
        kept = before;
      });
      return effect.pipe(Effect.tapError(() => undo));
    });
  const amountsOf = (priceId: string) =>
    kept
      .filter((command) => command.priceRef.resourceId === priceId)
      .map(({ monetaryAmount }) => monetaryAmount.amount);
  const attemptEach: DefinePricesBulkServices['attemptEach'] = (items, attempt) => {
    store.calls += 1;
    return undoing(
      Effect.forEach(items, (item) => attempt(item).pipe(undoing, Effect.result), { concurrency: 1 }).pipe(
        Effect.filterOrFail(
          () => store.connected,
          () => storageOutage,
        ),
      ),
    );
  };
  const services = defineServices((command) =>
    Effect.suspend(() => {
      kept = [...kept, command];
      store.writes += 1;
      const { resourceId } = command.priceRef;
      // It fails after the write, so that only the savepoint takes the Price back.
      return store.unavailable === resourceId
        ? Effect.fail(storageOutage)
        : Effect.succeed(createdPrice(command, amountsOf(resourceId).length));
    }),
  );
  const harness = yield* makeActionTestHarness({
    access: 'allowed',
    ownerRegistration: pricingRegistration,
    services: [bindActionTestServices(definePricesBulkAction, { attemptEach, servicesOf: () => services })],
    ...(lost === 'its acknowledgement' && { commitAcknowledgement: 'indeterminate-once' }),
  });
  const run = Effect.fnUntraced(function* run(idempotencyKey: string, items: readonly ReturnType<typeof listPrice>[]) {
    return yield* harness.runtime.runAction({
      payload: yield* Schema.decodeUnknownEffect(DefinePricesBulkPayloadSchema)({ items }),
      principal: priceActionPrincipal,
      registration: definePricesBulkAction,
      // As the HTTP transport asks: its client can lose the reply.
      savedReply: 'answer',
      transport: { correlationId: 'define-prices-bulk-lost', idempotencyKey },
    });
  });
  return {
    committed: () => harness.snapshot().committed.length,
    fails: (idempotencyKey: string, items: readonly ReturnType<typeof listPrice>[]) =>
      run(idempotencyKey, items).pipe(
        Effect.flip,
        Effect.map(({ _tag }) => _tag),
      ),
    /** What each Price of the call ended as. */
    send: (idempotencyKey: string, items: readonly ReturnType<typeof listPrice>[]) =>
      run(idempotencyKey, items).pipe(
        Effect.map((reply) =>
          reply.items.map((item) =>
            item.outcome === 'COMPLETED' && 'provenance' in item.result
              ? [item.result.change, item.result.provenance.canonicalLink.monetaryAmount.amount]
              : item.outcome,
          ),
        ),
      ),
    store,
    /** Every amount each list holds, the one in force last. */
    stored: () => listAmounts.map((_amount, list) => amountsOf(listId(list))),
  };
});

it.layer(NodeCrypto.layer)('Pricing management Actions acceptance', (suite) => {
  suite('publishes the exact Price and Currency generated Actions with their trusted scope rules', () => {
    expect(
      [definePriceAction, revisePriceAction, setSupportedCurrenciesAction].map(({ descriptor }) => ({
        actionKey: descriptor.actionKey,
        idempotency: descriptor.idempotency,
        legalEntityScope: descriptor.legalEntityScope,
        schemaVersion: descriptor.schemaVersion,
        scope: descriptor.entrypoint.scope,
      })),
    ).toEqual([
      {
        actionKey: 'commerce.pricing.define-price',
        idempotency: 'required',
        legalEntityScope: 'required',
        schemaVersion: '2',
        scope: 'tenant',
      },
      {
        actionKey: 'commerce.pricing.revise-price',
        idempotency: 'required',
        legalEntityScope: 'required',
        schemaVersion: '2',
        scope: 'tenant',
      },
      {
        actionKey: 'commerce.pricing.set-supported-currencies',
        idempotency: 'required',
        legalEntityScope: 'forbidden',
        schemaVersion: '2',
        scope: 'tenant',
      },
    ]);
  });

  suite(
    'requires an exact Variant and Commerce Market while excluding Product-only and Storefront Price writes',
    () => {
      const exact = {
        effectiveFrom: operationAt,
        identityKey,
        monetaryAmount: { amount: '100', currencyCode: 'CZK' },
        priceRef,
        reason: 'Create one exact Variant Price',
        sourceAssertion,
      };
      const decode = Schema.decodeUnknownSync(DefinePricePayloadSchema, { onExcessProperty: 'error' });

      expect(decode(exact).identityKey).toEqual(identityKey);
      expect(() =>
        decode({
          ...exact,
          identityKey: {
            ...identityKey,
            catalogSelection: { productRef },
          },
        }),
      ).toThrow();
      expect(() =>
        decode({
          ...exact,
          identityKey: {
            ...identityKey,
            commercialScope: {
              channelId: identityKey.commercialScope.channelId,
              sellingLegalEntityId: legalEntityId,
            },
          },
        }),
      ).toThrow();
      expect(() => decode({ ...exact, storefrontId: 'storefront-cz' })).toThrow();
    },
  );

  suite.effect('checks stale expected Current state before treating a same-value edit as unchanged', () =>
    Effect.gen(function* staleBeforeNoOp() {
      const failure = yield* applyPriceRevision(
        revisePayload,
        trusted,
        reviseServices((command) => {
          expect(command).toMatchObject({
            actingPrincipalId: principalId,
            actionInvocationId: trusted.actionInvocationId,
            expectedCurrent,
            monetaryAmount: currentRevision.definition.revision.monetaryAmount,
            requestCorrelationId: trusted.requestCorrelationId,
            trustedOperationAt: trusted.trustedOperationAt,
          });
          return Effect.succeed({ outcome: 'CONFLICT' as const, reason: 'EXPECTED_CURRENT_MISMATCH' as const });
        }),
      ).pipe(Effect.flip);

      expect(failure).toBeInstanceOf(RevisePriceConflict);
      expect(failure).toMatchObject({ reason: 'EXPECTED_CURRENT_MISMATCH' });
    }),
  );

  suite.effect(
    'preserves the finite Current end, schedule gap, and exact future revision in the blocking acknowledgement',
    () =>
      Effect.gen(function* preservePresentedSchedule() {
        const challenge = yield* applyPriceRevision(
          revisePayload,
          trusted,
          reviseServices(() => Effect.succeed({ acknowledgement, outcome: 'ACKNOWLEDGEMENT_REQUIRED' as const })),
        ).pipe(Effect.flip);

        expect(challenge).toBeInstanceOf(RevisePriceAcknowledgementRequired);
        expect(challenge).toMatchObject({
          acknowledgement: {
            intendedEffectivePeriod: { effectiveTo: currentPeriod.effectiveTo },
            presentedFuture: [futureRevision],
            scheduleRevision: expectedCurrent.scheduleRevision,
            targetRevisionId: expectedCurrent.revisionId,
          },
        });

        const stale = yield* applyPriceRevision(
          { ...revisePayload, acknowledgement },
          trusted,
          reviseServices((command) => {
            expect(command).toMatchObject({ acknowledgement, expectedCurrent });
            return Effect.succeed({ outcome: 'CONFLICT' as const, reason: 'SCHEDULE_ACKNOWLEDGEMENT_STALE' as const });
          }),
        ).pipe(Effect.flip);
        expect(stale).toBeInstanceOf(RevisePriceConflict);
        expect(stale).toMatchObject({ reason: 'SCHEDULE_ACKNOWLEDGEMENT_STALE' });
      }),
  );

  suite.effect('publishes the exact schedule gap and future evidence needed to construct an acknowledgement', () =>
    Effect.gen(function* publicScheduleRead() {
      const schedule = {
        outcome: 'PRICE_SCHEDULE_GAP' as const,
        schedule: {
          future: [futureRevision],
          observedAt: '2026-10-15T00:00:00.000Z',
          priceRef,
          revisions: [currentRevision, futureRevision],
          scheduleRevision: expectedCurrent.scheduleRevision,
        },
      };
      const requests: Request[] = [];
      const fakeFetch: typeof globalThis.fetch = (input, init) => {
        requests.push(new Request(input, init));
        return Promise.resolve(Response.json(schedule, { status: 200 }));
      };
      const response = yield* executePriceScheduleWithAuthorization(
        { priceRef },
        'Bearer owner-assertion',
        'price-schedule-797',
        { baseUrl: 'https://pricing.example/pricing-api' },
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));
      const [request] = requests;
      if (request === undefined) {
        throw new Error('The Price Schedule client did not issue its governed request');
      }

      expect(response).toEqual(schedule);
      expect(requests).toHaveLength(1);
      expect(request.url).toBe('https://pricing.example/pricing-api/reads/price-schedule');
      expect(yield* Effect.promise(() => request.clone().json())).toEqual({ priceRef });
    }),
  );

  suite('keeps the exact schedule acknowledgement in the public blocking warning', () => {
    const problem = mapRevisePriceActionProblem(
      new RevisePriceAcknowledgementRequired({
        acknowledgement,
        code: 'price_schedule_acknowledgement_required',
        reason: 'The exact future schedule requires acknowledgement',
      }),
    );

    expect(problem).toMatchObject({
      acknowledgement,
      code: 'price_schedule_acknowledgement_required',
      status: 422,
    });
  });

  suite.effect('keeps Currency Support Tenant-only', () =>
    Effect.gen(function* tenantCurrencySupport() {
      const commands: unknown[] = [];
      const accepted = yield* applySupportedCurrencies(establishSupport(['CZK']), supportTrusted, (command) => {
        commands.push(command);
        return Effect.succeed({ outcome: 'CREATED' as const, result: supportResult });
      });
      expect(accepted).toEqual(supportResult);
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ supportedCurrencies: ['CZK'], tenantId });
      expect(yield* encodeJson(commands[0])).not.toMatch(/cart|channel|market|storefront|subject|legalEntity/iu);
    }),
  );

  suite.effect('preserves fresh trusted operation time when the same Currency Support invocation is retried', () =>
    Effect.gen(function* freshRetryTime() {
      const commands: SetCurrencySupportCommand[] = [];
      const payload = establishSupport(['CZK']);
      const laterTrusted = {
        ...supportTrusted,
        trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-27T12:05:00.000Z')),
      };
      const persist = (command: (typeof commands)[number]) => {
        commands.push(command);
        return Effect.succeed({ outcome: 'CREATED' as const, result: supportResult });
      };

      const first = yield* applySupportedCurrencies(payload, supportTrusted, persist);
      const replay = yield* applySupportedCurrencies(payload, laterTrusted, persist);

      expect(first).toEqual(supportResult);
      expect(replay).toEqual(supportResult);
      expect(commands).toHaveLength(2);
      expect(commands[0]).toMatchObject({
        actingPrincipalId: supportTrusted.actorPrincipalId,
        actionInvocationId: supportTrusted.actionInvocationId,
        trustedOperationAt: supportTrusted.trustedOperationAt,
      });
      expect(commands[1]).toMatchObject({
        actingPrincipalId: supportTrusted.actorPrincipalId,
        actionInvocationId: supportTrusted.actionInvocationId,
        trustedOperationAt: laterTrusted.trustedOperationAt,
      });
    }),
  );

  suite.effect('serializes a concurrent first create to one generated Action execution', () =>
    Effect.gen(function* serializeFirstCreate() {
      let writes = 0;
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: pricingRegistration,
        services: [
          bindActionTestServices(
            setSupportedCurrenciesAction,
            supportServices(() => {
              writes += 1;
            }),
          ),
        ],
      });
      const request = {
        payload: establishSupport(['CZK']),
        principal: actionPrincipal,
        registration: setSupportedCurrenciesAction,
        transport: { correlationId: 'currency-support-first-create', idempotencyKey: 'currency-support:create' },
      } as const;
      const outcomes = yield* Effect.forEach(
        [harness.runtime.runAction(request), harness.runtime.runAction(request)],
        (operation) =>
          operation.pipe(
            Effect.match({
              onFailure: (failure) =>
                Predicate.isTagged(failure, 'ActionAlreadyCommitted') ? 'already_committed' : 'unexpected_failure',
              onSuccess: () => 'business_result',
            }),
          ),
        { concurrency: 'unbounded' },
      );

      expect(outcomes).toContain('business_result');
      expect(outcomes).toContain('already_committed');
      expect(writes).toBe(1);
      expect(harness.snapshot().committed).toHaveLength(1);
      expect(harness.snapshot().transactionCount).toBe(1);
    }),
  );

  suite.effect('resolves a lost first-create response by the original invocation without rerunning the write', () =>
    Effect.gen(function* resolveLostResponse() {
      let writes = 0;
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        commitAcknowledgement: 'indeterminate-once',
        ownerRegistration: pricingRegistration,
        services: [
          bindActionTestServices(
            setSupportedCurrenciesAction,
            supportServices(() => {
              writes += 1;
            }),
          ),
        ],
      });
      const failure = yield* harness.runtime
        .runAction({
          payload: establishSupport(['CZK']),
          principal: actionPrincipal,
          registration: setSupportedCurrenciesAction,
          transport: { correlationId: 'currency-support-lost-response', idempotencyKey: 'currency-support:lost' },
        })
        .pipe(Effect.flip);

      expect(Predicate.isTagged(failure, 'ActionCommitIndeterminate')).toBe(true);
      if (!Predicate.isTagged(failure, 'ActionCommitIndeterminate')) {
        throw new Error('Expected the first create commit to be indeterminate');
      }
      const resolution = yield* harness.runtime
        .resolveActionCommit({ invocationId: failure.invocationId, principal: actionPrincipal })
        .pipe(Effect.flip);

      expect(Predicate.isTagged(resolution, 'ActionAlreadyCommitted')).toBe(true);
      expect(writes).toBe(1);
      expect(harness.snapshot().committed).toHaveLength(1);
    }),
  );

  suite.effect(
    'leaves a define that met an owner outage open, so the same key defines the Price on the next attempt',
    () =>
      Effect.gen(function* retryAfterOutage() {
        const outages = [
          ['pricing_catalog_selection_unavailable', { assessCatalogSelection: () => Effect.fail(catalogOutage) }],
          ['pricing_commercial_context_unavailable', { assessCommercialContext: () => Effect.fail(marketOutage) }],
          ['price_persistence_unavailable', { define: () => Effect.fail(storageOutage) }],
        ] as const satisfies readonly (readonly [string, Partial<DefinePriceActionServices>])[];
        for (const [code, outage] of outages) {
          let writes = 0;
          let attempts = 0;
          const available = defineServices((command) => {
            writes += 1;
            return Effect.succeed(createdPrice(command));
          });
          /** The first attempt meets the outage and every later one the recovered owner. */
          const services: DefinePriceHandlerServices = {
            ...available,
            assessCatalogSelection: (selection) =>
              Effect.suspend(() =>
                attempts === 1 && 'assessCatalogSelection' in outage
                  ? outage.assessCatalogSelection()
                  : available.assessCatalogSelection(selection),
              ),
            assessCommercialContext: (request) =>
              Effect.suspend(() =>
                attempts === 1 && 'assessCommercialContext' in outage
                  ? outage.assessCommercialContext()
                  : available.assessCommercialContext(request),
              ),
            define: (command) =>
              Effect.suspend(() =>
                attempts === 1 && 'define' in outage ? outage.define() : available.define(command),
              ),
          };
          const harness = yield* makeActionTestHarness({
            access: 'allowed',
            ownerRegistration: pricingRegistration,
            services: [bindActionTestServices(definePriceAction, services)],
          });
          const attempt = Effect.suspend(() => {
            attempts += 1;
            return harness.runtime.runAction({
              payload: definePayload,
              principal: priceActionPrincipal,
              registration: definePriceAction,
              transport: {
                correlationId: `define-price-outage:${code}`,
                idempotencyKey: `define-price:outage:${code}`,
              },
            });
          });

          const refused = yield* attempt.pipe(Effect.flip);
          expect(mapDefinePriceActionProblem(refused)).toMatchObject({ code, retryable: true, status: 503 });
          expect(harness.snapshot().committed).toHaveLength(0);

          expect(yield* attempt).toMatchObject({ outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' });
          expect(writes).toBe(1);
          expect(harness.snapshot().committed).toHaveLength(1);
        }
      }).pipe(Effect.provideService(ExternalPriceInputBoundaryFactory, { make: makeExternalPriceInputBoundary })),
  );

  suite.effect('keeps the answer of a define that wrote no Price under its invocation, and only that', () =>
    Effect.gen(function* keepsRefusal() {
      const refusals: Parameters<DefinePriceHandlerServices['recordRefusal']>[] = [];
      const available = defineServices((command) => Effect.succeed(createdPrice(command)));
      let supported = false;
      const services: DefinePriceHandlerServices = {
        ...available,
        loadCurrencySupport: (scope) =>
          supported
            ? available.loadCurrencySupport(scope)
            : Effect.succeed({ _tag: 'absent', observedAt: definePayload.effectiveFrom }),
        recordRefusal: (...refusal) =>
          Effect.sync(() => {
            refusals.push(refusal);
          }),
      };
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        ownerRegistration: pricingRegistration,
        services: [bindActionTestServices(definePriceAction, services)],
      });
      const defineAs = (idempotencyKey: string) =>
        harness.runtime.runAction({
          payload: definePayload,
          principal: priceActionPrincipal,
          registration: definePriceAction,
          transport: { correlationId: idempotencyKey, idempotencyKey },
        });
      const held = yield* defineAs('define-price:held');
      expect(held).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'CURRENCY_NOT_SUPPORTED_FOR_TENANT',
      });
      expect(refusals).toEqual([[expect.any(String), held]]);
      supported = true;
      expect(yield* defineAs('define-price:accepted')).toMatchObject({ change: 'CREATED' });
      expect(refusals).toHaveLength(1);
    }).pipe(Effect.provideService(ExternalPriceInputBoundaryFactory, { make: makeExternalPriceInputBoundary })),
  );

  suite.effect('reconciles indeterminate Define and Revise writes before permitting any retry', () =>
    Effect.gen(function* reconcilePriceUnknownWrites() {
      let defineOwnerResult: DefinePricePersistenceOutcome | undefined;
      let defineWrites = 0;
      const defineHarness = yield* makeActionTestHarness({
        access: 'allowed',
        commitAcknowledgement: 'indeterminate-once',
        ownerRegistration: pricingRegistration,
        services: [
          bindActionTestServices(
            definePriceAction,
            defineServices((command) => {
              defineWrites += 1;
              defineOwnerResult = createdPrice(command);
              return Effect.succeed(defineOwnerResult);
            }),
          ),
        ],
      });
      const defineRequest = {
        payload: definePayload,
        principal: priceActionPrincipal,
        registration: definePriceAction,
        transport: { correlationId: 'define-price-lost-response', idempotencyKey: 'define-price:lost' },
      } as const;
      const defineFailure = yield* defineHarness.runtime.runAction(defineRequest).pipe(Effect.flip);
      expect(Predicate.isTagged(defineFailure, 'ActionCommitIndeterminate')).toBe(true);
      if (!Predicate.isTagged(defineFailure, 'ActionCommitIndeterminate')) {
        throw new Error('Expected Define Price commit acknowledgement to be indeterminate');
      }
      expect(mapDefinePriceActionProblem(defineFailure)).toMatchObject({
        invocationId: defineFailure.invocationId,
        resolution: 'RESOLVE_COMMIT',
        retryCommand: false,
        status: 503,
      });
      const defineLookup = yield* lookupPriceResult(
        yield* Schema.decodeEffect(PriceResultLookupRequestSchema)({
          actionInvocationId: defineFailure.invocationId,
        }),
        { legalEntityId },
        {
          lookupResult: ({ actionInvocationId }) => {
            if (defineOwnerResult === undefined) {
              return Effect.die('Define Price owner result was not captured');
            }
            return Effect.succeed({
              actionInvocationId,
              outcome: 'PRICE_ACTION_RESULT_FOUND' as const,
              result: defineOwnerResult,
            });
          },
          resolveCommit: () =>
            defineHarness.runtime
              .resolveActionCommit({ invocationId: defineFailure.invocationId, principal: priceActionPrincipal })
              .pipe(
                Effect.match({
                  onFailure: (failure) =>
                    Predicate.isTagged(failure, 'ActionAlreadyCommitted')
                      ? ('COMMITTED' as const)
                      : ('UNAVAILABLE' as const),
                  onSuccess: () => 'OPEN' as const,
                }),
              ),
        },
      );
      expect(defineLookup).toMatchObject({
        actionInvocationId: defineFailure.invocationId,
        outcome: 'PRICE_ACTION_RESULT_FOUND',
        result: { outcome: 'CREATED' },
      });
      expect(defineWrites).toBe(1);
      expect(defineHarness.snapshot().committed).toHaveLength(1);

      let reviseOwnerResult: RevisePricePersistenceOutcome | undefined;
      let reviseWrites = 0;
      const reviseHarness = yield* makeActionTestHarness({
        access: 'allowed',
        commitAcknowledgement: 'indeterminate-once',
        ownerRegistration: pricingRegistration,
        services: [
          bindActionTestServices(revisePriceAction, {
            ...reviseServices((command) => {
              if (!('sourceEvidence' in command)) {
                return Effect.die('Value-only revision must carry source evidence');
              }
              reviseWrites += 1;
              const provenance = Schema.decodeSync(PriceSourceProvenanceSchema)({
                canonicalLink: {
                  effectiveFrom: revisedRevision.definition.revision.effectiveFrom,
                  identityKey: revisedRevision.definition.identityKey,
                  monetaryAmount: revisedRevision.definition.revision.monetaryAmount,
                  monetaryBoundary: revisedRevision.definition.revision.monetaryBoundary,
                  priceRef: revisedRevision.definition.priceRef,
                  revision: revisedRevision.definition.revision.revision,
                  revisionId: revisedRevision.definition.revision.revisionId,
                },
                evidence: command.sourceEvidence,
                provenanceRef: 'afafafaf-afaf-4faf-8faf-afafafafafaf',
              });
              reviseOwnerResult = { outcome: 'REVISED', provenance, revision: revisedRevision };
              return Effect.succeed(reviseOwnerResult);
            }),
            assessExternalPriceInput: (request) =>
              Effect.succeed(
                preparePriceSourceEvidence({
                  actingPrincipalId: request.actingPrincipalId,
                  identityKey: request.identityKey,
                  monetaryAmount: request.monetaryAmount,
                  sourceAssertion: request.sourceAssertion,
                  tenantId: request.tenantId,
                  trustedOperationAt: request.trustedOperationAt,
                }),
              ),
          }),
        ],
      });
      const reviseRequest = {
        payload: revisePayload,
        principal: priceActionPrincipal,
        registration: revisePriceAction,
        transport: { correlationId: 'revise-price-lost-response', idempotencyKey: 'revise-price:lost' },
      } as const;
      const reviseFailure = yield* reviseHarness.runtime.runAction(reviseRequest).pipe(Effect.flip);
      expect(Predicate.isTagged(reviseFailure, 'ActionCommitIndeterminate')).toBe(true);
      if (!Predicate.isTagged(reviseFailure, 'ActionCommitIndeterminate')) {
        throw new Error('Expected Revise Price commit acknowledgement to be indeterminate');
      }
      expect(mapRevisePriceActionProblem(reviseFailure)).toMatchObject({
        invocationId: reviseFailure.invocationId,
        resolution: 'RESOLVE_COMMIT',
        retryCommand: false,
        status: 503,
      });
      const reviseLookup = yield* lookupPriceResult(
        yield* Schema.decodeEffect(PriceResultLookupRequestSchema)({
          actionInvocationId: reviseFailure.invocationId,
        }),
        { legalEntityId },
        {
          lookupResult: ({ actionInvocationId }) => {
            if (reviseOwnerResult === undefined) {
              return Effect.die('Revise Price owner result was not captured');
            }
            return Effect.succeed({
              actionInvocationId,
              outcome: 'PRICE_ACTION_RESULT_FOUND' as const,
              result: reviseOwnerResult,
            });
          },
          resolveCommit: () =>
            reviseHarness.runtime
              .resolveActionCommit({ invocationId: reviseFailure.invocationId, principal: priceActionPrincipal })
              .pipe(
                Effect.match({
                  onFailure: (failure) =>
                    Predicate.isTagged(failure, 'ActionAlreadyCommitted')
                      ? ('COMMITTED' as const)
                      : ('UNAVAILABLE' as const),
                  onSuccess: () => 'OPEN' as const,
                }),
              ),
        },
      );
      expect(reviseLookup).toMatchObject({
        actionInvocationId: reviseFailure.invocationId,
        outcome: 'PRICE_ACTION_RESULT_FOUND',
        result: { outcome: 'REVISED' },
      });
      expect(reviseWrites).toBe(1);
      expect(reviseHarness.snapshot().committed).toHaveLength(1);
    }).pipe(Effect.provideService(ExternalPriceInputBoundaryFactory, { make: makeExternalPriceInputBoundary })),
  );

  suite.effect(
    'answers a partial bulk define from its saved reply, which neither claims nor blocks the missing Price',
    () =>
      Effect.gen(function* partialReply() {
        const { committed, fails, send, store, stored } = yield* bulkDefine('its acknowledgement');
        const partial = [['CREATED', '25.50'], ['CREATED', '20.10'], ['CREATED', '19.20'], 'UNAVAILABLE'];
        store.unavailable = listId(3);
        expect(yield* fails('call-1', fourLists)).toBe('ActionCommitIndeterminate');
        expect(stored()).toEqual([['25.50'], ['20.10'], ['19.20'], []]);
        store.unavailable = '';
        expect(yield* send('call-2', [listPrice(1, '20.90')])).toEqual([['REVISED', '20.90']]);

        // The saved reply tells what happened then. It runs nothing, so the older amount does not come back.
        expect(yield* send('call-1', fourLists)).toEqual(partial);
        expect(stored()).toEqual([['25.50'], ['20.10', '20.90'], ['19.20'], []]);
        expect(yield* fails('call-1', [listPrice(3)])).toBe('ActionRequestHashConflict');
        expect(store).toMatchObject({ calls: 2, writes: 5 });

        // The missing Price is stored by a call of its own, and every call keeps its own answer.
        for (const _again of [1, 2]) {
          expect(yield* send('call-3', [listPrice(3)])).toEqual([['CREATED', '18.30']]);
          expect(yield* send('call-2', [listPrice(1, '20.90')])).toEqual([['REVISED', '20.90']]);
          expect(yield* send('call-1', fourLists)).toEqual(partial);
        }
        expect(stored()).toEqual([['25.50'], ['20.10', '20.90'], ['19.20'], ['18.30']]);
        expect(store).toMatchObject({ calls: 3, writes: 6 });
        expect(committed()).toBe(3);
      }).pipe(
        Effect.provideService(ExternalPriceInputBoundaryFactory, { make: makeExternalPriceInputBoundary }),
        Effect.provideService(PriceItemSavepoints, { attemptEach: () => Effect.fail(storageOutage) }),
      ),
  );

  suite.effect('saves no reply of a bulk define that was lost before it committed, so the same key runs again', () =>
    Effect.gen(function* lostCommit() {
      const { committed, fails, send, store, stored } = yield* bulkDefine('before the commit');
      expect(yield* fails('call-1', fourLists)).toBe('PricePersistenceUnavailable');
      expect(stored()).toEqual([[], [], [], []]);
      expect(committed()).toBe(0);
      store.connected = true;
      for (const _again of [1, 2]) {
        expect(yield* send('call-1', fourLists)).toEqual(listAmounts.map((amount) => ['CREATED', amount]));
      }
      expect(stored()).toEqual(listAmounts.map((amount) => [amount]));
      expect(store).toMatchObject({ calls: 2, writes: 8 });
      expect(committed()).toBe(1);
    }).pipe(
      Effect.provideService(ExternalPriceInputBoundaryFactory, { make: makeExternalPriceInputBoundary }),
      Effect.provideService(PriceItemSavepoints, { attemptEach: () => Effect.fail(storageOutage) }),
    ),
  );

  suite(
    'directs committed retries without a saved reply to governed reads and uncertain commits to result lookup without retrying the command',
    () => {
      expect(
        mapDefinePriceActionProblem(
          new ActionAlreadyCommitted({
            code: 'action_already_committed',
            invocationId: trusted.actionInvocationId,
            reason: 'The exact intent is already committed',
          }),
        ),
      ).toMatchObject({
        invocationId: trusted.actionInvocationId,
        resolution: 'REFRESH_GOVERNED_READS',
        retryCommand: false,
        status: 409,
      });
      expect(
        mapDefinePriceActionProblem(
          new ActionCommitIndeterminate({
            code: 'action_commit_indeterminate',
            invocationId: trusted.actionInvocationId,
            reason: 'Commit acknowledgement was lost',
          }),
        ),
      ).toMatchObject({
        invocationId: trusted.actionInvocationId,
        resolution: 'RESOLVE_COMMIT',
        retryCommand: false,
        status: 503,
      });
    },
  );
});
