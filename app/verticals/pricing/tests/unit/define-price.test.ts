import { CatalogSelectionOwnerAssessmentResultSchema } from '@app/catalog/domain/catalog-selection-owner-contract';
import type { CatalogSelectionOwnerAssessmentResult } from '@app/catalog/domain/catalog-selection-owner-contract';
import { PriceSourceProvenanceSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import { DateTime, Effect, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  DefinePricePayloadSchema,
  DefinePriceRejected,
  applyPriceDefinition,
  defineSupersedingSameSource,
  handleDefinePrice,
  observeDefinePriceOwners,
} from '../../src/actions/define-price.action.ts';
import type { DefinePriceActionServices } from '../../src/actions/define-price.action.ts';
import type { CommercialContextAssessment } from '../../src/integrations/commercial-context-evidence.ts';
import { PricePersistenceUnavailable } from '../../src/services/price-persistence.service.ts';
import type { DefinePricePersistenceCommand } from '../../src/services/price-persistence.service.ts';
import { PricingCommercialContextUnavailable } from '../../shared/domain/pricing-commercial-context-unavailable.ts';
import { prepareDefinePriceOriginalRequestIdentity } from '../../shared/source-request-identity.ts';
import {
  preparePriceSourceEvidence,
  priceSourceFactFingerprint,
} from '../../src/services/price-source-provenance.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '22222222-2222-4222-8222-222222222222';
const legalEntityId = '33333333-3333-4333-8333-333333333333';
const priceRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'commerce.pricing.price' as const,
  tenantId,
};
const identityKey = {
  catalogSelection: {
    productRef: {
      moduleId: 'commerce.catalog' as const,
      resourceId: '55555555-5555-4555-8555-555555555555',
      resourceType: 'commerce.catalog.product' as const,
      tenantId,
    },
    variantRef: {
      moduleId: 'commerce.catalog' as const,
      resourceId: '66666666-6666-4666-8666-666666666666',
      resourceType: 'commerce.catalog.variant' as const,
      tenantId,
    },
  },
  commercialScope: { channelId: 'B2C', marketId: 'cz-launch', sellingLegalEntityId: legalEntityId },
  currencyCode: 'CZK',
  priceGroupSelector: { kind: 'NO_GROUP' as const },
  unitBasis: {
    quantity: '1',
    unitRef: {
      moduleId: 'commerce.catalog' as const,
      resourceId: '77777777-7777-4777-8777-777777777777',
      resourceType: 'commerce.catalog.product-unit' as const,
      tenantId,
    },
  },
} as const;
const payload = Schema.decodeSync(DefinePricePayloadSchema)({
  effectiveFrom: '2026-09-27T10:00:00.000Z',
  identityKey,
  monetaryAmount: { amount: '0', currencyCode: 'CZK' },
  priceRef,
  reason: 'Define launch Price',
  sourceAssertion: {
    lineage: { kind: 'INITIAL' },
    mapping: { mappingContractRef: 'erp-price-v2', mappingContractVersion: '2' },
    originalAssertion: {
      monetaryAmount: { amount: '0', currencyCode: 'CZK' },
      monetaryBoundary: 'PRE_TAX',
      unitBasis: identityKey.unitBasis,
    },
    sourceAssertionId: '11111111-1111-4111-8111-111111111111',
    sourceAuthority: { sourceAuthorityRef: 'pricing-owner', sourceAuthorityVersion: '7' },
    sourceRecord: {
      sourceChangeCorrelation: 'change-84',
      sourceRecordRef: 'price-row-42',
      sourceRecordVersion: '9',
      sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'erp-eu' },
    },
    timing: {
      importedAt: '2026-09-27T10:00:00.500Z',
      ownerBusinessEffectiveAt: '2026-09-27T10:00:00.000Z',
      sourceEffectiveAt: '2026-09-27T09:59:00.000Z',
    },
  },
});
const trusted = {
  actingPrincipalId: '88888888-8888-4888-8888-888888888888',
  actionInvocationId: '99999999-9999-4999-8999-999999999999',
  legalEntityId,
  requestCorrelationId: 'define-price-unit',
  tenantId,
  trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-27T10:00:01.000Z')),
} as const;
const definition = {
  identityKey: payload.identityKey,
  priceRef,
  revision: {
    effectiveFrom: payload.effectiveFrom,
    monetaryAmount: payload.monetaryAmount,
    monetaryBoundary: 'PRE_TAX' as const,
    revision: 1,
    revisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  },
};
const provenance = Schema.decodeSync(PriceSourceProvenanceSchema)({
  canonicalLink: {
    effectiveFrom: definition.revision.effectiveFrom,
    identityKey: definition.identityKey,
    monetaryAmount: definition.revision.monetaryAmount,
    monetaryBoundary: 'PRE_TAX',
    priceRef,
    revision: 1,
    revisionId: definition.revision.revisionId,
  },
  evidence: {
    lineage: { kind: 'INITIAL' },
    recordedAt: '2026-09-27T10:00:01.000Z',
    sourceAssertion: payload.sourceAssertion,
    sourceFactFingerprint: priceSourceFactFingerprint(payload.sourceAssertion),
    tenantId,
  },
  provenanceRef: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
});
const persistenceSuccess = (outcome: 'CREATED' | 'REUSED') => ({ definition, outcome, provenance });
const laterTrusted = {
  ...trusted,
  actionInvocationId: '98989898-9898-4898-8898-989898989898',
  trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-28T10:00:01.000Z')),
} as const;
/** A later assertion for the same exact key, as a source sends it: a new Price id, assertion and change each time. */
const sameKeyAssertion = (input: {
  readonly amount: string;
  readonly effectiveFrom: string;
  readonly sourceAssertionId: string;
  readonly sourceAuthorityRef?: string;
}) => {
  const monetaryAmount = { amount: input.amount, currencyCode: 'CZK' };
  return Schema.decodeUnknownSync(DefinePricePayloadSchema)({
    ...payload,
    effectiveFrom: input.effectiveFrom,
    monetaryAmount,
    priceRef: { ...priceRef, resourceId: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1' },
    sourceAssertion: {
      ...payload.sourceAssertion,
      originalAssertion: { ...payload.sourceAssertion.originalAssertion, monetaryAmount },
      sourceAssertionId: input.sourceAssertionId,
      sourceAuthority: {
        ...payload.sourceAssertion.sourceAuthority,
        sourceAuthorityRef: input.sourceAuthorityRef ?? payload.sourceAssertion.sourceAuthority.sourceAuthorityRef,
      },
      sourceRecord: { ...payload.sourceAssertion.sourceRecord, sourceChangeCorrelation: input.sourceAssertionId },
      timing: {
        importedAt: input.effectiveFrom,
        ownerBusinessEffectiveAt: input.effectiveFrom,
        sourceEffectiveAt: input.effectiveFrom,
      },
    },
  });
};
const assessedAt = '2026-09-27T10:00:00.000Z';
const validCatalogAssessment = Schema.decodeSync(CatalogSelectionOwnerAssessmentResultSchema)({
  assessedAt,
  basis: [
    { role: 'PRODUCT', source: { resourceRef: payload.identityKey.catalogSelection.productRef, revision: 1 } },
    { role: 'VARIANT', source: { resourceRef: payload.identityKey.catalogSelection.variantRef, revision: 1 } },
    {
      role: 'PRODUCT_TYPE',
      source: {
        resourceRef: {
          moduleId: 'commerce.catalog',
          resourceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          resourceType: 'commerce.catalog.product-type',
          tenantId,
        },
        revision: 1,
      },
    },
  ],
  membership: {
    attestationId: 'catalog-membership-v1',
    observedAt: assessedAt,
    productRef: payload.identityKey.catalogSelection.productRef,
    source: 'CATALOG_OWNER_CURRENT_READ',
    variant: { resourceRef: payload.identityKey.catalogSelection.variantRef, revision: 1 },
  },
  purpose: 'PRICING',
  selection: payload.identityKey.catalogSelection,
  status: 'VALID',
});
const validCatalogBasis = 'status' in validCatalogAssessment ? validCatalogAssessment.basis : [];
const validCommercialContextAssessment = {
  commercialScope: payload.identityKey.commercialScope,
  completenessEvidence: {
    observedAt: DateTime.makeUnsafe(assessedAt),
    ownerRevision: 'commerce.market-catalog.current:v1:generation:7',
    scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: 'tenant-seller-current-markets' },
  },
  marketDefinitionRevisionRef: {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: 'market-revision-7',
    resourceType: 'commerce.market-catalog.market-definition-revision' as const,
    tenantId,
  },
  observedAt: DateTime.makeUnsafe(assessedAt),
  status: 'VALID' as const,
};
const supportRootRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: '12111111-1111-4111-8111-111111111111',
  resourceType: 'commerce.pricing.currency-support' as const,
  tenantId,
};
const supportRevisionRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: '13111111-1111-4111-8111-111111111111',
  resourceType: 'commerce.pricing.currency-support-revision' as const,
  supportRootId: supportRootRef.resourceId,
  tenantId,
};
const currentCurrencySupport = {
  currentnessEvidence: {
    evaluatedAt: payload.effectiveFrom,
    evaluationMode: 'CURRENT_WITH_REVALIDATION' as const,
    observedAt: payload.effectiveFrom,
    revalidatedAt: payload.effectiveFrom,
    scheduleRevision: 1,
    supportRevisionRef,
    supportRootRef,
  },
  effectivePeriod: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null },
  generation: 1,
  observedAt: payload.effectiveFrom,
  pricingRevision: 'pricing-currency-support:1',
  scheduleRevision: 1,
  supportedCurrencies: ['CZK'] as const,
  supportRevisionRef,
  supportRootRef,
};

const servicesFor = (
  define: DefinePriceActionServices['define'],
  assessment: CatalogSelectionOwnerAssessmentResult = validCatalogAssessment,
  commercialContextAssessment: CommercialContextAssessment = validCommercialContextAssessment,
): DefinePriceActionServices => ({
  assessCatalogSelection: () => Effect.succeed(assessment),
  assessCommercialContext: () => Effect.succeed(commercialContextAssessment),
  assessExternalPriceInput: (request) => Effect.succeed(preparePriceSourceEvidence(request)),
  define,
  loadCurrencySupport: () => Effect.succeed({ _tag: 'current', current: currentCurrencySupport }),
});

const neverDefines = () => Effect.die('must not persist');
const outcomeOf = (result: Effect.Success<ReturnType<typeof applyPriceDefinition>>) =>
  'reason' in result ? result.reason : result.outcome;

describe('Define Price Action', () => {
  it.effect('creates and idempotently reuses one explicit zero Price fact', () =>
    Effect.gen(function* defineZeroPrice() {
      const created = yield* applyPriceDefinition(
        payload,
        trusted,
        servicesFor(() => Effect.succeed(persistenceSuccess('CREATED'))),
      );
      const reused = yield* applyPriceDefinition(
        payload,
        trusted,
        servicesFor(() => Effect.succeed(persistenceSuccess('REUSED'))),
      );
      expect(created).toEqual({ change: 'CREATED', outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED', provenance });
      expect(reused).toEqual({ change: 'REUSED', outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED', provenance });
    }),
  );

  it.effect('announces a price it stored, and nothing when the price stood already', () =>
    Effect.gen(function* announceDefinition() {
      const announced: unknown[] = [];
      const define = (outcome: 'CREATED' | 'REUSED') =>
        handleDefinePrice(payload, {
          actionInvocationId: trusted.actionInvocationId,
          addDomainEvent: () => Effect.succeed(Object.create(null)),
          addOutboxMessage: (_event, message) =>
            Effect.sync(() => {
              announced.push(message.payloadJson);
            }),
          compositionRevision: 'a'.repeat(64),
          recordAuditEvidence: () => Effect.void,
          recordDataAccess: () => Effect.void,
          scope: {
            authBindingId: '88888888-8888-4888-8888-888888888888',
            authContextRef: 'session:define-price-unit',
            authMethod: 'session',
            correlationId: 'define-price-unit',
            legalEntityId,
            principalId: trusted.actingPrincipalId,
            tenantId,
          },
          services: {
            ...servicesFor(() => Effect.succeed(persistenceSuccess(outcome))),
            recordRefusal: () => Effect.void,
          },
        });
      yield* TestClock.setTime(trusted.trustedOperationAt.getTime());
      yield* define('REUSED');
      expect(announced).toEqual([]);
      yield* define('CREATED');
      expect(announced).toEqual([
        {
          _tag: 'PRODUCT',
          currentAt: [payload.effectiveFrom],
          prices: 1,
          productRef: payload.identityKey.catalogSelection.productRef,
          sellingLegalEntityId: legalEntityId,
          tenantId,
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('adopts the original canonical Price on a new request only with matching owner source evidence', () =>
    Effect.gen(function* adoptsCanonicalPrice() {
      const replay = yield* Schema.decodeUnknownEffect(DefinePricePayloadSchema)({
        ...payload,
        priceRef: { ...priceRef, resourceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
        sourceAssertion: {
          ...payload.sourceAssertion,
          sourceAssertionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          timing: { ...payload.sourceAssertion.timing, importedAt: '2026-09-28T10:00:00.500Z' },
        },
      });
      const replayTrusted = {
        ...trusted,
        actionInvocationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        requestCorrelationId: 'define-price-new-key',
        trustedOperationAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-09-28T10:00:01.000Z')),
      };
      const principal = { legalEntityId, principalId: trusted.actingPrincipalId, tenantId };
      const originalIdentity = yield* prepareDefinePriceOriginalRequestIdentity(payload, principal, legalEntityId);
      const replayIdentity = yield* prepareDefinePriceOriginalRequestIdentity(replay, principal, legalEntityId);
      expect(replayIdentity.requestHash).not.toBe(originalIdentity.requestHash);
      expect(originalIdentity.normalizedPayload).toMatchObject({ sourceAssertion: payload.sourceAssertion });
      expect(replayIdentity.normalizedPayload).toMatchObject({ sourceAssertion: replay.sourceAssertion });
      const commands: Parameters<DefinePriceActionServices['define']>[0][] = [];
      const result = yield* applyPriceDefinition(
        replay,
        replayTrusted,
        servicesFor((command) => {
          commands.push(command);
          return Effect.succeed(persistenceSuccess('REUSED'));
        }),
      );

      expect(result).toEqual({ change: 'REUSED', outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED', provenance });
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({
        actingPrincipalId: trusted.actingPrincipalId,
        actionInvocationId: replayTrusted.actionInvocationId,
        identityKey: payload.identityKey,
        priceRef: replay.priceRef,
        requestCorrelationId: replayTrusted.requestCorrelationId,
        sourceEvidence: {
          sourceAssertion: replay.sourceAssertion,
          sourceFactFingerprint: provenance.evidence.sourceFactFingerprint,
        },
      });
      expect(provenance.canonicalLink.priceRef).toEqual(payload.priceRef);
      expect(provenance.evidence.sourceAssertion).toEqual(payload.sourceAssertion);
      expect(provenance.evidence.sourceAssertion.sourceAssertionId).not.toBe(replay.sourceAssertion.sourceAssertionId);
    }),
  );

  it.effect('rejects self-consistent source evidence for another exact key, including unchanged amounts', () =>
    Effect.gen(function* rejectAnotherCanonicalKey() {
      const mismatchedKeys: readonly (typeof payload.identityKey)[] = [
        {
          ...payload.identityKey,
          catalogSelection: {
            ...payload.identityKey.catalogSelection,
            productRef: {
              ...payload.identityKey.catalogSelection.productRef,
              resourceId: 'acacacac-acac-4cac-8cac-acacacacacac',
            },
          },
        },
        {
          ...payload.identityKey,
          catalogSelection: {
            ...payload.identityKey.catalogSelection,
            variantRef: {
              ...payload.identityKey.catalogSelection.variantRef,
              resourceId: 'adadadad-adad-4dad-8dad-adadadadadad',
            },
          },
        },
        {
          ...payload.identityKey,
          commercialScope: { ...payload.identityKey.commercialScope, channelId: 'B2B' },
        },
        {
          ...payload.identityKey,
          commercialScope: { ...payload.identityKey.commercialScope, marketId: 'another-market' },
        },
        {
          ...payload.identityKey,
          commercialScope: {
            ...payload.identityKey.commercialScope,
            sellingLegalEntityId: 'aeaeaeae-aeae-4eae-8eae-aeaeaeaeaeae',
          },
        },
        {
          ...payload.identityKey,
          priceGroupSelector: {
            kind: 'PRICE_GROUP',
            priceGroupRef: {
              moduleId: 'pricing.price-group-catalog',
              resourceId: 'afafafaf-afaf-4faf-8faf-afafafafafaf',
              resourceType: 'pricing.price-group-catalog.price-group',
              tenantId,
            },
          },
        },
      ];
      const outcomes: readonly ('CREATED' | 'REUSED')[] = ['CREATED', 'REUSED'];
      const resent = sameKeyAssertion({
        amount: payload.monetaryAmount.amount,
        effectiveFrom: '2026-09-28T10:00:00.000Z',
        sourceAssertionId: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd',
      });
      for (const returnedKey of mismatchedKeys) {
        // The response is internally valid, and its source fact fingerprint still matches: the fingerprint
        // deliberately does not contain the target Product, Variant, commercial scope or Price Group.
        const otherProvenance = yield* Schema.decodeUnknownEffect(PriceSourceProvenanceSchema)({
          ...provenance,
          canonicalLink: { ...provenance.canonicalLink, identityKey: returnedKey },
        });
        for (const outcome of outcomes) {
          const services = servicesFor(() =>
            Effect.succeed({
              definition: { ...definition, identityKey: returnedKey },
              outcome,
              provenance: otherProvenance,
            }),
          );
          const result = yield* Effect.exit(applyPriceDefinition(payload, trusted, services));
          expect(result.toString()).toContain(PricePersistenceUnavailable.name);
          if (outcome === 'REUSED') {
            // A no-change response must bind the same key even when the newly imported source fact differs.
            const unchanged = yield* Effect.exit(applyPriceDefinition(resent, laterTrusted, services));
            expect(unchanged.toString()).toContain(PricePersistenceUnavailable.name);
          }
        }
      }
    }),
  );

  it.effect('keeps the class-1 base key separate from fixture price groups for classes 0, 2 and 3', () =>
    Effect.gen(function* separatePriceClasses() {
      // These are CI fixture identities, not AKROS group IDs or proof of its external class mapping.
      const selectors: readonly (typeof payload.identityKey.priceGroupSelector)[] = [
        { kind: 'NO_GROUP' },
        ...[
          'a0000000-0000-4000-8000-000000000000',
          'a0000000-0000-4000-8000-000000000002',
          'a0000000-0000-4000-8000-000000000003',
        ].map((resourceId): typeof payload.identityKey.priceGroupSelector => ({
          kind: 'PRICE_GROUP',
          priceGroupRef: {
            moduleId: 'pricing.price-group-catalog',
            resourceId,
            resourceType: 'pricing.price-group-catalog.price-group',
            tenantId,
          },
        })),
      ];
      for (const requestedSelector of selectors) {
        const requested = {
          ...payload,
          identityKey: { ...payload.identityKey, priceGroupSelector: requestedSelector },
        };
        for (const returnedSelector of selectors) {
          const returnedKey = { ...payload.identityKey, priceGroupSelector: returnedSelector };
          const returnedProvenance = yield* Schema.decodeUnknownEffect(PriceSourceProvenanceSchema)({
            ...provenance,
            canonicalLink: { ...provenance.canonicalLink, identityKey: returnedKey },
          });
          const services = servicesFor(() =>
            Effect.succeed({
              definition: { ...definition, identityKey: returnedKey },
              outcome: 'REUSED',
              provenance: returnedProvenance,
            }),
          );
          if (requestedSelector === returnedSelector) {
            const result = yield* applyPriceDefinition(requested, trusted, services);
            expect(result).toEqual({
              change: 'REUSED',
              outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED',
              provenance: returnedProvenance,
            });
          } else {
            const result = yield* Effect.exit(applyPriceDefinition(requested, trusted, services));
            expect(result.toString()).toContain(PricePersistenceUnavailable.name);
          }
        }
      }
    }),
  );

  it.effect('accepts the same exact key when storage pads the unit quantity to nine decimal places', () =>
    Effect.gen(function* acceptStoredUnitQuantity() {
      const storedKey = {
        ...payload.identityKey,
        unitBasis: { ...payload.identityKey.unitBasis, quantity: '1.000000000' },
      };
      const storedProvenance = yield* Schema.decodeUnknownEffect(PriceSourceProvenanceSchema)({
        ...provenance,
        canonicalLink: { ...provenance.canonicalLink, identityKey: storedKey },
      });
      const result = yield* applyPriceDefinition(
        payload,
        trusted,
        servicesFor(() =>
          Effect.succeed({
            definition: { ...definition, identityKey: storedKey },
            outcome: 'CREATED',
            provenance: storedProvenance,
          }),
        ),
      );
      expect(result).toEqual({
        change: 'CREATED',
        outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED',
        provenance: storedProvenance,
      });
    }),
  );

  it.effect('fails closed on rejected, unresolved, or unavailable source authority before persistence', () =>
    Effect.gen(function* rejectUnprovenSourceAuthority() {
      const assessments = [
        {
          outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID',
          reason: 'SOURCE_AUTHORITY_REJECTED',
          sourceAssertionId: payload.sourceAssertion.sourceAssertionId,
        },
        {
          outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
          reason: 'SOURCE_AUTHORITY_UNRESOLVED',
          sourceAssertionId: payload.sourceAssertion.sourceAssertionId,
        },
        {
          dependency: 'SOURCE_AUTHORITY',
          outcome: 'PRICE_SOURCE_ASSERTION_DEPENDENCY_UNAVAILABLE',
          retryable: true,
          sourceAssertionId: payload.sourceAssertion.sourceAssertionId,
        },
      ] as const;
      const requests: unknown[] = [];
      const outcomes: unknown[] = [];
      let persistenceCalls = 0;
      const define: DefinePriceActionServices['define'] = () => {
        persistenceCalls += 1;
        return Effect.succeed(persistenceSuccess('CREATED'));
      };

      for (const assessment of assessments) {
        outcomes.push(
          yield* applyPriceDefinition(payload, trusted, {
            ...servicesFor(define),
            assessExternalPriceInput: (request) => {
              requests.push(request);
              return Effect.succeed(assessment);
            },
          }),
        );
      }

      const expectedRequest = {
        actingPrincipalId: trusted.actingPrincipalId,
        effectiveFrom: payload.effectiveFrom,
        identityKey: payload.identityKey,
        monetaryAmount: payload.monetaryAmount,
        sourceAssertion: payload.sourceAssertion,
        tenantId: trusted.tenantId,
        trustedOperationAt: trusted.trustedOperationAt,
      };
      expect(outcomes).toEqual(assessments);
      expect(requests).toEqual(assessments.map(() => expectedRequest));
      expect(persistenceCalls).toBe(0);
    }),
  );

  it.effect('fails closed before persistence on Tenant or Selling Legal Entity mismatch', () =>
    Effect.gen(function* rejectScopeMismatch() {
      const tenantExit = yield* Effect.exit(
        applyPriceDefinition(
          payload,
          { ...trusted, tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
          servicesFor(() => Effect.die('must not persist')),
        ),
      );
      const legalEntityExit = yield* Effect.exit(
        applyPriceDefinition(
          payload,
          { ...trusted, legalEntityId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
          servicesFor(() => Effect.die('must not persist')),
        ),
      );
      expect(tenantExit.toString()).toContain(DefinePriceRejected.name);
      expect(legalEntityExit.toString()).toContain(DefinePriceRejected.name);
    }),
  );

  it.effect('fails closed before persistence for invalid or indeterminate Catalog assessments', () =>
    Effect.gen(function* rejectUnprovenCatalogTargets() {
      let persistenceCalls = 0;
      const define: DefinePriceActionServices['define'] = () => {
        persistenceCalls += 1;
        return Effect.succeed(persistenceSuccess('CREATED'));
      };
      const invalid = yield* Schema.decodeEffect(CatalogSelectionOwnerAssessmentResultSchema)({
        assessedAt,
        basis: validCatalogBasis,
        purpose: 'PRICING',
        reason: 'Variant does not belong to the selected Product',
        selection: payload.identityKey.catalogSelection,
        status: 'INVALID',
      });
      const indeterminate = yield* Schema.decodeEffect(CatalogSelectionOwnerAssessmentResultSchema)({
        assessedAt,
        basis: validCatalogBasis,
        purpose: 'PRICING',
        reason: 'Exact package or configuration evidence is incomplete',
        selection: payload.identityKey.catalogSelection,
        status: 'INDETERMINATE',
      });

      const invalidFailure = yield* applyPriceDefinition(payload, trusted, servicesFor(define, invalid));
      const indeterminateFailure = yield* applyPriceDefinition(payload, trusted, servicesFor(define, indeterminate));

      expect(invalidFailure).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID',
        reason: 'VARIANT_AMBIGUOUS',
      });
      expect(indeterminateFailure).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'TARGET_UNRESOLVED',
      });
      expect(persistenceCalls).toBe(0);
    }),
  );

  it.effect('answers an outage only when an owner is down, and holds what asking again cannot change', () =>
    Effect.gen(function* separateOutages() {
      const answers = [
        { kind: 'NOT_FOUND', requested: payload.identityKey.catalogSelection },
        { kind: 'PERMISSION_DENIED' },
        { kind: 'CONFLICT', reason: 'Two Current rows answer for one selection' },
        { kind: 'UNAVAILABLE', reason: 'Catalog Current basis is temporarily unavailable' },
      ] as const;
      const outcomes = yield* Effect.forEach(
        answers,
        (answer) => applyPriceDefinition(payload, trusted, servicesFor(neverDefines, answer)),
        { concurrency: 1 },
      );
      expect(outcomes.map(outcomeOf)).toEqual([
        'TARGET_UNRESOLVED',
        'TARGET_UNRESOLVED',
        'TARGET_UNRESOLVED',
        'PRICE_SOURCE_ASSERTION_DEPENDENCY_UNAVAILABLE',
      ]);

      const overlapping = yield* applyPriceDefinition(payload, trusted, {
        ...servicesFor(neverDefines),
        loadCurrencySupport: () => Effect.succeed({ _tag: 'conflict', observedAt: payload.effectiveFrom }),
      });
      expect(overlapping).toEqual({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'CURRENCY_NOT_SUPPORTED_FOR_TENANT',
        sourceAssertionId: payload.sourceAssertion.sourceAssertionId,
      });
    }),
  );

  it.effect('requires owner validation of the exact commercial scope at the Price effective instant', () =>
    Effect.gen(function* requireExactCommercialContext() {
      const requests: unknown[] = [];
      const result = yield* applyPriceDefinition(payload, trusted, {
        ...servicesFor(() => Effect.succeed(persistenceSuccess('CREATED'))),
        assessCommercialContext: (request) => {
          requests.push(request);
          return Effect.succeed(validCommercialContextAssessment);
        },
      });

      expect(result.outcome).toBe('PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED');
      expect(requests).toEqual([
        {
          assessedAt: DateTime.makeUnsafe(payload.effectiveFrom),
          commercialScope: payload.identityKey.commercialScope,
          tenantId,
        },
      ]);
    }),
  );

  it.effect(
    'rejects an owner-invalid commercial tuple and retries unverifiable owner evidence without persistence',
    () =>
      Effect.gen(function* rejectUnprovenCommercialContext() {
        let persistenceCalls = 0;
        const define: DefinePriceActionServices['define'] = () => {
          persistenceCalls += 1;
          return Effect.succeed(persistenceSuccess('CREATED'));
        };
        const invalidFailure = yield* applyPriceDefinition(
          payload,
          trusted,
          servicesFor(define, validCatalogAssessment, {
            reason: 'Commerce Market did not validate the exact tuple',
            status: 'INVALID',
          }),
        );
        const unavailableFailure = yield* applyPriceDefinition(payload, trusted, {
          ...servicesFor(define),
          assessCommercialContext: () =>
            Effect.fail(
              new PricingCommercialContextUnavailable({
                code: 'pricing_commercial_context_unavailable',
                reason: 'Commerce Market current snapshot is unavailable',
                retryable: true,
              }),
            ),
        });

        expect(invalidFailure).toMatchObject({
          outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID',
          reason: 'MARKET_MISSING',
        });
        expect(unavailableFailure).toMatchObject({
          dependency: 'COMMERCE_MARKET_CATALOG',
          outcome: 'PRICE_SOURCE_ASSERTION_DEPENDENCY_UNAVAILABLE',
        });
        expect(persistenceCalls).toBe(0);
      }),
  );

  it.effect('passes a first revision that starts after the operation on to persistence', () =>
    Effect.gen(function* defineFuture() {
      const effectiveFrom = '2099-01-01T00:00:00.000Z';
      const commands: unknown[] = [];
      yield* applyPriceDefinition(
        {
          ...payload,
          effectiveFrom,
          sourceAssertion: {
            ...payload.sourceAssertion,
            timing: {
              ...payload.sourceAssertion.timing,
              ownerBusinessEffectiveAt: effectiveFrom,
              sourceEffectiveAt: effectiveFrom,
            },
          },
        },
        trusted,
        servicesFor((command) => {
          commands.push(command);
          return Effect.succeed({ outcome: 'CONFLICT' as const, reason: 'EXACT_KEY_ALREADY_BOUND' as const });
        }),
      );
      expect(commands).toMatchObject([{ effectiveFrom }]);
    }),
  );

  it.effect('keeps key conflicts and refused-effective-time rejection distinct', () =>
    Effect.gen(function* rejectConflicts() {
      const conflict = yield* applyPriceDefinition(
        payload,
        trusted,
        servicesFor(() => Effect.succeed({ outcome: 'CONFLICT' as const, reason: 'EXACT_KEY_ALREADY_BOUND' as const })),
      );
      const future = yield* applyPriceDefinition(
        payload,
        trusted,
        servicesFor(() => Effect.succeed({ outcome: 'EFFECTIVE_TIME_INVALID' as const })),
      );
      const invalidProvenance = yield* applyPriceDefinition(
        payload,
        trusted,
        servicesFor(() => Effect.succeed({ outcome: 'CONFLICT' as const, reason: 'SOURCE_LINEAGE_INVALID' as const })),
      );
      const duplicateSourceFact = yield* applyPriceDefinition(
        payload,
        trusted,
        servicesFor(() => Effect.succeed({ outcome: 'CONFLICT' as const, reason: 'SOURCE_FACT_CONFLICT' as const })),
      );
      expect(conflict).toMatchObject({ outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD' });
      expect(future).toMatchObject({ outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID' });
      expect(invalidProvenance).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID',
        reason: 'MAPPING_REJECTED',
      });
      expect(duplicateSourceFact).toMatchObject({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'DUPLICATE_CORRELATION_HELD',
      });
    }),
  );

  it.effect('asks Catalog and Commerce Market about one Price at the same time and keeps each answer', () =>
    Effect.gen(function* askOwnersTogether() {
      let running = 0;
      let mostRunning = 0;
      const answer = <Value>(value: Value) =>
        Effect.gen(function* ownerCall() {
          running += 1;
          mostRunning = Math.max(mostRunning, running);
          yield* Effect.yieldNow;
          running -= 1;
          return value;
        });
      const outage = new PricingCommercialContextUnavailable({
        code: 'pricing_commercial_context_unavailable',
        reason: 'Commerce Market did not answer',
        retryable: true,
      });

      // Two Prices of one Variant and market ask each owner once.
      const observed = yield* observeDefinePriceOwners(
        [payload, payload],
        () => answer('catalog'),
        () => answer('market').pipe(Effect.andThen(Effect.fail(outage))),
      );

      expect(mostRunning).toBe(2);
      expect(observed.contexts.map((each) => each.answer)).toEqual([Result.fail(outage)]);
      expect(observed.selections.map((each) => each.answer)).toEqual([Result.succeed('catalog')]);
    }),
  );

  it.effect('reports unavailable canonical persistence as a retryable dependency outcome', () =>
    Effect.gen(function* reportPersistenceDependency() {
      const result = yield* applyPriceDefinition(
        payload,
        trusted,
        servicesFor(() => Effect.fail(new PricePersistenceUnavailable({ reason: 'database unavailable' }))),
      );

      expect(result).toMatchObject({
        dependency: 'PERSISTENCE',
        outcome: 'PRICE_SOURCE_ASSERTION_DEPENDENCY_UNAVAILABLE',
        retryable: true,
        sourceAssertionId: payload.sourceAssertion.sourceAssertionId,
      });
    }),
  );

  it.effect('asks Pricing to let the same source supersede its own Current Price at a bound exact key', () =>
    Effect.gen(function* askForSameSourceSupersession() {
      const commands: DefinePricePersistenceCommand[] = [];
      const define = defineSupersedingSameSource((command) => {
        commands.push(command);
        return Effect.succeed(persistenceSuccess('CREATED'));
      });

      yield* applyPriceDefinition(payload, trusted, servicesFor(define));

      expect(commands.map(({ onExactKeyBound }) => onExactKeyBound)).toEqual(['SUPERSEDE_SAME_SOURCE']);
    }),
  );

  it.effect('accepts a changed amount from the same source as the next revision of its bound Price', () =>
    Effect.gen(function* acceptSameSourceRevision() {
      const raised = sameKeyAssertion({
        amount: '120',
        effectiveFrom: '2026-09-28T10:00:00.000Z',
        sourceAssertionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      });
      const supersession = {
        kind: 'SUPERSESSION',
        reason: 'The same source authority asserted a new amount for this exact Price key.',
        supersededSourceAssertionId: payload.sourceAssertion.sourceAssertionId,
      } as const;
      const revisedDefinition = {
        ...definition,
        revision: {
          effectiveFrom: raised.effectiveFrom,
          monetaryAmount: raised.monetaryAmount,
          monetaryBoundary: 'PRE_TAX' as const,
          revision: 2,
          revisionId: 'abababab-abab-4bab-8bab-abababababab',
        },
      };
      // Pricing answers the bound Price, not the new Price id the source sent, with the superseding source fact.
      const supersedingProvenance = yield* Schema.decodeUnknownEffect(PriceSourceProvenanceSchema)({
        canonicalLink: {
          effectiveFrom: raised.effectiveFrom,
          identityKey: definition.identityKey,
          monetaryAmount: raised.monetaryAmount,
          monetaryBoundary: 'PRE_TAX',
          priceRef,
          revision: 2,
          revisionId: revisedDefinition.revision.revisionId,
        },
        evidence: {
          lineage: { ...supersession, actingPrincipalId: trusted.actingPrincipalId },
          recordedAt: '2026-09-28T10:00:01.000Z',
          sourceAssertion: { ...raised.sourceAssertion, lineage: supersession },
          sourceFactFingerprint: priceSourceFactFingerprint(raised.sourceAssertion),
          tenantId,
        },
        provenanceRef: raised.sourceAssertion.sourceAssertionId,
      });

      const result = yield* applyPriceDefinition(
        raised,
        laterTrusted,
        servicesFor(() =>
          Effect.succeed({ definition: revisedDefinition, outcome: 'CREATED', provenance: supersedingProvenance }),
        ),
      );

      expect(result).toEqual({
        change: 'REVISED',
        outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED',
        provenance: supersedingProvenance,
      });
    }),
  );

  it.effect('accepts the same amount from the same source as no change, proven by the Current source fact', () =>
    Effect.gen(function* acceptUnchangedSameSourceAmount() {
      const resent = sameKeyAssertion({
        amount: payload.monetaryAmount.amount,
        effectiveFrom: '2026-09-28T10:00:00.000Z',
        sourceAssertionId: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd',
      });
      expect(priceSourceFactFingerprint(resent.sourceAssertion)).not.toBe(provenance.evidence.sourceFactFingerprint);

      const result = yield* applyPriceDefinition(
        resent,
        laterTrusted,
        servicesFor(() => Effect.succeed(persistenceSuccess('REUSED'))),
      );

      expect(result).toEqual({ change: 'REUSED', outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED', provenance });
    }),
  );

  it.effect(
    'accepts the amount another source holds as a new revision that takes the Price back onto this source',
    () =>
      Effect.gen(function* acceptTakeoverAtSameAmount() {
        // The staff ERP editor asserted the Current fact; the ERP sends the very same amount later.
        const confirmed = sameKeyAssertion({
          amount: payload.monetaryAmount.amount,
          effectiveFrom: '2026-09-28T10:00:00.000Z',
          sourceAssertionId: 'dededede-dede-4ede-8ede-dededededede',
        });
        const supersession = {
          kind: 'SUPERSESSION',
          reason: 'The source asserted the amount another source holds for this exact Price key.',
          supersededSourceAssertionId: 'acacacac-acac-4cac-8cac-acacacacacac',
        } as const;
        const takenBack = {
          ...definition,
          revision: {
            effectiveFrom: confirmed.effectiveFrom,
            monetaryAmount: payload.monetaryAmount,
            monetaryBoundary: 'PRE_TAX' as const,
            revision: 3,
            revisionId: 'bdbdbdbd-bdbd-4dbd-8dbd-bdbdbdbdbdbd',
          },
        };
        const takeoverProvenance = yield* Schema.decodeUnknownEffect(PriceSourceProvenanceSchema)({
          canonicalLink: {
            effectiveFrom: confirmed.effectiveFrom,
            identityKey: definition.identityKey,
            monetaryAmount: payload.monetaryAmount,
            monetaryBoundary: 'PRE_TAX',
            priceRef,
            revision: 3,
            revisionId: takenBack.revision.revisionId,
          },
          evidence: {
            lineage: { ...supersession, actingPrincipalId: trusted.actingPrincipalId },
            recordedAt: '2026-09-28T10:00:01.000Z',
            sourceAssertion: { ...confirmed.sourceAssertion, lineage: supersession },
            sourceFactFingerprint: priceSourceFactFingerprint(confirmed.sourceAssertion),
            tenantId,
          },
          provenanceRef: confirmed.sourceAssertion.sourceAssertionId,
        });

        const result = yield* applyPriceDefinition(
          confirmed,
          laterTrusted,
          servicesFor(() =>
            Effect.succeed({ definition: takenBack, outcome: 'CREATED', provenance: takeoverProvenance }),
          ),
        );

        expect(result).toEqual({
          change: 'REVISED',
          outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED',
          provenance: takeoverProvenance,
        });
        expect(takenBack.revision.monetaryAmount).toEqual(definition.revision.monetaryAmount);
      }),
  );

  it.effect(
    'holds a conflict the owner keeps, a retired Price and an unproven no-change; an older same amount of another authority is no change',
    () =>
      Effect.gen(function* refuseOtherBoundKeys() {
        const otherAuthority = sameKeyAssertion({
          amount: '130',
          effectiveFrom: '2026-09-28T10:00:00.000Z',
          sourceAssertionId: 'efefefef-efef-4fef-8fef-efefefefefef',
          sourceAuthorityRef: 'other-price-owner',
        });
        const boundByAnotherAuthority = yield* applyPriceDefinition(
          otherAuthority,
          laterTrusted,
          servicesFor(() =>
            Effect.succeed({ outcome: 'CONFLICT' as const, reason: 'EXACT_KEY_ALREADY_BOUND' as const }),
          ),
        );
        const retired = yield* applyPriceDefinition(
          otherAuthority,
          laterTrusted,
          servicesFor(() =>
            Effect.succeed({ outcome: 'CONFLICT' as const, reason: 'UNVERIFIABLE_CURRENTNESS' as const }),
          ),
        );
        // Pricing answers REUSED to another authority's same amount only when the assertion is no newer than the Current
        // fact (the staff ERP editor's); the Action accepts that as no change. Another amount never is.
        const otherAuthorityNoChange = yield* Effect.exit(
          applyPriceDefinition(
            sameKeyAssertion({
              amount: payload.monetaryAmount.amount,
              effectiveFrom: '2026-09-28T10:00:00.000Z',
              sourceAssertionId: 'fafafafa-fafa-4afa-8afa-fafafafafafa',
              sourceAuthorityRef: 'other-price-owner',
            }),
            laterTrusted,
            servicesFor(() => Effect.succeed(persistenceSuccess('REUSED'))),
          ),
        );
        const otherAmountNoChange = yield* Effect.exit(
          applyPriceDefinition(
            otherAuthority,
            laterTrusted,
            servicesFor(() => Effect.succeed(persistenceSuccess('REUSED'))),
          ),
        );

        for (const refused of [boundByAnotherAuthority, retired]) {
          expect(refused).toEqual({
            outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
            reason: 'CANONICAL_CONFLICT_HELD',
            sourceAssertionId: otherAuthority.sourceAssertion.sourceAssertionId,
          });
        }
        expect(otherAuthorityNoChange.toString()).toContain('PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED');
        expect(otherAmountNoChange.toString()).toContain(PricePersistenceUnavailable.name);
      }),
  );

  it('rejects Storefront and purchase Quantity from the mutation payload', () => {
    const decodeClosed = Schema.decodeUnknownSync(DefinePricePayloadSchema, { onExcessProperty: 'error' });
    expect(() => decodeClosed({ ...payload, storefrontId: 'storefront-web' })).toThrow();
    expect(() => decodeClosed({ ...payload, quantity: '12' })).toThrow();
  });

  it('rejects Price decimals that cannot be stored exactly as numeric(38,9)', () => {
    const decodeClosed = Schema.decodeUnknownSync(DefinePricePayloadSchema, { onExcessProperty: 'error' });
    expect(
      decodeClosed({ ...payload, monetaryAmount: { ...payload.monetaryAmount, amount: '0.123456789' } }),
    ).toBeDefined();
    for (const amount of ['0.0000000001', '999999999999999999999999999999.123456789']) {
      expect(() => decodeClosed({ ...payload, monetaryAmount: { ...payload.monetaryAmount, amount } })).toThrow();
    }
    for (const quantity of ['1.0000000001', '1.0000000002']) {
      expect(() =>
        decodeClosed({
          ...payload,
          identityKey: { ...identityKey, unitBasis: { ...identityKey.unitBasis, quantity } },
        }),
      ).toThrow();
    }
  });
});
