import { SYMMY_PRODUCT_REASON } from '../../shared/domain/symmy-product-batch.ts';
import { SourceStockItemProvisioningReceiptRequestSchema } from '@app/inventory/api/source-stock-item-provisioning-receipt';
import { computeActionRequestHash } from '@app/core-runtime/actions/canonical-value-hash';
import { executeProvisionSourceStockItemWithAuthorization } from '@app/inventory/api/client';
import {
  ProvisionSourceStockItemInputSchema,
  ProvisionSourceStockItemPayloadSchema,
  SourceStockItemProvisioningSchema,
} from '@app/inventory/source-provisioning';
import { CreateProductRecoveryForbiddenProblemSchema } from '@app/catalog/api/create-product-recovery';
import { CatalogSourceProductsRequestSchema } from '@app/catalog/api/catalog-source-products';
import { CreateProductActionAlreadyCommittedProblemSchema } from '@app/catalog/api/create-product-action';
import { AssignSkuActionConflictProblemSchema } from '@app/catalog/api/assign-sku-action';
import { GovernVariantAxesActionConflictProblemSchema } from '@app/catalog/api/govern-variant-axes-action';
import { PriceGroupResultLookupResponseSchema } from '@app/price-group-catalog/apis/price-group-result-lookup';
import { DefinePriceResultSchema } from '@app/pricing/actions/define-price';
import { DefinePricesBulkPayloadSchema } from '@app/pricing/actions/define-prices-bulk';
import type { DefinePricesBulkResultSchema } from '@app/pricing/actions/define-prices-bulk';
import { PriceSourceResultLookupResponseSchema } from '@app/pricing/apis/price-source-result-lookup';
import { GatewayDelegatedContextRequestSchema, GatewayRegisteredRecoverySubjectSchema } from '@app/shared-contracts';
import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { NodeCrypto } from '@effect/platform-node';
import {
  Context,
  Array as EffectArray,
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  Logger,
  Match,
  Option,
  References,
  Result,
  Schema,
  Struct,
} from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { symmyIntegrationRegistration } from '../../vertical.registration.ts';
import { symmyWorkerClaimFor } from '../support/symmy-worker-claim.fixture.ts';
import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import {
  SymmyCatalogPricingInventoryIntentSchema,
  SymmyCatalogPricingInventoryReceiptSchema,
} from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import {
  SymmyExecutionEffectStateSchema,
  SymmyOwnerCallSchema,
  SymmyPinnedEffectSchema,
  SymmyPinnedJobPlanSchema,
} from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyBulkOwnerReply,
  SymmyBulkOwnerRequestIdentity,
  SymmyEffectAdapterInput,
} from '../../src/services/symmy-effect-adapters.service.ts';
import { symmyBulkOwnerOperations } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import type { SymmyOwnerReceipt, SymmyPinnedEffect } from '../../shared/domain/symmy-job-execution.ts';
import { isRetryableOwnerFailure, symmyJobWorkerUnavailable } from '../../src/services/symmy-job-worker-error.ts';
import type { SymmyJobWorkerError } from '../../src/services/symmy-job-worker-error.ts';
import {
  makeSymmyCatalogPricingInventoryAdapters,
  materializeSymmyCatalogPricingInventorySourceOccurrence,
  prepareSymmyCatalogPricingInventoryRequestHash,
} from '../../src/services/symmy-catalog-pricing-inventory-adapters.ts';
import { readinessAnswer } from '../support/catalog-inventory-answers.fixture.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const effectId = '10000000-0000-4000-8000-000000000002';
const executorId = '10000000-0000-4000-8000-000000000003';
const invocationId = '10000000-0000-4000-8000-000000000004';
const productId = '10000000-0000-4000-8000-000000000005';
const variantId = '10000000-0000-4000-8000-000000000006';
/** The claim of a delivery of the job worker, whose authority reaches the owners of a card. */
const { revision: compositionRevision, withClaim } = symmyWorkerClaimFor(symmyIntegrationRegistration, [
  { appId: 'catalog', moduleId: 'commerce.catalog' },
  { appId: 'pricing', moduleId: 'commerce.pricing' },
  { appId: 'price-group-catalog', moduleId: 'pricing.price-group-catalog' },
  { appId: 'inventory', moduleId: 'commerce.inventory' },
]);
/** One delivery; its sequence number is the admission order of the job it runs. */
const deliveryOf = (deliveryId = '10000000-0000-4000-8000-000000000010', tenantSequenceNo = 41n) =>
  attestOutboxWorkerHandlerContext({
    actorPrincipalId: '10000000-0000-4000-8000-000000000006',
    attemptNumber: 1,
    claimId: `claim:${deliveryId}`,
    compositionRevision,
    consumerModuleKey: 'integration.symmy',
    deliveryId,
    domainEventId: '10000000-0000-4000-8000-000000000011',
    legalEntityScope: 'forbidden',
    messageId: '10000000-0000-4000-8000-000000000012',
    originatorInvocationId: '10000000-0000-4000-8000-000000000013',
    producerModuleKey: 'integration.symmy',
    tenantId,
    tenantSequenceNo,
    topic: 'integration.symmy.job-admitted.v1',
    workerKey: 'integration.symmy.execute-symmy-job',
  });
/** The same effect input as a delivery of the job worker hands it over. */
const inDelivery = (
  { admission: _admission, context: _context, ...input }: SymmyEffectAdapterInput,
  context = deliveryOf(),
) => ({ ...input, context });
const sourceCorrelation = {
  issuerId: 'internal-ebs',
  mappingRevision: 'internal-1',
  recordId: 'product-1',
  recordNamespace: 'catalog',
  routeScope: 'route-1',
  sourceOccurrenceId: 'occurrence-1',
};
const initialVariantSource = { ...sourceCorrelation, recordId: 'variant-1' };
const additionalVariantSource = { ...sourceCorrelation, recordId: 'variant-2' };
const effect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  effectKey: 'catalog-create',
  intent: { _tag: 'CatalogCreateProduct', payload: { name: 'Internal Product', sourceCorrelation } },
  itemId: '10000000-0000-4000-8000-000000000007',
  ref: {
    effectId,
    mappingVersion: 'internal-1',
    occurrence: {
      occurrenceId: 'occurrence-1',
      record: {
        entityKind: 'PRODUCT',
        issuerId: 'internal-ebs',
        route: { integrationRouteId: 'route-1', tenantId },
        sourceNamespace: 'catalog',
        sourceRecordId: 'product-1',
      },
    },
    operation: { entrypointKey: 'commerce.catalog.create-product', moduleId: 'commerce.catalog', schemaVersion: '2' },
    routeRevision: 'route-1',
  },
});
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: variantId,
  resourceType: 'commerce.catalog.variant',
  tenantId,
};
const bindInitialVariantEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...effect,
  intent: {
    _tag: 'CatalogBindInitialVariantSource',
    payload: {
      evidenceRef: 'internal-variant-source-evidence',
      expectedCreateInvocationId: invocationId,
      initialVariantRecordId: 'initial-variant-1',
      productSource: sourceCorrelation,
    },
  },
  ref: {
    ...effect.ref,
    operation: {
      entrypointKey: 'commerce.catalog.bind-initial-variant-source',
      moduleId: 'commerce.catalog',
      schemaVersion: '1',
    },
    originalTarget: productRef,
  },
});
const result = {
  businessOriginalCreateInvocationId: invocationId,
  product: {
    catalogReady: false,
    createdAt: '2026-11-07T10:00:00.000Z',
    lifecycle: 'DRAFT',
    name: 'Internal Product',
    productRef,
    revision: 1,
    updatedAt: '2026-11-07T10:00:00.000Z',
    variants: [{ lifecycle: 'WORK_IN_PROGRESS', productRef, variantId, variantRef }],
  },
  variantId,
};
const updateEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...effect,
  intent: {
    _tag: 'CatalogUpdateProduct',
    payload: {
      expectedRevision: 1,
      productRef,
      reason: 'Explicit internal lifecycle intent',
      targetLifecycle: 'DRAFT',
    },
  },
  ref: {
    ...effect.ref,
    operation: { entrypointKey: 'commerce.catalog.update-product', moduleId: 'commerce.catalog', schemaVersion: '1' },
    originalTarget: productRef,
  },
});

const newVariantRef = { ...variantRef, resourceId: '10000000-0000-4000-8000-000000000009' };
const furtherVariantRef = { ...variantRef, resourceId: '10000000-0000-4000-8000-000000000031' };
const dependentVariantEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...effect,
  dependsOn: [{ effectKey: 'catalog-create', itemKey: 'product-item' }],
  effectKey: 'additional-variant',
  intent: {
    _tag: 'CatalogCreateVariantFromProductEffect',
    parent: { effectKey: 'catalog-create', itemKey: 'product-item' },
    payload: {
      classification: {
        affectsOpenSelection: true,
        evidenceRefs: ['internal-realization-proof'],
        kind: 'NEW_REALIZATION',
        newVariantRef,
        reason: 'Explicit additional realization',
      },
      evidenceRefs: ['internal-realization-proof'],
      expectedProductRevision: 1,
      reason: 'Explicit additional realization',
      sourceCorrelation: { ...sourceCorrelation, recordId: 'variant-2' },
      variantRef: newVariantRef,
    },
    productSource: sourceCorrelation,
  },
  itemId: '10000000-0000-4000-8000-000000000010',
  ref: {
    ...effect.ref,
    effectId: '10000000-0000-4000-8000-000000000011',
    occurrence: {
      ...effect.ref.occurrence,
      record: { ...effect.ref.occurrence.record, entityKind: 'VARIANT', sourceRecordId: 'variant-2' },
    },
    operation: { entrypointKey: 'commerce.catalog.create-variant', moduleId: 'commerce.catalog', schemaVersion: '2' },
  },
});
const parentState = {
  ...Schema.decodeUnknownSync(SymmyExecutionEffectStateSchema)({
    effect,
    outcome: { effectId, owner: 'commerce.catalog', status: 'accepted_change' },
    ownerInvocationId: invocationId,
    ownerReceipt: {
      _tag: 'ProductCreated',
      actionInvocationId: invocationId,
      initialVariantRef: variantRef,
      productRef,
    },
    state: 'settled',
    version: 1,
  }),
  itemKey: 'product-item',
};
/** The same create when Catalog answers it with the Product an earlier job imported. */
const reimportInvocationId = '10000000-0000-4000-8000-0000000000e1';
const duplicateCreate = { effectId, originalStatus: 'accepted_change', owner: 'commerce.catalog', status: 'duplicate' };
const reimportParentState = {
  ...Schema.decodeUnknownSync(SymmyExecutionEffectStateSchema)({
    effect,
    outcome: duplicateCreate,
    ownerInvocationId: reimportInvocationId,
    ownerReceipt: {
      _tag: 'ProductCreated',
      actionInvocationId: invocationId,
      initialVariantRef: variantRef,
      productRef,
    },
    state: 'settled',
    version: 1,
  }),
  itemKey: 'product-item',
};
const priceGroupA = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '10000000-0000-4000-8000-000000000020',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
};
const priceGroupB = { ...priceGroupA, resourceId: '10000000-0000-4000-8000-000000000021' };
const priceRef = {
  moduleId: 'commerce.pricing',
  resourceId: '10000000-0000-4000-8000-000000000022',
  resourceType: 'commerce.pricing.price',
  tenantId,
};
const legalEntityId = '10000000-0000-4000-8000-000000000023';
const pricingSourceSystem = { ownerModuleId: 'external.internal-fixture', sourceSystemRef: 'governed-price-source' };
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: '10000000-0000-4000-8000-000000000024',
  resourceType: 'commerce.catalog.product-unit',
  tenantId,
};
const priceDefinitionEffect = (group: typeof priceGroupA) =>
  Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'PriceDefine',
      payload: {
        effectiveFrom: '2026-11-07T10:00:00.000Z',
        identityKey: {
          catalogSelection: { productRef, variantRef },
          commercialScope: { channelId: 'B2C', marketId: 'internal-market', sellingLegalEntityId: legalEntityId },
          currencyCode: 'CZK',
          priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: group },
          unitBasis: { quantity: '1', unitRef },
        },
        monetaryAmount: { amount: '25', currencyCode: 'CZK' },
        priceRef,
        reason: 'Internal selected Price Group proof',
        sourceAssertion: {
          lineage: { kind: 'INITIAL' },
          mapping: { mappingContractRef: 'internal-contract', mappingContractVersion: 'internal-1' },
          originalAssertion: {
            monetaryAmount: { amount: '25', currencyCode: 'CZK' },
            monetaryBoundary: 'PRE_TAX',
            unitBasis: { quantity: '1', unitRef },
          },
          sourceAssertionId: '10000000-0000-4000-8000-000000000025',
          sourceAuthority: { sourceAuthorityRef: 'internal-owner-grant', sourceAuthorityVersion: '1' },
          sourceRecord: {
            sourceChangeCorrelation: 'internal-price-1',
            sourceRecordRef: 'price-1',
            sourceRecordVersion: '1',
            sourceSystem: pricingSourceSystem,
          },
          timing: {
            importedAt: '2026-11-07T10:00:00.000Z',
            ownerBusinessEffectiveAt: '2026-11-07T10:00:00.000Z',
            sourceEffectiveAt: '2026-11-07T10:00:00.000Z',
          },
        },
      },
    },
    ref: {
      ...effect.ref,
      occurrence: {
        ...effect.ref.occurrence,
        record: { ...effect.ref.occurrence.record, entityKind: 'PRICE', sourceRecordId: 'price-1' },
      },
      operation: { entrypointKey: 'commerce.pricing.define-price', moduleId: 'commerce.pricing', schemaVersion: '2' },
      originalTarget: priceRef,
    },
  });
const definePriceIntent = Schema.decodeUnknownSync(SymmyCatalogPricingInventoryIntentSchema.members[7])(
  priceDefinitionEffect(priceGroupA).intent,
);
const priceRevision = {
  effectiveFrom: definePriceIntent.payload.effectiveFrom,
  monetaryAmount: definePriceIntent.payload.monetaryAmount,
  monetaryBoundary: 'PRE_TAX',
  revision: 1,
  revisionId: '10000000-0000-4000-8000-000000000060',
};
const canonicalPriceProvenance = {
  canonicalLink: {
    ...priceRevision,
    identityKey: definePriceIntent.payload.identityKey,
    priceRef,
  },
  evidence: {
    lineage: { kind: 'INITIAL' },
    recordedAt: '2026-11-07T10:00:01.000Z',
    sourceAssertion: definePriceIntent.payload.sourceAssertion,
    sourceFactFingerprint: 'a'.repeat(64),
    tenantId,
  },
  provenanceRef: '10000000-0000-4000-8000-000000000061',
};
const canonicalPriceAssessment = Schema.encodeSync(DefinePriceResultSchema)(
  Schema.decodeUnknownSync(DefinePriceResultSchema)({
    outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED',
    provenance: canonicalPriceProvenance,
  }),
);
/** The same answer as Pricing states it since it names what the definition did. */
const definedPriceAssessment = (change: 'CREATED' | 'REUSED' | 'REVISED') => ({ ...canonicalPriceAssessment, change });
/** The revision a new amount adds to a Price that exists under another ref, as Pricing answers its definition. */
const revisedPriceProvenance = {
  ...canonicalPriceProvenance,
  canonicalLink: {
    ...canonicalPriceProvenance.canonicalLink,
    priceRef: { ...priceRef, resourceId: '10000000-0000-4000-8000-000000000027' },
    revision: 2,
  },
};
const savedPriceAssessment = Schema.encodeSync(DefinePriceResultSchema)(
  Schema.decodeUnknownSync(DefinePriceResultSchema)({
    outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED',
    provenance: revisedPriceProvenance,
  }),
);
const originalPriceReceipt = (outcome: 'CREATED' | 'REUSED') =>
  Schema.encodeSync(PriceSourceResultLookupResponseSchema)(
    Schema.decodeUnknownSync(PriceSourceResultLookupResponseSchema)({
      actionInvocationId: invocationId,
      outcome: 'PRICE_ACTION_RESULT_FOUND',
      result: {
        definition: { identityKey: definePriceIntent.payload.identityKey, priceRef, revision: priceRevision },
        outcome,
        provenance: canonicalPriceProvenance,
      },
    }),
  );
const unavailablePriceReceipt = Schema.encodeSync(PriceSourceResultLookupResponseSchema)(
  Schema.decodeUnknownSync(PriceSourceResultLookupResponseSchema)({
    actionInvocationId: invocationId,
    outcome: 'PRICE_ACTION_RESULT_UNAVAILABLE',
    retryable: true,
  }),
);
const negativePriceAssessment = Schema.encodeSync(DefinePriceResultSchema)(
  Schema.decodeUnknownSync(DefinePriceResultSchema)({
    outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID',
    reason: 'CURRENCY_MISMATCH',
    sourceAssertionId: definePriceIntent.payload.sourceAssertion.sourceAssertionId,
  }),
);
const priceReviseEffect = (group?: typeof priceGroupA) => {
  const intent = {
    _tag: 'PriceRevise',
    payload: {
      expectedCurrent: {
        effectivePeriod: { effectiveFrom: definePriceIntent.payload.effectiveFrom, effectiveTo: null },
        priceRef,
        revision: priceRevision.revision,
        revisionId: priceRevision.revisionId,
        scheduleRevision: 1,
      },
      intent: 'VALUE_ONLY_CURRENT',
      monetaryAmount: { amount: '30', currencyCode: 'CZK' },
      priceRef,
      reason: 'Internal revise proof',
      sourceAssertion: {
        ...definePriceIntent.payload.sourceAssertion,
        lineage: {
          kind: 'SUPERSESSION',
          reason: 'Internal revise proof',
          supersededSourceAssertionId: definePriceIntent.payload.sourceAssertion.sourceAssertionId,
        },
        originalAssertion: {
          ...definePriceIntent.payload.sourceAssertion.originalAssertion,
          monetaryAmount: { amount: '30', currencyCode: 'CZK' },
        },
        sourceAssertionId: '10000000-0000-4000-8000-000000000026',
      },
    },
  };
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...priceDefinitionEffect(priceGroupA),
    intent: group === undefined ? intent : { ...intent, priceGroupRef: group },
    ref: {
      ...priceDefinitionEffect(priceGroupA).ref,
      operation: { entrypointKey: 'commerce.pricing.revise-price', moduleId: 'commerce.pricing', schemaVersion: '2' },
    },
  });
};
const priceGroupCreateIntent = Schema.decodeUnknownSync(SymmyCatalogPricingInventoryIntentSchema)({
  _tag: 'PriceGroupCreate',
  payload: {
    businessCode: 'INTERNAL_GROUP',
    classificationPurpose: 'Internal price classification',
    compatibilityContracts: [{ contractId: 'internal-contract', version: 1 }],
    description: 'Internal fixture definition',
    displayName: 'Internal Group',
    effectiveFrom: '2026-11-07T10:00:00.000Z',
    effectiveTo: null,
    expectedCatalogRevision: 0,
    reason: 'Explicit internal source definition',
    sourceCorrelation: {
      issuer: 'internal-ebs',
      mappingVersion: 'internal-1',
      namespace: 'price-lists',
      recordKey: 'list-A',
      routeId: 'route-1',
    },
  },
});
const priceGroupAtHeadEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...effect,
  effectKey: 'group-create',
  intent: {
    _tag: 'PriceGroupCreateAtCatalogHead',
    payload: {
      businessCode: 'INTERNAL_GROUP',
      classificationPurpose: 'Internal price classification',
      compatibilityContracts: [{ contractId: 'internal-contract', version: 1 }],
      description: 'Internal fixture definition',
      displayName: 'Internal Group',
      effectiveFrom: '2026-11-07T10:00:00.000Z',
      effectiveTo: null,
      reason: 'Explicit internal source definition',
      sourceCorrelation: {
        issuer: 'internal-ebs',
        mappingVersion: 'internal-1',
        namespace: 'price-lists',
        recordKey: 'list-A',
        routeId: 'route-1',
        sourceOccurrenceId: 'occurrence-1',
      },
    },
  },
  ref: {
    ...effect.ref,
    occurrence: {
      occurrenceId: 'occurrence-1',
      record: {
        ...effect.ref.occurrence.record,
        entityKind: 'PRICE_GROUP',
        sourceNamespace: 'price-lists',
        sourceRecordId: 'list-A',
      },
    },
    operation: {
      entrypointKey: 'pricing.price-group-catalog.create-price-group',
      moduleId: 'pricing.price-group-catalog',
      schemaVersion: '1',
    },
  },
});
const groupParentInvocationId = '10000000-0000-4000-8000-000000000070';
const groupBusinessOriginalId = '10000000-0000-4000-8000-000000000071';
const groupParentEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...effect,
  effectKey: 'group-create',
  intent: materializeSymmyCatalogPricingInventorySourceOccurrence(priceGroupCreateIntent, 'occurrence-1'),
  itemId: '10000000-0000-4000-8000-000000000072',
  ref: {
    ...effect.ref,
    effectId: '10000000-0000-4000-8000-000000000073',
    occurrence: {
      occurrenceId: 'occurrence-1',
      record: {
        ...effect.ref.occurrence.record,
        entityKind: 'PRICE_GROUP',
        sourceNamespace: 'price-lists',
        sourceRecordId: 'list-A',
      },
    },
    operation: {
      entrypointKey: 'pricing.price-group-catalog.create-price-group',
      moduleId: 'pricing.price-group-catalog',
      schemaVersion: '1',
    },
  },
});
const groupParentState = {
  ...Schema.decodeUnknownSync(SymmyExecutionEffectStateSchema)({
    effect: groupParentEffect,
    outcome: {
      effectId: groupParentEffect.ref.effectId,
      originalStatus: 'accepted_change',
      owner: 'pricing.price-group-catalog',
      status: 'duplicate',
    },
    ownerInvocationId: groupParentInvocationId,
    ownerReceipt: {
      _tag: 'PriceGroupCreated',
      actionInvocationId: groupParentInvocationId,
      businessOriginalInvocationId: groupBusinessOriginalId,
      priceGroupRef: priceGroupA,
    },
    state: 'settled',
    version: 1,
  }),
  itemKey: 'group-item',
};
const dependentPriceEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...priceDefinitionEffect(priceGroupA),
  dependsOn: [{ effectKey: 'group-create', itemKey: 'group-item' }],
  intent: {
    _tag: 'PriceDefineFromGroupEffect',
    fromPriceGroupEffect: { effectKey: 'group-create', itemKey: 'group-item' },
    payload: {
      ...definePriceIntent.payload,
      identityKey: { ...definePriceIntent.payload.identityKey, priceGroupSelector: { kind: 'PRICE_GROUP' } },
    },
  },
  itemId: '10000000-0000-4000-8000-000000000074',
});
const groupOriginalReceipt = Schema.encodeSync(PriceGroupResultLookupResponseSchema)(
  Schema.decodeUnknownSync(PriceGroupResultLookupResponseSchema)({
    outcome: 'PRICE_GROUP_OPERATION_FOUND',
    receipt: {
      actionInvocationId: groupParentInvocationId,
      businessOriginalInvocationId: groupBusinessOriginalId,
      catalogRevision: 1,
      definitionRevisionId: '10000000-0000-4000-8000-000000000075',
      operationKind: 'CREATE_PRICE_GROUP',
      priceGroupRef: priceGroupA,
    },
  }),
);
const stockPositionRef = {
  moduleId: 'commerce.inventory',
  resourceId: '10000000-0000-4000-8000-000000000050',
  resourceType: 'commerce.inventory.stock-position',
  tenantId,
};
const stockEffectForBackend = (backendId: string) => {
  const issuer = { backendId, backendKind: 'external_business_system' };
  const commonKey = {
    customerConfigurationId: 'internal-customer-configuration',
    externalScope: 'internal-warehouse',
    issuer,
    namespace: 'internal-stock',
    tenantId,
  };
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'InventoryImport',
      payload: {
        authorizationTargetRef: stockPositionRef,
        items: [
          {
            assertionId: '10000000-0000-4000-8000-000000000051',
            businessObservedAt: '2026-11-07T10:00:00.000Z',
            coverage: [],
            customerConfigurationId: 'internal-customer-configuration',
            factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
            issuer,
            itemExternalKey: { ...commonKey, externalValue: 'stock-item-1', identifierKind: 'ITEM' },
            locationExternalKey: { ...commonKey, externalValue: 'stock-location-1', identifierKind: 'LOCATION' },
            orderingEvidence: { _tag: 'SOURCE_REVISION', revision: '1' },
            ownerEvidenceRef: 'internal-explicit-observation',
            positionRef: stockPositionRef,
            quantity: { amount: '5', unitRef },
            receivedAt: '2026-11-07T10:00:00.000Z',
            sourceReference: 'internal-stock-observation-1',
          },
        ],
      },
    },
    ref: {
      ...effect.ref,
      occurrence: {
        ...effect.ref.occurrence,
        record: { ...effect.ref.occurrence.record, entityKind: 'STOCK', sourceRecordId: 'stock-observation-1' },
      },
      operation: {
        entrypointKey: 'commerce.inventory.import-source-assertion',
        moduleId: 'commerce.inventory',
        schemaVersion: '1',
      },
      originalTarget: stockPositionRef,
    },
  });
};
const authContextRef = `job:integration.symmy.execute-symmy-job:run:${invocationId}`;
const originalProof = Effect.fn('CpiAdapterFixture.originalProof')(function* proof(input: SymmyEffectAdapterInput) {
  const intent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema)(input.effect.intent);
  const requestHash = yield* prepareSymmyCatalogPricingInventoryRequestHash(
    intent,
    { principalId: executorId, tenantId },
    input.legalEntityId,
  );
  return {
    ...input,
    originalAuthContextRef: authContextRef,
    originalExecutorPrincipalId: executorId,
    originalRequestHash: requestHash,
  };
});

const configuration = ConfigProvider.fromEnvRecord({
  ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
});

interface ReviseProblem {
  readonly _tag: string;
  readonly code: string;
  /** The owner Action that refuses; a REVISE by default. */
  readonly path?: string;
  readonly status: number;
}
/** The current localized text Catalog holds for every source record the lookup names in a locale. */
const currentSourceText = { name: 'Kladivo', revision: 3 };
/** The further Variant source record Catalog binds to its own Variant; every other one is the initial Variant. */
const furtherVariantRecordId = 'further-variant-1';
/** The Pricing owner reads and refusals the batch route adds: the current definition of a price and a REVISE refusal. */
const pricingOwnerMock = (
  request: Request,
  options: { readonly definitionGroup: typeof priceGroupA; readonly reviseProblem: ReviseProblem | undefined },
): { readonly event: string; readonly response: Response } | undefined => {
  const { definitionGroup, reviseProblem } = options;
  if (request.url.includes('/reads/price-group-catalog-head')) {
    return { event: 'owner-catalog-head-read', response: Response.json({ catalogRevision: 6 }) };
  }
  if (reviseProblem !== undefined && request.url.includes(reviseProblem.path ?? '/actions/revise-price')) {
    const { path: _path, ...problem } = reviseProblem;
    return {
      event: 'owner-write',
      response: Response.json(
        { ...problem, detail: 'Internal owner refusal', title: 'Refused', type: 'https://ontos.dev/problems/x' },
        { headers: { 'content-type': 'application/problem+json' }, status: reviseProblem.status },
      ),
    };
  }
  return request.url.includes('/reads/price-definition')
    ? {
        event: 'owner-price-definition-read',
        response: Response.json({
          currentEvidence: {
            observedAt: '2026-11-07T10:00:02.000Z',
            priceRef,
            revision: priceRevision.revision,
            revisionId: priceRevision.revisionId,
          },
          definition: {
            identityKey: {
              ...definePriceIntent.payload.identityKey,
              priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef: definitionGroup },
            },
            priceRef,
            revision: priceRevision,
          },
          outcome: 'PRICE_DEFINITION_CURRENT',
        }),
      }
    : undefined;
};

interface LocaleProjection {
  readonly description?: string;
  readonly name?: string;
  readonly revision: number;
}
// Stored fixture truth is independent of the lookup request. Product and Variant keys are not aliases.
const furtherSourceVariants = [
  ...result.product.variants,
  {
    lifecycle: 'WORK_IN_PROGRESS',
    productRef,
    variantId: furtherVariantRef.resourceId,
    variantRef: furtherVariantRef,
  },
];
const catalogBindings = [
  { entityKind: 'PRODUCT', source: sourceCorrelation, variantRef, variants: result.product.variants },
  { entityKind: 'VARIANT', source: initialVariantSource, variantRef, variants: result.product.variants },
  {
    entityKind: 'VARIANT',
    source: { ...sourceCorrelation, recordId: 'initial-variant-1' },
    variantRef,
    variants: result.product.variants,
  },
  {
    entityKind: 'VARIANT',
    source: { ...sourceCorrelation, recordId: furtherVariantRecordId },
    variantRef: furtherVariantRef,
    variants: furtherSourceVariants,
  },
  {
    entityKind: 'VARIANT',
    source: additionalVariantSource,
    variantRef: furtherVariantRef,
    variants: furtherSourceVariants,
  },
];
const sourceLookupResponse = (request: Request, lookupProductId: string, localized: () => LocaleProjection) =>
  request
    .clone()
    .json()
    .then(Schema.decodeUnknownSync(CatalogSourceProductsRequestSchema))
    .then((query) => {
      if (query.operation !== 'LOOKUP') {
        assert.fail('The owner adapter fixture expects an exact source lookup');
      }
      const binding = catalogBindings.find(
        (candidate) =>
          candidate.entityKind === query.entityKind &&
          candidate.source.issuerId === query.issuerId &&
          candidate.source.routeScope === query.routeScope &&
          candidate.source.recordNamespace === query.recordNamespace &&
          candidate.source.recordId === query.recordId,
      );
      if (binding === undefined) {
        return Response.json({ items: [], outcome: 'NOT_FOUND' });
      }
      const owned = { ...productRef, resourceId: lookupProductId };
      const item = {
        entityKind: binding.entityKind,
        originalActionInvocationId: invocationId,
        product: {
          ...result.product,
          productRef: owned,
          variants: binding.variants.map((variant) => ({ ...variant, productRef: owned })),
        },
        source: Struct.omit(binding.source, ['sourceOccurrenceId']),
        variantId: binding.variantRef.resourceId,
        variantSources: [],
      };
      if (query.locale !== undefined) {
        Object.assign(item, { localized: localized() });
      }
      return Response.json({ items: [item], outcome: 'FOUND' });
    });
/** The SKU the Variant already holds, and the code another Variant of the Tenant holds. */
const heldSku = 'DIN933-M8x40-ZN';
const takenSku = 'TAKEN-1';
/** Catalog's SKU assignment: a code the Variant holds is no change, a code another Variant holds is a conflict. */
const skuAssignmentResponse = (request: Request) =>
  request
    .clone()
    .json()
    .then((body: { readonly code: string }) =>
      body.code === takenSku
        ? Response.json(
            {
              _tag: 'AssignSkuActionConflictProblem',
              code: 'sku_action_conflict',
              detail: 'The Action conflicts with current state.',
              status: 409,
              title: 'Action conflict',
              type: 'https://ontos.dev/problems/action-conflict',
            },
            { headers: { 'content-type': 'application/problem+json' }, status: 409 },
          )
        : Response.json({ changed: body.code !== heldSku, revision: 1 }),
    );
/**
 * The Catalog source lookup (with the record's current text when it names a locale), the localized facts writes and
 * recoveries, which answer one new revision of the text, and the SKU assignment.
 */
const catalogOwnerMock = (request: Request, lookupProductId: string, localized: () => LocaleProjection) => {
  if (request.url.includes('/actions/assign-sku')) {
    return { event: 'owner-write', response: skuAssignmentResponse(request) };
  }
  if (request.url.includes('/reads/assign-sku-recovery')) {
    return { event: 'owner-recovery', response: Promise.resolve(Response.json({ changed: true, revision: 1 })) };
  }
  if (request.url.includes('localized-facts')) {
    return {
      event: request.url.includes('/reads/') ? 'owner-recovery' : 'owner-write',
      response: Promise.resolve(Response.json({ changed: true, revision: currentSourceText.revision + 1 })),
    };
  }
  return request.url.includes('/reads/catalog-source-products')
    ? { event: 'owner-source-read', response: sourceLookupResponse(request, lookupProductId, localized) }
    : undefined;
};

const provisionRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.inventory',
  resourceId,
  resourceType: `commerce.inventory.${resourceType}`,
  tenantId,
});
const provisioningSource = {
  customerConfigurationId: 'source-configuration',
  externalScope: 'source-scope',
  issuer: { backendId: 'native-backend-A', backendKind: 'external_business_system' },
  locations: [
    {
      locationKey: 'warehouse-1',
      stockLocationRef: provisionRef('stock-location', '10000000-0000-4000-8000-000000000061'),
    },
  ],
  namespace: 'source-inventory',
  policyRef: provisionRef('source-provisioning-policy', '10000000-0000-4000-8000-000000000062'),
  unitRef,
};
const provisioningResult = Schema.decodeUnknownSync(SourceStockItemProvisioningSchema)({
  binding: {
    disposition: 'ESTABLISHED',
    ref: provisionRef('catalog-to-stock-binding', '10000000-0000-4000-8000-000000000063'),
  },
  itemCorrelation: {
    disposition: 'ESTABLISHED',
    ref: provisionRef('external-stock-correlation', '10000000-0000-4000-8000-000000000064'),
  },
  itemKey: 'unseen-SKU',
  policyRef: provisioningSource.policyRef,
  positions: [
    {
      disposition: 'ESTABLISHED',
      locationKey: 'warehouse-1',
      positionRef: provisionRef('stock-position', '10000000-0000-4000-8000-000000000065'),
      stockLocationRef: provisioningSource.locations[0]?.stockLocationRef,
    },
  ],
  stockItem: { disposition: 'ESTABLISHED', ref: provisionRef('stock-item', '10000000-0000-4000-8000-000000000066') },
});
const inventoryProvisioningMock = (request: Request) => {
  if (request.url.includes('/actions/provision-source-stock-item')) {
    return Option.some({
      event: 'owner-write',
      response: Promise.resolve(
        Response.json(Schema.encodeSync(SourceStockItemProvisioningSchema)(provisioningResult)),
      ),
    });
  }
  if (request.url.includes('/reads/source-stock-item-provisioning-receipt')) {
    return Option.some({
      event: 'owner-recovery',
      response: request
        .clone()
        .json()
        .then(Schema.decodeUnknownSync(SourceStockItemProvisioningReceiptRequestSchema))
        .then((query) =>
          Response.json({
            _tag: 'RECORDED',
            receipt: {
              actionInvocationId: invocationId,
              input: Schema.encodeSync(SourceStockItemProvisioningReceiptRequestSchema)(query).input,
              provisioning: Schema.encodeSync(SourceStockItemProvisioningSchema)(provisioningResult),
              recordedAt: '2026-11-07T10:00:02.000Z',
            },
          }),
        ),
    });
  }
  return Option.none();
};

interface ReadinessWire {
  readonly action: string;
  readonly recoveryResponse?: object;
  readonly response: object;
}

const readinessMock = (request: Request, selected?: ReadinessWire) => {
  if (selected !== undefined && request.url.includes(selected.action)) {
    return Option.some({
      event: 'owner-readiness',
      response: Promise.resolve(
        Response.json(
          request.url.includes('/reads/') ? (selected.recoveryResponse ?? selected.response) : selected.response,
        ),
      ),
    });
  }
  if (request.url.includes('/actions/set-variant-localized-facts')) {
    return Option.some({
      event: 'owner-write',
      response: Promise.resolve(Response.json({ changed: true, revision: 1 })),
    });
  }
  return request.url.includes('/actions/govern-variant-axes') ||
    request.url.includes('/reads/govern-variant-axes-recovery')
    ? Option.some({
        event: 'owner-readiness',
        response: Promise.resolve(Response.json({ axisRevision: 1, changed: true, productRef })),
      })
    : Option.none();
};

const harness = (
  replay: boolean,
  selectedEffect = effect,
  lookupProductId = productId,
  lookupPriceGroup = priceGroupA,
  denyRecovery = false,
  priceWire?: {
    readonly assessment: typeof DefinePriceResultSchema.Encoded;
    readonly receipt: typeof PriceSourceResultLookupResponseSchema.Encoded;
  },
  groupReceipt?: typeof PriceGroupResultLookupResponseSchema.Encoded,
  variantBindingReceipt?: { readonly changed?: boolean },
  definitionGroup = priceGroupA,
  reviseProblem?: ReviseProblem,
  readinessWire?: ReadinessWire,
  localized = (): LocaleProjection => currentSourceText,
) => {
  const requests: Request[] = [];
  const events: string[] = [];
  const receipts: SymmyOwnerReceipt[] = [];
  const resolvedEffects: SymmyPinnedEffect[] = [];
  let gatewayCount = 0;
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.url.includes('/auth/delegated/gateway-context')) {
      gatewayCount += 1;
      return Promise.resolve(
        Response.json({
          apiBaseUrl: '/catalog-api',
          compositionRevision,
          expiresAt: 1_700_000_300,
          machineContext: {
            authContextRef,
            bindingIncarnation: '10000000-0000-4000-8000-000000000008',
            principalId: executorId,
          },
          token: `assertion-${gatewayCount}`,
        }),
      );
    }
    if (request.url.includes('/reads/price-group-source-associations')) {
      events.push('owner-group-source-read');
      return Promise.resolve(
        Response.json({
          associations: [
            {
              priceGroupRef: lookupPriceGroup,
              sourceCorrelation: {
                issuer: 'internal-ebs',
                mappingVersion: 'internal-1',
                namespace: 'price-lists',
                recordKey: 'list-A',
                routeId: 'route-1',
              },
            },
          ],
          count: 1,
          limit: 2,
          offset: 0,
        }),
      );
    }
    const pricingMock = readinessMock(request, readinessWire).pipe(
      Option.orElse(() => inventoryProvisioningMock(request)),
      Option.getOrElse(() => pricingOwnerMock(request, { definitionGroup, reviseProblem })),
    );
    if (pricingMock !== undefined) {
      events.push(pricingMock.event);
      return Promise.resolve(pricingMock.response);
    }
    if (groupReceipt !== undefined && request.url.includes('/reads/price-group-result-lookup')) {
      events.push('owner-group-recovery');
      return Promise.resolve(Response.json(groupReceipt));
    }
    if (priceWire !== undefined && request.url.includes('/actions/define-price')) {
      events.push('owner-price-write');
      return Promise.resolve(Response.json(priceWire.assessment));
    }
    if (priceWire !== undefined && request.url.includes('/reads/price-source-result-lookup')) {
      events.push('owner-price-recovery');
      return Promise.resolve(Response.json(priceWire.receipt));
    }
    const catalogMock = catalogOwnerMock(request, lookupProductId, localized);
    if (catalogMock !== undefined) {
      events.push(catalogMock.event);
      return catalogMock.response;
    }
    events.push(request.url.includes('/reads/') ? 'owner-recovery' : 'owner-write');
    if (request.url.includes('/actions/import-source-assertion')) {
      return Promise.resolve(
        Response.json({
          items: [
            {
              assertionId: '10000000-0000-4000-8000-000000000051',
              postEffectOnHand: { amount: '5', unitRef },
              status: 'ACCEPTED',
            },
          ],
          summary: { accepted: 1, allItemsDeterminate: true, duplicates: 0, indeterminate: 0, rejected: 0, stale: 0 },
        }),
      );
    }

    if (denyRecovery && request.url.includes('/reads/create-product-recovery')) {
      const problem = CreateProductRecoveryForbiddenProblemSchema.make({
        detail: 'Internal current Read permission refusal',
        status: 403,
        title: 'Forbidden',
        type: 'https://ontos.dev/problems/forbidden',
      });
      return Promise.resolve(
        Response.json(Schema.encodeSync(CreateProductRecoveryForbiddenProblemSchema)(problem), {
          headers: { 'content-type': 'application/problem+json' },
          status: 403,
        }),
      );
    }

    // A same-key resend of a committed CreateProduct normally gets Core's saved reply, the same 200 as `replay`
    // false. This 409 is what Core still answers for an invocation committed before it saved replies.
    if (replay && !request.url.includes('/reads/')) {
      const problem = CreateProductActionAlreadyCommittedProblemSchema.make({
        code: 'action_already_committed',
        detail: 'Internal original effect',
        invocationId,
        resolution: 'RECOVER_CREATE_PRODUCT',
        retryCommand: false,
        status: 409,
        title: 'Already committed',
        type: 'https://ontos.dev/problems/committed',
      });
      return Promise.resolve(
        Response.json(Schema.encodeSync(CreateProductActionAlreadyCommittedProblemSchema)(problem), {
          headers: { 'content-type': 'application/problem+json' },
          status: 409,
        }),
      );
    }
    if (request.url.includes('create-variant')) {
      return Promise.resolve(
        Response.json({
          businessOriginalCreateInvocationId: invocationId,
          variant: {
            lifecycle: 'WORK_IN_PROGRESS',
            productRef,
            variantId: newVariantRef.resourceId,
            variantRef: newVariantRef,
          },
        }),
      );
    }
    if (request.url.includes('bind-initial-variant-source')) {
      return Promise.resolve(
        Response.json({ ...variantBindingReceipt, originalCreateInvocationId: invocationId, productId, variantId }),
      );
    }
    return Promise.resolve(
      Response.json(request.url.includes('/actions/update-product') ? { ...result, changed: false } : result),
    );
  };
  const input: SymmyEffectAdapterInput = {
    admission: {
      actionInvocationId: invocationId,
      compositionRevision,
      sourceActionKey: 'integration.symmy.admit-symmy-sync',
      tenantId,
    },
    canExecuteNewEffects: true,
    dependencies: [],
    effect: selectedEffect,
    pricingSourceSystem,
    readOriginalActionInvocation: () =>
      Effect.succeed(Option.some({ actionInvocationId: invocationId, status: 'succeeded' })),
    recordInvocationId: (id) =>
      Effect.sync(() => {
        events.push(`invocation:${id}`);
      }),
    recordOwnerReceipt: (receipt) =>
      Effect.sync(() => {
        receipts.push(receipt);
      }),
    recordOwnerRequest: ({ executorPrincipalId }) =>
      Effect.sync(() => {
        events.push(`executor:${executorPrincipalId}`);
      }),
    recordResolvedEffect: (resolved) =>
      Effect.sync(() => {
        resolvedEffects.push(resolved);
        events.push('resolved-target');
      }),
  };
  const adapter = makeSymmyCatalogPricingInventoryAdapters.pipe(
    Effect.flatMap((adapters) => {
      const matches = adapters.filter(
        ({ operation }) =>
          operation.moduleId === selectedEffect.ref.operation.moduleId &&
          operation.entrypointKey === selectedEffect.ref.operation.entrypointKey &&
          operation.schemaVersion === selectedEffect.ref.operation.schemaVersion,
      );
      const [found] = matches;
      return matches.length === 1 && found !== undefined
        ? Effect.succeed(found)
        : Effect.die('Expected one native owner adapter');
    }),
  );
  const provide = <A, E>(program: Effect.Effect<A, E, SecureRandom.SecureRandom>) =>
    // The Symmy integration holds its own module key, handed over the way the host does.
    holdTestModuleCredentials({ 'symmy-integration': 'internal-module-key' }).pipe(
      Effect.andThen(program),
      Effect.provideService(ConfigProvider.ConfigProvider, configuration),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  return { adapter, events, fetch, input, provide, receipts, requests, resolvedEffects };
};

const preDispatchLogs = (entries: unknown[], minimum: 'Debug' | 'Info' = 'Debug') =>
  Context.make(
    Logger.CurrentLoggers,
    new Set([
      Logger.make(({ message }) => {
        if (Array.isArray(message)) {
          entries.push(...message);
        } else {
          entries.push(message);
        }
      }),
    ]),
  ).pipe(Context.add(References.MinimumLogLevel, minimum));

const gatewayRequestsFor = Effect.fn('CpiAdapterFixture.gatewayRequests')(function* gatewayRequests(
  requests: readonly Request[],
) {
  return yield* Effect.forEach(
    requests.filter((request) => request.url.includes('/auth/delegated/gateway-context')),
    Effect.fn('CpiAdapterFixture.decodeGatewayRequest')(function* decodeRequest(request) {
      const json = yield* Effect.promise(() => request.clone().text());
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayDelegatedContextRequestSchema))(json);
    }),
  );
});

/** The Catalog source lookup answering the Product as Catalog holds it now, past its draft. */
const currentProductWire = (lifecycle: 'ACTIVE' | 'RETIRED', revision: number) => ({
  action: 'catalog-source-products',
  response: {
    items: [
      {
        entityKind: 'PRODUCT',
        originalActionInvocationId: invocationId,
        product: {
          ...result.product,
          catalogReady: lifecycle === 'ACTIVE',
          lifecycle,
          revision,
          variants: result.product.variants.map((variant) => ({ ...variant, lifecycle: 'ACTIVE' })),
        },
        source: Struct.omit(sourceCorrelation, ['sourceOccurrenceId']),
        variantId,
        variantSources: [],
      },
    ],
    outcome: 'FOUND',
  },
});

const replayedCreate = (current?: ReturnType<typeof currentProductWire>) =>
  harness(
    false,
    effect,
    productId,
    priceGroupA,
    false,
    undefined,
    undefined,
    undefined,
    priceGroupA,
    undefined,
    current,
  );

it.layer(NodeCrypto.layer)('Symmy native public owner adapter transport', (suite) => {
  suite.effect('identifies owner request persistence failure without replacing or logging the original cause', () => {
    const h = harness(false);
    const entries: unknown[] = [];
    const original = symmyJobWorkerUnavailable(new Error('private-token-payload-digest'));
    return h.provide(
      Effect.gen(function* persistenceFailure() {
        const adapter = yield* h.adapter;
        const exit = yield* Effect.exit(
          adapter.execute({ ...h.input, recordOwnerRequest: () => Effect.fail(original) }),
        );
        if (Exit.isFailure(exit)) {
          expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBe(original);
        } else {
          assert.fail('The original owner request failure must survive diagnostics');
        }
        expect(entries).toContainEqual({
          effectId,
          operation: 'CatalogCreateProduct',
          stage: 'record-owner-request',
          status: 'failed',
        });
        expect(entries).toContainEqual({
          effectId,
          operation: 'CatalogCreateProduct',
          stage: 'request-hash',
          status: 'succeeded',
        });
        expect(JSON.stringify(entries)).not.toContain('private-token-payload-digest');
        expect(JSON.stringify(entries)).not.toContain('assertion-');
        expect(h.events).not.toContain('owner-write');
      }).pipe(Effect.provideContext(preDispatchLogs(entries))),
    );
  });

  suite.effect('keeps execution and the original failure intact when the diagnostic logger throws', () => {
    const h = harness(false);
    const original = symmyJobWorkerUnavailable(new Error('private-cause'));
    const brokenLogger = new Set([
      Logger.make(() => {
        throw new Error('diagnostic-capture-failed');
      }),
    ]);
    return h.provide(
      Effect.gen(function* diagnosticFailure() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute(h.input);
        expect(outcome.status).toBe('accepted_change');
        const exit = yield* Effect.exit(
          adapter.execute({ ...h.input, recordOwnerRequest: () => Effect.fail(original) }),
        );
        if (Exit.isFailure(exit)) {
          expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBe(original);
        } else {
          assert.fail('The original owner request failure must survive a broken logger');
        }
        expect(h.events.filter((event) => event === 'owner-write')).toHaveLength(1);
      }).pipe(Effect.provideService(Logger.CurrentLoggers, brokenLogger)),
    );
  });

  suite.effect('requires a fresh postcommit native fact for Stock instead of an admission-time absent snapshot', () => {
    const h = harness(false, stockEffectForBackend('native-backend-A'));
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({
          ...h.input,
          inventoryBackendId: 'native-backend-A',
          readOriginalActionInvocation: () =>
            Effect.succeed(
              h.events.includes('owner-write')
                ? Option.some({ actionInvocationId: invocationId, status: 'succeeded' })
                : Option.none(),
            ),
        });
        expect(outcome.status).toBe('accepted_change');
        expect(h.events.indexOf(`invocation:${invocationId}`)).toBeGreaterThan(h.events.indexOf('owner-write'));
        const stale = harness(false, stockEffectForBackend('native-backend-A'));
        const rejected = yield* stale.provide(
          Effect.gen(function* staleFact() {
            const staleAdapter = yield* stale.adapter;
            return yield* Effect.exit(
              staleAdapter.execute({
                ...stale.input,
                inventoryBackendId: 'native-backend-A',
                readOriginalActionInvocation: () => Effect.succeed(Option.none()),
              }),
            );
          }),
        );
        expect(Exit.isFailure(rejected)).toBe(true);
        expect(stale.events.filter((event) => event === 'owner-write')).toHaveLength(1);
        expect(stale.events.some((event) => event.startsWith('invocation:'))).toBe(false);
      }),
    );
  });
  suite.effect(
    'names exact conditional providers independently for the Product command and protected recovery Read',
    () => {
      const h = harness(true);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          yield* adapter.execute(h.input);
          const exchanges = yield* gatewayRequestsFor(h.requests);
          expect(exchanges.map(({ subject }) => subject)).toMatchObject([
            {
              _tag: 'RegisteredAdmission',
              operationRequirementKey: 'integration.symmy.requirement.admission.commerce.catalog.create-product',
            },
            {
              _tag: 'RegisteredRecovery',
              operationRequirementKey:
                'integration.symmy.requirement.admission.commerce.catalog.api.create-product-recovery',
            },
          ]);
        }),
      );
    },
  );
  suite.effect('uses the exact source Read provider rather than guessing a provider from its declaration', () => {
    const h = harness(false, updateEffect);
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        yield* adapter.execute(h.input);
        const exchanges = yield* gatewayRequestsFor(h.requests);
        expect(exchanges.map(({ subject }) => subject)).toMatchObject([
          {
            operationRequirementKey:
              'integration.symmy.requirement.admission.commerce.catalog.api.catalog-source-products',
          },
          { operationRequirementKey: 'integration.symmy.requirement.admission.commerce.catalog.update-product' },
        ]);
      }),
    );
  });
  suite.effect('keeps PG source lookup, Price write and immutable Price receipt conditional providers distinct', () => {
    const h = harness(false, dependentPriceEffect, productId, priceGroupA, false, {
      assessment: savedPriceAssessment,
      receipt: originalPriceReceipt('CREATED'),
    });
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        yield* adapter.execute({ ...h.input, dependencies: [groupParentState], legalEntityId });
        const exchanges = yield* gatewayRequestsFor(h.requests);
        expect(exchanges.map(({ subject }) => subject)).toMatchObject([
          {
            operationRequirementKey:
              'integration.symmy.requirement.admission.pricing.price-group-catalog.api.price-group-source-associations',
          },
          { operationRequirementKey: 'integration.symmy.requirement.admission.commerce.pricing.define-price' },
          {
            operationRequirementKey:
              'integration.symmy.requirement.admission.commerce.pricing.api.price-source-result-lookup',
          },
        ]);
      }),
    );
  });
  suite.effect('captures the exact immutable PG receipt with distinct current and business original IDs', () => {
    const h = harness(false, groupParentEffect, productId, priceGroupA, false, undefined, groupOriginalReceipt);
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const original = yield* originalProof(h.input);
        const recovered = yield* adapter.recover({
          ...original,
          canExecuteNewEffects: false,
          originalInvocationId: groupParentInvocationId,
          readOriginalActionInvocation: () =>
            Effect.succeed(Option.some({ actionInvocationId: groupParentInvocationId, status: 'succeeded' })),
        });
        expect(recovered).toMatchObject({ outcome: { status: 'duplicate' }, status: 'settled' });
        expect(h.receipts).toEqual([
          {
            _tag: 'PriceGroupCreated',
            actionInvocationId: groupParentInvocationId,
            businessOriginalInvocationId: groupBusinessOriginalId,
            priceGroupRef: priceGroupA,
          },
        ]);
        expect(h.events).toEqual(['owner-group-recovery']);
      }),
    );
  });
  suite.effect('pins only the named parent native PG reference before hashing or dispatching a dependent Price', () => {
    const h = harness(false, dependentPriceEffect, productId, priceGroupA, false, {
      assessment: canonicalPriceAssessment,
      receipt: originalPriceReceipt('CREATED'),
    });
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({
          ...h.input,
          dependencies: [{ ...groupParentState, itemKey: 'decoy-group-item' }, groupParentState],
          legalEntityId,
          routeKey: 'priceListsBatchUpsert',
        });
        expect(outcome.status).toBe('accepted_change');
        const pinned = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)(h.resolvedEffects[0]);
        const intent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[7])(
          pinned.intent,
        );
        expect(intent.payload.identityKey.priceGroupSelector).toEqual({
          kind: 'PRICE_GROUP',
          priceGroupRef: priceGroupA,
        });
        expect(pinned.ref.originalTarget).toEqual(priceRef);
        expect(h.events.indexOf('resolved-target')).toBeLessThan(h.events.indexOf(`executor:${executorId}`));
        expect(h.events.indexOf('resolved-target')).toBeLessThan(h.events.indexOf('owner-price-write'));
        const original = yield* originalProof({ ...h.input, effect: pinned, legalEntityId });
        const recovered = yield* adapter.recover({
          ...original,
          canExecuteNewEffects: false,
          dependencies: [],
          originalInvocationId: invocationId,
        });
        expect(recovered).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
        expect(h.events.filter((event) => event === 'owner-group-source-read')).toHaveLength(1);
        expect(h.events.filter((event) => event === 'owner-price-write')).toHaveLength(1);
      }),
    );
  });
  suite.effect('makes no owner call when a deferred Price has no exact named committed PG receipt', () => {
    const h = harness(false, dependentPriceEffect);
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* Effect.exit(
          adapter.execute({
            ...h.input,
            dependencies: [{ ...groupParentState, itemKey: 'another-group' }],
            legalEntityId,
          }),
        );
        expect(Exit.isFailure(outcome)).toBe(true);
        expect(h.requests).toHaveLength(0);
      }),
    );
  });
  suite.effect(
    'rejects a deferred Price when the live qualified PG source binding differs from its parent receipt',
    () => {
      const h = harness(false, dependentPriceEffect, productId, priceGroupB);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* Effect.exit(
            adapter.execute({ ...h.input, dependencies: [groupParentState], legalEntityId }),
          );
          expect(Exit.isFailure(outcome)).toBe(true);
          expect(h.events).toEqual(['owner-group-source-read']);
          expect(h.resolvedEffects).toHaveLength(0);
        }),
      );
    },
  );
  suite.effect('does not dispatch dependent Price when immutable resolved-plan persistence fails', () => {
    const h = harness(false, dependentPriceEffect);
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* Effect.exit(
          adapter.execute({
            ...h.input,
            dependencies: [groupParentState],
            legalEntityId,
            recordResolvedEffect: () => Effect.fail(symmyJobWorkerUnavailable()),
          }),
        );
        expect(Exit.isFailure(outcome)).toBe(true);
        expect(h.events).toEqual(['owner-group-source-read']);
        expect(h.requests.some((request) => request.url.includes('/actions/'))).toBe(false);
      }),
    );
  });
  suite.effect('settles the actual native known-invalid currency assessment as invalid', () => {
    const h = harness(false, priceDefinitionEffect(priceGroupA), productId, priceGroupA, false, {
      assessment: negativePriceAssessment,
      receipt: unavailablePriceReceipt,
    });
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({ ...h.input, legalEntityId });
        expect(outcome.status).toBe('invalid');
        expect(h.events).toContain('owner-price-write');
        expect(h.events).not.toContain('owner-price-recovery');
      }),
    );
  });
  suite.effect.each([
    { assessment: definedPriceAssessment('CREATED'), lookups: 0, name: 'CREATED', status: 'accepted_change' },
    { assessment: definedPriceAssessment('REVISED'), lookups: 0, name: 'REVISED', status: 'accepted_change' },
    { assessment: definedPriceAssessment('REUSED'), lookups: 0, name: 'REUSED', status: 'accepted_no_change' },
    // A reply Pricing saved before it stated the change: only its receipt tells a new value from a repeated one.
    { assessment: savedPriceAssessment, lookups: 1, name: 'a saved reply', status: 'accepted_no_change' },
  ] as const)('settles an accepted Price by the change its answer states: $name', ({ assessment, lookups, status }) => {
    const h = harness(false, priceDefinitionEffect(priceGroupA), productId, priceGroupA, false, {
      assessment,
      receipt: originalPriceReceipt('REUSED'),
    });
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({ ...h.input, legalEntityId });
        expect(outcome.status).toBe(status);
        expect(h.events.filter((event) => event === 'owner-price-write')).toHaveLength(1);
        expect(h.events.filter((event) => event === 'owner-price-recovery')).toHaveLength(lookups);
        expect(h.events).toContain(`invocation:${invocationId}`);
        // The receipt lookup every accepted Price made before doubled its two requests.
        expect(h.requests).toHaveLength(2 + 2 * lookups);
      }),
    );
  });
  suite.effect('recovers the original reused Price receipt after write revocation without issuing any command', () => {
    const h = harness(false, priceDefinitionEffect(priceGroupA), productId, priceGroupA, false, {
      assessment: canonicalPriceAssessment,
      receipt: originalPriceReceipt('REUSED'),
    });
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const original = yield* originalProof({ ...h.input, legalEntityId });
        const assessmentResult = yield* adapter.recover({
          ...original,
          canExecuteNewEffects: false,
          originalInvocationId: invocationId,
        });
        expect(assessmentResult).toMatchObject({ outcome: { status: 'accepted_no_change' }, status: 'settled' });
        expect(h.events).toEqual(['owner-price-recovery']);
        expect(h.requests.some((request) => request.url.includes('/actions/'))).toBe(false);
      }),
    );
  });
  suite.effect(
    'keeps a lost negative ACK indeterminate when Core succeeded but no immutable owner receipt exists',
    () => {
      const h = harness(false, priceDefinitionEffect(priceGroupA), productId, priceGroupA, false, {
        assessment: negativePriceAssessment,
        receipt: unavailablePriceReceipt,
      });
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const original = yield* originalProof({ ...h.input, legalEntityId });
          const assessmentResult = yield* Effect.exit(
            adapter.recover({ ...original, canExecuteNewEffects: false, originalInvocationId: invocationId }),
          );
          expect(Exit.isFailure(assessmentResult)).toBe(true);
          expect(h.events).toEqual(['owner-price-recovery']);
          expect(h.requests.some((request) => request.url.includes('/actions/'))).toBe(false);
        }),
      );
    },
  );
  suite.effect('reports payload-free native Price assessment codes without changing settlement or retrying', () =>
    Effect.gen(function* test() {
      const inputs = [
        {
          expected: 'unresolved',
          wire: {
            outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
            reason: 'MAPPING_UNRESOLVED',
            sourceAssertionId: definePriceIntent.payload.sourceAssertion.sourceAssertionId,
          },
        },
        ...['CANONICAL_CONFLICT_HELD', 'DUPLICATE_CORRELATION_HELD'].map((reason) => ({
          expected: 'unresolved',
          wire: {
            outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
            reason,
            sourceAssertionId: definePriceIntent.payload.sourceAssertion.sourceAssertionId,
          },
        })),
        {
          expected: 'unavailable',
          wire: {
            dependency: 'MAPPING_REGISTRY',
            outcome: 'PRICE_SOURCE_ASSERTION_DEPENDENCY_UNAVAILABLE',
            retryable: true,
            sourceAssertionId: definePriceIntent.payload.sourceAssertion.sourceAssertionId,
          },
        },
        {
          expected: 'invalid',
          wire: negativePriceAssessment,
        },
      ];
      for (const input of inputs) {
        const assessment = yield* Schema.decodeUnknownEffect(DefinePriceResultSchema)(input.wire);
        if (assessment.outcome === 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED') {
          assert.fail('Expected a nonaccepted native Price assessment');
        }
        const encoded = yield* Schema.encodeEffect(DefinePriceResultSchema)(assessment);
        const h = harness(false, priceDefinitionEffect(priceGroupA), productId, priceGroupA, false, {
          assessment: encoded,
          receipt: unavailablePriceReceipt,
        });
        const entries: unknown[] = [];
        const outcome = yield* h.provide(
          Effect.gen(function* attempt() {
            const adapter = yield* h.adapter;
            return yield* adapter.execute({ ...h.input, legalEntityId });
          }).pipe(Effect.provideContext(preDispatchLogs(entries))),
        );
        expect(outcome.status).toBe(input.expected);
        const detail = 'reason' in assessment ? { reason: assessment.reason } : { dependency: assessment.dependency };
        expect(entries).toContainEqual({
          ...detail,
          effectId,
          invocationId,
          operation: 'PriceDefine',
          outcome: assessment.outcome,
        });
        expect(JSON.stringify(entries)).not.toContain('monetaryAmount');
        expect(JSON.stringify(entries)).not.toContain('sourceAssertion');
        expect(JSON.stringify(entries)).not.toContain('assertion-');
        expect(h.requests.filter((request) => request.url.includes('/actions/define-price'))).toHaveLength(1);
        expect(h.events).not.toContain('owner-price-recovery');
      }
    }),
  );
  suite.effect('keeps a native held Price unresolved without retrying when its diagnostic logger throws', () => {
    const h = harness(false, priceDefinitionEffect(priceGroupA), productId, priceGroupA, false, {
      assessment: Schema.encodeSync(DefinePriceResultSchema)(
        Schema.decodeUnknownSync(DefinePriceResultSchema)({
          outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
          reason: 'DUPLICATE_CORRELATION_HELD',
          sourceAssertionId: definePriceIntent.payload.sourceAssertion.sourceAssertionId,
        }),
      ),
      receipt: unavailablePriceReceipt,
    });
    return h.provide(
      Effect.gen(function* brokenPriceDiagnostic() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({ ...h.input, legalEntityId });
        expect(outcome.status).toBe('unresolved');
        expect(h.requests.filter((request) => request.url.includes('/actions/define-price'))).toHaveLength(1);
        expect(h.events).not.toContain('owner-price-recovery');
      }).pipe(
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([
            Logger.make(() => {
              throw new Error('diagnostic-capture-failed');
            }),
          ]),
        ),
      ),
    );
  });
  suite.effect('rejects an unconfigured native Price source-system pair before any owner request', () => {
    const h = harness(false, priceDefinitionEffect(priceGroupA), productId, priceGroupA, false, {
      assessment: canonicalPriceAssessment,
      receipt: originalPriceReceipt('CREATED'),
    });
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const assessmentResult = yield* Effect.exit(
          adapter.execute({
            ...h.input,
            legalEntityId,
            pricingSourceSystem: { ...pricingSourceSystem, sourceSystemRef: 'another-semantic-source' },
          }),
        );
        expect(Exit.isFailure(assessmentResult)).toBe(true);
        const { pricingSourceSystem: configuredSource, ...withoutSource } = h.input;
        expect(configuredSource).toEqual(pricingSourceSystem);
        const absentSource = yield* Effect.exit(adapter.execute({ ...withoutSource, legalEntityId }));
        expect(Exit.isFailure(absentSource)).toBe(true);
        expect(h.requests).toHaveLength(0);
      }),
    );
  });
  suite.effect(
    'pins the actual fresh machine executor before the native write and preserves the effect idempotency key',
    () => {
      const h = harness(false);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute(h.input);
          expect(outcome.status).toBe('accepted_change');
          expect(h.events).toEqual([`executor:${executorId}`, 'owner-write', `invocation:${invocationId}`]);
          expect(h.receipts).toHaveLength(1);
          expect(h.requests[1]?.headers.get('idempotency-key')).toBe(effectId);
          expect(h.requests[1]?.headers.get('authorization')).toBe('Bearer assertion-1');
        }),
      );
    },
  );

  suite.effect(
    'persists an original committed invocation and acquires a second assertion for its protected recovery read',
    () => {
      const h = harness(true);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute(h.input);
          expect(outcome.status).toBe('accepted_change');
          expect(h.events).toEqual([
            `executor:${executorId}`,
            'owner-write',
            `invocation:${invocationId}`,
            'owner-recovery',
          ]);
          expect(h.requests[3]?.headers.get('authorization')).toBe('Bearer assertion-2');
        }),
      );
    },
  );

  suite.effect(
    'does not replay an uncertain command when the original executor or current source authority is missing',
    () => {
      const h = harness(false);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const recovery = yield* adapter.recover({
            ...h.input,
            canExecuteNewEffects: false,
            originalExecutorPrincipalId: executorId,
          });
          expect(recovery.status).toBe('unavailable');
          expect(h.requests).toHaveLength(0);
          const rejected = yield* Effect.exit(adapter.execute({ ...h.input, canExecuteNewEffects: false }));
          expect(Exit.isFailure(rejected)).toBe(true);
          expect(h.requests).toHaveLength(0);
        }),
      );
    },
  );
  suite.effect(
    'looks up the original invocation and recovers it without reissuing a command after source writes are revoked',
    () => {
      const h = harness(true);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const original = yield* originalProof(h.input);
          const recovery = yield* adapter.recover({ ...original, canExecuteNewEffects: false });
          expect(recovery.status).toBe('settled');
          expect(h.requests[1]?.url).toContain('/reads/create-product-recovery');
          expect(h.events).toEqual([`invocation:${invocationId}`, 'owner-recovery']);
        }),
      );
    },
  );
  suite.effect(
    'verifies the exact qualified source binding before an existing Product write with separate fresh assertions',
    () => {
      const h = harness(false, updateEffect);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute(h.input);
          expect(outcome.status).toBe('accepted_no_change');
          expect(h.events).toEqual([
            'owner-source-read',
            `executor:${executorId}`,
            'owner-write',
            `invocation:${invocationId}`,
          ]);
          expect(h.requests[1]?.headers.get('authorization')).toBe('Bearer assertion-1');
          expect(h.requests[3]?.headers.get('authorization')).toBe('Bearer assertion-2');
        }),
      );
    },
  );
  suite.effect(
    'does not write to an existing native target when the owner source binding resolves to another Product',
    () => {
      const h = harness(false, updateEffect, '10000000-0000-4000-8000-000000000099');
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute(h.input);
          expect(outcome.status).toBe('unresolved');
          expect(h.events).toEqual(['owner-source-read']);
          expect(h.requests).toHaveLength(2);
        }),
      );
    },
  );
  suite.effect('pins a dependent Variant to the exact named parent receipt before its first native command', () => {
    const h = harness(false, dependentVariantEffect);
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({
          ...h.input,
          dependencies: [{ ...parentState, itemKey: 'decoy-item' }, parentState],
        });
        expect(outcome.status).toBe('accepted_change');
        expect(h.resolvedEffects).toHaveLength(1);
        const [resolved] = h.resolvedEffects;
        expect(resolved?.ref.originalTarget).toEqual(productRef);
        // The parent receipt proves the source binding its create wrote, so nothing is read before the write.
        expect(h.events).toEqual([
          'resolved-target',
          `executor:${executorId}`,
          'owner-write',
          `invocation:${invocationId}`,
        ]);
        expect(h.receipts).toHaveLength(1);
      }),
    );
  });
  suite.effect('does not invent a parent Product reference when the canonical parent receipt is absent', () => {
    const h = harness(false, dependentVariantEffect);
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* Effect.exit(adapter.execute({ ...h.input, dependencies: [] }));
        expect(Exit.isFailure(outcome)).toBe(true);
        expect(h.resolvedEffects).toHaveLength(0);
        expect(h.requests).toHaveLength(0);
      }),
    );
  });
  suite.effect(
    'rejects a parent receipt whose original Create invocation does not match the immutable source binding',
    () => {
      const h = harness(false, dependentVariantEffect);
      const wrongParent = {
        ...parentState,
        ownerReceipt: Option.some(
          Schema.decodeUnknownSync(SymmyCatalogPricingInventoryReceiptSchema.members[0])({
            _tag: 'ProductCreated',
            actionInvocationId: '10000000-0000-4000-8000-000000000099',
            initialVariantRef: variantRef,
            productRef,
          }),
        ),
      };
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* Effect.exit(adapter.execute({ ...h.input, dependencies: [wrongParent] }));
          expect(Exit.isFailure(outcome)).toBe(true);
          expect(h.resolvedEffects).toHaveLength(0);
          expect(h.requests).toHaveLength(0);
        }),
      );
    },
  );
  suite.effect('does not call a native command when durable resolved-target persistence fails', () => {
    const h = harness(false, dependentVariantEffect);
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* Effect.exit(
          adapter.execute({
            ...h.input,
            dependencies: [parentState],
            recordResolvedEffect: () => Effect.fail(symmyJobWorkerUnavailable()),
          }),
        );
        expect(Exit.isFailure(outcome)).toBe(true);
        expect(h.requests).toHaveLength(0);
      }),
    );
  });
  suite.effect.each([effect, updateEffect])(
    'rejects a Price source occurrence for a Catalog Product write even when the qualified correlation matches',
    (productEffect) => {
      const priceSource = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
        ...productEffect,
        ref: {
          ...productEffect.ref,
          occurrence: {
            ...productEffect.ref.occurrence,
            record: { ...productEffect.ref.occurrence.record, entityKind: 'PRICE' },
          },
        },
      });
      const h = harness(false, priceSource);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          expect(Exit.isFailure(yield* Effect.exit(adapter.execute(h.input)))).toBe(true);
          expect(h.requests).toHaveLength(0);
        }),
      );
    },
  );
  suite.effect.each([
    { receipt: { changed: true }, status: 'accepted_change' },
    { receipt: { changed: false }, status: 'accepted_no_change' },
    { receipt: {}, status: 'unresolved' },
  ])('preserves the initial Variant binding result in native dispatch and original recovery', ({ receipt, status }) => {
    const h = harness(false, bindInitialVariantEffect, productId, priceGroupA, false, undefined, undefined, receipt);
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute(h.input);
        const original = yield* originalProof(h.input);
        const recovered = yield* adapter.recover({
          ...original,
          canExecuteNewEffects: false,
          originalInvocationId: invocationId,
        });
        expect(outcome.status).toBe(status);
        expect(recovered).toMatchObject({ outcome: { status }, status: 'settled' });
        expect(h.events.filter((event) => event === 'owner-write')).toHaveLength(1);
        expect(h.events.filter((event) => event === 'owner-recovery')).toHaveLength(1);
      }),
    );
  });
  suite.effect(
    'recovers the frozen dependent Variant directly from its original owner receipt after new writes are blocked',
    () => {
      const frozen = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
        ...dependentVariantEffect,
        intent: {
          _tag: 'CatalogCreateVariant',
          payload: {
            classification: {
              affectsOpenSelection: true,
              evidenceRefs: ['internal-realization-proof'],
              kind: 'NEW_REALIZATION',
              newVariantRef,
              productRef,
              reason: 'Explicit additional realization',
            },
            evidenceRefs: ['internal-realization-proof'],
            expectedProductRevision: 1,
            productRef,
            reason: 'Explicit additional realization',
            sourceCorrelation: { ...sourceCorrelation, recordId: 'variant-2' },
            variantRef: newVariantRef,
          },
          productSource: sourceCorrelation,
        },
        ref: { ...dependentVariantEffect.ref, originalTarget: productRef },
      });
      const h = harness(false, frozen);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const original = yield* originalProof(h.input);
          const recovery = yield* adapter.recover({
            ...original,
            canExecuteNewEffects: false,
            dependencies: [],
            originalExecutorPrincipalId: executorId,
            originalInvocationId: invocationId,
          });
          expect(recovery.status).toBe('settled');
          expect(h.events).toEqual(['owner-recovery']);
          expect(h.resolvedEffects).toHaveLength(0);
          expect(h.receipts).toHaveLength(1);
        }),
      );
    },
  );
  suite.effect.each([
    { group: priceGroupA, status: 'accepted_change', writes: 1 },
    { group: priceGroupB, status: 'unresolved', writes: 0 },
  ])(
    'writes a batch Price only to a list this route source created and named by its body',
    ({ group, status, writes }) => {
      const h = harness(false, priceDefinitionEffect(group), productId, priceGroupA, false, {
        assessment: canonicalPriceAssessment,
        receipt: originalPriceReceipt('CREATED'),
      });
      const entries: unknown[] = [];
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute({ ...h.input, legalEntityId, routeKey: 'priceListPricesBatch' });
          expect(outcome.status).toBe(status);
          expect(h.events.filter((event) => event === 'owner-group-source-read')).toHaveLength(1);
          expect(h.events.filter((event) => event === 'owner-price-write')).toHaveLength(writes);
          expect(entries).toEqual(
            status === 'unresolved'
              ? [
                  'Symmy owner pre-dispatch stage',
                  {
                    effectId: h.input.effect.ref.effectId,
                    operation: 'PriceDefine',
                    stage: 'batch-price-group',
                    status,
                  },
                ]
              : [],
          );
        }).pipe(Effect.provideContext(preDispatchLogs(entries, 'Info'))),
      );
    },
  );
  suite.effect.each([
    { associated: priceGroupA, current: priceGroupB, reason: 'the price is current in another list' },
    { associated: priceGroupB, current: priceGroupA, reason: 'the named list was not created by this source' },
  ])('refuses a batch REVISE before any owner write when $reason', ({ associated, current }) => {
    const h = harness(
      false,
      priceReviseEffect(priceGroupA),
      productId,
      associated,
      false,
      undefined,
      undefined,
      undefined,
      current,
    );
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({ ...h.input, legalEntityId, routeKey: 'priceListPricesBatch' });
        expect(outcome.status).toBe('unresolved');
        expect(h.events).not.toContain('owner-write');
        expect(h.events.filter((event) => event === 'owner-price-definition-read')).toHaveLength(1);
      }),
    );
  });
  suite.effect.each([
    {
      _tag: 'RevisePriceActionIneligibleProblem',
      code: 'revise_price_source_invalid',
      expected: 'invalid',
      status: 422,
    },
    {
      _tag: 'RevisePriceActionIneligibleProblem',
      code: 'revise_price_target_mismatch',
      expected: 'invalid',
      status: 422,
    },
    {
      _tag: 'RevisePriceActionIneligibleProblem',
      code: 'revise_price_source_held',
      expected: 'unresolved',
      status: 422,
    },
    { _tag: 'RevisePriceActionNotFoundProblem', code: 'price_schedule_absent', expected: 'unresolved', status: 404 },
  ])('settles a batch REVISE the owner refuses as $code without retrying it', ({ _tag, code, expected, status }) => {
    const h = harness(
      false,
      priceReviseEffect(priceGroupA),
      productId,
      priceGroupA,
      false,
      undefined,
      undefined,
      undefined,
      priceGroupA,
      { _tag, code, status },
    );
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({ ...h.input, legalEntityId, routeKey: 'priceListPricesBatch' });
        expect(outcome.status).toBe(expected);
        expect(h.events.filter((event) => event === 'owner-write')).toHaveLength(1);
      }),
    );
  });
  suite.effect('settles a lifecycle update Catalog refuses as not catalog ready instead of retrying it', () => {
    const h = harness(
      false,
      updateEffect,
      productId,
      priceGroupA,
      false,
      undefined,
      undefined,
      undefined,
      priceGroupA,
      {
        _tag: 'UpdateProductActionIneligibleProblem',
        code: 'product_not_catalog_ready',
        path: '/actions/update-product',
        status: 422,
      },
    );
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute(h.input);
        expect(outcome.status).toBe('unresolved');
        expect(h.events.filter((event) => event === 'owner-write')).toHaveLength(1);
      }),
    );
  });
  suite.effect('refuses a batch REVISE whose intent names no price list', () => {
    const h = harness(false, priceReviseEffect());
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({ ...h.input, legalEntityId, routeKey: 'priceListPricesBatch' });
        expect(outcome.status).toBe('unresolved');
        expect(h.requests.filter((request) => request.url.includes('/reads/'))).toHaveLength(0);
      }),
    );
  });
  suite.effect(
    'rejects a persisted direct Price command without a qualified list binding before owner dispatch',
    () => {
      const h = harness(false, priceDefinitionEffect(priceGroupB), productId, priceGroupA, false, {
        assessment: canonicalPriceAssessment,
        receipt: originalPriceReceipt('CREATED'),
      });
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute({ ...h.input, legalEntityId, routeKey: 'priceListsBatchUpsert' });
          expect(outcome.status).toBe('unresolved');
          expect(h.requests).toHaveLength(0);
        }),
      );
    },
  );
  suite.effect.each([
    { group: priceGroupA, status: 'accepted_change', writes: 1 },
    { group: priceGroupB, status: 'unresolved', writes: 0 },
  ])(
    'rechecks a resumed Price command against the admitted parent and owner association',
    ({ group, status, writes }) => {
      const materialized = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
        ...dependentPriceEffect,
        intent: priceDefinitionEffect(group).intent,
      });
      const acceptedPlan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
        items: [
          { effects: [groupParentEffect], itemId: groupParentEffect.itemId, itemKey: 'group-item' },
          { effects: [dependentPriceEffect], itemId: dependentPriceEffect.itemId, itemKey: 'price-item' },
        ],
      });
      const h = harness(false, materialized, productId, priceGroupA, false, {
        assessment: canonicalPriceAssessment,
        receipt: originalPriceReceipt('CREATED'),
      });
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute({
            ...h.input,
            acceptedPlan,
            dependencies: [groupParentState],
            legalEntityId,
            routeKey: 'priceListsBatchUpsert',
          });
          expect(outcome.status).toBe(status);
          expect(h.events.filter((event) => event === 'owner-group-source-read')).toHaveLength(1);
          expect(h.events.filter((event) => event === 'owner-price-write')).toHaveLength(writes);
          expect(h.resolvedEffects).toHaveLength(0);
        }),
      );
    },
  );
  suite.effect(
    'keeps a known committed effect indeterminate when its current protected receipt Read is forbidden',
    () => {
      const h = harness(false, effect, productId, priceGroupA, true);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const original = yield* originalProof(h.input);
          const error = yield* adapter
            .recover({ ...original, canExecuteNewEffects: false, originalInvocationId: invocationId })
            .pipe(Effect.flip);
          expect(error.code).toBe('symmy_job_worker_unavailable');
          expect(h.events).toEqual(['owner-recovery']);
          expect(h.receipts).toHaveLength(0);
        }),
      );
    },
  );
  suite.effect(
    'treats invisible original invocation facts as same-key retry eligibility rather than proof of no commit',
    () => {
      const h = harness(false);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const original = yield* originalProof(h.input);
          const active = yield* adapter.recover({
            ...original,
            readOriginalActionInvocation: () => Effect.succeed(Option.none()),
          });
          expect(active.status).toBe('retry_original_key');
          const revoked = yield* adapter.recover({
            ...original,
            canExecuteNewEffects: false,
            readOriginalActionInvocation: () => Effect.succeed(Option.none()),
          });
          expect(revoked.status).toBe('unavailable');
          expect(h.requests).toHaveLength(0);
        }),
      );
    },
  );
  suite.effect(
    'keeps a new Core call ID separate from the business original when another job replays the same source occurrence',
    () => {
      const newCoreId = '10000000-0000-4000-8000-000000000040';
      const nextEffect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
        ...effect,
        ref: { ...effect.ref, effectId: '10000000-0000-4000-8000-000000000041' },
      });
      const h = harness(false, nextEffect);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute({
            ...h.input,
            readOriginalActionInvocation: () =>
              Effect.succeed(Option.some({ actionInvocationId: newCoreId, status: 'succeeded' })),
          });
          expect(outcome.status).toBe('duplicate');
          expect(h.events).toContain(`invocation:${newCoreId}`);
          expect(h.events).not.toContain(`invocation:${invocationId}`);
          const [receipt] = h.receipts;
          if (Schema.is(SymmyCatalogPricingInventoryReceiptSchema.members[0])(receipt)) {
            expect(receipt.actionInvocationId).toBe(invocationId);
          }
          expect(h.receipts).toHaveLength(1);
        }),
      );
    },
  );
  suite.effect(
    'classifies replayed Variant creation from its business receipt while retaining the current Core invocation',
    () => {
      const currentInvocationId = '10000000-0000-4000-8000-000000000042';
      const h = harness(false, dependentVariantEffect);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute({
            ...h.input,
            dependencies: [parentState],
            readOriginalActionInvocation: () =>
              Effect.succeed(Option.some({ actionInvocationId: currentInvocationId, status: 'succeeded' })),
          });
          expect(outcome.status).toBe('duplicate');
          expect(h.events).toContain(`invocation:${currentInvocationId}`);
          expect(h.events).not.toContain(`invocation:${invocationId}`);
          const resolved = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)(h.resolvedEffects[0]);
          const original = yield* originalProof({ ...h.input, effect: resolved });
          const recovered = yield* adapter.recover({
            ...original,
            canExecuteNewEffects: false,
            originalInvocationId: currentInvocationId,
            readOriginalActionInvocation: () =>
              Effect.succeed(Option.some({ actionInvocationId: currentInvocationId, status: 'succeeded' })),
          });
          expect(recovered.status).toBe('settled');
          if (recovered.status === 'settled') {
            expect(recovered.outcome.status).toBe('duplicate');
          }
          expect(h.receipts).toHaveLength(2);
        }),
      );
    },
  );
  suite.effect('pins Catalog command occurrence without replacing the distinct parent Product source evidence', () =>
    Effect.gen(function* test() {
      const product = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[0])({
        _tag: 'CatalogCreateProduct',
        payload: {
          name: 'Internal Product',
          sourceCorrelation: {
            issuerId: 'internal-ebs',
            mappingRevision: 'internal-1',
            recordId: 'product-1',
            recordNamespace: 'catalog',
            routeScope: 'route-1',
          },
        },
      });
      const materialized = materializeSymmyCatalogPricingInventorySourceOccurrence(product, 'occurrence-1');
      const parsed = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[0])(
        materialized,
      );
      expect(parsed.payload.sourceCorrelation?.sourceOccurrenceId).toBe('occurrence-1');
      const variant = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[10])(
        dependentVariantEffect.intent,
      );
      const pinned = materializeSymmyCatalogPricingInventorySourceOccurrence(
        {
          ...variant,
          payload: {
            ...variant.payload,
            sourceCorrelation: {
              issuerId: 'internal-ebs',
              mappingRevision: 'internal-1',
              recordId: 'variant-2',
              recordNamespace: 'catalog',
              routeScope: 'route-1',
            },
          },
          productSource: { ...sourceCorrelation, sourceOccurrenceId: 'parent-original-occurrence' },
        },
        'occurrence-1',
      );
      const dependent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[10])(pinned);
      expect(dependent.payload.sourceCorrelation?.sourceOccurrenceId).toBe('occurrence-1');
      expect(dependent.productSource.sourceOccurrenceId).toBe('parent-original-occurrence');
    }),
  );
  suite.effect('preserves a mismatched Catalog occurrence and rejects it before any owner request', () =>
    Effect.gen(function* test() {
      const native = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[0])(
        effect.intent,
      );
      const materialized = materializeSymmyCatalogPricingInventorySourceOccurrence(
        {
          ...native,
          payload: {
            ...native.payload,
            sourceCorrelation: { ...sourceCorrelation, sourceOccurrenceId: 'wrong-occurrence' },
          },
        },
        'occurrence-1',
      );
      const scoped = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({ ...effect, intent: materialized });
      const h = harness(false, scoped);
      yield* h.provide(
        Effect.gen(function* attempt() {
          const adapter = yield* h.adapter;
          const outcome = yield* Effect.exit(adapter.execute(h.input));
          expect(Exit.isFailure(outcome)).toBe(true);
          expect(h.requests).toHaveLength(0);
        }),
      );
    }),
  );
  suite.effect('materializes only the missing native PG occurrence from the explicit source occurrence fact', () =>
    Effect.gen(function* test() {
      const materialized = materializeSymmyCatalogPricingInventorySourceOccurrence(
        priceGroupCreateIntent,
        'occurrence-1',
      );
      const parsed = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[5])(
        materialized,
      );
      expect(parsed.payload.sourceCorrelation?.sourceOccurrenceId).toBe('occurrence-1');
      expect(parsed.payload.sourceCorrelation?.recordKey).toBe('list-A');
      expect(parsed.payload.sourceCorrelation?.mappingVersion).toBe('internal-1');
    }),
  );
  suite.effect('preserves a caller-declared wrong PG occurrence and refuses it before any owner request', () =>
    Effect.gen(function* test() {
      const native = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[5])(
        priceGroupCreateIntent,
      );
      const mismatched = materializeSymmyCatalogPricingInventorySourceOccurrence(
        {
          ...native,
          payload: {
            ...native.payload,
            sourceCorrelation: {
              ...native.payload.sourceCorrelation,
              issuer: 'internal-ebs',
              mappingVersion: 'internal-1',
              namespace: 'price-lists',
              recordKey: 'list-A',
              routeId: 'route-1',
              sourceOccurrenceId: 'different-source-event',
            },
          },
        },
        'occurrence-1',
      );
      const scoped = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
        ...effect,
        intent: mismatched,
        ref: {
          ...effect.ref,
          occurrence: {
            ...effect.ref.occurrence,
            record: {
              ...effect.ref.occurrence.record,
              entityKind: 'PRICE_GROUP',
              sourceNamespace: 'price-lists',
              sourceRecordId: 'list-A',
            },
          },
          operation: {
            entrypointKey: 'pricing.price-group-catalog.create-price-group',
            moduleId: 'pricing.price-group-catalog',
            schemaVersion: '1',
          },
        },
      });
      const h = harness(false, scoped);
      yield* h.provide(
        Effect.gen(function* refuse() {
          const adapter = yield* h.adapter;
          const rejected = yield* Effect.exit(adapter.execute(h.input));
          expect(Exit.isFailure(rejected)).toBe(true);
          expect(h.requests).toHaveLength(0);
        }),
      );
    }),
  );
  suite.effect(
    'reads the catalog head right before a head-fenced Price Group create and records the resolved create',
    () => {
      const h = harness(false, priceGroupAtHeadEffect);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          yield* Effect.exit(adapter.execute(h.input));
          const [resolved] = h.resolvedEffects;
          expect(resolved?.intent).toMatchObject({
            payload: { businessCode: 'INTERNAL_GROUP', expectedCatalogRevision: 6 },
          });
          expect(Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[5])(resolved?.intent)).toBe(true);
          expect(resolved?.ref.originalTarget).toBeUndefined();
          expect(h.events.indexOf('owner-catalog-head-read')).toBeLessThan(h.events.indexOf('resolved-target'));
          expect(h.events.indexOf('resolved-target')).toBeLessThan(h.events.indexOf('owner-write'));
          expect(h.events.filter((event) => event === 'owner-catalog-head-read')).toHaveLength(1);
        }),
      );
    },
  );
  suite.effect('never resolves a head-fenced create again once the owner call has begun or without authority', () =>
    Effect.gen(function* refuses() {
      const resumed = harness(false, priceGroupAtHeadEffect);
      yield* resumed.provide(
        Effect.gen(function* resumedAfterOwnerCall() {
          const adapter = yield* resumed.adapter;
          const exit = yield* Effect.exit(
            adapter.execute({
              ...resumed.input,
              originalExecutorPrincipalId: executorId,
              originalInvocationId: invocationId,
            }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          expect(resumed.events).not.toContain('owner-catalog-head-read');
        }),
      );
      const unauthorized = harness(false, priceGroupAtHeadEffect);
      yield* unauthorized.provide(
        Effect.gen(function* withoutAuthority() {
          const adapter = yield* unauthorized.adapter;
          const exit = yield* Effect.exit(adapter.execute({ ...unauthorized.input, canExecuteNewEffects: false }));
          expect(Exit.isFailure(exit)).toBe(true);
          expect(unauthorized.requests).toHaveLength(0);
        }),
      );
    }),
  );
  suite.effect(
    'rejects an Inventory backend that differs from the trusted route backend before any HTTP request',
    () => {
      const h = harness(false, stockEffectForBackend('native-backend-B'));
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const rejected = yield* Effect.exit(adapter.execute({ ...h.input, inventoryBackendId: 'native-backend-A' }));
          expect(Exit.isFailure(rejected)).toBe(true);
          expect(h.requests).toHaveLength(0);
        }),
      );
    },
  );
});

type ResolutionJson = typeof Schema.Json.Type;
type ResolutionFields = Readonly<Record<string, ResolutionJson>>;
const productParent = { effectKey: 'catalog-create', itemKey: 'product-item' };
const variantParent = { effectKey: 'additional-variant', itemKey: 'variant-item' };
const variantParentState = {
  ...Schema.decodeUnknownSync(SymmyExecutionEffectStateSchema)({
    effect: dependentVariantEffect,
    outcome: { effectId, owner: 'commerce.catalog', status: 'accepted_change' },
    ownerReceipt: { _tag: 'VariantCreated', productRef, variantRef: furtherVariantRef },
    state: 'settled',
    version: 1,
  }),
  itemKey: 'variant-item',
};
const dependentEffect = (
  request: ResolutionFields,
  operation: { readonly entrypointKey: string; readonly moduleId: string; readonly schemaVersion: string },
  named: readonly (typeof productParent)[] = [],
  record: { readonly entityKind: string; readonly sourceRecordId: string } = effect.ref.occurrence.record,
) => {
  const [variant] = named;
  const intent = { _tag: 'CatalogProductDependentEffect', parent: productParent, request };
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    dependsOn: [productParent, ...named],
    intent: variant === undefined ? intent : { ...intent, variantParent: variant },
    ref: {
      ...effect.ref,
      occurrence: { ...effect.ref.occurrence, record: { ...effect.ref.occurrence.record, ...record } },
      operation,
    },
  });
};
const updateOperation = {
  entrypointKey: 'commerce.catalog.update-product',
  moduleId: 'commerce.catalog',
  schemaVersion: '1',
};
const factsOperation = {
  entrypointKey: 'commerce.catalog.set-variant-localized-facts',
  moduleId: 'commerce.catalog',
  schemaVersion: '1',
};
const updateEffectOf = () =>
  dependentEffect(
    {
      _tag: 'UpdateProduct',
      payload: { expectedRevision: 1, reason: SYMMY_PRODUCT_REASON, targetLifecycle: 'ACTIVE' },
    },
    updateOperation,
  );
const factsEffectOf = (named: readonly (typeof productParent)[] = []) =>
  dependentEffect(
    {
      _tag: 'SetVariantLocalizedFacts',
      payload: {
        evidenceRefs: ['symmy-product:key:0'],
        facts: { name: 'Chair' },
        locale: 'en',
        reason: SYMMY_PRODUCT_REASON,
      },
    },
    factsOperation,
    named,
    { entityKind: 'VARIANT', sourceRecordId: named.length > 0 ? furtherVariantRecordId : 'initial-variant-1' },
  );
const productFactsOperation = {
  entrypointKey: 'commerce.catalog.set-product-localized-facts',
  moduleId: 'commerce.catalog',
  schemaVersion: '1',
};
const productTextRequest = {
  evidenceRefs: ['symmy-product:key:0'],
  facts: { description: 'Ocelové kladivo', name: 'Kladivo 500 g' },
  locale: 'cs-CZ',
  reason: SYMMY_PRODUCT_REASON,
};
const productFactsEffectOf = () =>
  dependentEffect({ _tag: 'SetProductLocalizedFacts', payload: productTextRequest }, productFactsOperation);
const skuOperation = { entrypointKey: 'commerce.catalog.assign-sku', moduleId: 'commerce.catalog', schemaVersion: '1' };
const skuEffectOf = (code: string, named: readonly (typeof productParent)[] = []) =>
  dependentEffect(
    {
      _tag: 'AssignVariantSku',
      payload: { code, evidenceRefs: ['symmy-product:key:0'], reason: SYMMY_PRODUCT_REASON },
    },
    skuOperation,
    named,
    { entityKind: 'VARIANT', sourceRecordId: named.length > 0 ? furtherVariantRecordId : 'initial-variant-1' },
  );
/** The source record of a Variant item of the fixture route, as Catalog qualifies it. */
const variantSourceOf = (recordId: string) => ({
  issuerId: 'internal-ebs',
  mappingRevision: 'internal-1',
  recordId,
  recordNamespace: 'catalog',
  routeScope: 'route-1',
});
/** What a text or a lifecycle of a record expects of the fact it states, in the admission order of its job. */
const currentOfSource = (recordId: string, order = '41') => ({
  kind: 'CURRENT_OF_SOURCE',
  order,
  source: variantSourceOf(recordId),
});
/** The Product text command an execution resolved at the revision Catalog held, before a source could state it so. */
const resolvedProductTextOf = (facts: ResolutionFields) =>
  Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent: {
      _tag: 'CatalogSetProductLocalizedFacts',
      payload: { ...productTextRequest, expectedRevision: currentSourceText.revision, facts, productRef },
    },
    ref: { ...effect.ref, operation: productFactsOperation, originalTarget: productRef },
  });
/** The locales the Catalog source lookups of a run named, in order. */
const lookupLocales = Effect.fn('CpiAdapterFixture.lookupLocales')(function* lookupLocales(
  requests: readonly Request[],
) {
  return yield* Effect.forEach(
    requests.filter((request) => request.url.includes('/reads/catalog-source-products')),
    Effect.fn('CpiAdapterFixture.lookupLocale')(function* lookupLocale(request) {
      const body = yield* Effect.promise(() => request.clone().text());
      return (yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ locale: Schema.optionalKey(Schema.String) })),
      )(body)).locale;
    }),
  );
});
const priceEffectOf = () => {
  const planned = priceDefinitionEffect(priceGroupA);
  const priceIntent = Schema.decodeUnknownSync(SymmyCatalogPricingInventoryIntentSchema.members[7])(planned.intent);
  const { payload } = Schema.encodeSync(SymmyCatalogPricingInventoryIntentSchema.members[7])(priceIntent);
  const { catalogSelection: _planned, ...identityKey } = payload.identityKey;
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...planned,
    dependsOn: [productParent],
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent: productParent,
      request: { _tag: 'DefinePrice', payload: { ...payload, identityKey } },
    },
  });
};
const resolutionOf = (
  selected: SymmyPinnedEffect,
  dependencies: readonly (typeof parentState)[],
  legalEntity?: string,
) => {
  const h = harness(false, selected);
  return h.provide(
    Effect.gen(function* resolution() {
      const adapter = yield* h.adapter;
      const context = deliveryOf();
      let input = inDelivery({ ...h.input, dependencies }, context);
      if (legalEntity !== undefined) {
        input = { ...input, legalEntityId: legalEntity };
      }
      const exit = yield* Effect.exit(adapter.execute(input).pipe(withClaim(context)));
      return { exit, h };
    }),
  );
};
const resolvedIntentOf = (resolved: SymmyPinnedEffect | undefined) => ({
  payload: Match.value(resolved?.intent).pipe(
    Match.tags({
      CatalogAssignVariantSku: ({ payload }) => payload,
      CatalogSetProductLocalizedFacts: ({ payload }) => payload,
      CatalogSetVariantLocalizedFacts: ({ payload }) => payload,
      CatalogUpdateProduct: ({ payload }) => payload,
      PriceDefine: ({ payload }) => payload,
    }),
    Match.option,
    Option.getOrUndefined,
  ),
  tag: resolved?.intent?._tag,
});

const gtinEffectOf = (code = '4006381333931') => {
  const planned = dependentEffect(
    {
      _tag: 'ConfirmVariantGtin',
      payload: {
        attributionEvidenceRef: 'symmy-product:key:0',
        candidateJson: JSON.stringify(code),
        effectiveAt: '2026-01-01T00:00:00.000Z',
        reason: SYMMY_PRODUCT_REASON,
      },
    },
    { entrypointKey: 'commerce.catalog.confirm-gtin', moduleId: 'commerce.catalog', schemaVersion: '1' },
  );
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...planned,
    effectKey: 'variant-gtin',
    itemId: '10000000-0000-4000-8000-000000000073',
    ref: {
      ...planned.ref,
      effectId: '10000000-0000-4000-8000-000000000074',
      occurrence: {
        ...planned.ref.occurrence,
        record: { ...planned.ref.occurrence.record, entityKind: 'VARIANT', sourceRecordId: 'variant-1' },
      },
    },
  });
};
const gtinPlan = (selected: SymmyPinnedEffect) =>
  Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
    items: [
      { effects: [effect], itemId: effect.itemId, itemKey: 'product-item' },
      { effects: [selected], itemId: selected.itemId, itemKey: 'gtin-item' },
    ],
  });

const resolvedGtinIntentOf = (resolved: SymmyPinnedEffect) =>
  Match.value(Schema.decodeUnknownSync(SymmyCatalogPricingInventoryIntentSchema)(resolved.intent)).pipe(
    Match.tag('CatalogConfirmGtin', (intent) => intent),
    Match.orElse(() => assert.fail('The admitted GTIN must resolve to its native Catalog command')),
  );

it.layer(NodeCrypto.layer)('Symmy commands on the Product the same job creates', (suite) => {
  suite.effect('resolves a GTIN from the actual initial Variant receipt and requires company context', () => {
    const selected = gtinEffectOf();
    const h = harness(false, selected);
    return h.provide(
      Effect.gen(function* resolvesGtin() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({
          ...h.input,
          acceptedPlan: gtinPlan(selected),
          dependencies: [parentState],
        });
        const [resolved] = h.resolvedEffects;
        assert.isDefined(resolved);
        const native = resolvedGtinIntentOf(resolved);
        expect({ payload: native.payload, productRef: native.productRef }).toMatchObject({
          payload: {
            expectedRevision: 0,
            target: { kind: 'VARIANT', tenantId: variantRef.tenantId, variantId: variantRef.resourceId },
          },
          productRef,
        });
        expect(outcome).toEqual({ owner: 'commerce.catalog', reason: 'missing_context', status: 'unsupported' });
        expect(h.requests).toHaveLength(0);
      }),
    );
  });

  suite.effect(
    'rejects every bounded invalid GTIN before context classification, native DTO construction or owner calls',
    () =>
      Effect.gen(function* invalidGtin() {
        for (const code of [
          '4006381333932',
          '1234567',
          'not-a-gtin',
          ' 4006381333931 ',
          '1'.repeat(64),
          '\u0000',
          '\uD800',
        ]) {
          for (const company of [undefined, legalEntityId]) {
            const selected = gtinEffectOf(code);
            const h = harness(false, selected);
            yield* h.provide(
              Effect.gen(function* invalidCandidate() {
                const adapter = yield* h.adapter;
                const input = { ...h.input, acceptedPlan: gtinPlan(selected), dependencies: [parentState] };
                if (company !== undefined) {
                  Object.assign(input, { legalEntityId: company });
                }
                const outcome = yield* adapter.execute(input);
                expect(outcome.status).toBe('invalid');
                expect(h.requests).toHaveLength(0);
                expect(h.resolvedEffects).toHaveLength(0);
                expect(h.receipts).toHaveLength(0);
              }),
            );
          }
        }
      }),
  );

  suite.effect('does not use invalid-candidate settlement to bypass the sealed plan or named parent receipt', () => {
    const invalid = gtinEffectOf('\u0000');
    const h = harness(false, invalid);
    return h.provide(
      Effect.gen(function* invalidCandidateAuthority() {
        const adapter = yield* h.adapter;
        for (const input of [
          { ...h.input, acceptedPlan: gtinPlan(gtinEffectOf()), dependencies: [parentState], legalEntityId },
          { ...h.input, acceptedPlan: gtinPlan(invalid), dependencies: [], legalEntityId },
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(adapter.execute(input)))).toBe(true);
        }
        expect(h.requests).toHaveLength(0);
        expect(h.resolvedEffects).toHaveLength(0);
      }),
    );
  });

  suite.effect('rejects a source lookup for another qualified key before any GTIN read or write', () =>
    Effect.gen(function* rejectsOtherSourceKey() {
      for (const source of [
        { ...initialVariantSource, issuerId: 'other-issuer' },
        { ...initialVariantSource, routeScope: 'other-route' },
        { ...initialVariantSource, recordNamespace: 'other-namespace' },
        { ...initialVariantSource, recordId: 'other-record' },
        { ...initialVariantSource, mappingRevision: 'internal-2' },
      ]) {
        const selected = gtinEffectOf();
        const h = harness(
          false,
          selected,
          productId,
          priceGroupA,
          false,
          undefined,
          undefined,
          undefined,
          priceGroupA,
          undefined,
          {
            action: '/reads/catalog-source-products',
            response: {
              items: [
                {
                  entityKind: 'VARIANT',
                  originalActionInvocationId: invocationId,
                  product: result.product,
                  source,
                  variantId,
                  variantSources: [],
                },
              ],
              outcome: 'FOUND',
            },
          },
        );
        yield* h.provide(
          Effect.gen(function* checksExactSourceKey() {
            const adapter = yield* h.adapter;
            const outcome = yield* Effect.exit(
              adapter.execute({
                ...h.input,
                acceptedPlan: gtinPlan(selected),
                dependencies: [parentState],
                legalEntityId,
              }),
            );
            expect(
              h.requests.some(
                (request) => request.url.includes('/reads/gtin-current') || request.url.includes('/actions/'),
              ),
            ).toBe(false);
            expect(Exit.isSuccess(outcome)).toBe(true);
            if (Exit.isSuccess(outcome)) {
              expect(outcome.value.status).toBe('unresolved');
            }
          }),
        );
      }
    }),
  );

  suite.effect('does not alias a Product source key to the same initial Variant', () =>
    Effect.gen(function* distinctVariantBinding() {
      for (const example of [
        { confirmations: 1, expected: 'accepted_change', sourceRecordId: 'variant-1' },
        { confirmations: 0, expected: 'unresolved', sourceRecordId: 'product-1' },
      ]) {
        const planned = gtinEffectOf();
        const selected = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...planned,
          ref: {
            ...planned.ref,
            occurrence: {
              ...planned.ref.occurrence,
              record: { ...planned.ref.occurrence.record, sourceRecordId: example.sourceRecordId },
            },
          },
        });
        const h = harness(
          false,
          selected,
          productId,
          priceGroupA,
          false,
          undefined,
          undefined,
          undefined,
          priceGroupA,
          undefined,
          {
            action: '/actions/confirm-gtin',
            response: { revision: 1 },
          },
        );
        yield* h.provide(
          Effect.gen(function* verifiesIndependentBinding() {
            const adapter = yield* h.adapter;
            const outcome = yield* adapter.execute({
              ...h.input,
              acceptedPlan: gtinPlan(selected),
              dependencies: [parentState],
              legalEntityId,
            });
            expect(outcome.status).toBe(example.expected);
            const lookups = h.requests.filter((request) => request.url.includes('/reads/catalog-source-products'));
            expect(lookups).toHaveLength(1);
            const [lookup] = lookups;
            assert.isDefined(lookup);
            const query = yield* Effect.promise(() => lookup.clone().json()).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(CatalogSourceProductsRequestSchema)),
            );
            expect(query).toMatchObject({
              entityKind: 'VARIANT',
              issuerId: 'internal-ebs',
              operation: 'LOOKUP',
              recordId: example.sourceRecordId,
              recordNamespace: 'catalog',
              routeScope: 'route-1',
            });
            expect(h.requests.filter((request) => request.url.includes('/actions/'))).toHaveLength(
              example.confirmations,
            );
          }),
        );
      }
    }),
  );

  suite.effect('recovers an original committed GTIN without consulting later target lifecycle', () => {
    const selected = gtinEffectOf();
    const h = harness(
      false,
      selected,
      productId,
      priceGroupA,
      false,
      undefined,
      undefined,
      undefined,
      priceGroupA,
      undefined,
      {
        action: '/reads/confirm-gtin-recovery',
        response: { revision: 1 },
      },
    );
    return h.provide(
      Effect.gen(function* recoversOriginalGtin() {
        const adapter = yield* h.adapter;
        const input = { ...h.input, acceptedPlan: gtinPlan(selected), dependencies: [parentState] };
        yield* adapter.execute(input);
        const [resolved] = h.resolvedEffects;
        assert.isDefined(resolved);
        const original = yield* originalProof({ ...input, effect: resolved, legalEntityId });
        expect(yield* adapter.recover({ ...original, canExecuteNewEffects: false })).toMatchObject({
          outcome: { status: 'accepted_change' },
          status: 'settled',
        });
        expect(h.requests.filter((request) => request.url.includes('/reads/confirm-gtin-recovery'))).toHaveLength(1);
        expect(
          h.requests.some(
            (request) => request.url.includes('/reads/gtin-current') || request.url.includes('/actions/'),
          ),
        ).toBe(false);
      }),
    );
  });

  suite.effect('refuses a resumed GTIN that differs from the accepted plan before any owner call', () => {
    const selected = gtinEffectOf();
    const acceptedPlan = gtinPlan(selected);
    const h = harness(false, selected);
    return h.provide(
      Effect.gen(function* refusesChangedGtin() {
        const adapter = yield* h.adapter;
        yield* adapter.execute({ ...h.input, acceptedPlan, dependencies: [parentState] });
        const [resolved] = h.resolvedEffects;
        assert.isDefined(resolved);
        const native = resolvedGtinIntentOf(resolved);
        const proof = yield* originalProof({
          ...h.input,
          acceptedPlan,
          dependencies: [parentState],
          effect: resolved,
          legalEntityId,
        });
        for (const payload of [
          { ...native.payload, code: '96385074' },
          { ...native.payload, effectiveAt: '2026-02-01T00:00:00.000Z' },
          { ...native.payload, attributionEvidenceRef: 'different-evidence' },
          { ...native.payload, reason: 'A different admitted reason' },
        ]) {
          const changed = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
            ...resolved,
            intent: { ...native, payload },
          });
          let invocationReads = 0;
          const input = {
            ...proof,
            effect: changed,
            readOriginalActionInvocation: () =>
              Effect.sync(() => {
                invocationReads += 1;
              }).pipe(Effect.andThen(Effect.fail(symmyJobWorkerUnavailable()))),
          };
          const before = h.requests.length;
          expect(Exit.isFailure(yield* Effect.exit(adapter.execute(input)))).toBe(true);
          expect(h.requests).toHaveLength(before);
          expect(Exit.isFailure(yield* Effect.exit(adapter.recover(input)))).toBe(true);
          expect(invocationReads).toBe(0);
          expect(h.requests).toHaveLength(before);
        }
      }),
    );
  });
  suite.effect('resolves a lifecycle update to the Product of the settled create receipt before any native write', () =>
    Effect.gen(function* resolvesUpdate() {
      const { h } = yield* resolutionOf(updateEffectOf(), [parentState]);
      const [resolved] = h.resolvedEffects;
      const { payload, tag } = resolvedIntentOf(resolved);
      expect(tag).toBe('CatalogUpdateProduct');
      expect(payload).toEqual({
        expectedRevision: currentOfSource('product-1'),
        productRef,
        reason: SYMMY_PRODUCT_REASON,
        targetLifecycle: 'ACTIVE',
      });
      expect(resolved?.ref.originalTarget).toEqual(productRef);
      expect(h.events.indexOf('resolved-target')).toBeLessThan(h.events.indexOf('owner-write'));
    }),
  );

  suite.effect('states a retirement as the source that imported the Product, without a read', () =>
    Effect.gen(function* resolvesRetirement() {
      const retirement = dependentEffect(
        {
          _tag: 'UpdateProduct',
          payload: { expectedRevision: 1, reason: SYMMY_PRODUCT_REASON, targetLifecycle: 'RETIRED' },
        },
        updateOperation,
      );
      const { h } = yield* resolutionOf(retirement, [reimportParentState]);
      expect(resolvedIntentOf(h.resolvedEffects[0])).toEqual({
        payload: {
          expectedRevision: currentOfSource('product-1'),
          productRef,
          reason: SYMMY_PRODUCT_REASON,
          targetLifecycle: 'RETIRED',
        },
        tag: 'CatalogUpdateProduct',
      });
      expect(h.events).not.toContain('owner-source-read');
    }),
  );

  suite.effect(
    'resolves a localized text to the initial Variant of the receipt, or to the further Variant it names',
    () =>
      Effect.gen(function* resolvesFacts() {
        const initial = yield* resolutionOf(factsEffectOf(), [parentState]);
        const [initialResolved] = initial.h.resolvedEffects;
        expect(Exit.isSuccess(initial.exit)).toBe(true);
        if (Exit.isSuccess(initial.exit)) {
          expect(initial.exit.value.status).toBe('accepted_change');
        }
        expect(initial.h.requests.some((request) => request.url.includes('/actions/set-variant-localized-facts'))).toBe(
          true,
        );
        expect(resolvedIntentOf(initialResolved).tag).toBe('CatalogSetVariantLocalizedFacts');
        expect(resolvedIntentOf(initialResolved).payload).toMatchObject({
          expectedRevision: currentOfSource('initial-variant-1'),
          facts: { name: 'Chair' },
          locale: 'en',
          productRef,
          variantRef,
        });
        expect(initialResolved?.ref.originalTarget).toEqual(variantRef);
        const further = yield* resolutionOf(factsEffectOf([variantParent]), [parentState, variantParentState]);
        const [furtherResolved] = further.h.resolvedEffects;
        expect(Exit.isSuccess(further.exit)).toBe(true);
        if (Exit.isSuccess(further.exit)) {
          expect(further.exit.value.status).toBe('accepted_change');
        }
        expect(further.h.requests.some((request) => request.url.includes('/actions/set-variant-localized-facts'))).toBe(
          true,
        );
        expect(resolvedIntentOf(furtherResolved).payload).toMatchObject({
          expectedRevision: currentOfSource(furtherVariantRecordId),
          productRef,
          variantRef: furtherVariantRef,
        });
        expect(furtherResolved?.ref.originalTarget).toEqual(furtherVariantRef);
      }),
  );

  suite.effect('resolves a Product text to the Product of the receipt as the current one of its source', () =>
    Effect.gen(function* resolvesProductText() {
      const { h } = yield* resolutionOf(productFactsEffectOf(), [reimportParentState]);
      const [resolved] = h.resolvedEffects;
      expect(resolvedIntentOf(resolved)).toEqual({
        payload: { ...productTextRequest, expectedRevision: currentOfSource('product-1'), productRef },
        tag: 'CatalogSetProductLocalizedFacts',
      });
      expect(resolved?.ref.originalTarget).toEqual(productRef);
      expect(h.events.indexOf('resolved-target')).toBeLessThan(h.events.indexOf('owner-write'));
    }),
  );

  suite.effect('writes a changed Product text at its revision and reports an unchanged one without a write', () =>
    Effect.gen(function* writesProductText() {
      const changed = harness(false, resolvedProductTextOf({ name: 'Kladivo 500 g' }));
      yield* changed.provide(
        Effect.gen(function* change() {
          const adapter = yield* changed.adapter;
          const outcome = yield* adapter.execute(changed.input);
          expect(outcome.status).toBe('accepted_change');
          const writes = changed.requests.filter((request) => request.url.includes('/actions/'));
          expect(writes).toHaveLength(1);
          expect(writes[0]?.url).toContain('/actions/set-product-localized-facts');
        }),
      );
      const unchanged = harness(false, resolvedProductTextOf({ name: currentSourceText.name }));
      yield* unchanged.provide(
        Effect.gen(function* same() {
          const adapter = yield* unchanged.adapter;
          const outcome = yield* adapter.execute(unchanged.input);
          expect(outcome.status).toBe('accepted_no_change');
          expect(unchanged.events).not.toContain('owner-write');
        }),
      );
    }),
  );

  suite.effect(
    'renames an ACTIVE Product display name, reports an identical resend as no change and recovers the rename',
    () =>
      Effect.gen(function* activeProductRename() {
        const request = { ...productTextRequest, facts: { name: 'Vrut DIN 7997 A2 přejmenovaný' }, locale: 'cs' };
        const original = dependentEffect({ _tag: 'SetProductLocalizedFacts', payload: request }, productFactsOperation);
        const activeParent = {
          ...reimportParentState,
          ownerReceipt: Option.some(
            yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0])({
              _tag: 'ProductCreated',
              actionInvocationId: invocationId,
              initialVariantRef: variantRef,
              lifecycle: 'ACTIVE',
              productRef,
            }),
          ),
        };
        const answered = { changed: true, revision: 4 };
        const h = harness(
          false,
          original,
          productId,
          priceGroupA,
          false,
          undefined,
          undefined,
          undefined,
          priceGroupA,
          undefined,
          {
            action: 'set-product-localized-facts',
            recoveryResponse: { changed: true, revision: 4 },
            response: answered,
          },
        );
        yield* h.provide(
          Effect.gen(function* renameAndResend() {
            const adapter = yield* h.adapter;
            const context = deliveryOf();
            const input = inDelivery({ ...h.input, dependencies: [activeParent] }, context);
            expect((yield* adapter.execute(input).pipe(withClaim(context))).status).toBe('accepted_change');
            const [resolved] = h.resolvedEffects;
            assert.isDefined(resolved);
            const payload = { ...request, expectedRevision: currentOfSource('product-1'), productRef };
            expect(resolvedIntentOf(resolved)).toEqual({ payload, tag: 'CatalogSetProductLocalizedFacts' });
            const write = h.requests.find((r) => r.url.includes('/actions/'));
            assert.isDefined(write);
            expect(new URL(write.url).pathname).toBe('/catalog-api/catalog/actions/set-product-localized-facts');
            expect(yield* Effect.promise(() => write.clone().json())).toEqual(payload);
            // A later import states the same name: Catalog holds it already and writes nothing.
            answered.changed = false;
            const next = deliveryOf('10000000-0000-4000-8000-000000000020', 42n);
            const resent = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
              ...original,
              ref: {
                ...original.ref,
                effectId: '10000000-0000-4000-8000-0000000000dd',
                occurrence: { ...original.ref.occurrence, occurrenceId: 'renamed-identical-resend' },
              },
            });
            const again = yield* adapter.execute({ ...inDelivery(input, next), effect: resent }).pipe(withClaim(next));
            expect(again.status).toBe('accepted_no_change');
            expect(resolvedIntentOf(h.resolvedEffects[1]).payload).toEqual({
              ...payload,
              expectedRevision: currentOfSource('product-1', '42'),
            });
            const start = h.requests.length;
            const proof = yield* originalProof({ ...h.input, dependencies: [activeParent], effect: resolved });
            expect(
              yield* adapter.recover({ ...proof, canExecuteNewEffects: false, originalInvocationId: invocationId }),
            ).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
            expect(
              h.requests
                .slice(start)
                .filter((r) => !r.url.includes('/auth/'))
                .map((r) => new URL(r.url).pathname),
            ).toEqual(['/catalog-api/reads/set-product-localized-facts-recovery']);
          }),
        );
      }),
  );

  suite.effect('states a lifecycle or a text of a source record in one owner call without a read', () =>
    Effect.gen(function* singleCall() {
      // An owner call takes its own gateway assertion, so an effect costs two requests per call.
      for (const [label, selected, dependencies] of [
        ['Product lifecycle', updateEffectOf(), [reimportParentState]],
        ['Product text', productFactsEffectOf(), [reimportParentState]],
        ['Variant text', factsEffectOf(), [parentState]],
        ['further Variant text', factsEffectOf([variantParent]), [parentState, variantParentState]],
      ] as const) {
        const { exit, h } = yield* resolutionOf(selected, dependencies);
        expect(Exit.isSuccess(exit), label).toBe(true);
        expect(
          h.events.filter((event) => event.startsWith('owner-')),
          label,
        ).toEqual(['owner-write']);
        expect(h.requests, label).toHaveLength(2);
      }
    }),
  );

  suite.effect('resumes a resolved text with the order it was first stated in, whichever delivery sends it', () => {
    const h = harness(false, productFactsEffectOf());
    return h.provide(
      Effect.gen(function* resumesText() {
        const adapter = yield* h.adapter;
        const first = deliveryOf();
        const input = inDelivery({ ...h.input, dependencies: [reimportParentState] }, first);
        const interrupted = yield* Effect.exit(
          adapter
            .execute({ ...input, recordOwnerRequest: () => Effect.fail(symmyJobWorkerUnavailable()) })
            .pipe(withClaim(first)),
        );
        expect(Exit.isFailure(interrupted)).toBe(true);
        const [resolved] = h.resolvedEffects;
        assert.isDefined(resolved);
        const later = deliveryOf('10000000-0000-4000-8000-000000000020', 77n);
        const resumed = yield* adapter
          .execute({ ...inDelivery(input, later), effect: resolved })
          .pipe(withClaim(later));
        expect(resumed.status).toBe('accepted_change');
        expect(h.events).not.toContain('owner-source-read');
        const writes = h.requests.filter((request) => request.url.includes('/actions/'));
        expect(writes).toHaveLength(1);
        expect(yield* Effect.promise(() => writes[0]?.clone().json() ?? Promise.resolve())).toMatchObject({
          expectedRevision: currentOfSource('product-1'),
        });
      }),
    );
  });

  suite.effect('resolves a Variant SKU to the Variant of the receipt and its own source record, then assigns it', () =>
    Effect.gen(function* resolvesSku() {
      const initial = yield* resolutionOf(skuEffectOf('DIN933-M8x40-A2'), [parentState]);
      const [resolved] = initial.h.resolvedEffects;
      expect(resolvedIntentOf(resolved)).toEqual({
        payload: {
          code: 'DIN933-M8x40-A2',
          evidenceRefs: ['symmy-product:key:0'],
          expectedRevision: 0,
          reason: SYMMY_PRODUCT_REASON,
          sourceCorrelation: variantSourceOf('initial-variant-1'),
          target: { kind: 'VARIANT', tenantId, variantId },
        },
        tag: 'CatalogAssignVariantSku',
      });
      expect(resolved?.ref.originalTarget).toEqual(variantRef);
      expect(Exit.isSuccess(initial.exit) && initial.exit.value.status).toBe('accepted_change');
      // Catalog proves the source binding itself, so the assignment reads nothing before it writes.
      expect(initial.h.events).not.toContain('owner-source-read');
      const writes = initial.h.requests.filter((request) => request.url.includes('/actions/'));
      expect(writes).toHaveLength(1);
      expect(writes[0]?.url).toContain('/actions/assign-sku');
      const further = yield* resolutionOf(skuEffectOf('DIN933-M8x40-A4', [variantParent]), [
        parentState,
        variantParentState,
      ]);
      const [furtherResolved] = further.h.resolvedEffects;
      expect(resolvedIntentOf(furtherResolved).payload).toMatchObject({
        sourceCorrelation: variantSourceOf(furtherVariantRecordId),
        target: { kind: 'VARIANT', tenantId, variantId: furtherVariantRef.resourceId },
      });
      expect(furtherResolved?.ref.originalTarget).toEqual(furtherVariantRef);
    }),
  );

  suite.effect(
    'recovers committed Product text and Variant SKU from the respective owner receipt without another write',
    () =>
      Effect.gen(function* recoverSourceCommands() {
        const initial = yield* resolutionOf(skuEffectOf('ERP-NEW-SAMPLE'), [parentState]);
        expect(Exit.isSuccess(initial.exit) && initial.exit.value.status).toBe('accepted_change');
        const [sku] = initial.h.resolvedEffects;
        assert.isDefined(sku);
        for (const [selected, path] of [
          [sku, '/reads/assign-sku-recovery'],
          [resolvedProductTextOf({ name: 'Sample' }), '/reads/set-product-localized-facts-recovery'],
        ] as const) {
          const h = harness(false, selected);
          yield* h.provide(
            Effect.gen(function* recover() {
              const adapter = yield* h.adapter;
              const proof = yield* originalProof(h.input);
              const recovered = yield* adapter.recover({
                ...proof,
                canExecuteNewEffects: false,
                originalInvocationId: invocationId,
              });
              expect(recovered).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
              expect(h.requests.filter((request) => request.url.includes(path))).toHaveLength(1);
              expect(h.events).not.toContain('owner-write');
            }),
          );
        }
      }),
  );
  suite.effect('reports the SKU the Variant holds as no change and a code another Variant holds as a conflict', () =>
    Effect.gen(function* skuOutcomes() {
      const unchanged = yield* resolutionOf(skuEffectOf(heldSku), [parentState]);
      expect(Exit.isSuccess(unchanged.exit) && unchanged.exit.value.status).toBe('accepted_no_change');
      const taken = yield* resolutionOf(skuEffectOf(takenSku), [parentState]);
      expect(Exit.isSuccess(taken.exit) && taken.exit.value.status).toBe('conflict');
      // Without the settled create receipt nothing is resolved or written.
      const orphan = yield* resolutionOf(skuEffectOf(heldSku), []);
      expect(Exit.isFailure(orphan.exit)).toBe(true);
      expect(orphan.h.events).not.toContain('owner-write');
    }),
  );

  suite.effect('resolves a price to the Price define of the receipt Variant and keeps its planned Price ref', () =>
    Effect.gen(function* resolvesPrice() {
      const { h } = yield* resolutionOf(priceEffectOf(), [parentState], legalEntityId);
      const [resolved] = h.resolvedEffects;
      expect(resolvedIntentOf(resolved).tag).toBe('PriceDefine');
      expect(resolvedIntentOf(resolved).payload).toMatchObject({
        identityKey: { catalogSelection: { productRef, variantRef } },
        priceRef,
      });
      expect(resolved?.ref.originalTarget).toEqual(priceRef);
      const other = yield* resolutionOf(priceEffectOf(), [parentState], '10000000-0000-4000-8000-0000000000bb');
      expect(Exit.isFailure(other.exit)).toBe(true);
      expect(other.h.resolvedEffects).toHaveLength(0);
    }),
  );

  suite.effect('does not resolve without the settled create receipt the effect names and declares', () =>
    Effect.gen(function* refuses() {
      const selected = updateEffectOf();
      const foreign = '10000000-0000-4000-8000-0000000000aa';
      const wrongTenant = {
        ...parentState,
        ownerReceipt: Option.some(
          yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0])({
            _tag: 'ProductCreated',
            actionInvocationId: invocationId,
            initialVariantRef: { ...variantRef, tenantId: foreign },
            productRef: { ...productRef, tenantId: foreign },
          }),
        ),
      };
      const { dependsOn: _declared, ...withoutDependency } = selected;
      for (const [selectedEffect, dependencies] of [
        [selected, []],
        [selected, [{ ...parentState, itemKey: 'decoy-item' }]],
        [selected, [wrongTenant]],
        [selected, [{ ...parentState, state: 'planned' as const }]],
        [yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)(withoutDependency), [parentState]],
      ] as const) {
        const { exit, h } = yield* resolutionOf(selectedEffect, dependencies);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(h.resolvedEffects).toHaveLength(0);
        expect(h.requests).toHaveLength(0);
      }
    }),
  );

  suite.effect('refuses a text whose Variant create is missing and a text that already names an owner target', () =>
    Effect.gen(function* refusesFacts() {
      const missing = yield* resolutionOf(factsEffectOf([variantParent]), [parentState]);
      expect(Exit.isFailure(missing.exit)).toBe(true);
      expect(missing.h.resolvedEffects).toHaveLength(0);
      const targeted = factsEffectOf();
      const withTarget = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
        ...targeted,
        ref: { ...targeted.ref, originalTarget: variantRef },
      });
      const refused = yield* resolutionOf(withTarget, [parentState]);
      expect(Exit.isFailure(refused.exit)).toBe(true);
      expect(refused.h.resolvedEffects).toHaveLength(0);
    }),
  );
});

const provisionOperation = {
  entrypointKey: 'commerce.inventory.provision-source-stock-item',
  moduleId: 'commerce.inventory',
  schemaVersion: '1',
};
const provisionEffectOf = () => {
  const provision = dependentEffect(
    {
      _tag: 'ProvisionSourceStockItem',
      itemKey: 'unseen-SKU',
      source: provisioningSource,
    },
    provisionOperation,
  );
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...provision,
    itemId: '10000000-0000-4000-8000-000000000071',
    ref: { ...provision.ref, effectId: '10000000-0000-4000-8000-000000000072' },
  });
};
const provisionPlan = (provision: SymmyPinnedEffect) =>
  Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
    items: [
      { effects: [effect], itemId: effect.itemId, itemKey: 'product-item' },
      { effects: [provision], itemId: provision.itemId, itemKey: 'provision-item' },
    ],
  });

it.layer(NodeCrypto.layer)('Symmy source-supplied Category assignment', (suite) => {
  const categoryRef = {
    ...productRef,
    resourceId: '10000000-0000-4000-8000-000000000091',
    resourceType: 'commerce.catalog.product-category',
  };
  const operation = {
    entrypointKey: 'commerce.catalog.add-product-category-assignment',
    moduleId: 'commerce.catalog',
    schemaVersion: '1',
  };
  const sourceEffect = () => {
    const selected = dependentEffect(
      {
        _tag: 'AddProductCategoryAssignment',
        payload: { categoryRef, reason: SYMMY_PRODUCT_REASON },
      },
      operation,
    );
    return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...selected,
      itemId: '10000000-0000-4000-8000-000000000071',
      ref: { ...selected.ref, effectId: '10000000-0000-4000-8000-000000000072' },
    });
  };

  for (const changed of [true, false]) {
    suite.effect(`preserves native assignment disposition and recovers without write authority: ${changed}`, () => {
      const original = sourceEffect();
      const h = harness(false, original);
      const writes: Request[] = [];
      const reads: Request[] = [];
      const response = { assignmentRevision: 1, categoryRef, changed, productRef };
      const fetch: typeof globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        if (request.url.includes('add-product-category-assignment')) {
          (request.url.includes('/reads/') ? reads : writes).push(request);
          return Promise.resolve(Response.json(response));
        }
        return h.fetch(request);
      };
      return h.provide(
        Effect.gen(function* assignmentAndRecovery() {
          const adapter = yield* h.adapter;
          const input = { ...h.input, acceptedPlan: provisionPlan(original), dependencies: [parentState] };
          expect((yield* adapter.execute(input)).status).toBe(changed ? 'accepted_change' : 'accepted_no_change');
          const [resolved] = h.resolvedEffects;
          assert.isDefined(resolved);
          expect(Schema.is(Schema.TaggedStruct('CatalogAddProductCategoryAssignment', {}))(resolved.intent)).toBe(true);
          expect(resolved.intent).toMatchObject({
            payload: { categoryRef, productRef, reason: SYMMY_PRODUCT_REASON },
          });
          const proof = yield* originalProof({ ...input, effect: resolved });
          expect(
            yield* adapter.recover({ ...proof, canExecuteNewEffects: false, originalInvocationId: invocationId }),
          ).toMatchObject({
            outcome: { status: changed ? 'accepted_change' : 'accepted_no_change' },
            status: 'settled',
          });
          expect(writes).toHaveLength(1);
          expect(reads).toHaveLength(1);
          expect(writes[0]?.headers.get('idempotency-key')).toBe(original.ref.effectId);
          const tampered = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
            ...resolved,
            intent: {
              _tag: 'CatalogAddProductCategoryAssignment',
              payload: {
                categoryRef: { ...categoryRef, resourceId: productId },
                productRef,
                reason: SYMMY_PRODUCT_REASON,
              },
            },
          });
          expect(Exit.isFailure(yield* Effect.exit(adapter.recover({ ...proof, effect: tampered })))).toBe(true);
          expect(reads).toHaveLength(1);
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch)),
      );
    });
  }

  suite.effect(
    'requires the named Product receipt and rejects a foreign source Category before any owner request',
    () =>
      Effect.gen(function* categoryAuthority() {
        const original = sourceEffect();
        const foreign = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...original,
          intent: {
            _tag: 'CatalogProductDependentEffect',
            parent: productParent,
            request: {
              _tag: 'AddProductCategoryAssignment',
              payload: { categoryRef: { ...categoryRef, tenantId: productId }, reason: SYMMY_PRODUCT_REASON },
            },
          },
        });
        for (const [selected, dependencies] of [
          [original, []],
          [foreign, [parentState]],
        ] as const) {
          const h = harness(false, selected);
          yield* h.provide(
            Effect.gen(function* rejectUnprovenAssignment() {
              const adapter = yield* h.adapter;
              expect(
                Exit.isFailure(
                  yield* Effect.exit(
                    adapter.execute({
                      ...h.input,
                      acceptedPlan: provisionPlan(selected),
                      dependencies,
                    }),
                  ),
                ),
              ).toBe(true);
              expect(h.requests).toEqual([]);
              expect(h.resolvedEffects).toEqual([]);
            }),
          );
        }
      }),
  );

  suite.effect('recovers a lost assignment ACK and rejects unrelated, absent and forbidden owner receipts', () => {
    const original = sourceEffect();
    const h = harness(false, original);
    let writes = 0;
    let wrongReceipt = false;
    let recoveryStatus = 200;
    const fetch: typeof globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes('/actions/add-product-category-assignment')) {
        writes += 1;
        return Promise.reject(new Error('committed ACK lost'));
      }
      if (request.url.includes('/reads/add-product-category-assignment-recovery')) {
        if (recoveryStatus !== 200) {
          return Promise.resolve(
            Response.json(
              {
                _tag:
                  recoveryStatus === 404
                    ? 'AddProductCategoryAssignmentRecoveryNotFoundProblem'
                    : 'AddProductCategoryAssignmentRecoveryForbiddenProblem',
                detail: 'The exact original receipt cannot be released',
                status: recoveryStatus,
                title: 'Receipt unavailable',
                type: 'https://ontos.dev/problems/receipt-unavailable',
              },
              { headers: { 'content-type': 'application/problem+json' }, status: recoveryStatus },
            ),
          );
        }
        return Promise.resolve(
          Response.json({
            assignmentRevision: 1,
            categoryRef: wrongReceipt ? { ...categoryRef, resourceId: productId } : categoryRef,
            changed: true,
            productRef,
          }),
        );
      }
      return h.fetch(request);
    };
    return h.provide(
      Effect.gen(function* lostAssignmentAck() {
        const adapter = yield* h.adapter;
        const input = { ...h.input, acceptedPlan: provisionPlan(original), dependencies: [parentState] };
        expect(Exit.isFailure(yield* Effect.exit(adapter.execute(input)))).toBe(true);
        const [resolved] = h.resolvedEffects;
        assert.isDefined(resolved);
        const proof = yield* originalProof({ ...input, effect: resolved });
        expect(yield* adapter.recover({ ...proof, canExecuteNewEffects: false })).toMatchObject({
          outcome: { status: 'accepted_change' },
          status: 'settled',
        });
        wrongReceipt = true;
        expect(Exit.isFailure(yield* Effect.exit(adapter.recover(proof)))).toBe(true);
        for (const status of [404, 403]) {
          recoveryStatus = status;
          expect(Exit.isFailure(yield* Effect.exit(adapter.recover(proof)))).toBe(true);
        }
        expect(writes).toBe(1);
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch)),
    );
  });

  for (const [status, code, tag, expected] of [
    [403, 'action_permission_denied', 'Forbidden', 'denied'],
    [404, 'category_not_found', 'NotFound', 'unresolved'],
    [409, 'category_reference_conflict', 'Conflict', 'conflict'],
    [422, 'action_policy_denied', 'Ineligible', 'invalid'],
  ] as const) {
    suite.effect(`never accepts a native assignment refusal: ${status}`, () => {
      const original = sourceEffect();
      const h = harness(false, original);
      const fetch: typeof globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        return request.url.includes('/actions/add-product-category-assignment')
          ? Promise.resolve(
              Response.json(
                {
                  _tag: `AddProductCategoryAssignmentAction${tag}Problem`,
                  code,
                  detail: 'Explicit native refusal',
                  status,
                  title: 'Refused',
                  type: 'https://ontos.dev/problems/refused',
                },
                { headers: { 'content-type': 'application/problem+json' }, status },
              ),
            )
          : h.fetch(request);
      };
      return h.provide(
        Effect.gen(function* nativeRefusal() {
          const adapter = yield* h.adapter;
          expect(
            (yield* adapter.execute({ ...h.input, acceptedPlan: provisionPlan(original), dependencies: [parentState] }))
              .status,
          ).toBe(expected);
          expect(h.receipts).toEqual([]);
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch)),
      );
    });
  }
});

it.layer(NodeCrypto.layer)(
  'Symmy committed Catalog selection provisions Inventory through its public owner Action',
  (suite) => {
    for (const stage of ['fresh-gateway', 'machine-context', 'record-owner-request', 'success'] as const) {
      suite.effect(`reports the first provisioning pre-dispatch boundary: ${stage}`, () => {
        const h = harness(false, provisionEffectOf());
        const entries: unknown[] = [];
        const original = symmyJobWorkerUnavailable(new Error('private-provisioning-cause'));
        const fetch: typeof globalThis.fetch = (input, init) => {
          const request = new Request(input, init);
          if (
            request.url.includes('/auth/delegated/gateway-context') &&
            (stage === 'fresh-gateway' || stage === 'machine-context')
          ) {
            return request
              .clone()
              .json()
              .then(Schema.decodeUnknownSync(GatewayDelegatedContextRequestSchema))
              .then((query) => {
                if (query.audience !== 'inventory') {
                  return h.fetch(request);
                }
                return stage === 'fresh-gateway'
                  ? Response.json({ detail: 'private-gateway-cause' }, { status: 503 })
                  : Response.json({
                      apiBaseUrl: '/inventory-api',
                      compositionRevision,
                      expiresAt: 1_700_000_300,
                      token: 'private-gateway-token',
                    });
              });
          }
          return h.fetch(request);
        };
        return h.provide(
          Effect.gen(function* provisioningBoundary() {
            const adapter = yield* h.adapter;
            const exit = yield* Effect.exit(
              adapter.execute({
                ...h.input,
                acceptedPlan: provisionPlan(h.input.effect),
                dependencies: [parentState],
                inventoryBackendId: 'native-backend-A',
                recordOwnerRequest:
                  stage === 'record-owner-request' ? () => Effect.fail(original) : h.input.recordOwnerRequest,
              }),
            );
            expect(h.resolvedEffects).toHaveLength(1);
            expect(entries).toContainEqual({
              effectId: h.input.effect.ref.effectId,
              operation: 'InventoryProvision',
              stage: 'target-validation',
              status: 'succeeded',
            });
            const failures = entries.filter(Schema.is(Schema.Struct({ status: Schema.Literal('failed') })));
            if (stage === 'success' && Exit.isSuccess(exit)) {
              expect(exit.value.status).toBe('accepted_change');
              expect(failures).toEqual([]);
              expect(h.events).toContain('owner-write');
              expect(h.events.indexOf(`executor:${executorId}`)).toBeLessThan(h.events.indexOf('owner-write'));
            } else if (stage !== 'success' && Exit.isFailure(exit)) {
              const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
              expect(error).toMatchObject({ code: 'symmy_job_worker_unavailable' });
              if (stage === 'record-owner-request') {
                expect(error).toBe(original);
              }
              expect(failures).toEqual([
                {
                  effectId: h.input.effect.ref.effectId,
                  operation: 'InventoryProvision',
                  stage,
                  status: 'failed',
                },
              ]);
              expect(h.events).not.toContain('owner-write');
              expect(h.events).not.toContain(`executor:${executorId}`);
            } else {
              assert.fail(`The ${stage} boundary changed its original execution result`);
            }
            expect(JSON.stringify(entries)).not.toContain('private-');
            expect(JSON.stringify(entries)).not.toContain('assertion-');
            expect(JSON.stringify(entries)).not.toContain('unseen-SKU');
          }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.provideContext(preDispatchLogs(entries))),
        );
      });
    }

    suite.effect('hashes reordered locations exactly as the native Inventory HTTP client sends them', () => {
      const h = harness(false, provisionEffectOf());
      return h.provide(
        Effect.gen(function* canonicalProvisioningHash() {
          const input = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemInputSchema)({
            catalogSelection: { productRef, variantRef },
            exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' },
            expectedPolicy: {
              ...provisioningSource,
              locations: [
                {
                  locationKey: 'warehouse-2',
                  stockLocationRef: provisionRef('stock-location', '10000000-0000-4000-8000-000000000067'),
                },
                ...provisioningSource.locations,
              ],
            },
            itemKey: 'unseen-SKU',
            policyRef: provisioningSource.policyRef,
          });
          const principal = { principalId: executorId, tenantId };
          const intent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[15])({
            _tag: 'InventoryProvision',
            payload: input,
            source: provisioningSource,
          });
          const hashes: string[] = [];
          for (const payload of [
            input,
            {
              ...input,
              expectedPolicy: {
                ...input.expectedPolicy,
                locations: EffectArray.reverse(input.expectedPolicy.locations),
              },
            },
          ]) {
            hashes.push(yield* prepareSymmyCatalogPricingInventoryRequestHash({ ...intent, payload }, principal));
            yield* executeProvisionSourceStockItemWithAuthorization(payload, 'assertion', 'provision-test', {
              baseUrl: 'https://inventory.test/inventory-api',
              compositionRevision,
              idempotencyKey: 'provision-test',
            });
          }
          const writes = h.requests.filter((request) => request.url.includes('/actions/provision-source-stock-item'));
          expect(writes).toHaveLength(2);
          for (const request of writes) {
            const wire: unknown = yield* Effect.promise(() => request.clone().json());
            const normalizedPayload = yield* Schema.encodeEffect(ProvisionSourceStockItemPayloadSchema)(
              yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)(wire),
            );
            expect(wire).toEqual(normalizedPayload);
            expect(
              computeActionRequestHash({
                actionKey: provisionOperation.entrypointKey,
                normalizedPayload,
                owningModuleKey: provisionOperation.moduleId,
                principal,
                schemaVersion: provisionOperation.schemaVersion,
                target: {},
              }),
            ).toBe(hashes[0]);
          }
          expect(hashes[1]).toBe(hashes[0]);
        }),
      );
    });

    suite.effect(
      'pins the receipt-selected Product and Variant, never the planned UUIDs, before the native provisioning call',
      () => {
        const h = harness(false, provisionEffectOf());
        return h.provide(
          Effect.gen(function* test() {
            const adapter = yield* h.adapter;
            const outcome = yield* adapter.execute({
              ...h.input,
              acceptedPlan: provisionPlan(h.input.effect),
              dependencies: [parentState],
              inventoryBackendId: 'native-backend-A',
            });
            expect(outcome.status).toBe('accepted_change');
            const [resolved] = h.resolvedEffects;
            expect(resolved?.ref.originalTarget).toEqual(provisioningSource.policyRef);
            expect(Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[15])(resolved?.intent)).toBe(true);
            expect(resolved?.intent).toMatchObject({
              payload: {
                catalogSelection: { productRef, variantRef },
                exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' },
                expectedPolicy: {
                  customerConfigurationId: provisioningSource.customerConfigurationId,
                  externalScope: provisioningSource.externalScope,
                  issuer: provisioningSource.issuer,
                  locations: provisioningSource.locations,
                  namespace: provisioningSource.namespace,
                  unitRef: provisioningSource.unitRef,
                },
                itemKey: 'unseen-SKU',
                policyRef: provisioningSource.policyRef,
              },
            });
            expect(h.events.indexOf('resolved-target')).toBeLessThan(h.events.indexOf('owner-write'));
            const gateways = yield* gatewayRequestsFor(h.requests);
            expect(gateways[0]).toMatchObject({ audience: 'inventory' });
          }),
        );
      },
    );

    suite.effect(
      'recovers an interrupted committed provisioning from the exact receipt without another write or target resolution',
      () => {
        const h = harness(false, provisionEffectOf());
        return h.provide(
          Effect.gen(function* test() {
            const adapter = yield* h.adapter;
            const first = yield* Effect.exit(
              adapter.execute({
                ...h.input,
                acceptedPlan: provisionPlan(h.input.effect),
                dependencies: [parentState],
                inventoryBackendId: 'native-backend-A',
                recordInvocationId: () => Effect.fail(symmyJobWorkerUnavailable()),
              }),
            );
            expect(Exit.isFailure(first)).toBe(true);
            const [resolved] = h.resolvedEffects;
            assert.isDefined(resolved);
            const native = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[15])(
              resolved.intent,
            );
            const requestHash = yield* prepareSymmyCatalogPricingInventoryRequestHash(native, {
              principalId: executorId,
              tenantId,
            });
            const recovered = yield* adapter.recover({
              ...h.input,
              acceptedPlan: provisionPlan(h.input.effect),
              dependencies: [parentState],
              effect: resolved,
              inventoryBackendId: 'native-backend-A',
              originalAuthContextRef: authContextRef,
              originalExecutorPrincipalId: executorId,
              originalInvocationId: invocationId,
              originalRequestHash: requestHash,
            });
            expect(recovered.status).toBe('settled');
            expect(
              h.requests.filter((request) => request.url.includes('/actions/provision-source-stock-item')),
            ).toHaveLength(1);
            expect(
              h.requests.filter((request) => request.url.includes('/reads/source-stock-item-provisioning-receipt')),
            ).toHaveLength(1);
            expect(h.resolvedEffects).toHaveLength(1);
          }),
        );
      },
    );

    suite.effect('refuses corrupted resumed provisioning before a write or receipt read', () => {
      const h = harness(false, provisionEffectOf());
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          const acceptedPlan = provisionPlan(h.input.effect);
          yield* adapter.execute({
            ...h.input,
            acceptedPlan,
            dependencies: [parentState],
            inventoryBackendId: 'native-backend-A',
          });
          const [resolved] = h.resolvedEffects;
          assert.isDefined(resolved);
          const intent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[15])(
            resolved.intent,
          );
          const changedVariant = { ...variantRef, resourceId: '10000000-0000-4000-8000-000000000099' };
          const corruptions = [
            { ...intent, payload: { ...intent.payload, itemKey: 'other-SKU' } },
            { ...intent, source: { ...intent.source, externalScope: 'other-scope' } },
            {
              ...intent,
              payload: {
                ...intent.payload,
                policyRef: { ...intent.payload.policyRef, resourceId: changedVariant.resourceId },
              },
            },
            { ...intent, payload: { ...intent.payload, catalogSelection: { productRef, variantRef: changedVariant } } },
            {
              ...intent,
              payload: { ...intent.payload, expectedPolicy: { ...intent.payload.expectedPolicy, namespace: 'other' } },
            },
            {
              ...intent,
              payload: {
                ...intent.payload,
                expectedPolicy: {
                  ...intent.payload.expectedPolicy,
                  unitRef: { ...intent.payload.expectedPolicy.unitRef, resourceId: changedVariant.resourceId },
                },
              },
            },
            {
              ...intent,
              payload: {
                ...intent.payload,
                expectedPolicy: {
                  ...intent.payload.expectedPolicy,
                  locations: intent.payload.expectedPolicy.locations.map((location) => ({
                    ...location,
                    locationKey: 'other-location',
                  })),
                },
              },
            },
            {
              ...intent,
              payload: {
                ...intent.payload,
                exactSelectionMeaning: { ...intent.payload.exactSelectionMeaning, id: 'catalog-variant:other' },
              },
            },
          ];
          for (const corrupted of corruptions) {
            const changed = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
              ...resolved,
              intent: corrupted,
            });
            const input = {
              ...h.input,
              acceptedPlan,
              dependencies: [parentState],
              effect: changed,
              inventoryBackendId: 'native-backend-A',
              originalAuthContextRef: authContextRef,
              originalExecutorPrincipalId: executorId,
              originalInvocationId: invocationId,
              originalRequestHash: 'a'.repeat(64),
            };
            const before = h.requests.length;
            expect(Exit.isFailure(yield* Effect.exit(adapter.execute(input)))).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(adapter.recover(input)))).toBe(true);
            expect(h.requests).toHaveLength(before);
          }
          const missingParent = {
            ...h.input,
            acceptedPlan,
            dependencies: [],
            effect: resolved,
            inventoryBackendId: 'native-backend-A',
          };
          expect(Exit.isFailure(yield* Effect.exit(adapter.execute(missingParent)))).toBe(true);
        }),
      );
    });

    suite.effect('rechecks the named further Variant receipt on resumed provisioning', () => {
      const base = provisionEffectOf();
      const original = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
        ...base,
        dependsOn: [productParent, variantParent],
        intent: { ...base.intent, variantParent },
      });
      const acceptedPlan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
        items: [
          { effects: [effect], itemId: effect.itemId, itemKey: 'product-item' },
          { effects: [dependentVariantEffect], itemId: dependentVariantEffect.itemId, itemKey: 'variant-item' },
          { effects: [original], itemId: original.itemId, itemKey: 'provision-item' },
        ],
      });
      const h = harness(false, original);
      return h.provide(
        Effect.gen(function* test() {
          const adapter = yield* h.adapter;
          yield* adapter.execute({
            ...h.input,
            acceptedPlan,
            dependencies: [parentState, variantParentState],
            inventoryBackendId: 'native-backend-A',
          });
          const [resolved] = h.resolvedEffects;
          assert.isDefined(resolved);
          expect(resolved.intent).toMatchObject({
            payload: { catalogSelection: { productRef, variantRef: furtherVariantRef } },
          });
          const wrongReceipt = {
            ...variantParentState,
            ownerReceipt: Option.some(
              yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[1])({
                _tag: 'VariantCreated',
                productRef,
                variantRef,
              }),
            ),
          };
          const before = h.requests.length;
          const exit = yield* Effect.exit(
            adapter.execute({
              ...h.input,
              acceptedPlan,
              dependencies: [parentState, wrongReceipt],
              effect: resolved,
              inventoryBackendId: 'native-backend-A',
            }),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          expect(h.requests).toHaveLength(before);
        }),
      );
    });

    suite.effect('refuses a missing Catalog commit or a foreign selected backend before Inventory sees a call', () =>
      Effect.gen(function* test() {
        for (const dependencies of [[], [parentState]]) {
          const h = harness(false, provisionEffectOf());
          yield* h.provide(
            Effect.gen(function* refusal() {
              const adapter = yield* h.adapter;
              const exit = yield* Effect.exit(
                adapter.execute({
                  ...h.input,
                  acceptedPlan: provisionPlan(h.input.effect),
                  dependencies,
                  inventoryBackendId: 'foreign-backend',
                }),
              );
              expect(Exit.isFailure(exit)).toBe(true);
              expect(h.requests).toHaveLength(0);
            }),
          );
        }
      }),
    );
  },
);

const readinessState = (effectKey: string, receipt: typeof Schema.Json.Type) => ({
  ...parentState,
  effect: Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({ ...effect, effectKey }),
  ownerReceipt: Option.some(Schema.decodeUnknownSync(SymmyCatalogPricingInventoryReceiptSchema)(receipt)),
});

const readinessCreatePlan = () => {
  const readiness = dependentEffect(
    {
      _tag: 'CatalogReadiness',
      divisible: false,
      evidenceRefs: ['symmy-product:source'],
      kind: 'AXIS_FREE_UNTYPED',
      locale: 'cs-CZ',
      name: 'Internal Product',
      step: 'AXES',
      unitRef,
    },
    {
      entrypointKey: 'commerce.catalog.govern-variant-axes',
      moduleId: 'commerce.catalog',
      schemaVersion: '1',
    },
  );
  return provisionPlan(
    Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...readiness,
      itemId: '10000000-0000-4000-8000-000000000071',
      ref: { ...readiness.ref, effectId: '10000000-0000-4000-8000-000000000072' },
    }),
  );
};

const readinessNameFixture = () => {
  const dependencies = [
    readinessState(productParent.effectKey, {
      _tag: 'ProductCreated',
      actionInvocationId: invocationId,
      initialVariantRef: variantRef,
      productRef,
      productRevision: 1,
      variantRevision: 1,
    }),
    readinessState('readiness-axes', { _tag: 'ReadinessAxes', axisRevision: 1 }),
    readinessState('readiness-confirm', { _tag: 'ReadinessVariant', variantRevision: 2 }),
  ];
  const original = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...dependentEffect(
      {
        _tag: 'CatalogReadiness',
        divisible: false,
        evidenceRefs: ['symmy-product:source'],
        kind: 'AXIS_FREE_UNTYPED',
        locale: 'cs-CZ',
        name: 'Fallback',
        step: 'NAME',
        unitRef,
      },
      productFactsOperation,
    ),
    dependsOn: dependencies.map(({ effect: parent }) => ({
      effectKey: parent.effectKey,
      itemKey: productParent.itemKey,
    })),
    effectKey: 'readiness-name',
    ref: { ...effect.ref, effectId: '10000000-0000-4000-8000-000000000072', operation: productFactsOperation },
  });
  const acceptedPlan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
    items: [
      {
        effects: [
          ...dependencies.map(({ effect: entry }, index) => ({
            ...entry,
            ref: { ...entry.ref, effectId: `10000000-0000-4000-8000-00000000008${index}` },
          })),
          original,
        ],
        itemId: original.itemId,
        itemKey: productParent.itemKey,
      },
    ],
  });
  return { acceptedPlan, dependencies, original };
};

const draftReplayFixture = Effect.fn('CpiAdapterFixture.draftReplay')(function* draftReplay() {
  const currentCreateInvocationId = '10000000-0000-4000-8000-0000000000ee';
  const request = {
    classification: { kind: 'INDEPENDENT_PRODUCT' },
    description: 'Nový popis z ABRY',
    name: 'Přejmenovaný vrut z ABRY',
    reason: SYMMY_PRODUCT_REASON,
    sourceCorrelation: { ...sourceCorrelation, sourceOccurrenceId: 'draft-reimport-occurrence' },
    variantId,
  };
  const create = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
    ...effect,
    intent: { _tag: 'CatalogCreateProduct', payload: request },
    ref: {
      ...effect.ref,
      occurrence: { ...effect.ref.occurrence, occurrenceId: request.sourceCorrelation.sourceOccurrenceId },
    },
  });
  const { CatalogCreateProduct } = SymmyCatalogPricingInventoryIntentSchema.pipe(Schema.toTaggedUnion('_tag')).cases;
  const native = yield* Schema.decodeUnknownEffect(CatalogCreateProduct)(create.intent);
  const { payload: sourceProduct } = native;
  const requestHash = yield* prepareSymmyCatalogPricingInventoryRequestHash(native, {
    principalId: executorId,
    tenantId,
  });
  const parent = {
    ...(yield* Schema.decodeUnknownEffect(SymmyExecutionEffectStateSchema)({
      effect: create,
      outcome: { effectId, originalStatus: 'accepted_change', owner: 'commerce.catalog', status: 'duplicate' },
      ownerAuthContextRef: authContextRef,
      ownerExecutorPrincipalId: executorId,
      ownerInvocationId: currentCreateInvocationId,
      ownerReceipt: {
        _tag: 'ProductCreated',
        actionInvocationId: invocationId,
        initialVariantRef: variantRef,
        productRef,
        productRevision: 1,
        variantRevision: 1,
      },
      ownerRequestHash: requestHash,
      state: 'settled',
      version: 1,
    })),
    itemKey: productParent.itemKey,
  };
  const plan = readinessCreatePlan();
  const original = plan.items
    .flatMap(({ effects }) => effects)
    .find(({ ref }) => ref.operation.entrypointKey === 'commerce.catalog.govern-variant-axes');
  assert.isDefined(original);
  const acceptedPlan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
    ...plan,
    items: plan.items.map((item) => (item.itemKey === productParent.itemKey ? { ...item, effects: [create] } : item)),
  });
  const readOriginalActionInvocation: SymmyEffectAdapterInput['readOriginalActionInvocation'] = (query) =>
    Effect.succeed(
      query.actionKey === create.ref.operation.entrypointKey &&
        query.idempotencyKey === create.ref.effectId &&
        query.originalPrincipalId === executorId &&
        query.requestHash === requestHash
        ? Option.some({ actionInvocationId: currentCreateInvocationId, status: 'succeeded' })
        : Option.none(),
    );
  return { acceptedPlan, currentCreateInvocationId, original, parent, readOriginalActionInvocation, sourceProduct };
});

const { CatalogReadinessAxes } = SymmyCatalogPricingInventoryIntentSchema.pipe(Schema.toTaggedUnion('_tag')).cases;
const axesPath = '/catalog-api/catalog/actions/govern-variant-axes';
const readDraftInvocation =
  (
    fixture: Effect.Success<ReturnType<typeof draftReplayFixture>>,
    requests: readonly Request[],
  ): SymmyEffectAdapterInput['readOriginalActionInvocation'] =>
  (query) => {
    if (query.actionKey !== fixture.original.ref.operation.entrypointKey) {
      return fixture.readOriginalActionInvocation(query);
    }
    const sent = requests.find(
      (request) =>
        new URL(request.url).pathname === axesPath && request.headers.get('idempotency-key') === query.idempotencyKey,
    );
    if (
      sent === undefined ||
      query.idempotencyKey !== fixture.original.ref.effectId ||
      query.originalPrincipalId !== executorId
    ) {
      return Effect.succeed(Option.none());
    }
    return Effect.gen(function* readAxesInvocation() {
      const body = yield* Effect.promise(() => sent.clone().text());
      const payload = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CatalogReadinessAxes.fields.payload))(
        body,
      );
      const axes = CatalogReadinessAxes.make({ payload });
      const hash = yield* prepareSymmyCatalogPricingInventoryRequestHash(axes, { principalId: executorId, tenantId });
      return hash === query.requestHash
        ? Option.some({ actionInvocationId: '10000000-0000-4000-8000-0000000000ef', status: 'succeeded' })
        : Option.none();
    }).pipe(Effect.orDie);
  };

const ownerDispositionsScenario = Effect.gen(function* ownerDispositions() {
  const parent = {
    ...parentState,
    ownerReceipt: Option.some(
      yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0])({
        _tag: 'ProductCreated',
        actionInvocationId: invocationId,
        initialVariantRef: variantRef,
        productRef,
        productRevision: 1,
        variantRevision: 1,
      }),
    ),
  };
  const dependencies = [
    parent,
    readinessState('readiness-axes', { _tag: 'ReadinessAxes', axisRevision: 1 }),
    readinessState('readiness-confirm', { _tag: 'ReadinessVariant', variantRevision: 2 }),
    readinessState('readiness-activate', { _tag: 'ReadinessProduct', productRevision: 2 }),
  ];
  for (const changed of [true, false]) {
    const cases = [
      {
        action: 'confirm-variant-combination',
        response: {
          changed,
          combinationAxisRevision: 1,
          combinationKey: 'a'.repeat(64),
          variant: result.product.variants[0],
          variantRevision: 2,
        },
        step: 'CONFIRM',
      },
      {
        action: 'set-product-unit-target-divisibility',
        response: {
          changed,
          ruleRevision: { revision: 1, rounding: 'UP', step: '1', unit: unitRef },
          unit: unitRef,
        },
        step: 'UNIT',
      },
      {
        action: 'decide-product-type-unnecessary',
        response: { changed, decisionRevision: 1, decisionState: 'CONFIRMED', productRef },
        step: 'UNTYPED',
      },
    ] as const;
    for (const { action, response, step } of cases) {
      const original = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
        ...dependentEffect(
          {
            _tag: 'CatalogReadiness',
            divisible: false,
            evidenceRefs: ['symmy-product:source'],
            kind: 'AXIS_FREE_UNTYPED',
            locale: 'cs-CZ',
            name: 'Real source name',
            step,
            unitRef,
          },
          { entrypointKey: `commerce.catalog.${action}`, moduleId: 'commerce.catalog', schemaVersion: '1' },
        ),
        dependsOn: [
          productParent,
          ...['readiness-axes', 'readiness-confirm', 'readiness-activate'].map((effectKey) => ({
            effectKey,
            itemKey: productParent.itemKey,
          })),
        ],
        itemId: '10000000-0000-4000-8000-000000000071',
        ref: {
          ...effect.ref,
          effectId: '10000000-0000-4000-8000-000000000072',
          operation: {
            entrypointKey: `commerce.catalog.${action}`,
            moduleId: 'commerce.catalog',
            schemaVersion: '1',
          },
        },
      });
      const h = harness(
        false,
        original,
        productId,
        priceGroupA,
        false,
        undefined,
        undefined,
        undefined,
        priceGroupA,
        undefined,
        {
          action,
          recoveryResponse: { _tag: 'CurrentReceipt', result: response },
          response,
        },
      );
      yield* h.provide(
        Effect.gen(function* testDisposition() {
          const adapter = yield* h.adapter;
          const acceptedPlan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
            items: [
              {
                effects: [
                  effect,
                  ...['readiness-axes', 'readiness-confirm', 'readiness-activate'].map((effectKey, index) => ({
                    ...effect,
                    effectKey,
                    ref: { ...effect.ref, effectId: `10000000-0000-4000-8000-00000000008${index}` },
                  })),
                ],
                itemId: effect.itemId,
                itemKey: productParent.itemKey,
              },
              { effects: [original], itemId: original.itemId, itemKey: 'provision-item' },
            ],
          });
          const outcome = yield* adapter.execute({ ...h.input, acceptedPlan, dependencies });
          expect(outcome.status).toBe(changed ? 'accepted_change' : 'accepted_no_change');
          // Catalog proves the source binding of `sourceProduct` itself, so the step is one assertion and one call.
          expect(h.requests).toHaveLength(2);
          const [resolved] = h.resolvedEffects;
          assert.isDefined(resolved);
          const proof = yield* originalProof({ ...h.input, acceptedPlan, dependencies, effect: resolved });
          const recovered = yield* adapter.recover({
            ...proof,
            canExecuteNewEffects: false,
            originalInvocationId: invocationId,
          });
          expect(recovered).toMatchObject({
            outcome: { status: changed ? 'accepted_change' : 'accepted_no_change' },
            status: 'settled',
          });
          expect(h.events.filter((event) => event === 'owner-readiness')).toHaveLength(2);
          const { changed: _changed, ...withoutDisposition } = response;
          const historicalResult =
            'variantRevision' in withoutDisposition
              ? Struct.omit(withoutDisposition, ['variantRevision'])
              : withoutDisposition;
          const historical = harness(
            false,
            resolved,
            productId,
            priceGroupA,
            false,
            undefined,
            undefined,
            undefined,
            priceGroupA,
            undefined,
            {
              action,
              response: {
                _tag: 'HistoricalReceipt',
                executionProof: 'NOT_RECORDED',
                original: historicalResult,
              },
            },
          );
          yield* historical.provide(
            Effect.gen(function* historicalRecovery() {
              const historicalAdapter = yield* historical.adapter;
              const historicalProof = yield* originalProof({
                ...historical.input,
                acceptedPlan,
                dependencies,
                effect: resolved,
              });
              for (const canExecuteNewEffects of [false, true]) {
                const recoveredHistorical = yield* historicalAdapter.recover({
                  ...historicalProof,
                  canExecuteNewEffects,
                  originalInvocationId: invocationId,
                });
                expect(recoveredHistorical).toMatchObject({
                  outcome: { status: 'unresolved' },
                  status: 'settled',
                });
              }
              expect(historical.events).toEqual(['owner-readiness', 'owner-readiness']);
              expect(historical.requests.filter((request) => request.url.includes('/reads/'))).toHaveLength(2);
              expect(historical.requests.some((request) => request.url.includes('/actions/'))).toBe(false);
              expect(historical.receipts).toEqual([]);
              expect(historical.resolvedEffects).toEqual([]);
            }),
          );
        }),
      );
    }
  }
});

const ownerRevisionsScenario = Effect.gen(function* ownerRevisions() {
  const parent = {
    ...parentState,
    ownerReceipt: Option.some(
      yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0])({
        _tag: 'ProductCreated',
        actionInvocationId: invocationId,
        initialVariantRef: variantRef,
        productRef,
        productRevision: 4,
        variantRevision: 7,
      }),
    ),
  };
  const axes = readinessState('readiness-axes', { _tag: 'ReadinessAxes', axisRevision: 3 });
  const confirmed = readinessState('readiness-confirm', { _tag: 'ReadinessVariant', variantRevision: 8 });
  const activated = readinessState('readiness-activate', { _tag: 'ReadinessProduct', productRevision: 5 });
  const cases = [
    ['CONFIRM', 'confirm-variant-combination', { expectedAxisRevision: 3, expectedVariantRevision: 7 }],
    ['ACTIVATE', 'update-product', { expectedRevision: 4, targetLifecycle: 'ACTIVE' }],
    [
      'UNIT',
      'set-product-unit-target-divisibility',
      {
        divisible: false,
        expectedSources: {
          product: { resourceRef: productRef, revision: 5 },
          variant: { resourceRef: variantRef, revision: 8 },
        },
        target: {
          targetId: variantRef.resourceId,
          targetType: 'commerce.catalog.variant',
          tenantId,
          unit: unitRef,
        },
      },
    ],
    [
      'UNTYPED',
      'decide-product-type-unnecessary',
      {
        decisionState: 'CONFIRMED',
        expectedAxisRevision: 3,
        expectedDecisionRevision: 0,
        expectedProductRevision: 5,
        expectedValueRevisionTokens: [],
        expectedVariantRevisionTokens: [`${variantRef.resourceId}:8`],
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      },
    ],
  ] as const;
  for (const [step, action, expected] of cases) {
    const original = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
      ...effect,
      dependsOn: [
        productParent,
        ...['readiness-axes', 'readiness-confirm', 'readiness-activate'].map((effectKey) => ({
          effectKey,
          itemKey: productParent.itemKey,
        })),
      ],
      intent: {
        _tag: 'CatalogProductDependentEffect',
        parent: productParent,
        request: {
          _tag: 'CatalogReadiness',
          divisible: false,
          evidenceRefs: ['symmy-product:source'],
          kind: 'AXIS_FREE_UNTYPED',
          locale: 'cs-CZ',
          name: 'Real source name',
          step,
          unitRef,
        },
      },
      ref: {
        ...effect.ref,
        operation: {
          entrypointKey: `commerce.catalog.${action}`,
          moduleId: 'commerce.catalog',
          schemaVersion: '1',
        },
      },
    });
    const h = harness(false, original);
    yield* h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const exit = yield* Effect.exit(
          adapter.execute({
            ...h.input,
            dependencies: [parent, axes, confirmed, activated],
            recordResolvedEffect: (resolved) =>
              Effect.sync(() => h.resolvedEffects.push(resolved)).pipe(
                Effect.andThen(Effect.fail(symmyJobWorkerUnavailable())),
              ),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(h.resolvedEffects).toHaveLength(1);
        expect(h.resolvedEffects[0]?.intent).toMatchObject({
          payload: { ...expected, sourceProduct: { name: 'Internal Product', sourceCorrelation } },
        });
        expect(h.requests).toHaveLength(0);
      }),
    );
  }
});

it.layer(NodeCrypto.layer)('Symmy Product readiness', (suite) => {
  suite.effect('resumes a DRAFT reimport with original creation text and the fresh parent recovery authority', () =>
    Effect.gen(function* resumesDraftWithOriginalWitness() {
      const fixture = yield* draftReplayFixture();
      for (const description of [undefined, 'Původní popis při založení']) {
        const recoveredProduct = description === undefined ? result.product : { ...result.product, description };
        const h = harness(
          false,
          fixture.original,
          productId,
          priceGroupA,
          false,
          undefined,
          undefined,
          undefined,
          priceGroupA,
          undefined,
          { action: 'create-product', response: { ...result, initialVariantRevision: 1, product: recoveredProduct } },
        );
        yield* h.provide(
          Effect.gen(function* replay() {
            const adapter = yield* h.adapter;
            expect(
              (yield* adapter.execute({
                ...h.input,
                acceptedPlan: fixture.acceptedPlan,
                dependencies: [fixture.parent],
                readOriginalActionInvocation: readDraftInvocation(fixture, h.requests),
              })).status,
            ).toBe('accepted_change');
            const [resolved] = h.resolvedEffects;
            assert.isDefined(resolved);
            const { description: _description, name: _name, ...identity } = fixture.sourceProduct;
            const originalText = { ...identity, name: result.product.name };
            const sourceProduct = description === undefined ? originalText : { ...originalText, description };
            const pinned = yield* Schema.decodeUnknownEffect(CatalogReadinessAxes)(resolved.intent);
            expect(pinned.payload).toMatchObject({ expectedAxisRevision: 0, productRef });
            expect(pinned.payload.sourceProduct).toEqual(sourceProduct);
            const writes = h.requests.filter((request) => request.url.includes('/actions/'));
            expect(writes).toHaveLength(1);
            const [write] = writes;
            assert.isDefined(write);
            expect(new URL(write.url).pathname).toBe(axesPath);
            expect(yield* Effect.promise(() => write.clone().json())).toEqual(pinned.payload);
            const recoveries = h.requests.filter((request) => request.url.includes('/reads/create-product-recovery'));
            // One binding read, one creation-witness recovery and the write, each with its own gateway assertion.
            expect(recoveries).toHaveLength(1);
            expect(h.requests).toHaveLength(6);
            for (const recovery of recoveries) {
              expect(yield* Effect.promise(() => recovery.clone().json())).toEqual({
                invocationId: fixture.currentCreateInvocationId,
              });
            }
            const exchanges = yield* gatewayRequestsFor(h.requests);
            const recoverySubjects = exchanges
              .map(({ subject }) => subject)
              .filter(Schema.is(GatewayRegisteredRecoverySubjectSchema));
            expect(recoverySubjects).toHaveLength(recoveries.length);
            expect(recoverySubjects).toEqual(
              recoveries.map(() =>
                expect.objectContaining({
                  declarationKey: 'commerce.catalog.create-product-recovery.read',
                  originalActionKey: 'commerce.catalog.create-product',
                  originalIdempotencyKey: fixture.parent.effect.ref.effectId,
                  originalPrincipalId: executorId,
                  originalRequestHash: Option.getOrThrow(fixture.parent.ownerRequestHash ?? Option.none()),
                }),
              ),
            );
          }),
        );
      }
    }),
  );

  suite.effect('continues a Product a bulk call created under the id Catalog gave its item', () =>
    Effect.gen(function* continuesBulkCreate() {
      const fixture = yield* draftReplayFixture();
      const callInvocationId = fixture.currentCreateInvocationId;
      const { effectId: createEffectId } = fixture.parent.effect.ref;
      const ownerCall = yield* Schema.decodeUnknownEffect(SymmyOwnerCallSchema)({
        effectIds: [createEffectId],
        idempotencyKey: '10000000-0000-4000-8000-0000000000ca',
      });
      const receipt = {
        _tag: 'ProductCreated',
        initialVariantRef: variantRef,
        productRef,
        productRevision: 1,
        variantRevision: 1,
      };
      const parentOf = Effect.fn('CpiAdapterFixture.bulkParent')(function* bulkParent(
        status: 'accepted_change' | 'duplicate',
        ownerReceipt: Schema.Json,
      ) {
        const outcome = { effectId: createEffectId, owner: 'commerce.catalog' };
        const state = yield* Schema.decodeUnknownEffect(SymmyExecutionEffectStateSchema)({
          effect: fixture.parent.effect,
          outcome:
            status === 'duplicate' ? { ...outcome, originalStatus: 'accepted_change', status } : { ...outcome, status },
          ownerCall,
          ownerInvocationId: callInvocationId,
          ownerReceipt,
          state: 'settled',
          version: 1,
        });
        return { ...state, itemKey: fixture.parent.itemKey };
      });
      const run = Effect.fn('CpiAdapterFixture.runAfterBulkParent')(function* runAfter(
        parent: Effect.Success<ReturnType<typeof parentOf>>,
      ) {
        const h = harness(false, fixture.original);
        const exit = yield* h.provide(
          Effect.gen(function* continueProduct() {
            const adapter = yield* h.adapter;
            return yield* Effect.exit(
              adapter.execute({
                ...h.input,
                acceptedPlan: fixture.acceptedPlan,
                dependencies: [parent],
                readOriginalActionInvocation: readDraftInvocation(fixture, h.requests),
              }),
            );
          }),
        );
        return { exit, h };
      });
      const itemInvocationId = bulkOwnerActionItemInvocationId(callInvocationId, createEffectId);

      const created = yield* run(
        yield* parentOf('accepted_change', { ...receipt, actionInvocationId: itemInvocationId }),
      );
      expect(Exit.isSuccess(created.exit)).toBe(true);
      const [own] = created.h.resolvedEffects;
      assert.isDefined(own);
      expect((yield* Schema.decodeUnknownEffect(CatalogReadinessAxes)(own.intent)).payload.sourceProduct).toEqual(
        fixture.sourceProduct,
      );

      const creation = { description: 'Původní popis při založení', name: 'Původní vrut' };
      const resumed = yield* run(
        yield* parentOf('duplicate', { ...receipt, actionInvocationId: invocationId, creation }),
      );
      expect(Exit.isSuccess(resumed.exit)).toBe(true);
      const [draft] = resumed.h.resolvedEffects;
      assert.isDefined(draft);
      expect((yield* Schema.decodeUnknownEffect(CatalogReadinessAxes)(draft.intent)).payload.sourceProduct).toEqual({
        ...fixture.sourceProduct,
        ...creation,
      });
      expect(resumed.h.requests.filter(({ url }) => url.includes('/reads/create-product-recovery'))).toEqual([]);

      // The shared invocation of the call is no item's own, and a draft without its original text proves nothing.
      for (const parent of [
        yield* parentOf('accepted_change', { ...receipt, actionInvocationId: callInvocationId }),
        yield* parentOf('duplicate', { ...receipt, actionInvocationId: invocationId }),
      ]) {
        const refused = yield* run(parent);
        expect(Exit.isFailure(refused.exit)).toBe(true);
        expect(refused.h.requests.filter(({ url }) => url.includes('/actions/'))).toEqual([]);
      }
    }),
  );

  suite.effect('reads the creation witness of a resumed draft once for the readiness steps of one delivery', () =>
    Effect.gen(function* sharesWitness() {
      const fixture = yield* draftReplayFixture();
      const h = harness(
        false,
        fixture.original,
        productId,
        priceGroupA,
        false,
        undefined,
        undefined,
        undefined,
        priceGroupA,
        undefined,
        { action: 'create-product', response: { ...result, initialVariantRevision: 1 } },
      );
      yield* h.provide(
        Effect.gen(function* steps() {
          const adapter = yield* h.adapter;
          const stepIn = (context: ReturnType<typeof deliveryOf>) =>
            adapter
              .execute({
                ...inDelivery(h.input, context),
                acceptedPlan: fixture.acceptedPlan,
                dependencies: [fixture.parent],
                readOriginalActionInvocation: readDraftInvocation(fixture, h.requests),
              })
              .pipe(withClaim(context));
          const context = deliveryOf();
          yield* Effect.all([stepIn(context), stepIn(context)], { concurrency: 2 });
          // The binding, the saved creation and two writes: 12 requests before, 4 of them again for each further step.
          expect(h.requests).toHaveLength(8);
          yield* stepIn(deliveryOf('10000000-0000-4000-8000-000000000020'));
          expect(h.requests).toHaveLength(14);
        }),
      );
    }),
  );

  suite.effect('refuses DRAFT creation-witness recovery for a foreign invocation, Product, Variant or source', () =>
    Effect.gen(function* rejectsForeignDraftWitness() {
      const fixture = yield* draftReplayFixture();
      const otherId = '10000000-0000-4000-8000-0000000000ff';
      const originalResult = { ...result, initialVariantRevision: 1 };
      for (const recovered of [
        { ...originalResult, businessOriginalCreateInvocationId: otherId },
        { ...originalResult, product: { ...result.product, productRef: { ...productRef, resourceId: otherId } } },
        { ...originalResult, variantId: otherId },
        { ...originalResult, initialVariantRevision: 2 },
      ]) {
        const h = harness(
          false,
          fixture.original,
          productId,
          priceGroupA,
          false,
          undefined,
          undefined,
          undefined,
          priceGroupA,
          undefined,
          { action: 'create-product', response: recovered },
        );
        yield* h.provide(
          Effect.gen(function* rejectsRecoveredResult() {
            const adapter = yield* h.adapter;
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  adapter.execute({
                    ...h.input,
                    acceptedPlan: fixture.acceptedPlan,
                    dependencies: [fixture.parent],
                    readOriginalActionInvocation: fixture.readOriginalActionInvocation,
                  }),
                ),
              ),
            ).toBe(true);
            expect(h.requests.filter((request) => request.url.includes('/actions/'))).toEqual([]);
            expect(h.resolvedEffects).toEqual([]);
          }),
        );
      }
      const { CatalogCreateProduct } = SymmyCatalogPricingInventoryIntentSchema.pipe(
        Schema.toTaggedUnion('_tag'),
      ).cases;
      const create = yield* Schema.decodeUnknownEffect(CatalogCreateProduct)(fixture.parent.effect.intent);
      const wrongSource = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
        ...fixture.parent.effect,
        intent: {
          ...create,
          payload: {
            ...create.payload,
            sourceCorrelation: { ...fixture.sourceProduct.sourceCorrelation, recordId: 'foreign-source-record' },
          },
        },
        ref: {
          ...fixture.parent.effect.ref,
          occurrence: {
            ...fixture.parent.effect.ref.occurrence,
            record: { ...fixture.parent.effect.ref.occurrence.record, sourceRecordId: 'foreign-source-record' },
          },
        },
      });
      for (const parent of [
        { ...fixture.parent, effect: wrongSource },
        { ...fixture.parent, ownerAuthContextRef: Option.none() },
        { ...fixture.parent, ownerInvocationId: Option.none() },
        { ...fixture.parent, ownerRequestHash: Option.none() },
      ]) {
        const h = harness(false, fixture.original);
        yield* h.provide(
          Effect.gen(function* rejectsParentEvidence() {
            const adapter = yield* h.adapter;
            const exit = yield* Effect.exit(
              adapter.execute({
                ...h.input,
                acceptedPlan: fixture.acceptedPlan,
                dependencies: [parent],
                readOriginalActionInvocation: fixture.readOriginalActionInvocation,
              }),
            );
            expect(Exit.isFailure(exit)).toBe(true);
            expect(h.requests.filter((request) => request.url.includes('/actions/'))).toEqual([]);
            expect(h.requests.some((request) => request.url.includes('/reads/create-product-recovery'))).toBe(false);
            expect(h.resolvedEffects).toEqual([]);
          }),
        );
      }
    }),
  );

  suite.effect(
    'reports a retained SKU conflict by operation and effect without logging the item or owner detail',
    () => {
      const selected = skuEffectOf('PRIVATE-SKU');
      const h = harness(false, selected);
      const entries: unknown[] = [];
      const fetch: typeof globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        if (!request.url.endsWith('/actions/assign-sku')) {
          return h.fetch(request);
        }
        const problem = AssignSkuActionConflictProblemSchema.make({
          code: 'sku_action_conflict',
          detail: 'private-owner-detail',
          status: 409,
          title: 'Conflict',
          type: 'https://ontos.dev/problems/conflict',
        });
        return Promise.resolve(
          Response.json(Schema.encodeSync(AssignSkuActionConflictProblemSchema)(problem), {
            headers: { 'content-type': 'application/problem+json' },
            status: 409,
          }),
        );
      };
      return h.provide(
        Effect.gen(function* skuConflict() {
          const adapter = yield* h.adapter;
          const refusal = yield* adapter.execute({ ...h.input, dependencies: [parentState] });
          expect(refusal.status).toBe('conflict');
          expect(entries).toContainEqual({
            code: 'sku_action_conflict',
            effectId: selected.ref.effectId,
            operation: 'CatalogAssignVariantSku',
          });
          expect(JSON.stringify(entries)).not.toMatch(/PRIVATE-SKU|private-owner-detail/u);
          expect(h.receipts).toEqual([]);
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.provideContext(preDispatchLogs(entries))),
      );
    },
  );

  for (const code of GovernVariantAxesActionConflictProblemSchema.fields.code.literals) {
    suite.effect(`preserves the native axes conflict and records only its finite code: ${code}`, () => {
      const acceptedPlan = readinessCreatePlan();
      const selected = acceptedPlan.items
        .flatMap(({ effects }) => effects)
        .find(({ ref }) => ref.operation.entrypointKey === 'commerce.catalog.govern-variant-axes');
      assert.isDefined(selected);
      const h = harness(false, selected);
      const entries: unknown[] = [];
      const parent = {
        ...parentState,
        ownerReceipt: Option.some(
          Schema.decodeUnknownSync(SymmyCatalogPricingInventoryReceiptSchema.members[0])({
            _tag: 'ProductCreated',
            actionInvocationId: invocationId,
            initialVariantRef: variantRef,
            productRef,
            productRevision: 1,
            variantRevision: 1,
          }),
        ),
      };
      const fetch: typeof globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        if (!request.url.endsWith('/actions/govern-variant-axes')) {
          return h.fetch(request);
        }
        const problem = GovernVariantAxesActionConflictProblemSchema.make({
          code,
          detail: 'private-owner-detail',
          status: 409,
          title: 'Conflict',
          type: 'https://ontos.dev/problems/conflict',
        });
        return Promise.resolve(
          Response.json(Schema.encodeSync(GovernVariantAxesActionConflictProblemSchema)(problem), {
            headers: { 'content-type': 'application/problem+json' },
            status: 409,
          }),
        );
      };
      return h.provide(
        Effect.gen(function* nativeAxesConflict() {
          const adapter = yield* h.adapter;
          expect((yield* adapter.execute({ ...h.input, acceptedPlan, dependencies: [parent] })).status).toBe(
            'conflict',
          );
          expect(entries).toContainEqual({
            code,
            effectId: selected.ref.effectId,
            operation: 'CatalogReadinessAxes',
          });
          expect(JSON.stringify(entries)).not.toContain('private-owner-detail');
          expect(h.receipts).toEqual([]);
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.provideContext(preDispatchLogs(entries))),
      );
    });
  }

  suite.effect('settles old create snapshots without original revision evidence as unresolved, not ready', () =>
    Effect.gen(function* absentOriginalRevision() {
      const acceptedPlan = readinessCreatePlan();
      for (const replay of [false, true]) {
        const h = harness(replay);
        yield* h.provide(
          Effect.gen(function* test() {
            const adapter = yield* h.adapter;
            const outcome = yield* adapter.execute({ ...h.input, acceptedPlan });
            expect(outcome.status).toBe('unresolved');
            expect(h.receipts).toEqual([]);
            const recovered = yield* adapter.recover({ ...(yield* originalProof(h.input)), acceptedPlan });
            expect(recovered).toMatchObject({ outcome: { status: 'unresolved' }, status: 'settled' });
            expect(h.receipts).toEqual([]);
            expect(h.events).not.toContain('owner-readiness');
          }),
        );
      }
    }),
  );

  const newCoreId = '10000000-0000-4000-8000-000000000045';

  suite.effect(
    'settles the re-import of a Product that is already ACTIVE or RETIRED as a duplicate of its lifecycle',
    () =>
      Effect.gen(function* reimport() {
        for (const lifecycle of ['ACTIVE', 'RETIRED'] as const) {
          // The stored create result predates readiness: it carries no initialVariantRevision.
          const h = replayedCreate(currentProductWire(lifecycle, 3));
          yield* h.provide(
            Effect.gen(function* test() {
              const adapter = yield* h.adapter;
              const outcome = yield* adapter.execute({
                ...h.input,
                acceptedPlan: readinessCreatePlan(),
                readOriginalActionInvocation: () =>
                  Effect.succeed(Option.some({ actionInvocationId: newCoreId, status: 'succeeded' })),
              });
              expect(outcome.status).toBe('duplicate');
              expect(h.receipts).toEqual([
                {
                  _tag: 'ProductCreated',
                  actionInvocationId: invocationId,
                  initialVariantRef: variantRef,
                  lifecycle,
                  productRef,
                },
              ]);
            }),
          );
        }
      }),
  );

  suite.effect('keeps the re-import of a legacy draft without original revisions unresolved', () => {
    const h = replayedCreate();
    return h.provide(
      Effect.gen(function* legacyDraft() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({
          ...h.input,
          acceptedPlan: readinessCreatePlan(),
          readOriginalActionInvocation: () =>
            Effect.succeed(Option.some({ actionInvocationId: newCoreId, status: 'succeeded' })),
        });
        expect(outcome.status).toBe('unresolved');
        expect(h.receipts).toEqual([]);
      }),
    );
  });

  suite.effect('settles every readiness step of an ACTIVE Product unchanged without an owner call', () =>
    Effect.gen(function* activeReadiness() {
      const steps = [
        ['AXES', 'govern-variant-axes'],
        ['CONFIRM', 'confirm-variant-combination'],
        ['NAME', 'set-product-localized-facts'],
        ['ACTIVATE', 'update-product'],
        ['UNIT', 'set-product-unit-target-divisibility'],
        ['UNTYPED', 'decide-product-type-unnecessary'],
      ] as const;
      for (const lifecycle of ['ACTIVE', 'RETIRED'] as const) {
        const parent = readinessState(productParent.effectKey, {
          _tag: 'ProductCreated',
          actionInvocationId: invocationId,
          initialVariantRef: variantRef,
          lifecycle,
          productRef,
        });
        for (const [step, action] of steps) {
          const operation = {
            entrypointKey: `commerce.catalog.${action}`,
            moduleId: 'commerce.catalog',
            schemaVersion: '1',
          };
          const original = dependentEffect(
            {
              _tag: 'CatalogReadiness',
              divisible: false,
              evidenceRefs: ['symmy-product:source'],
              kind: 'AXIS_FREE_UNTYPED',
              locale: 'cs-CZ',
              name: 'Real source name',
              step,
              unitRef,
            },
            operation,
          );
          const h = harness(false, original);
          yield* h.provide(
            Effect.gen(function* test() {
              const adapter = yield* h.adapter;
              const outcome = yield* adapter.execute({ ...h.input, dependencies: [parent] });
              // Only the activation of a retired Product differs: an update never brings it back.
              expect(outcome.status).toBe(
                lifecycle === 'RETIRED' && step === 'ACTIVATE' ? 'conflict' : 'accepted_no_change',
              );
              expect(h.requests).toEqual([]);
              expect(h.receipts).toEqual([]);
              expect(h.resolvedEffects).toEqual([]);
            }),
          );
        }
      }
    }),
  );

  suite.effect('retains the authoritative original revisions on create dispatch and recovery', () => {
    const h = harness(
      false,
      effect,
      productId,
      priceGroupA,
      false,
      undefined,
      undefined,
      undefined,
      priceGroupA,
      undefined,
      { action: 'create-product', response: { ...result, initialVariantRevision: 7 } },
    );
    const acceptedPlan = readinessCreatePlan();
    return h.provide(
      Effect.gen(function* originalRevisions() {
        const adapter = yield* h.adapter;
        expect((yield* adapter.execute({ ...h.input, acceptedPlan })).status).toBe('accepted_change');
        const recovered = yield* adapter.recover({ ...(yield* originalProof(h.input)), acceptedPlan });
        expect(recovered).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
        const expectedReceipt = {
          _tag: 'ProductCreated',
          actionInvocationId: invocationId,
          initialVariantRef: variantRef,
          productRef,
          productRevision: 1,
          variantRevision: 7,
        };
        expect(h.receipts).toEqual([expectedReceipt, expectedReceipt]);
      }),
    );
  });

  suite.effect('does not require readiness revision evidence for an independent sibling Product', () => {
    const sibling = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...effect,
      itemId: '10000000-0000-4000-8000-000000000073',
      ref: { ...effect.ref, effectId: '10000000-0000-4000-8000-000000000074' },
    });
    const acceptedPlan = Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
      items: [
        ...readinessCreatePlan().items,
        { effects: [sibling], itemId: sibling.itemId, itemKey: 'sibling-product' },
      ],
    });
    const h = harness(false, sibling);
    return h.provide(
      Effect.gen(function* independentSibling() {
        const adapter = yield* h.adapter;
        expect((yield* adapter.execute({ ...h.input, acceptedPlan })).status).toBe('accepted_change');
        expect(h.receipts).toEqual([
          { _tag: 'ProductCreated', actionInvocationId: invocationId, initialVariantRef: variantRef, productRef },
        ]);
      }),
    );
  });

  suite.effect('does not dispatch readiness from a legacy parent receipt without original revisions', () => {
    const acceptedPlan = readinessCreatePlan();
    const readiness = acceptedPlan.items
      .flatMap(({ effects }) => effects)
      .find(({ ref }) => ref.operation.entrypointKey === 'commerce.catalog.govern-variant-axes');
    assert.isDefined(readiness);
    const h = harness(false, readiness);
    return h.provide(
      Effect.gen(function* noLegacyCitation() {
        const adapter = yield* h.adapter;
        const exit = yield* Effect.exit(adapter.execute({ ...h.input, acceptedPlan, dependencies: [parentState] }));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(h.requests).toEqual([]);
        expect(h.resolvedEffects).toEqual([]);
      }),
    );
  });

  suite.effect(
    'preserves current readiness disposition and keeps historical recovery unresolved',
    () => ownerDispositionsScenario,
  );

  for (const [scenario, initial] of [
    ['explicit localized name', { description: 'Source text', name: 'Explicit', revision: 4 }],
    ['description only', { description: 'Source text', revision: 3 }],
    ['absent locale', { revision: 0 }],
  ] as const) {
    suite.effect(`readiness NAME preserves ${scenario} and never overwrites a name on replay`, () =>
      Effect.gen(function* readinessName() {
        const { acceptedPlan, dependencies, original } = readinessNameFixture();
        let current: LocaleProjection = initial;
        const h = harness(
          false,
          original,
          productId,
          priceGroupA,
          false,
          undefined,
          undefined,
          undefined,
          priceGroupA,
          undefined,
          undefined,
          () => current,
        );
        yield* h.provide(
          Effect.gen(function* run() {
            const adapter = yield* h.adapter;
            const input = { ...h.input, acceptedPlan, dependencies };
            const named = current.name !== undefined;
            expect((yield* adapter.execute(input)).status).toBe(named ? 'accepted_no_change' : 'accepted_change');
            const writes = h.requests.filter((r) => r.url.includes('/actions/'));
            expect(writes).toHaveLength(named ? 0 : 1);
            expect(yield* lookupLocales(h.requests)).toContain('cs-CZ');
            const [resolved] = h.resolvedEffects;
            assert.isDefined(resolved);
            if (named) {
              expect(h.events.some((event) => event.startsWith('executor:') || event.startsWith('invocation:'))).toBe(
                false,
              );
            } else {
              const facts =
                current.description === undefined
                  ? { name: 'Fallback' }
                  : { description: current.description, name: 'Fallback' };
              const [write] = writes;
              assert.isDefined(write);
              expect(yield* Effect.promise(() => write.clone().json())).toMatchObject({
                expectedRevision: current.revision,
                facts,
                locale: 'cs-CZ',
                productRef,
              });
              expect(resolved.intent).toMatchObject({ payload: { expectedRevision: current.revision, facts } });
            }
            current = { name: 'Subsequent explicit text', revision: initial.revision + 1 };
            expect((yield* adapter.execute({ ...input, effect: resolved })).status).toBe('accepted_no_change');
            expect(h.requests.filter((r) => r.url.includes('/actions/'))).toHaveLength(writes.length);
            expect(h.receipts).toEqual([]);
            if (!named) {
              const proof = yield* originalProof({ ...input, effect: resolved });
              const { CatalogReadinessName } = SymmyCatalogPricingInventoryIntentSchema.pipe(
                Schema.toTaggedUnion('_tag'),
              ).cases;
              const pinned = yield* Schema.decodeUnknownEffect(CatalogReadinessName)(resolved.intent);
              const altered = {
                ...resolved,
                intent: { ...pinned, payload: { ...pinned.payload, expectedRevision: 99 } },
              };
              const failed = yield* Effect.exit(
                adapter.recover({ ...proof, effect: altered, originalInvocationId: invocationId }),
              );
              expect(Exit.isFailure(failed)).toBe(true);
              const start = h.requests.length;
              const recovered = yield* adapter.recover({
                ...proof,
                canExecuteNewEffects: false,
                originalInvocationId: invocationId,
              });
              expect(recovered).toMatchObject({ outcome: { status: 'accepted_change' }, status: 'settled' });
              expect(
                h.requests
                  .slice(start)
                  .filter((r) => r.url.includes('/reads/'))
                  .map((r) => new URL(r.url).pathname),
              ).toEqual(['/catalog-api/reads/set-product-localized-facts-recovery']);
            }
          }),
        );
      }),
    );
  }

  suite.effect('refuses a NAME projection for another source record even on the same Product', () => {
    const { acceptedPlan, dependencies, original } = readinessNameFixture();
    const h = harness(
      false,
      original,
      productId,
      priceGroupA,
      false,
      undefined,
      undefined,
      undefined,
      priceGroupA,
      undefined,
      {
        action: 'catalog-source-products',
        response: {
          items: [
            {
              entityKind: 'PRODUCT',
              localized: currentSourceText,
              originalActionInvocationId: invocationId,
              product: result.product,
              source: { ...Struct.omit(sourceCorrelation, ['sourceOccurrenceId']), recordId: 'other-product' },
              variantId,
              variantSources: [],
            },
          ],
          outcome: 'FOUND',
        },
      },
    );
    return h.provide(
      Effect.gen(function* foreignName() {
        const adapter = yield* h.adapter;
        expect(Exit.isFailure(yield* Effect.exit(adapter.execute({ ...h.input, acceptedPlan, dependencies })))).toBe(
          true,
        );
        expect(h.requests.some((r) => r.url.includes('/actions/'))).toBe(false);
        expect(h.receipts).toEqual([]);
      }),
    );
  });

  suite.effect('does not overwrite a description changed after NAME resolution', () => {
    const { acceptedPlan, dependencies, original } = readinessNameFixture();
    let reads = 0;
    const h = harness(
      false,
      original,
      productId,
      priceGroupA,
      false,
      undefined,
      undefined,
      undefined,
      priceGroupA,
      {
        _tag: 'SetProductLocalizedFactsActionConflictProblem',
        code: 'localized_facts_conflict',
        path: '/actions/set-product-localized-facts',
        status: 409,
      },
      undefined,
      () => {
        reads += 1;
        return { description: `description ${reads}`, revision: reads };
      },
    );
    return h.provide(
      Effect.gen(function* staleFallback() {
        const adapter = yield* h.adapter;
        const input = { ...h.input, acceptedPlan, dependencies };
        // One read pins the revision, and Catalog refuses the write once the text moved past it.
        expect((yield* adapter.execute(input)).status).toBe('conflict');
        expect(reads).toBe(1);
        const [resolved] = h.resolvedEffects;
        assert.isDefined(resolved);
        // A later execution of the resolved step reads the moved text itself and does not write.
        expect((yield* adapter.execute({ ...input, effect: resolved })).status).toBe('stale');
        expect(h.events.filter((event) => event === 'owner-write')).toHaveLength(1);
      }),
    );
  });

  suite.effect('uses owner revisions to materialize every remaining readiness command', () => ownerRevisionsScenario);

  suite.effect('pins the explicitly enrolled empty-axis action and refuses a tampered recovery', () => {
    const original = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
      ...dependentEffect(
        {
          _tag: 'CatalogReadiness',
          divisible: false,
          evidenceRefs: ['symmy-product:source'],
          kind: 'AXIS_FREE_UNTYPED',
          locale: 'cs-CZ',
          name: 'Real source name',
          step: 'AXES',
          unitRef,
        },
        {
          entrypointKey: 'commerce.catalog.govern-variant-axes',
          moduleId: 'commerce.catalog',
          schemaVersion: '1',
        },
      ),
      itemId: '10000000-0000-4000-8000-000000000071',
      ref: {
        ...effect.ref,
        effectId: '10000000-0000-4000-8000-000000000072',
        operation: {
          entrypointKey: 'commerce.catalog.govern-variant-axes',
          moduleId: 'commerce.catalog',
          schemaVersion: '1',
        },
      },
    });
    const h = harness(false, original);
    const acceptedPlan = provisionPlan(original);
    const parent = {
      ...parentState,
      ownerReceipt: Option.some(
        Schema.decodeUnknownSync(SymmyCatalogPricingInventoryReceiptSchema.members[0])({
          _tag: 'ProductCreated',
          actionInvocationId: invocationId,
          initialVariantRef: variantRef,
          productRef,
          productRevision: 1,
          variantRevision: 1,
        }),
      ),
    };
    return h.provide(
      Effect.gen(function* test() {
        const adapter = yield* h.adapter;
        const outcome = yield* adapter.execute({ ...h.input, acceptedPlan, dependencies: [parent] });
        expect(outcome.status).toBe('accepted_change');
        const [resolved] = h.resolvedEffects;
        assert.isDefined(resolved);
        expect(Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[16])(resolved.intent)).toBe(true);
        expect(resolved.intent).toMatchObject({
          payload: { axes: [], classification: { kind: 'AXIS_INITIALIZATION' }, expectedAxisRevision: 0, productRef },
        });
        expect(
          h.receipts.some(
            (receipt) =>
              Schema.is(SymmyCatalogPricingInventoryReceiptSchema.members[3])(receipt) && receipt.axisRevision === 1,
          ),
        ).toBe(true);
        const native = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema.members[16])(
          resolved.intent,
        );
        const requestHash = yield* prepareSymmyCatalogPricingInventoryRequestHash(native, {
          principalId: executorId,
          tenantId,
        });
        const recovered = yield* adapter.recover({
          ...h.input,
          acceptedPlan,
          dependencies: [parent],
          effect: resolved,
          originalAuthContextRef: authContextRef,
          originalExecutorPrincipalId: executorId,
          originalInvocationId: invocationId,
          originalRequestHash: requestHash,
        });
        expect(recovered.status).toBe('settled');
        const changed = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...resolved,
          intent: { ...native, payload: { ...native.payload, expectedAxisRevision: 1 } },
        });
        const exit = yield* Effect.exit(
          adapter.execute({ ...h.input, acceptedPlan, dependencies: [parent], effect: changed }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(h.events.filter((event) => event === 'owner-readiness')).toHaveLength(2);
      }),
    );
  });
});

/** The plan of one effect of the card beside the creates it can depend on. */
const cardPlan = (selected: SymmyPinnedEffect) => {
  const creates = [
    { effects: [effect], itemId: effect.itemId, itemKey: 'product-item' },
    { effects: [dependentVariantEffect], itemId: dependentVariantEffect.itemId, itemKey: 'variant-item' },
  ];
  return Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
    items:
      selected.itemId === dependentVariantEffect.itemId
        ? creates
        : [...creates, { effects: [selected], itemId: selected.itemId, itemKey: 'selected-item' }],
  });
};
/** The requests one execution made, with the owner answers a test names in place of the harness ones. */
const runCounted = Effect.fn('CpiAdapterFixture.runCounted')(function* runCounted(
  selected: SymmyPinnedEffect,
  input: Partial<Pick<SymmyEffectAdapterInput, 'dependencies' | 'inventoryBackendId' | 'legalEntityId' | 'routeKey'>>,
  answers: Readonly<Record<string, () => Response>> = {},
) {
  const h = harness(false, selected, productId, priceGroupA, false, {
    assessment: definedPriceAssessment('CREATED'),
    receipt: originalPriceReceipt('CREATED'),
  });
  const requests: Request[] = [];
  const fetch: typeof globalThis.fetch = (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    const answer = Object.entries(answers).find(([path]) => request.url.includes(path));
    return answer === undefined ? h.fetch(request) : Promise.resolve(answer[1]());
  };
  const exit = yield* h.provide(
    Effect.gen(function* counted() {
      const adapter = yield* h.adapter;
      const context = deliveryOf();
      const planned = inDelivery({ ...h.input, ...input }, context);
      return yield* Effect.exit(
        // A plan holds each item once, and the create of the fixture is an item of its own.
        adapter
          .execute(selected.itemId === effect.itemId ? planned : { ...planned, acceptedPlan: cardPlan(selected) })
          .pipe(withClaim(context)),
      );
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch)),
  );
  const calls = requests.filter((request) => !request.url.includes('/auth/delegated/gateway-context'));
  return {
    assertions: new Set(calls.map((request) => request.headers.get('authorization'))).size,
    calls: calls.map((request) => new URL(request.url).pathname.split('/').at(-1)),
    failure: Exit.isSuccess(exit) ? Option.none() : Cause.findErrorOption(exit.cause),
    h,
    requests: requests.length,
    status: Exit.isSuccess(exit) ? exit.value.status : 'failed',
  };
});
/** What a card costs: the requests of each of its steps, times the effects of that step in the card. */
const cardTotals = (card: readonly { readonly before: number; readonly count: number; readonly now: number }[]) => ({
  before: card.reduce((sum, { before, count }) => sum + count * before, 0),
  effects: card.reduce((sum, { count }) => sum + count, 0),
  now: card.reduce((sum, { count, now }) => sum + count * now, 0),
});
const problemAnswer = (_tag: string, status: number, code?: string, reason?: string) => () => {
  const problem = { _tag, detail: 'Refused', status, title: 'Refused', type: 'https://ontos.dev/problems/refused' };
  return Response.json(
    { ...problem, ...Object.fromEntries(Object.entries({ code, reason }).filter(([, value]) => value !== undefined)) },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );
};

const noChangeCreate = Schema.decodeUnknownSync(SymmyExecutionEffectStateSchema.fields.outcome)({
  effectId,
  owner: 'commerce.catalog',
  status: 'accepted_no_change',
});
/** One card as the product plan builds it: the creates name the source records Catalog binds with them. */
const cardCategoryRef = {
  ...productRef,
  resourceId: '10000000-0000-4000-8000-000000000091',
  resourceType: 'commerce.catalog.product-category',
};
const cardCreate = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...effect,
  intent: {
    _tag: 'CatalogCreateProduct',
    payload: {
      name: 'Internal Product',
      sourceCorrelation: { ...sourceCorrelation, initialVariantRecordId: 'initial-variant-1' },
    },
  },
});
const cardVariantCreate = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
  ...dependentVariantEffect,
  ref: {
    ...dependentVariantEffect.ref,
    occurrence: {
      ...dependentVariantEffect.ref.occurrence,
      record: { ...dependentVariantEffect.ref.occurrence.record, sourceRecordId: furtherVariantRecordId },
    },
  },
});
const cardParents = {
  fresh: [
    { ...parentState, effect: cardCreate },
    { ...variantParentState, effect: cardVariantCreate },
  ],
  reimport: [
    { ...reimportParentState, effect: cardCreate },
    { ...variantParentState, effect: cardVariantCreate, outcome: reimportParentState.outcome },
  ],
};
const cardEffect = (selected: SymmyPinnedEffect) =>
  Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...selected,
    itemId: '10000000-0000-4000-8000-000000000071',
    ref: { ...selected.ref, effectId: '10000000-0000-4000-8000-000000000072' },
  });
const cardCategory = dependentEffect(
  { _tag: 'AddProductCategoryAssignment', payload: { categoryRef: cardCategoryRef, reason: SYMMY_PRODUCT_REASON } },
  {
    entrypointKey: 'commerce.catalog.add-product-category-assignment',
    moduleId: 'commerce.catalog',
    schemaVersion: '1',
  },
);
const cardGtin = (named: readonly (typeof productParent)[] = []) =>
  dependentEffect(
    {
      _tag: 'ConfirmVariantGtin',
      payload: {
        attributionEvidenceRef: 'symmy-product:key:0',
        candidateJson: '"4006381333931"',
        effectiveAt: '2026-01-01T00:00:00.000Z',
        reason: SYMMY_PRODUCT_REASON,
      },
    },
    { entrypointKey: 'commerce.catalog.confirm-gtin', moduleId: 'commerce.catalog', schemaVersion: '1' },
    named,
    { entityKind: 'VARIANT', sourceRecordId: named.length > 0 ? furtherVariantRecordId : 'initial-variant-1' },
  );
/** Catalog refusing to confirm a code it holds as new, and naming who holds it. */
const heldGtin =
  (target: string, targetEligible = true, state = 'CONFIRMED') =>
  () =>
    Response.json(
      {
        _tag: 'ConfirmGtinActionConflictProblem',
        code: 'gtin_action_stale',
        detail: 'Refused',
        holder: { state, target: { kind: 'VARIANT', tenantId, variantId: target }, targetEligible },
        status: 409,
        title: 'Refused',
        type: 'https://ontos.dev/problems/refused',
      },
      { headers: { 'content-type': 'application/problem+json' }, status: 409 },
    );
const cardAnswers = {
  '/actions/add-product-category-assignment': () =>
    Response.json({ assignmentRevision: 1, categoryRef: cardCategoryRef, changed: true, productRef }),
  '/actions/confirm-gtin': () => Response.json({ revision: 1 }),
  '/actions/update-product': () => Response.json({ ...result, changed: true }),
};

const sameText = () => Response.json({ changed: false, revision: 3 });

// Each step of a card is a whole delivery, so each is a test of its own with a time budget of its own.
it.layer(NodeCrypto.layer)('Owner requests one product card costs', (suite) => {
  const further = [variantParent];
  const stock = stockEffectForBackend('native-backend-A');
  // [effect, effects of the card, requests before, requests now]
  const newCard = (
    [
      ['create product', effect, 1, 2, 2],
      ['product text', cardEffect(productFactsEffectOf()), 2, 4, 2],
      ['lifecycle update', cardEffect(updateEffectOf()), 1, 4, 2],
      ['category assignment', cardEffect(cardCategory), 2, 4, 2],
      ['variant create', dependentVariantEffect, 2, 4, 2],
      ['initial variant text', cardEffect(factsEffectOf()), 2, 4, 2],
      ['further variant text', cardEffect(factsEffectOf(further)), 4, 4, 2],
      ['initial variant SKU', cardEffect(skuEffectOf('DIN933-A2')), 1, 2, 2],
      ['further variant SKU', cardEffect(skuEffectOf('DIN933-A4', further)), 2, 2, 2],
      ['initial variant GTIN', cardEffect(cardGtin()), 1, 6, 2],
      ['further variant GTIN', cardEffect(cardGtin(further)), 2, 6, 2],
      ['price define', cardEffect(priceEffectOf()), 6, 4, 2],
      ['stock provisioning', provisionEffectOf(), 3, 2, 2],
      ['stock observation', stock, 3, 2, 2],
    ] as const
  ).map(([label, selected, count, before, now]) => ({ before, count, label, now, selected }));
  suite.effect.each(newCard)('sends a step of a new card in two requests: $label', ({ now, selected }) =>
    Effect.gen(function* newCardStep() {
      const run = yield* runCounted(
        selected,
        { dependencies: cardParents.fresh, inventoryBackendId: 'native-backend-A', legalEntityId },
        cardAnswers,
      );
      expect(run.status).toBe('accepted_change');
      expect(run.requests).toBe(now);
      // Each owner call redeems its own single-use assertion, so one exchange and one call is the least an effect costs.
      expect(run.assertions).toBe(now / 2);
    }),
  );
  it('halves the requests of a new card of 3 variants, 2 languages, 2 categories and prices in 2 lists', () => {
    expect(cardTotals(newCard)).toEqual({ before: 114, effects: 32, now: 64 });
  });

  const unchanged = {
    ...cardAnswers,
    '/actions/add-product-category-assignment': () =>
      Response.json({ assignmentRevision: 1, categoryRef: cardCategoryRef, changed: false, productRef }),
    '/actions/define-price': () => Response.json(definedPriceAssessment('REUSED')),
    '/actions/set-product-localized-facts': sameText,
    '/actions/set-variant-localized-facts': sameText,
    '/actions/update-product': () => Response.json({ ...result, changed: false }),
  };
  const changed = {
    '/actions/define-price': () => Response.json(definedPriceAssessment('REVISED')),
  };
  const none = 'accepted_no_change';
  // The new card above sent again. [effect, effects of the card, requests before, requests now]
  const reimportedCard = (
    [
      ['create product', effect, 1, 2, 2, unchanged, 'accepted_change'],
      ['changed product text', cardEffect(productFactsEffectOf()), 1, 4, 2, changed, 'accepted_change'],
      ['unchanged product text', cardEffect(productFactsEffectOf()), 1, 2, 2, unchanged, none],
      ['lifecycle update', cardEffect(updateEffectOf()), 1, 4, 2, unchanged, none],
      ['category assignment', cardEffect(cardCategory), 2, 2, 2, unchanged, none],
      ['variant create', dependentVariantEffect, 2, 2, 2, unchanged, 'accepted_change'],
      ['initial variant text', cardEffect(factsEffectOf()), 2, 2, 2, unchanged, none],
      ['further variant text', cardEffect(factsEffectOf(further)), 4, 2, 2, unchanged, none],
      ['initial variant SKU', cardEffect(skuEffectOf(heldSku)), 1, 2, 2, unchanged, none],
      ['further variant SKU', cardEffect(skuEffectOf(heldSku, further)), 2, 2, 2, unchanged, none],
      [
        'initial variant GTIN',
        cardEffect(cardGtin()),
        1,
        2,
        2,
        { ...unchanged, '/actions/confirm-gtin': heldGtin(variantId) },
        none,
      ],
      [
        'further variant GTIN',
        cardEffect(cardGtin(further)),
        2,
        2,
        2,
        { ...unchanged, '/actions/confirm-gtin': heldGtin(furtherVariantRef.resourceId) },
        none,
      ],
      ['changed price', cardEffect(priceEffectOf()), 1, 4, 2, changed, 'accepted_change'],
      ['unchanged price', cardEffect(priceEffectOf()), 5, 2, 2, unchanged, none],
      ['stock provisioning', provisionEffectOf(), 3, 2, 2, unchanged, 'accepted_change'],
      ['stock observation', stock, 3, 2, 2, unchanged, 'accepted_change'],
    ] as const
  ).map(([label, selected, count, before, now, answers, status]) => ({
    answers,
    before,
    count,
    label,
    now,
    selected,
    status,
  }));
  suite.effect.each(reimportedCard)(
    'sends a step of a re-imported card in two requests: $label',
    ({ answers, now, selected, status }) =>
      Effect.gen(function* reimportedCardStep() {
        const run = yield* runCounted(
          selected,
          { dependencies: cardParents.reimport, inventoryBackendId: 'native-backend-A', legalEntityId },
          answers,
        );
        expect(run.status).toBe(status);
        expect(run.requests).toBe(now);
        expect(run.assertions).toBe(now / 2);
      }),
  );
  it('re-imports a card with a changed name and a changed price for two requests per effect', () => {
    expect(cardTotals(reimportedCard)).toEqual({ before: 70, effects: 32, now: 64 });
  });

  suite.effect('leaves a text somebody else wrote alone, for a Product just created and for one imported before', () =>
    Effect.gen(function* staffText() {
      for (const [selected, path, tag, recordId] of [
        [productFactsEffectOf(), '/actions/set-product-localized-facts', 'SetProductLocalizedFactsAction', 'product-1'],
        [
          factsEffectOf(),
          '/actions/set-variant-localized-facts',
          'SetVariantLocalizedFactsAction',
          'initial-variant-1',
        ],
      ] as const) {
        for (const dependencies of [cardParents.fresh, cardParents.reimport]) {
          const run = yield* runCounted(
            cardEffect(selected),
            { dependencies },
            { [path]: problemAnswer(`${tag}ConflictProblem`, 409, 'localized_facts_conflict') },
          );
          expect(run.status).toBe('conflict');
          expect(run.calls).toEqual([path.split('/').at(-1)]);
          expect(resolvedIntentOf(run.h.resolvedEffects[0]).payload).toMatchObject({
            expectedRevision: currentOfSource(recordId),
          });
        }
      }
    }),
  );

  const category = cardEffect(cardCategory);
  const { mappingVersion, occurrence } = cardCreate.ref;
  const createOf = (record: ResolutionFields, named: { readonly mapping?: string; readonly status?: string } = {}) => ({
    ...Schema.decodeUnknownSync(SymmyExecutionEffectStateSchema)({
      effect: {
        ...cardCreate,
        ref: {
          ...cardCreate.ref,
          mappingVersion: named.mapping ?? mappingVersion,
          occurrence: { ...occurrence, record: { ...occurrence.record, ...record } },
        },
      },
      outcome: { effectId, owner: 'commerce.catalog', status: named.status ?? 'accepted_change' },
      ownerInvocationId: invocationId,
      ownerReceipt: {
        _tag: 'ProductCreated',
        actionInvocationId: invocationId,
        initialVariantRef: variantRef,
        productRef,
      },
      state: 'settled',
      version: 1,
    }),
    itemKey: 'product-item',
  });
  const unprovenBindings: readonly (readonly [string, SymmyPinnedEffect, readonly (typeof parentState)[]])[] = [
    ['another Product record', category, [createOf({ sourceRecordId: 'another-product' })]],
    ['another issuer', category, [createOf({ issuerId: 'another-issuer' })]],
    ['another namespace', category, [createOf({ sourceNamespace: 'another-namespace' })]],
    ['another route', category, [createOf({ route: { integrationRouteId: 'another-route', tenantId } })]],
    ['another mapping', category, [createOf({}, { mapping: 'internal-2' })]],
    ['an outcome that names no creation', category, [createOf({}, { status: 'accepted_no_change' })]],
    ['no initial Variant record', cardEffect(cardGtin()), [parentState]],
    ['another Variant record', cardEffect(cardGtin([variantParent])), [parentState, variantParentState]],
  ];
  suite.effect.each(unprovenBindings.map(([label, selected, dependencies]) => ({ dependencies, label, selected })))(
    'reads the source binding when no create receipt proves it for the record of the effect: $label',
    ({ dependencies, selected }) =>
      Effect.gen(function* unprovenBinding() {
        const run = yield* runCounted(selected, { dependencies, legalEntityId }, cardAnswers);
        expect(run.calls[0]).toBe('catalog-source-products');
      }),
  );

  suite.effect.each([
    { answer: heldGtin(variantId), holder: 'this Variant', status: 'accepted_no_change' },
    { answer: heldGtin(variantId, false), holder: 'this Variant, no longer eligible', status: 'unresolved' },
    { answer: heldGtin(productId), holder: 'another Variant', status: 'conflict' },
    { answer: heldGtin(variantId, false, 'RETIRED'), holder: 'this Variant, retired', status: 'conflict' },
    { answer: heldGtin(variantId, false, 'UNRESOLVED'), holder: 'this Variant, unresolved', status: 'conflict' },
    { answer: cardAnswers['/actions/confirm-gtin'], holder: 'nobody', status: 'accepted_change' },
  ])('settles a code from the holder Catalog names, without a read: $holder', ({ answer, status }) =>
    Effect.gen(function* refusedCode() {
      for (const dependencies of [cardParents.fresh, cardParents.reimport]) {
        const run = yield* runCounted(
          cardEffect(cardGtin()),
          { dependencies, legalEntityId },
          { '/actions/confirm-gtin': answer },
        );
        expect(run.status).toBe(status);
        expect(run.calls).toEqual(['confirm-gtin']);
      }
    }),
  );

  suite.effect('reads a source binding no create receipt proves once per delivery, and no failure is shared', () => {
    const selected = cardEffect(cardCategory);
    const h = harness(false, selected);
    let outage = true;
    const fetch: typeof globalThis.fetch = (url, init) => {
      const request = new Request(url, init);
      const answer = Object.entries(cardAnswers).find(([path]) => request.url.includes(path));
      if (outage && request.url.includes('/reads/catalog-source-products')) {
        outage = false;
        h.events.push('owner-outage');
        return Promise.resolve(new Response('Bad gateway', { status: 502 }));
      }
      return answer === undefined ? h.fetch(request) : Promise.resolve(answer[1]());
    };
    const unproven = [{ ...parentState, outcome: noChangeCreate }];
    return h.provide(
      Effect.gen(function* sharesBinding() {
        const adapter = yield* h.adapter;
        const assignedIn = (context: ReturnType<typeof deliveryOf>) =>
          adapter
            .execute({ ...inDelivery(h.input, context), acceptedPlan: cardPlan(selected), dependencies: unproven })
            .pipe(withClaim(context), Effect.exit);
        const context = deliveryOf();
        const siblings = yield* Effect.all([assignedIn(context), assignedIn(context), assignedIn(context)], {
          concurrency: 3,
        });
        // The effect that met the outage is retried; the ones that waited for its answer ask for themselves, once.
        expect(siblings.map((exit) => (Exit.isSuccess(exit) ? exit.value.status : 'failed')).toSorted()).toEqual([
          'accepted_change',
          'accepted_change',
          'failed',
        ]);
        expect(h.events.filter((event) => event === 'owner-source-read')).toHaveLength(1);
        yield* assignedIn(deliveryOf('10000000-0000-4000-8000-000000000020'));
        expect(h.events.filter((event) => event === 'owner-source-read')).toHaveLength(2);
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch)),
    );
  });

  suite.effect('reads the text of the readiness locale once to resolve and check the fallback name', () =>
    Effect.gen(function* readinessNameReads() {
      const { acceptedPlan, dependencies, original } = readinessNameFixture();
      const h = harness(
        false,
        original,
        productId,
        priceGroupA,
        false,
        undefined,
        undefined,
        undefined,
        priceGroupA,
        undefined,
        undefined,
        () => ({ revision: 0 }),
      );
      yield* h.provide(
        Effect.gen(function* name() {
          const adapter = yield* h.adapter;
          const outcome = yield* adapter.execute({ ...h.input, acceptedPlan, dependencies });
          expect(outcome.status).toBe('accepted_change');
          // 6 requests before: the same text was read a second time to check the step it had just resolved.
          expect(h.requests).toHaveLength(4);
          expect(h.events.filter((event) => event === 'owner-source-read')).toHaveLength(1);
        }),
      );
    }),
  );

  suite.effect('decodes the intent of one execution once instead of once per check', () => {
    let decodes = 0;
    const resolved = resolvedProductTextOf({ name: 'Kladivo 500 g' });
    assert.isDefined(resolved.intent);
    const observed = {
      ...resolved,
      intent: new Proxy(resolved.intent, {
        ownKeys: (intent) => {
          decodes += 1;
          return Reflect.ownKeys(intent);
        },
      }),
    };
    const h = harness(false, observed);
    return h.provide(
      Effect.gen(function* countDecodes() {
        yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema, { onExcessProperty: 'error' })(
          observed.intent,
        );
        const single = decodes;
        decodes = 0;
        const adapter = yield* h.adapter;
        expect((yield* adapter.execute(h.input)).status).toBe('accepted_change');
        expect(single).toBeGreaterThan(0);
        // 3 decodes before: the dependency, the group and the validity check each decoded it again.
        expect(decodes / single).toBe(1);
      }),
    );
  });
});

const priceGroupReply = (createdBy: string, businessOriginalInvocationId?: string) => {
  const trusted = '2026-11-07T10:00:00.000Z';
  const created = {
    actionInvocationId: createdBy,
    actorPrincipalId: executorId,
    reason: 'Created',
    trustedAt: trusted,
  };
  const definitionRevisionId = '10000000-0000-4000-8000-000000000075';
  const meaningFingerprint = 'b'.repeat(64);
  const effectivePeriod = { effectiveFrom: trusted, effectiveTo: null };
  const reply = {
    acceptance: {
      acceptedCatalogRevision: 7,
      definitionEffectivePeriod: effectivePeriod,
      definitionRevisionId,
      definitionRevisionNumber: 1,
      meaningFingerprint,
      priceGroupRef: priceGroupA,
      provenance: created,
    },
    identity: {
      businessCode: 'INTERNAL_GROUP',
      created,
      createdAtCatalogRevision: 7,
      lifecycle: { activeFrom: trusted, retiredAt: null, state: 'ACTIVE' },
      meaningFingerprint,
      priceGroupRef: priceGroupA,
    },
    initialDefinition: {
      acceptedCatalogRevision: 7,
      classificationPurpose: 'Internal price classification',
      compatibilityContracts: [{ contractId: 'internal-contract', version: 1 }],
      created,
      definitionRevisionId,
      description: 'Internal fixture definition',
      displayName: 'Internal Group',
      effectivePeriod,
      meaningFingerprint,
      previousDefinitionRevisionId: null,
      priceGroupRef: priceGroupA,
      revisionNumber: 1,
      semanticContinuity: null,
    },
  };
  return businessOriginalInvocationId === undefined ? reply : { ...reply, businessOriginalInvocationId };
};

it.layer(NodeCrypto.layer)('Price list requests', (suite) => {
  suite.effect.each([
    { before: 4, now: 2, original: invocationId, reply: priceGroupReply(invocationId), selected: groupParentEffect },
    {
      before: 6,
      now: 4,
      original: invocationId,
      reply: priceGroupReply(invocationId),
      selected: priceGroupAtHeadEffect,
    },
    {
      before: 4,
      now: 2,
      original: groupBusinessOriginalId,
      reply: priceGroupReply(groupBusinessOriginalId, groupBusinessOriginalId),
      selected: groupParentEffect,
    },
  ])(
    'records a created list from the answer of its create: $before requests before, $now now',
    ({ now, original, reply, selected }) =>
      Effect.gen(function* createsList() {
        const run = yield* runCounted(selected, {}, { '/actions/create-price-group': () => Response.json(reply) });
        expect(run.status).toBe(original === invocationId ? 'accepted_change' : 'duplicate');
        expect(run.requests).toBe(now);
        expect(run.calls).not.toContain('price-group-result-lookup');
        expect(run.h.receipts).toEqual([
          {
            _tag: 'PriceGroupCreated',
            actionInvocationId: invocationId,
            businessOriginalInvocationId: original,
            priceGroupRef: priceGroupA,
          },
        ]);
      }),
  );

  suite.effect('reads the list of a batch once per delivery and again for the next delivery', () => {
    const h = harness(false, priceDefinitionEffect(priceGroupA), productId, priceGroupA, false, {
      assessment: definedPriceAssessment('CREATED'),
      receipt: originalPriceReceipt('CREATED'),
    });
    return h.provide(
      Effect.gen(function* deliveries() {
        const adapter = yield* h.adapter;
        const { admission: _admission, context: _context, ...input } = h.input;
        const priced = Effect.fn('CpiAdapterFixture.priced')(function* priced(
          context: ReturnType<typeof deliveryOf>,
          group: typeof priceGroupA,
          index: number,
        ) {
          const planned = priceDefinitionEffect(group);
          return yield* adapter
            .execute({
              ...input,
              context,
              effect: yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
                ...planned,
                ref: { ...planned.ref, effectId: `${effectId.slice(0, -2)}9${index}` },
              }),
              legalEntityId,
              routeKey: 'priceListPricesBatch',
            })
            .pipe(withClaim(context));
        });
        const first = deliveryOf('10000000-0000-4000-8000-000000000010');
        const siblings = yield* Effect.forEach([1, 2, 3], (index) => priced(first, priceGroupA, index), {
          concurrency: 3,
        });
        expect(siblings.map(({ status }) => status)).toEqual(['accepted_change', 'accepted_change', 'accepted_change']);
        // 3 prices cost 18 requests before: each read the list and its own receipt. Now the first read serves them all.
        expect(h.requests).toHaveLength(8);
        expect(h.events.filter((event) => event === 'owner-group-source-read')).toHaveLength(1);
        // A list this source did not create is never remembered as its own, and is looked up each time.
        expect((yield* priced(first, priceGroupB, 4)).status).toBe('unresolved');
        expect((yield* priced(first, priceGroupB, 5)).status).toBe('unresolved');
        expect(h.events.filter((event) => event === 'owner-group-source-read')).toHaveLength(3);
        const next = deliveryOf('10000000-0000-4000-8000-000000000020');
        expect((yield* priced(next, priceGroupA, 6)).status).toBe('accepted_change');
        expect(h.events.filter((event) => event === 'owner-group-source-read')).toHaveLength(4);
      }),
    );
  });
});

type BulkPriceAnswer = (typeof DefinePricesBulkResultSchema.Encoded)['items'][number];
type WithoutKey<Answer> = Answer extends unknown ? Omit<Answer, 'itemKey'> : never;

const priceAt = (index: number) =>
  Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...priceDefinitionEffect(priceGroupA),
    ref: { ...priceDefinitionEffect(priceGroupA).ref, effectId: `${effectId.slice(0, -2)}9${index}` },
  });

it.layer(NodeCrypto.layer)('Prices found in one call', (suite) => {
  suite.effect('sends the commands the single calls would send and settles each Price as its single call would', () => {
    const { sourceAssertionId } = definePriceIntent.payload.sourceAssertion;
    const cases: readonly { readonly answer: WithoutKey<BulkPriceAnswer>; readonly settles: string }[] = [
      { answer: { outcome: 'COMPLETED', result: definedPriceAssessment('CREATED') }, settles: 'accepted_change' },
      { answer: { outcome: 'COMPLETED', result: definedPriceAssessment('REVISED') }, settles: 'accepted_change' },
      { answer: { outcome: 'COMPLETED', result: definedPriceAssessment('REUSED') }, settles: 'accepted_no_change' },
      { answer: { outcome: 'COMPLETED', result: negativePriceAssessment }, settles: 'invalid' },
      {
        answer: {
          outcome: 'COMPLETED',
          result: {
            outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
            reason: 'DUPLICATE_CORRELATION_HELD',
            sourceAssertionId,
          },
        },
        settles: 'unresolved',
      },
      {
        answer: {
          outcome: 'REFUSED',
          refusal: { _tag: 'DefinePriceRejected', code: 'define_price_scope_mismatch', reason: 'Another company' },
        },
        settles: 'denied',
      },
      { answer: { outcome: 'UNAVAILABLE' }, settles: 'unavailable' },
    ];
    const h = harness(false, priceDefinitionEffect(priceGroupA));
    const context = deliveryOf();
    const sent: (typeof DefinePricesBulkPayloadSchema.Type)[] = [];
    const answerBulk: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!request.url.includes('/actions/define-prices-bulk')) {
        return await h.fetch(request);
      }
      h.events.push('owner-bulk-write');
      const body = Schema.decodeUnknownSync(Schema.fromJsonString(DefinePricesBulkPayloadSchema))(await request.text());
      sent.push(body);
      return Response.json({
        items: body.items.flatMap(({ itemKey }, index) => {
          const scripted = cases[index];
          return scripted === undefined ? [] : [{ itemKey, ...scripted.answer }];
        }),
      });
    };
    return h.provide(
      Effect.gen(function* oneCall() {
        const bulk = yield* Effect.fromNullishOr((yield* h.adapter).bulk);
        expect(bulk.actionKey).toBe('commerce.pricing.define-prices-bulk');
        const effects = cases.map((_case, index) => priceAt(index));
        const hashes: string[] = [];
        const reply = yield* bulk.send({
          acceptedPlan: readinessCreatePlan(),
          context,
          effects,
          idempotencyKey: '10000000-0000-4000-8000-0000000000aa',
          legalEntityId,
          readInvocationId: () => Effect.die('No Price names an invocation of its call'),
          recordOwnerRequest: ({ requestHash }) =>
            Effect.sync(() => {
              h.events.push('pinned');
              hashes.push(requestHash);
            }),
        });
        expect(sent.map(({ items }) => items)).toEqual([
          cases.map((_case, index) => ({ itemKey: priceAt(index).ref.effectId, payload: definePriceIntent.payload })),
        ]);
        expect(hashes).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/u)]);
        expect(h.events.indexOf('pinned')).toBeLessThan(h.events.indexOf('owner-bulk-write'));
        expect(reply.status === 'answered' ? reply.answers : []).toMatchObject(
          cases.map(({ answer, settles }) =>
            settles === 'unavailable'
              ? { status: 'unavailable' }
              : { completed: answer.outcome === 'COMPLETED', outcome: { status: settles }, status: 'settled' },
          ),
        );
      }).pipe(withClaim(context), Effect.provideService(FetchHttpClient.Fetch, answerBulk)),
    );
  });

  suite.effect('sends a call whose reply was lost again as it was, and no call of other or reordered Prices', () => {
    const h = harness(false, priceDefinitionEffect(priceGroupA));
    const context = deliveryOf();
    const sent: { readonly body: string; readonly key: string | null }[] = [];
    const loseFirstReply: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!request.url.includes('/actions/define-prices-bulk')) {
        return await h.fetch(request);
      }
      const body = await request.text();
      sent.push({ body, key: request.headers.get('idempotency-key') });
      if (sent.length === 1) {
        throw new TypeError('The connection closed before the reply');
      }
      const { items } = Schema.decodeUnknownSync(Schema.fromJsonString(DefinePricesBulkPayloadSchema))(body);
      return Response.json({
        items: items.map(({ itemKey }) => ({
          itemKey,
          outcome: 'COMPLETED',
          result: definedPriceAssessment('CREATED'),
        })),
      });
    };
    return h.provide(
      Effect.gen(function* lostReply() {
        const bulk = yield* Effect.fromNullishOr((yield* h.adapter).bulk);
        const pinned: Parameters<Parameters<typeof bulk.send>[0]['recordOwnerRequest']>[0][] = [];
        const call = {
          acceptedPlan: readinessCreatePlan(),
          context,
          effects: [priceAt(0), priceAt(1)],
          idempotencyKey: '10000000-0000-4000-8000-0000000000ab',
          legalEntityId,
          readInvocationId: () => Effect.die('No Price names an invocation of its call'),
          recordOwnerRequest: (request: (typeof pinned)[number]) =>
            Effect.sync(() => {
              pinned.push(request);
            }),
        };
        expect(Result.isFailure(yield* Effect.result(bulk.send(call)))).toBe(true);
        const [original] = pinned;
        assert.isDefined(original);
        for (const effects of [[priceAt(1), priceAt(0)], [priceAt(0)], [priceAt(0), priceAt(1), priceAt(2)]]) {
          expect(Result.isFailure(yield* Effect.result(bulk.send({ ...call, effects, original })))).toBe(true);
        }
        expect(sent).toHaveLength(1);
        const reply = yield* bulk.send({ ...call, original });
        expect(reply).toMatchObject({
          answers: [{ outcome: { status: 'accepted_change' } }, { outcome: { status: 'accepted_change' } }],
          status: 'answered',
        });
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        expect(sent[0]?.key).toBe(call.idempotencyKey);
      }).pipe(withClaim(context), Effect.provideService(FetchHttpClient.Fetch, loseFirstReply)),
    );
  });
});

const bulkInvocationId = '10000000-0000-4000-8000-0000000000fa';
/** The same command under another effect id, as the items of one call are. */
const itemAt = (selected: SymmyPinnedEffect, index: number) =>
  Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...selected,
    ref: { ...selected.ref, effectId: `${effectId.slice(0, -2)}a${index}` },
  });
/** A resolved command of one Catalog or Inventory operation, as an earlier delivery stored it. */
const resolvedAt = (entrypointKey: string, intent: Schema.Json, originalTarget: Schema.Json = productRef) =>
  Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...effect,
    intent,
    ref: {
      ...effect.ref,
      operation: { entrypointKey, moduleId: entrypointKey.split('.').slice(0, 2).join('.'), schemaVersion: '1' },
      originalTarget,
    },
  });
interface BulkExchange {
  readonly body: { readonly items: readonly { readonly itemKey: string; readonly payload: Schema.Json }[] };
  readonly key: string | null;
}
const BulkExchangeBodySchema = Schema.Struct({
  items: Schema.Array(Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: Schema.Json })),
});
/** Runs pinned calls of the operation of `selected`; `answers` are the owner's, item by item. */
const recoverCalls = Effect.fn('CpiAdapterFixture.recoverCalls')(function* recoverCalls(
  selected: SymmyPinnedEffect,
  answers: readonly Readonly<Record<string, Schema.Json>>[],
  options: { readonly invocation?: Effect.Effect<string, SymmyJobWorkerError>; readonly loseFirst?: boolean } = {},
) {
  const h = harness(false, selected);
  const context = deliveryOf();
  const sent: BulkExchange[] = [];
  const pinned: SymmyBulkOwnerRequestIdentity[] = [];
  let invocationReads = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!new URL(request.url).pathname.endsWith('-bulk')) {
      return await h.fetch(request);
    }
    const body = Schema.decodeUnknownSync(BulkExchangeBodySchema)(await request.json());
    sent.push({ body, key: request.headers.get('idempotency-key') });
    if (options.loseFirst === true && sent.length === 1) {
      throw new TypeError('The connection closed before the reply');
    }
    return Response.json({
      items: body.items.flatMap(({ itemKey }, index) => {
        const answer = answers[index];
        return answer === undefined ? [] : [{ itemKey, ...answer }];
      }),
    });
  };
  const adapter = yield* h.provide(h.adapter);
  const bulk = yield* Effect.fromNullishOr(adapter.bulk ?? adapter.bulkRecovery);
  const send = (effects: readonly SymmyPinnedEffect[], original?: SymmyBulkOwnerRequestIdentity) => {
    const call = {
      acceptedPlan: readinessCreatePlan(),
      context,
      effects,
      idempotencyKey: '10000000-0000-4000-8000-0000000000ac',
      // The company of the job: neither owner is given it.
      legalEntityId,
      readInvocationId: () =>
        Effect.suspend(() => {
          invocationReads += 1;
          return options.invocation ?? Effect.succeed(bulkInvocationId);
        }),
      recordOwnerRequest: (identity: SymmyBulkOwnerRequestIdentity) =>
        Effect.sync(() => {
          pinned.push(identity);
        }),
    };
    return h.provide(
      bulk
        .send(original === undefined ? call : { ...call, original })
        .pipe(withClaim(context), Effect.provideService(FetchHttpClient.Fetch, fetch)),
    );
  };
  return { adapter, h, invocationReads: () => invocationReads, pinned, send, sent };
});
const answersOf = (reply: SymmyBulkOwnerReply) => (reply.status === 'answered' ? reply.answers : []);

it.layer(NodeCrypto.layer)('Catalog and Inventory commands found in one call', (suite) => {
  const evidence = { evidenceRefs: ['symmy-product:source'], reason: 'Symmy product import' };
  const sourceProduct = { name: 'Internal Product', sourceCorrelation };
  const sources = {
    product: { resourceRef: productRef, revision: 2 },
    variant: { resourceRef: variantRef, revision: 2 },
  };
  const readiness = 'commerce.catalog.prepare-source-products-bulk';
  const text = { ...evidence, expectedRevision: 0, facts: { name: 'Vrut' }, locale: 'cs-CZ', productRef };
  const activated = { changed: true, product: { ...result.product, lifecycle: 'ACTIVE', revision: 2 } };
  const provisioned = (disposition: string) => ({
    binding: { disposition, ref: provisionRef('catalog-to-stock-binding', '10000000-0000-4000-8000-000000000063') },
    itemCorrelation: {
      disposition: 'ADOPTED',
      ref: provisionRef('external-stock-correlation', '10000000-0000-4000-8000-000000000064'),
    },
    itemKey: 'unseen-SKU',
    policyRef: provisioningSource.policyRef,
    positions: [
      {
        disposition: 'ADOPTED',
        locationKey: 'warehouse-1',
        positionRef: provisionRef('stock-position', '10000000-0000-4000-8000-000000000065'),
        stockLocationRef: provisioningSource.locations[0]?.stockLocationRef ?? null,
      },
    ],
    stockItem: { disposition: 'ADOPTED', ref: provisionRef('stock-item', '10000000-0000-4000-8000-000000000066') },
  });
  const { policyRef: _policyRef, ...expectedPolicy } = provisioningSource;
  const commands: readonly {
    readonly action: string;
    readonly answer: Schema.Json;
    readonly intent: { readonly _tag: string; readonly payload: Schema.Json; readonly source?: Schema.Json };
    readonly receipt?: Schema.Json;
    readonly single: string;
    readonly step?: string;
    readonly target?: Schema.Json;
  }[] = [
    {
      action: 'commerce.catalog.assign-skus-bulk',
      answer: { changed: true, revision: 1 },
      intent: {
        _tag: 'CatalogAssignVariantSku',
        payload: {
          ...evidence,
          code: 'SKU-1',
          expectedRevision: 0,
          sourceCorrelation,
          target: { kind: 'VARIANT', tenantId, variantId },
        },
      },
      single: 'commerce.catalog.assign-sku',
    },
    {
      action: 'commerce.catalog.set-product-localized-facts-bulk',
      answer: { changed: true, revision: 1 },
      intent: { _tag: 'CatalogSetProductLocalizedFacts', payload: text },
      single: 'commerce.catalog.set-product-localized-facts',
    },
    {
      action: 'commerce.catalog.set-product-localized-facts-bulk',
      answer: { changed: true, revision: 1 },
      intent: { _tag: 'CatalogReadinessName', payload: { ...text, sourceProduct } },
      single: 'commerce.catalog.set-product-localized-facts',
    },
    {
      action: 'commerce.catalog.set-variant-localized-facts-bulk',
      answer: { changed: true, revision: 1 },
      intent: { _tag: 'CatalogSetVariantLocalizedFacts', payload: { ...text, variantRef } },
      single: 'commerce.catalog.set-variant-localized-facts',
    },
    {
      action: readiness,
      answer: { result: { axisRevision: 1, changed: true, productRef }, step: 'AXES' },
      intent: {
        _tag: 'CatalogReadinessAxes',
        payload: {
          axes: [],
          classification: { ...evidence, kind: 'AXIS_INITIALIZATION' },
          expectedAxisRevision: 0,
          productRef,
          reason: evidence.reason,
          sourceProduct,
        },
      },
      receipt: { _tag: 'ReadinessAxes', axisRevision: 1 },
      single: 'commerce.catalog.govern-variant-axes',
      step: 'AXES',
    },
    {
      action: readiness,
      answer: {
        result: {
          changed: true,
          combinationAxisRevision: 1,
          combinationKey: 'a'.repeat(64),
          variant: { ...result.product.variants[0], lifecycle: 'ACTIVE' },
          variantRevision: 2,
        },
        step: 'CONFIRM',
      },
      intent: {
        _tag: 'CatalogReadinessConfirm',
        payload: {
          ...evidence,
          expectedAxisRevision: 1,
          expectedVariantRevision: 1,
          productRef,
          sourceProduct,
          variantRef,
        },
      },
      receipt: { _tag: 'ReadinessVariant', variantRevision: 2 },
      single: 'commerce.catalog.confirm-variant-combination',
      step: 'CONFIRM',
    },
    {
      action: readiness,
      answer: { result: activated, step: 'ACTIVATE' },
      intent: {
        _tag: 'CatalogUpdateProduct',
        payload: {
          expectedRevision: 1,
          productRef,
          reason: evidence.reason,
          sourceProduct,
          targetLifecycle: 'ACTIVE',
        },
      },
      receipt: { _tag: 'ReadinessProduct', productRevision: 2 },
      single: 'commerce.catalog.update-product',
      step: 'ACTIVATE',
    },
    {
      action: readiness,
      answer: {
        result: { changed: true, decisionRevision: 1, decisionState: 'CONFIRMED', productRef },
        step: 'UNTYPED',
      },
      intent: {
        _tag: 'CatalogReadinessUntyped',
        payload: {
          ...evidence,
          decisionState: 'CONFIRMED',
          expectedAxisRevision: 1,
          expectedDecisionRevision: 0,
          expectedProductRevision: 2,
          expectedValueRevisionTokens: [],
          expectedVariantRevisionTokens: [`${variantId}:2`],
          productRef,
          sourceProduct,
          structuredAttributesRequired: false,
          variantAxesRequired: false,
        },
      },
      single: 'commerce.catalog.decide-product-type-unnecessary',
      step: 'UNTYPED',
    },
    {
      action: 'commerce.inventory.provision-source-stock-items-bulk',
      answer: provisioned('ESTABLISHED'),
      intent: {
        _tag: 'InventoryProvision',
        payload: {
          catalogSelection: { productRef, variantRef },
          exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' },
          expectedPolicy,
          itemKey: 'unseen-SKU',
          policyRef: provisioningSource.policyRef,
        },
        source: provisioningSource,
      },
      single: 'commerce.inventory.provision-source-stock-item',
      target: provisioningSource.policyRef,
    },
  ];
  for (const { action, answer, intent, receipt, single, step, target } of commands) {
    suite.effect(`ends ${intent._tag} by its call, with its own receipt and for the Tenant alone`, () =>
      Effect.gen(function* endsCommand() {
        const selected = resolvedAt(single, intent, target ?? productRef);
        const effects = [itemAt(selected, 1), itemAt(selected, 2)];
        const run = yield* recoverCalls(selected, [
          { outcome: 'COMPLETED', result: answer },
          { outcome: 'UNAVAILABLE' },
        ]);
        expect(run.adapter.bulk?.actionKey).toBe(action);
        const [settled, open] = answersOf(yield* run.send(effects));
        expect(settled).toMatchObject({
          completed: true,
          effectId: effects[0]?.ref.effectId,
          outcome: { status: 'accepted_change' },
          status: 'settled',
        });
        expect(settled?.status === 'settled' ? Option.getOrUndefined(settled.receipt) : null).toEqual(receipt);
        expect(open).toEqual({ effectId: effects[1]?.ref.effectId, status: 'unavailable' });
        expect(run.sent[0]?.body.items).toEqual(
          effects.map(({ ref }) => ({
            itemKey: ref.effectId,
            payload: step === undefined ? intent.payload : { command: intent.payload, step },
          })),
        );
        const [exchange] = yield* gatewayRequestsFor(run.h.requests);
        expect(exchange?.legalEntityScope).toBe('tenant');
        expect(exchange?.subject).not.toHaveProperty('legalEntityId');
        // Only a creation is told from its call's invocation.
        expect(run.invocationReads()).toBe(0);
      }),
    );
  }

  suite.effect('keeps a readiness UNIT step in the same Action and refuses a command its Action does not take', () =>
    Effect.gen(function* refusesOther() {
      const unit = resolvedAt('commerce.catalog.set-product-unit-target-divisibility', {
        _tag: 'CatalogReadinessUnit',
        payload: {
          ...evidence,
          divisible: false,
          expectedSources: sources,
          sourceProduct,
          target: { targetId: variantId, targetType: 'commerce.catalog.variant', tenantId, unit: unitRef },
        },
      });
      const refused = yield* recoverCalls(unit, [
        {
          outcome: 'REFUSED',
          refusal: {
            _tag: 'SourceProductReadinessRefused',
            code: 'product_unit_stale',
            kind: 'CONFLICT',
            reason: 'Moved',
          },
        },
      ]);
      expect(refused.adapter.bulk?.actionKey).toBe(readiness);
      expect(answersOf(yield* refused.send([itemAt(unit, 1)]))).toMatchObject([
        { completed: false, outcome: { status: 'conflict' }, receipt: Option.none() },
      ]);
      // A retirement is an update of the same operation, but no readiness step: it is never sent in the call.
      const retirement = resolvedAt('commerce.catalog.update-product', {
        _tag: 'CatalogUpdateProduct',
        payload: { expectedRevision: 1, productRef, reason: 'Retired by the source', targetLifecycle: 'RETIRED' },
      });
      const wrong = yield* recoverCalls(retirement, []);
      expect(Result.isFailure(yield* Effect.result(wrong.send([itemAt(retirement, 1)])))).toBe(true);
      expect(wrong.sent).toEqual([]);
      expect(wrong.pinned).toEqual([]);
    }),
  );

  suite.effect('leaves a call open whose answer is to another readiness step, one without a receipt too', () =>
    Effect.gen(function* swappedSteps() {
      const otherSteps = commands.flatMap(({ intent, single, step }) =>
        step === 'UNTYPED' || step === 'AXES' ? [{ selected: resolvedAt(single, intent), step }] : [],
      );
      const swapped = [
        {
          selected: resolvedAt('commerce.catalog.set-product-unit-target-divisibility', {
            _tag: 'CatalogReadinessUnit',
            payload: {
              ...evidence,
              divisible: false,
              expectedSources: sources,
              sourceProduct,
              target: { targetId: variantId, targetType: 'commerce.catalog.variant', tenantId, unit: unitRef },
            },
          }),
          step: 'UNIT' as const,
        },
        ...otherSteps,
      ];
      expect(swapped.map(({ step }) => step).toSorted()).toEqual(['AXES', 'UNIT', 'UNTYPED']);
      for (const { selected, step } of swapped) {
        for (const answered of ['AXES', 'UNIT', 'UNTYPED'] as const) {
          const run = yield* recoverCalls(selected, [readinessAnswer(answered, true), { outcome: 'UNAVAILABLE' }]);
          const reply = yield* Effect.result(run.send([itemAt(selected, 1), itemAt(selected, 2)]));
          // A failure, never a refusal: the call stays pinned.
          expect(Result.isSuccess(reply), `${answered} to ${step}`).toBe(answered === step);
          expect(run.sent).toHaveLength(1);
        }
      }
    }),
  );

  const createdAs = (original: string, rest: Readonly<Record<string, Schema.Json>> = {}) => ({
    outcome: 'COMPLETED',
    result: { ...result, businessOriginalCreateInvocationId: original, initialVariantRevision: 1, ...rest },
  });
  suite.effect('tells a new Product from an earlier one by the id of its item, never by the shared invocation', () =>
    Effect.gen(function* tellsCreations() {
      const effects = [1, 2, 3, 4].map((index) => itemAt(effect, index));
      const own = bulkOwnerActionItemInvocationId(bulkInvocationId, effects[0]?.ref.effectId ?? '');
      const original = { ...result.product, description: 'Původní popis', name: 'Původní vrut' };
      const run = yield* recoverCalls(effect, [
        createdAs(own),
        createdAs(invocationId, { product: original }),
        {
          outcome: 'REFUSED',
          refusal: {
            _tag: 'ProductPersistenceConflict',
            code: 'product_persistence_conflict',
            conflict: 'PRODUCT_ID',
            reason: 'Taken',
          },
        },
        { outcome: 'UNAVAILABLE' },
      ]);
      const answers = answersOf(yield* run.send(effects));
      const receipts = answers.map((answer) =>
        answer.status === 'settled' ? Option.getOrUndefined(answer.receipt) : answer.status,
      );
      const draft = {
        _tag: 'ProductCreated',
        initialVariantRef: variantRef,
        productRef,
        productRevision: 1,
        variantRevision: 1,
      };
      expect(receipts).toEqual([
        { ...draft, actionInvocationId: own },
        // The later readiness of an earlier draft states the text it was created with.
        {
          ...draft,
          actionInvocationId: invocationId,
          creation: { description: 'Původní popis', name: 'Původní vrut' },
        },
        undefined,
        'unavailable',
      ]);
      expect(answers).toMatchObject([
        { completed: true, outcome: { status: 'accepted_change' } },
        { completed: true, outcome: { originalStatus: 'accepted_change', status: 'duplicate' } },
        { completed: false, outcome: { status: 'conflict' } },
        { status: 'unavailable' },
      ]);
      expect(own).not.toBe(bulkInvocationId);
      expect(run.invocationReads()).toBe(1);
      // The answer of another item, or the invocation of the call itself, never makes a Product this effect's own.
      for (const foreign of [bulkInvocationId, bulkOwnerActionItemInvocationId(bulkInvocationId, 'another-effect')]) {
        const other = yield* recoverCalls(effect, [createdAs(foreign)]);
        const [answer] = answersOf(
          Result.getOrElse(yield* Effect.result(other.send([itemAt(effect, 1)])), () => ({
            status: 'refused' as const,
          })),
        );
        expect(answer?.status === 'settled' ? answer.outcome.status : 'open').not.toBe('accepted_change');
      }
    }),
  );

  suite.effect('settles no creation while Core does not name the invocation of the call', () =>
    Effect.gen(function* unnamed() {
      const run = yield* recoverCalls(effect, [createdAs(invocationId)], {
        invocation: Effect.fail(symmyJobWorkerUnavailable()),
      });
      expect(Result.isFailure(yield* Effect.result(run.send([itemAt(effect, 1)])))).toBe(true);
    }),
  );

  suite.effect('repeats a creation whose reply was lost exactly, and no other or reordered creations', () =>
    Effect.gen(function* lostReply() {
      const effects = [itemAt(effect, 1), itemAt(effect, 2)];
      const own = effects.map(({ ref }) => createdAs(bulkOwnerActionItemInvocationId(bulkInvocationId, ref.effectId)));
      const run = yield* recoverCalls(effect, own, { loseFirst: true });
      expect(Result.isFailure(yield* Effect.result(run.send(effects)))).toBe(true);
      const [original] = run.pinned;
      assert.isDefined(original);
      for (const other of [effects.toReversed(), effects.slice(1), [...effects, itemAt(effect, 3)]]) {
        expect(Result.isFailure(yield* Effect.result(run.send(other, original)))).toBe(true);
      }
      for (const identity of [
        { ...original, authContextRef: 'job:another:run:1' },
        { ...original, executorPrincipalId: tenantId },
      ]) {
        expect(Result.isFailure(yield* Effect.result(run.send(effects, identity)))).toBe(true);
      }
      expect(run.sent).toHaveLength(1);
      expect(answersOf(yield* run.send(effects, original))).toMatchObject([
        { outcome: { status: 'accepted_change' } },
        { outcome: { status: 'accepted_change' } },
      ]);
      expect(run.sent).toHaveLength(2);
      expect(run.sent[1]).toEqual(run.sent[0]);
    }),
  );
});

const priceAssessment = (assessment: Readonly<Record<string, string>>) => () =>
  Response.json({ ...assessment, sourceAssertionId: definePriceIntent.payload.sourceAssertion.sourceAssertionId });

it.layer(NodeCrypto.layer)('Owner refusals settle instead of being retried as an outage', (suite) => {
  const price = cardEffect(priceEffectOf());
  // Each answer is a whole delivery, so each is a test of its own with a time budget of its own.
  suite.effect.each([
    {
      action: 'create-product',
      answer: problemAnswer('CreateProductActionInvalidProblem', 400),
      expected: 'invalid',
      label: 'a refused payload',
      selected: effect,
    },
    {
      action: 'create-product',
      answer: problemAnswer('CreateProductActionIneligibleProblem', 422, 'action_policy_denied'),
      expected: 'denied',
      label: 'a policy denial',
      selected: effect,
    },
    {
      action: 'create-variant',
      answer: problemAnswer('CreateVariantActionNotFoundProblem', 404, 'variant_action_not_found'),
      expected: 'unresolved',
      label: 'a missing Product',
      selected: dependentVariantEffect,
    },
    {
      action: 'set-product-localized-facts',
      answer: problemAnswer('SetProductLocalizedFactsActionNotFoundProblem', 404, 'localized_facts_not_found'),
      expected: 'unresolved',
      label: 'a missing text target',
      selected: cardEffect(productFactsEffectOf()),
    },
    {
      action: 'update-product',
      answer: problemAnswer('UpdateProductActionInvalidProblem', 400),
      expected: 'invalid',
      label: 'a refused lifecycle',
      selected: cardEffect(updateEffectOf()),
    },
    {
      action: 'define-price',
      answer: problemAnswer('DefinePriceActionIneligibleProblem', 422, 'define_price_effective_time_invalid'),
      expected: 'invalid',
      label: 'a refused effective time',
      selected: price,
    },
    {
      action: 'define-price',
      answer: priceAssessment({ outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID', reason: 'MAPPING_REJECTED' }),
      expected: 'invalid',
      label: 'a Price known to be invalid',
      selected: price,
    },
    // Pricing answered these two as a 503 outage before; it holds them now, so they settle instead of being retried.
    {
      action: 'define-price',
      answer: priceAssessment({
        outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD',
        reason: 'CURRENCY_NOT_SUPPORTED_FOR_TENANT',
      }),
      expected: 'unresolved',
      label: 'a Price held for its currency',
      selected: price,
    },
    {
      action: 'define-price',
      answer: priceAssessment({ outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD', reason: 'TARGET_UNRESOLVED' }),
      expected: 'unresolved',
      label: 'a Price held for its Catalog target',
      selected: price,
    },
    {
      action: 'provision-source-stock-item',
      answer: problemAnswer(
        'ProvisionSourceStockItemActionIneligibleProblem',
        422,
        'source_stock_item_provisioning_rejected',
        'ITEM_CORRELATION_CONFLICT',
      ),
      expected: 'invalid',
      label: 'a rejected stock item',
      selected: provisionEffectOf(),
    },
    {
      action: 'import-source-assertion',
      answer: problemAnswer(
        'ImportSourceAssertionActionIneligibleProblem',
        422,
        'inventory_source_import_request_rejected',
      ),
      expected: 'invalid',
      label: 'a rejected stock observation',
      selected: stockEffectForBackend('native-backend-A'),
    },
  ])('settles a refusal an owner declares: $label ($action)', ({ action, answer, expected, selected }) =>
    Effect.gen(function* refusal() {
      const run = yield* runCounted(
        selected,
        { dependencies: cardParents.fresh, inventoryBackendId: 'native-backend-A', legalEntityId },
        { [`/actions/${action}`]: answer },
      );
      expect(run.status).toBe(expected);
      expect(run.calls).toEqual([action]);
    }),
  );

  // An outage, a refusal that is not the owner's, and an invocation Core lost stay with the retry. Only an outage the
  // owner or the way to it states is sent again within the delivery; the others wait for the next one.
  suite.effect.each([
    {
      action: 'create-product',
      answer: () => new Response('Bad gateway', { status: 502 }),
      label: 'an unreachable owner',
      selected: effect,
      withinDelivery: true,
    },
    {
      action: 'define-price',
      answer: () =>
        Response.json(
          {
            _tag: 'DefinePriceActionUnavailableProblem',
            code: 'pricing_catalog_selection_unavailable',
            detail: 'Unavailable',
            retryable: true,
            status: 503,
            title: 'Unavailable',
            type: 'https://ontos.dev/problems/unavailable',
          },
          { headers: { 'content-type': 'application/problem+json' }, status: 503 },
        ),
      label: 'an outage behind Pricing',
      selected: price,
      withinDelivery: true,
    },
    {
      action: 'create-product',
      answer: () => new Response('Not found', { status: 404 }),
      label: 'a 404 no owner declared',
      selected: effect,
      withinDelivery: false,
    },
    {
      action: 'create-product',
      answer: problemAnswer('CreateProductActionNotFoundProblem', 404, 'action_invocation_not_found'),
      label: 'an invocation Core lost',
      selected: effect,
      withinDelivery: false,
    },
    {
      action: 'create-product',
      answer: problemAnswer('CreateProductActionPreconditionProblem', 428),
      label: 'a missing precondition',
      selected: effect,
      withinDelivery: false,
    },
  ])('keeps retrying what is no refusal: $label ($action)', ({ action, answer, selected, withinDelivery }) =>
    Effect.gen(function* outage() {
      const run = yield* runCounted(
        selected,
        { dependencies: cardParents.fresh, inventoryBackendId: 'native-backend-A', legalEntityId },
        { [`/actions/${action}`]: answer },
      );
      const failure = Option.getOrUndefined(run.failure);
      assert.isDefined(failure);
      expect(failure).toMatchObject({ code: 'symmy_job_worker_unavailable' });
      expect(isRetryableOwnerFailure(failure)).toBe(withinDelivery);
      expect(run.calls).toEqual([action]);
    }),
  );

  suite.effect.each([
    {
      expected: 'unresolved',
      outcome: {
        reason: 'No selected Inventory Backend exists for the source assertion scope',
        status: 'REJECTED',
      },
    },
    {
      expected: 'conflict',
      outcome: {
        conflictRefs: [provisionRef('inventory-source-conflict', '10000000-0000-4000-8000-000000000067')],
        reason: 'INVENTORY_SOURCE_CONFLICT',
        reconciliationRequired: true,
        status: 'INDETERMINATE',
      },
    },
    {
      expected: 'unresolved',
      outcome: {
        reason: 'Owner evidence cannot establish an order relative to accepted source evidence',
        reconciliationRequired: true,
        status: 'INDETERMINATE',
      },
    },
  ])('settles the stock answer Inventory committed to its ledger as $expected', ({ expected, outcome }) =>
    Effect.gen(function* committedStockAnswer() {
      const run = yield* runCounted(
        stockEffectForBackend('native-backend-A'),
        { inventoryBackendId: 'native-backend-A' },
        {
          '/actions/import-source-assertion': () =>
            Response.json({
              items: [{ assertionId: '10000000-0000-4000-8000-000000000051', ...outcome }],
              summary: {
                accepted: 0,
                allItemsDeterminate: outcome.status !== 'INDETERMINATE',
                duplicates: 0,
                indeterminate: outcome.status === 'INDETERMINATE' ? 1 : 0,
                rejected: outcome.status === 'REJECTED' ? 1 : 0,
                stale: 0,
              },
            }),
        },
      );
      expect(run.status).toBe(expected);
    }),
  );

  suite.effect('settles an original call Core rejected as denied and keeps a failed one with the retry', () =>
    Effect.gen(function* rejectedOriginal() {
      for (const [status, expected] of [
        ['rejected', { outcome: { status: 'denied' }, status: 'settled' }],
        ['failed', { status: 'unavailable' }],
      ] as const) {
        const h = harness(false);
        yield* h.provide(
          Effect.gen(function* recoverRejected() {
            const adapter = yield* h.adapter;
            const proof = yield* originalProof(h.input);
            const recovered = yield* adapter.recover({
              ...proof,
              readOriginalActionInvocation: () =>
                Effect.succeed(Option.some({ actionInvocationId: invocationId, status })),
            });
            expect(recovered).toMatchObject(expected);
            expect(h.requests).toHaveLength(0);
          }),
        );
      }
    }),
  );
});

const completionOperation = {
  entrypointKey: 'commerce.catalog.complete-source-products-bulk',
  moduleId: 'commerce.catalog',
  schemaVersion: '1',
};
const completionFacts = {
  divisible: false,
  evidenceRefs: ['symmy-product:source'],
  locale: 'cs-CZ',
  name: 'Internal Product',
  unitRef,
};
const readinessOf = (step: string, operation: typeof completionOperation, effectKey: string) => {
  const selected = dependentEffect(
    { _tag: 'CatalogReadiness', ...completionFacts, kind: 'AXIS_FREE_UNTYPED', step },
    operation,
  );
  return Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
    ...selected,
    effectKey,
    ref: { ...selected.ref, effectId: '10000000-0000-4000-8000-000000000072' },
  });
};
/** A Product completed at once, in the plan item of its creation. */
const completion = readinessOf('COMPLETE', completionOperation, 'readiness-complete');
const planWith = (prepared: SymmyPinnedEffect) =>
  Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
    items: [{ effects: [effect, prepared], itemId: effect.itemId, itemKey: productParent.itemKey }],
  });
const createdDraft = {
  _tag: 'ProductCreated',
  actionInvocationId: invocationId,
  initialVariantRef: variantRef,
  productRef,
  productRevision: 1,
  variantRevision: 1,
};
/** The creation a completion waits for, new or of an earlier import, with its receipt. */
const creationWith = (receipt: Schema.Json, resumed = false) => ({
  ...(resumed ? reimportParentState : parentState),
  ownerReceipt: Option.some(Schema.decodeUnknownSync(SymmyCatalogPricingInventoryReceiptSchema)(receipt)),
});
const completionPayload = {
  ...completionFacts,
  expectedProductRevision: 1,
  expectedVariantRevision: 1,
  productRef,
  reason: 'Symmy product import',
  sourceProduct: { name: 'Internal Product', sourceCorrelation },
  variantRef,
};
const completedAnswer = (changed: boolean, completed: Schema.Json = productRef) => ({
  outcome: 'COMPLETED',
  result: { changed, lifecycle: 'ACTIVE', productRef: completed, productRevision: 2 },
});

const bySingleAction = ([left = '']: readonly string[], [right = '']: readonly string[]) => left.localeCompare(right);
it.layer(NodeCrypto.layer)('Products completed at once', (suite) => {
  const bulkOf = Effect.fnUntraced(function* bulkOf(selected = completion) {
    const h = harness(false, selected);
    const adapter = yield* h.provide(h.adapter);
    const bulk = yield* Effect.fromNullishOr(adapter.bulk);
    return { adapter, bulk, h, input: { ...h.input, acceptedPlan: planWith(completion) } };
  });

  suite.effect('starts every supported owner operation in bulk and never sends completion alone', () =>
    Effect.gen(function* onlyOperation() {
      const adapters = yield* makeSymmyCatalogPricingInventoryAdapters;
      const expected = symmyBulkOwnerOperations.filter(({ moduleId }) =>
        ['commerce.catalog', 'commerce.pricing', 'commerce.inventory'].includes(moduleId),
      );
      expect(
        adapters
          .flatMap(({ bulk, operation }) => (bulk === undefined ? [] : [[operation.entrypointKey, bulk.actionKey]]))
          .toSorted(bySingleAction),
      ).toEqual(
        expected.map(({ actionKey, singleActionKey }) => [singleActionKey, actionKey]).toSorted(bySingleAction),
      );
      const { adapter, h, input } = yield* bulkOf();
      const waiting = { ...input, dependencies: [creationWith(createdDraft)] };
      expect(Result.isFailure(yield* h.provide(Effect.result(adapter.execute(waiting))))).toBe(true);
      expect(Result.isFailure(yield* h.provide(Effect.result(adapter.recover(waiting))))).toBe(true);
      expect(h.requests).toEqual([]);
    }),
  );

  suite.effect('resolves a new draft to its one command, and a stored command only to itself', () =>
    Effect.gen(function* resolvesDraft() {
      const { bulk, h, input } = yield* bulkOf();
      const dependencies = [creationWith(createdDraft)];
      const resolved = yield* h
        .provide(bulk.resolve({ ...input, dependencies }))
        .pipe(Effect.filterOrFail(Schema.is(SymmyPinnedEffectSchema), () => 'A draft must be sent'));
      expect(resolved).toMatchObject({
        intent: { _tag: 'CatalogReadinessComplete', payload: completionPayload },
        ref: { effectId: completion.ref.effectId, originalTarget: productRef },
      });
      // Resolving asks no owner.
      expect(h.requests).toEqual([]);
      // An item its owner rolled back is resolved again from the command its first call stored.
      expect(yield* h.provide(bulk.resolve({ ...input, dependencies, effect: resolved }))).toEqual(resolved);
      const changed = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
        ...resolved,
        intent: { _tag: 'CatalogReadinessComplete', payload: { ...completionPayload, name: 'Another name' } },
      });
      expect(
        Result.isFailure(yield* h.provide(Effect.result(bulk.resolve({ ...input, dependencies, effect: changed })))),
      ).toBe(true);
    }),
  );

  suite.effect('states the first text of a resumed draft from the receipt, and sends nothing without it', () =>
    Effect.gen(function* resumesDraft() {
      const { bulk, h, input } = yield* bulkOf();
      const creation = { description: 'Původní popis', name: 'Původní vrut' };
      const resolved = yield* h.provide(
        bulk.resolve({ ...input, dependencies: [creationWith({ ...createdDraft, creation }, true)] }),
      );
      expect(resolved).toMatchObject({ intent: { payload: { sourceProduct: { ...creation, sourceCorrelation } } } });
      const { variantRevision: _revision, ...unproven } = createdDraft;
      for (const parent of [creationWith(createdDraft, true), creationWith(unproven)]) {
        expect(
          Result.isFailure(yield* h.provide(Effect.result(bulk.resolve({ ...input, dependencies: [parent] })))),
        ).toBe(true);
      }
      expect(h.requests).toEqual([]);
    }),
  );

  suite.effect('ends an active Product unchanged and a retired one as a conflict, and leaves a draft to its call', () =>
    Effect.gen(function* endsUnsent() {
      const { bulk, h, input } = yield* bulkOf();
      const settleUnsent = yield* Effect.fromNullishOr(bulk.settleUnsent);
      const { productRevision: _product, variantRevision: _variant, ...held } = createdDraft;
      const endOf = (receipt: Schema.Json) =>
        settleUnsent({ ...input, dependencies: [creationWith(receipt, true)] }).pipe(
          Effect.map((ended) => Option.getOrUndefined(ended)?.status),
        );
      expect(yield* endOf({ ...held, lifecycle: 'ACTIVE' })).toBe('accepted_no_change');
      expect(yield* endOf({ ...held, lifecycle: 'RETIRED' })).toBe('conflict');
      expect(yield* endOf(createdDraft)).toBeUndefined();
      // Without the settled creation nothing proves what became of the Product.
      expect(Result.isFailure(yield* Effect.result(settleUnsent({ ...input, dependencies: [] })))).toBe(true);
      expect(h.requests).toEqual([]);
    }),
  );

  suite.effect('sends a single Product in a call of one, and repeats exactly that call after a lost reply', () =>
    Effect.gen(function* sendsOne() {
      const command = resolvedAt(completionOperation.entrypointKey, {
        _tag: 'CatalogReadinessComplete',
        payload: completionPayload,
      });
      const run = yield* recoverCalls(command, [completedAnswer(true)], { loseFirst: true });
      expect(Result.isFailure(yield* Effect.result(run.send([command])))).toBe(true);
      const [original] = run.pinned;
      assert.isDefined(original);
      for (const identity of [
        { ...original, authContextRef: 'job:another:run:1' },
        { ...original, executorPrincipalId: tenantId },
        { ...original, requestHash: '0'.repeat(64) },
      ]) {
        expect(Result.isFailure(yield* Effect.result(run.send([command], identity)))).toBe(true);
      }
      expect(run.sent).toHaveLength(1);
      const [answer] = answersOf(yield* run.send([command], original));
      expect(answer).toMatchObject({ completed: true, outcome: { status: 'accepted_change' }, status: 'settled' });
      const receipt = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema)({
        _tag: 'ReadinessCompleted',
        ...completedAnswer(true).result,
      });
      expect(answer).toHaveProperty('receipt', Option.some(receipt));
      expect(run.sent[1]).toEqual(run.sent[0]);
      expect(run.sent[0]?.body.items).toEqual([{ itemKey: command.ref.effectId, payload: completionPayload }]);
      const [exchange] = yield* gatewayRequestsFor(run.h.requests);
      expect(exchange?.legalEntityScope).toBe('tenant');
    }),
  );

  suite.effect('settles each Product by its own answer, and none by the answer of another Product', () =>
    Effect.gen(function* settlesOwn() {
      const command = resolvedAt(completionOperation.entrypointKey, {
        _tag: 'CatalogReadinessComplete',
        payload: completionPayload,
      });
      const refusal = {
        outcome: 'REFUSED',
        refusal: {
          _tag: 'SourceProductReadinessRefused',
          code: 'product_lifecycle_conflict',
          kind: 'CONFLICT',
          reason: 'Retired',
        },
      };
      const run = yield* recoverCalls(command, [completedAnswer(false), refusal, { outcome: 'UNAVAILABLE' }]);
      const answers = answersOf(yield* run.send([1, 2, 3].map((index) => itemAt(command, index))));
      expect(answers).toMatchObject([
        { completed: true, outcome: { status: 'accepted_no_change' } },
        { completed: false, outcome: { status: 'conflict' }, receipt: Option.none() },
        { status: 'unavailable' },
      ]);
      // Another Product, or the same id in another Tenant, whether the owner says it changed or not.
      for (const other of [
        { ...productRef, resourceId: variantId },
        { ...productRef, tenantId: executorId },
      ]) {
        for (const changed of [true, false]) {
          const wrong = yield* recoverCalls(command, [completedAnswer(changed, other)]);
          expect(Result.isFailure(yield* Effect.result(wrong.send([command])))).toBe(true);
          expect(wrong.sent).toHaveLength(1);
        }
      }
    }),
  );

  suite.effect('keeps the first text of a draft created again alone, only for a job that completes it at once', () =>
    Effect.gen(function* keepsFirst() {
      const original = { ...result.product, description: 'Původní popis', name: 'Původní vrut' };
      const steps = readinessOf(
        'AXES',
        { ...completionOperation, entrypointKey: 'commerce.catalog.govern-variant-axes' },
        'readiness-axes',
      );
      for (const [prepared, current, kept] of [
        [completion, reimportInvocationId, { description: original.description, name: original.name }],
        [completion, invocationId, undefined],
        [steps, reimportInvocationId, undefined],
      ] as const) {
        const h = harness(false);
        const fetch: typeof globalThis.fetch = (input, init) => {
          const request = new Request(input, init);
          return request.url.endsWith('/actions/create-product')
            ? Promise.resolve(Response.json({ ...result, initialVariantRevision: 1, product: original }))
            : h.fetch(request);
        };
        const outcome = yield* h.provide(
          h.adapter.pipe(
            Effect.flatMap((adapter) =>
              adapter.execute({
                ...h.input,
                acceptedPlan: planWith(prepared),
                readOriginalActionInvocation: () =>
                  Effect.succeed(Option.some({ actionInvocationId: current, status: 'succeeded' })),
              }),
            ),
            Effect.provideService(FetchHttpClient.Fetch, fetch),
          ),
        );
        expect(outcome.status).toBe(current === invocationId ? 'accepted_change' : 'duplicate');
        expect(h.receipts).toEqual([kept === undefined ? createdDraft : { ...createdDraft, creation: kept }]);
      }
    }),
  );
});
