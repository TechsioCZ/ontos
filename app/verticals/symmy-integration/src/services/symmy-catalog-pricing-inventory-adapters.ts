import { computeActionRequestHash, computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  assignSkuRequestIdentity,
  bindInitialVariantSourceRequestIdentity,
  correctProductRequestIdentity,
  createProductRequestIdentity,
  createVariantRequestIdentity,
  setProductLocalizedFactsRequestIdentity,
  setVariantLocalizedFactsRequestIdentity,
  updateProductRequestIdentity,
} from '@app/catalog/api/native-action-request-identity';
import { ConfirmGtinPayloadSchema, GtinHolderSchema, ValidGtinCodeSchema } from '@app/catalog/api/confirm-gtin-action';
import { executeConfirmGtinWithAuthorization } from '@app/catalog/api/confirm-gtin-action-client';
import { executeConfirmGtinRecoveryWithAuthorization } from '@app/catalog/api/confirm-gtin-recovery-client';
import { AddProductCategoryAssignmentPayloadSchema } from '@app/catalog/api/add-product-category-assignment-action';
import { executeAddProductCategoryAssignmentWithAuthorization } from '@app/catalog/api/client';
import { executeAddProductCategoryAssignmentRecoveryWithAuthorization } from '@app/catalog/api/add-product-category-assignment-recovery-client';
import { CreateProductRecoveryRequestSchema } from '@app/catalog/api/create-product-recovery';
import {
  GovernVariantAxesActionConflictProblemSchema,
  GovernVariantAxesPayloadSchema,
} from '@app/catalog/api/govern-variant-axes-action';
import { ConfirmVariantCombinationPayloadSchema } from '@app/catalog/api/confirm-variant-combination-action';
import { SetProductLocalizedFactsPayloadSchema } from '@app/catalog/api/set-product-localized-facts-action';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '@app/catalog/api/set-product-unit-target-divisibility-action';
import { DecideProductTypeUnnecessaryPayloadSchema } from '@app/catalog/api/decide-product-type-unnecessary-action';
import { executeGovernVariantAxesWithAuthorization } from '@app/catalog/api/govern-variant-axes-action-client';
import { executeGovernVariantAxesRecoveryWithAuthorization } from '@app/catalog/api/govern-variant-axes-recovery-client';
import { executeConfirmVariantCombinationWithAuthorization } from '@app/catalog/api/confirm-variant-combination-action-client';
import { executeConfirmVariantCombinationRecoveryWithAuthorization } from '@app/catalog/api/confirm-variant-combination-recovery-client';
import { executeSetProductUnitTargetDivisibilityWithAuthorization } from '@app/catalog/api/set-product-unit-target-divisibility-action-client';
import { executeSetProductUnitTargetDivisibilityRecoveryWithAuthorization } from '@app/catalog/api/set-product-unit-target-divisibility-recovery-client';
import { executeDecideProductTypeUnnecessaryWithAuthorization } from '@app/catalog/api/decide-product-type-unnecessary-action-client';
import { executeDecideProductTypeUnnecessaryRecoveryWithAuthorization } from '@app/catalog/api/decide-product-type-unnecessary-recovery-client';
import {
  ProvisionSourceStockItemPayloadSchema,
  SourceProvisioningExpectedPolicySchema,
} from '@app/inventory/source-provisioning';
import type { SourceStockItemProvisioning } from '@app/inventory/source-provisioning';
import { SourceStockItemProvisioningReceiptRequestSchema } from '@app/inventory/api/source-stock-item-provisioning-receipt';
import { InventorySourceImportReceiptRequestSchema } from '@app/inventory/api/inventory-source-import-receipt';
import { prepareImportSourceAssertionRequestIdentity } from '@app/inventory/source-import';
import type { PriceGroupSourceCorrelation } from '@app/price-group-catalog/apis/price-group-source-associations';
import { PriceGroupResultLookupRequestSchema } from '@app/price-group-catalog/apis/price-group-result-lookup';
import {
  prepareCreatePriceGroupOriginalRequestIdentity,
  prepareCreatePriceGroupDefinitionRevisionOriginalRequestIdentity,
} from '@app/price-group-catalog/source-request-identity';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import type { DefinePriceResult } from '@app/pricing/actions/define-price';
import { PriceSourceResultLookupRequestSchema } from '@app/pricing/apis/price-source-result-lookup';
import {
  prepareDefinePriceOriginalRequestIdentity,
  prepareRevisePriceOriginalRequestIdentity,
} from '@app/pricing/source-request-identity';
import { AssignSkuActionConflictProblemSchema } from '@app/catalog/api/assign-sku-action';
import { executeAssignSkuWithAuthorization } from '@app/catalog/api/assign-sku-action-client';
import { executeAssignSkuRecoveryWithAuthorization } from '@app/catalog/api/assign-sku-recovery-client';
import { executeBindInitialVariantSourceWithAuthorization } from '@app/catalog/api/bind-initial-variant-source-action-client';
import { executeBindInitialVariantSourceRecoveryWithAuthorization } from '@app/catalog/api/bind-initial-variant-source-recovery-client';
import { executeCatalogSourceProductsWithAuthorization } from '@app/catalog/api/catalog-source-products-client';
import { executeCorrectProductWithAuthorization } from '@app/catalog/api/correct-product-action-client';
import { executeCorrectProductRecoveryWithAuthorization } from '@app/catalog/api/correct-product-recovery-client';
import { executeCreateProductWithAuthorization } from '@app/catalog/api/create-product-action-client';
import { executeCreateProductRecoveryWithAuthorization } from '@app/catalog/api/create-product-recovery-client';
import { executeCreateVariantWithAuthorization } from '@app/catalog/api/create-variant-action-client';
import { executeCreateVariantRecoveryWithAuthorization } from '@app/catalog/api/create-variant-recovery-client';
import { executeSetProductLocalizedFactsWithAuthorization } from '@app/catalog/api/set-product-localized-facts-action-client';
import { executeSetProductLocalizedFactsRecoveryWithAuthorization } from '@app/catalog/api/set-product-localized-facts-recovery-client';
import { executeSetVariantLocalizedFactsWithAuthorization } from '@app/catalog/api/set-variant-localized-facts-action-client';
import { executeSetVariantLocalizedFactsRecoveryWithAuthorization } from '@app/catalog/api/set-variant-localized-facts-recovery-client';
import { executeUpdateProductWithAuthorization } from '@app/catalog/api/update-product-action-client';
import { executeUpdateProductRecoveryWithAuthorization } from '@app/catalog/api/update-product-recovery-client';
import type { CreateProductPayloadSchema } from '@app/catalog/api/create-product-action';
import type { CreateProductRecoveryResponseSchema } from '@app/catalog/api/create-product-recovery';
import { CreateVariantPayloadSchema } from '@app/catalog/api/create-variant-action';
import { UpdateProductPayloadSchema } from '@app/catalog/api/update-product-action';
import type {
  CatalogSourceCorrelationSchema,
  CatalogSourceRevision,
} from '@app/catalog/domain/catalog-source-correlation';
import { ProductActionInvocationIdSchema } from '@app/catalog/domain/product';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  executeProvisionSourceStockItemWithAuthorization,
  executeSourceStockItemProvisioningReceiptWithAuthorization,
  executeImportSourceAssertionWithAuthorization,
  executeInventorySourceImportReceiptWithAuthorization,
} from '@app/inventory/api/client';
import { InventorySourceImportActionInvocationIdSchema } from '@app/inventory/source-import-outcome';
import type { InventorySourceImportOutcome } from '@app/inventory/source-import-outcome';
import { CreatePriceGroupPayloadSchema } from '@app/price-group-catalog/actions/create-price-group';
import {
  executeCreatePriceGroupWithAuthorization,
  executePriceGroupCatalogHeadWithAuthorization,
  executePriceGroupSourceAssociationsWithAuthorization,
  executeCreatePriceGroupDefinitionRevisionWithAuthorization,
  executePriceGroupResultLookupWithAuthorization,
} from '@app/price-group-catalog/api/client';
import { executePriceSourceResultLookupWithAuthorization } from '@app/pricing/api/client';
import { executeDefinePriceWithAuthorization } from '@app/pricing-contracts/define-price/client';
import { executePriceDefinitionWithAuthorization } from '@app/pricing-contracts/price-definition/client';
import { executeRevisePriceWithAuthorization } from '@app/pricing-contracts/revise-price/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { Context, Effect, Exit, Layer, Match, Option, Predicate, Ref, Schema, Semaphore, Stream, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';

import {
  SymmyCatalogPricingInventoryReceiptSchema,
  SymmyCatalogPricingInventoryIntentSchema,
} from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import type {
  SymmyCatalogPricingInventoryReceipt,
  SymmyCatalogPricingInventoryIntent,
} from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import { SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { decodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import type {
  SymmyExecutionOutcome,
  SymmyOwnerReceipt,
  SymmyPinnedEffect,
} from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
  SymmyOriginalEffectRecovery,
} from './symmy-effect-adapters.service.ts';
import {
  symmyJobWorkerDelegationFailure,
  symmyJobWorkerInvalid,
  symmyJobWorkerUnavailable,
} from './symmy-job-worker-error.ts';
import { awaitsWorkloadBinding } from './symmy-owner-answer-settles.ts';
import { readOriginalOwnerAttempt } from './symmy-owner-request-recovery.ts';
import { symmyBulkOwnerOperationOf } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import type { SymmyBulkOwnerOperation } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import {
  symmyProductCompletionCommand,
  symmyProductCompletionOperation,
} from '../../shared/domain/symmy-source-product-completion.ts';
import { symmyBulkAdapterOf } from './symmy-bulk-owner-adapter.ts';
import type { SymmyBulkOwnerCommand } from './symmy-bulk-owner-adapter.ts';

const committedEvidence = Schema.Struct({ invocationId: ProductActionInvocationIdSchema });
const problemStatus = Schema.Struct({ status: Schema.Int });
const catalogRecoveryRequest = Schema.Struct({ invocationId: ProductActionInvocationIdSchema });
const strictIntentDecoder = Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema, {
  onExcessProperty: 'error',
});
/** The strictly decoded intent of an effect. An execution decodes it once and hands it to each of its checks. */
const strictIntentOf = ({ intent }: SymmyPinnedEffect) =>
  strictIntentDecoder(intent).pipe(Effect.mapError(symmyJobWorkerInvalid));
const readinessActivateKey = 'readiness-activate';
const decodeReadinessInput = <Decoded>(schema: Schema.Decoder<Decoded>, value: typeof Schema.Json.Type) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(symmyJobWorkerInvalid));
const sameRef = (
  left: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  },
  right: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  },
) =>
  left.resourceId === right.resourceId &&
  left.tenantId === right.tenantId &&
  left.moduleId === right.moduleId &&
  left.resourceType === right.resourceType;
const safeOutcome = (
  input: SymmyEffectAdapterInput,
  status:
    | 'accepted_change'
    | 'accepted_no_change'
    | 'stale'
    | 'conflict'
    | 'denied'
    | 'indeterminate'
    | 'unresolved'
    | 'invalid'
    | 'unavailable',
): SymmyExecutionOutcome => ({
  effectId: input.effect.ref.effectId,
  owner: input.effect.ref.operation.moduleId,
  status,
});
const readinessResolvedIntentSchema = Schema.Union([
  Schema.TaggedStruct('CatalogReadinessAxes', {}),
  Schema.TaggedStruct('CatalogReadinessConfirm', {}),
  Schema.TaggedStruct('CatalogReadinessName', {}),
  Schema.TaggedStruct('CatalogReadinessUnit', {}),
  Schema.TaggedStruct('CatalogReadinessUntyped', {}),
  Schema.TaggedStruct('CatalogReadinessComplete', {}),
  Schema.TaggedStruct('CatalogAddProductCategoryAssignment', {}),
]);
type ReadinessStep = Extract<
  Extract<SymmyCatalogPricingInventoryIntent, { readonly _tag: 'CatalogProductDependentEffect' }>['request'],
  { readonly _tag: 'CatalogReadiness' }
>['step'];
/** Whether the job prepares the Product this effect creates, by the given step if one is named. */
const readinessEffectInPlan = (input: SymmyEffectAdapterInput, step?: ReadinessStep) => {
  const item = input.acceptedPlan?.items.find(({ itemId }) => itemId === input.effect.itemId);
  return (
    item !== undefined &&
    input.acceptedPlan?.items.some(({ effects }) =>
      effects.some(
        ({ intent }) =>
          Predicate.isTagged(intent, 'CatalogProductDependentEffect') &&
          Predicate.isTagged(intent.request, 'CatalogReadiness') &&
          (step === undefined || intent.request.step === step) &&
          intent.parent.effectKey === input.effect.effectKey &&
          intent.parent.itemKey === item.itemKey,
      ),
    ) === true
  );
};

const provisioningOutcome = (
  input: SymmyEffectAdapterInput,
  provisioning: SourceStockItemProvisioning,
): SymmyExecutionOutcome =>
  safeOutcome(
    input,
    [provisioning.stockItem, provisioning.binding, provisioning.itemCorrelation, ...provisioning.positions].some(
      ({ disposition }) => disposition === 'ESTABLISHED',
    )
      ? 'accepted_change'
      : 'accepted_no_change',
  );

const initialVariantBindingOutcome = (input: SymmyEffectAdapterInput, { changed }: { readonly changed?: boolean }) => {
  if (changed === undefined) {
    return safeOutcome(input, 'unresolved');
  }
  return safeOutcome(input, changed ? 'accepted_change' : 'accepted_no_change');
};

const projectSymmyInventoryOutcome = (
  input: SymmyEffectAdapterInput,
  result: InventorySourceImportOutcome,
): SymmyExecutionOutcome =>
  Match.value(result).pipe(
    Match.discriminatorsExhaustive('status')({
      ACCEPTED: () => safeOutcome(input, 'accepted_change'),
      DUPLICATE: (): SymmyExecutionOutcome => ({
        effectId: input.effect.ref.effectId,
        originalStatus: 'accepted_change',
        owner: input.effect.ref.operation.moduleId,
        status: 'duplicate',
      }),
      // Inventory committed this answer to its ledger and repeats it for the same observation, so no retry settles it.
      INDETERMINATE: ({ reason }) =>
        safeOutcome(input, reason === 'INVENTORY_SOURCE_CONFLICT' ? 'conflict' : 'unresolved'),
      REJECTED: ({ reason }) =>
        Match.value(reason).pipe(
          Match.when('No selected Inventory Backend exists for the source assertion scope', () =>
            safeOutcome(input, 'unresolved'),
          ),
          Match.when('ASSERTION_ID_CONFLICT', () => safeOutcome(input, 'conflict')),
          Match.orElse(() => safeOutcome(input, 'invalid')),
        ),
      STALE: () => safeOutcome(input, 'stale'),
    }),
  );

const settledParentOutcomeSchema = Schema.Literals(['accepted_change', 'accepted_no_change', 'duplicate']);

const qualifiedSource = (
  input: SymmyEffectAdapterInput,
  source:
    | {
        readonly issuerId: string;
        readonly mappingRevision: string;
        readonly recordId: string;
        readonly recordNamespace: string;
        readonly routeScope: string;
        readonly sourceOccurrenceId?: string;
      }
    | undefined,
) => {
  const { ref } = input.effect;
  const { record } = ref.occurrence;
  return (
    source !== undefined &&
    source.issuerId === record.issuerId &&
    source.routeScope === record.route.integrationRouteId &&
    source.recordNamespace === record.sourceNamespace &&
    source.recordId === record.sourceRecordId &&
    source.mappingRevision === ref.mappingVersion &&
    source.sourceOccurrenceId === ref.occurrence.occurrenceId
  );
};

const priceSourceMatches = (
  input: SymmyEffectAdapterInput,
  source: {
    readonly mapping: { readonly mappingContractVersion: string };
    readonly sourceRecord: {
      readonly sourceRecordRef: string;
      readonly sourceSystem: { readonly ownerModuleId: string; readonly sourceSystemRef: string };
    };
  },
) =>
  input.pricingSourceSystem !== undefined &&
  source.sourceRecord.sourceSystem.ownerModuleId === input.pricingSourceSystem.ownerModuleId &&
  source.sourceRecord.sourceSystem.sourceSystemRef === input.pricingSourceSystem.sourceSystemRef &&
  source.sourceRecord.sourceRecordRef === input.effect.ref.occurrence.record.sourceRecordId &&
  source.mapping.mappingContractVersion === input.effect.ref.mappingVersion;

const priceGroupSourceMatches = (
  input: SymmyEffectAdapterInput,
  source:
    | {
        readonly issuer: string;
        readonly mappingVersion: string;
        readonly namespace: string;
        readonly recordKey: string;
        readonly routeId: string;
        readonly sourceOccurrenceId?: string;
      }
    | undefined,
) => {
  const { record } = input.effect.ref.occurrence;
  return (
    source !== undefined &&
    source.issuer === record.issuerId &&
    source.routeId === record.route.integrationRouteId &&
    source.namespace === record.sourceNamespace &&
    source.recordKey === record.sourceRecordId &&
    source.mappingVersion === input.effect.ref.mappingVersion &&
    source.sourceOccurrenceId === input.effect.ref.occurrence.occurrenceId
  );
};
/** The live association identifies the stable source record; occurrence evidence stays in its immutable operation receipt. */
const samePriceGroupBinding = (actual: PriceGroupSourceCorrelation, original: PriceGroupSourceCorrelation) =>
  actual.issuer === original.issuer &&
  actual.routeId === original.routeId &&
  actual.namespace === original.namespace &&
  actual.recordKey === original.recordKey &&
  actual.mappingVersion === original.mappingVersion;

/** The occurrence is an explicit admitted source fact, never a job ID or a record-key default. */
export const materializeSymmyCatalogPricingInventorySourceOccurrence = (
  requestIntent: SymmyCatalogPricingInventoryIntent,
  sourceOccurrenceId: string,
): SymmyCatalogPricingInventoryIntent =>
  Match.value(requestIntent).pipe(
    Match.tag('CatalogCreateProduct', (intent) => {
      const source = intent.payload.sourceCorrelation;
      return source === undefined || source.sourceOccurrenceId !== undefined
        ? intent
        : { ...intent, payload: { ...intent.payload, sourceCorrelation: { ...source, sourceOccurrenceId } } };
    }),
    Match.tag('CatalogCreateVariant', (intent) => {
      const source = intent.payload.sourceCorrelation;
      return source === undefined || source.sourceOccurrenceId !== undefined
        ? intent
        : { ...intent, payload: { ...intent.payload, sourceCorrelation: { ...source, sourceOccurrenceId } } };
    }),
    Match.tag('CatalogCreateVariantFromProductEffect', (intent) => {
      const source = intent.payload.sourceCorrelation;
      return source === undefined || source.sourceOccurrenceId !== undefined
        ? intent
        : { ...intent, payload: { ...intent.payload, sourceCorrelation: { ...source, sourceOccurrenceId } } };
    }),
    Match.tag('CatalogBindInitialVariantSource', (intent) => {
      const source = intent.payload.productSource;
      return source.sourceOccurrenceId === undefined
        ? { ...intent, payload: { ...intent.payload, productSource: { ...source, sourceOccurrenceId } } }
        : intent;
    }),
    Match.tag('PriceGroupCreate', (intent) => {
      const source = intent.payload.sourceCorrelation;
      return source === undefined || source.sourceOccurrenceId !== undefined
        ? intent
        : { ...intent, payload: { ...intent.payload, sourceCorrelation: { ...source, sourceOccurrenceId } } };
    }),
    Match.tag('PriceGroupCreateAtCatalogHead', (intent) => {
      const source = intent.payload.sourceCorrelation;
      return source === undefined || source.sourceOccurrenceId !== undefined
        ? intent
        : { ...intent, payload: { ...intent.payload, sourceCorrelation: { ...source, sourceOccurrenceId } } };
    }),
    Match.tag('PriceGroupRevise', (intent) => {
      const source = intent.payload.sourceCorrelation;
      return source === undefined || source.sourceOccurrenceId !== undefined
        ? intent
        : { ...intent, payload: { ...intent.payload, sourceCorrelation: { ...source, sourceOccurrenceId } } };
    }),
    Match.orElse((intent) => intent),
  );

/** The source record of this effect's occurrence, as Catalog qualifies it. */
const occurrenceSourceOf = (input: SymmyEffectAdapterInput) => {
  const { record } = input.effect.ref.occurrence;
  return {
    issuerId: record.issuerId,
    mappingRevision: input.effect.ref.mappingVersion,
    recordId: record.sourceRecordId,
    recordNamespace: record.sourceNamespace,
    routeScope: record.route.integrationRouteId,
  };
};
const isOccurrenceSource = (
  input: SymmyEffectAdapterInput,
  source: {
    readonly issuerId: string;
    readonly mappingRevision: string;
    readonly recordId: string;
    readonly recordNamespace: string;
    readonly routeScope: string;
    readonly sourceOccurrenceId?: string;
  },
) => {
  const occurrence = occurrenceSourceOf(input);
  return (
    source.sourceOccurrenceId === undefined &&
    source.issuerId === occurrence.issuerId &&
    source.mappingRevision === occurrence.mappingRevision &&
    source.recordId === occurrence.recordId &&
    source.recordNamespace === occurrence.recordNamespace &&
    source.routeScope === occurrence.routeScope
  );
};

const checkedIntent = Effect.fn('SymmyOwnerAdapters.checkedIntent')(function* checked(
  input: SymmyEffectAdapterInput,
  decodedIntent: SymmyCatalogPricingInventoryIntent,
) {
  const { entityKind, route } = input.effect.ref.occurrence.record;
  const { tenantId } = route;
  const { originalTarget: target } = input.effect.ref;
  const expectedTarget = (ref: Parameters<typeof sameRef>[0]) =>
    ref.tenantId === tenantId && target !== undefined && sameRef(target, ref);
  const valid = Match.value(decodedIntent).pipe(
    Match.tags({
      CatalogAddProductCategoryAssignment: ({ payload }) =>
        entityKind === 'PRODUCT' && expectedTarget(payload.productRef) && payload.categoryRef.tenantId === tenantId,
      CatalogAssignVariantSku: ({ payload }) =>
        entityKind === 'VARIANT' &&
        payload.target.kind === 'VARIANT' &&
        expectedTarget({
          moduleId: 'commerce.catalog',
          resourceId: payload.target.variantId,
          resourceType: 'commerce.catalog.variant',
          tenantId: payload.target.tenantId,
        }) &&
        payload.sourceCorrelation !== undefined &&
        isOccurrenceSource(input, payload.sourceCorrelation),
      CatalogBindInitialVariantSource: ({ payload }) =>
        target !== undefined && qualifiedSource(input, payload.productSource),
      CatalogConfirmGtin: ({ payload, productRef }) =>
        entityKind === 'VARIANT' &&
        target !== undefined &&
        payload.target.kind === 'VARIANT' &&
        payload.target.tenantId === tenantId &&
        payload.target.variantId === target.resourceId &&
        target.tenantId === tenantId &&
        productRef.tenantId === tenantId,
      CatalogCorrectProduct: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogCreateProduct: ({ payload }) =>
        entityKind === 'PRODUCT' && target === undefined && qualifiedSource(input, payload.sourceCorrelation),
      CatalogCreateVariant: ({ payload }) =>
        expectedTarget(payload.productRef) &&
        payload.variantRef.tenantId === tenantId &&
        qualifiedSource(input, payload.sourceCorrelation),
      CatalogCreateVariantFromProductEffect: () => false,
      CatalogProductDependentEffect: () => false,
      CatalogReadinessAxes: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogReadinessComplete: ({ payload }) =>
        entityKind === 'PRODUCT' &&
        expectedTarget(payload.productRef) &&
        qualifiedSource(input, payload.sourceProduct.sourceCorrelation),
      CatalogReadinessConfirm: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogReadinessName: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogReadinessUnit: ({ payload }) =>
        entityKind === 'PRODUCT' && expectedTarget(payload.expectedSources.product.resourceRef),
      CatalogReadinessUntyped: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogSetProductLocalizedFacts: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogSetVariantLocalizedFacts: ({ payload }) =>
        entityKind === 'VARIANT' && expectedTarget(payload.variantRef) && payload.productRef.tenantId === tenantId,
      CatalogUpdateProduct: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      InventoryImport: ({ payload }) =>
        input.inventoryBackendId !== undefined &&
        expectedTarget(payload.authorizationTargetRef) &&
        payload.items.every((item) => item.issuer.backendId === input.inventoryBackendId),
      InventoryProvision: ({ payload, source }) =>
        input.inventoryBackendId === source.issuer.backendId &&
        expectedTarget(payload.policyRef) &&
        sameRef(payload.policyRef, source.policyRef) &&
        payload.catalogSelection.productRef.tenantId === tenantId,
      PriceDefine: ({ payload }) =>
        expectedTarget(payload.priceRef) && priceSourceMatches(input, payload.sourceAssertion),
      PriceDefineFromGroupEffect: () => false,
      PriceGroupCreate: ({ payload }) =>
        target === undefined && priceGroupSourceMatches(input, payload.sourceCorrelation),
      PriceGroupCreateAtCatalogHead: () => false,
      PriceGroupRevise: ({ payload }) =>
        expectedTarget(payload.expectedCurrent.priceGroupRef) &&
        priceGroupSourceMatches(input, payload.sourceCorrelation),
      PriceRevise: ({ payload }) =>
        expectedTarget(payload.priceRef) &&
        Match.value(payload).pipe(
          Match.when({ intent: 'RETIRE_CURRENT' }, () => false),
          Match.orElse((value) => priceSourceMatches(input, value.sourceAssertion)),
        ),
    }),
    Match.exhaustive,
  );
  return valid ? decodedIntent : yield* symmyJobWorkerInvalid();
});

type IntentTag = SymmyCatalogPricingInventoryIntent['_tag'];
interface AdapterContract {
  readonly audience: string;
  readonly declarationKey: string;
  readonly entrypointKey: string;
  readonly moduleId: 'commerce.catalog' | 'commerce.pricing' | 'pricing.price-group-catalog' | 'commerce.inventory';
  readonly recoveryDeclarationKey: string;
  readonly recoveryEntrypointKey: string;
  readonly schemaVersion: string;
  readonly tag: IntentTag;
}

const inventoryModuleId = 'commerce.inventory';
const inventoryProvisionActionKey = 'commerce.inventory.provision-source-stock-item';
const inventoryProvisioningReceiptRead = 'commerce.inventory.api.source-stock-item-provisioning-receipt';
const priceGroupAudience = 'price-group-catalog';
const priceGroupModuleId = 'pricing.price-group-catalog';
const catalogAudience = 'catalog';
const catalogModuleId = 'commerce.catalog' as const;
const pricingModuleId = 'commerce.pricing' as const;
const symmyCatalogPricingInventoryContracts: readonly AdapterContract[] = [
  ...(
    [
      ['add-product-category-assignment', 'product-category-assignment.add', 'CatalogAddProductCategoryAssignment'],
      ['confirm-gtin', 'gtin.confirm', 'CatalogConfirmGtin'],
      ['govern-variant-axes', 'variant-axes.govern', 'CatalogReadinessAxes'],
      ['confirm-variant-combination', 'variant-combination.confirm', 'CatalogReadinessConfirm'],
      ['set-product-unit-target-divisibility', 'product-unit-target-divisibility.set', 'CatalogReadinessUnit'],
      ['decide-product-type-unnecessary', 'product-type-unnecessary.decide', 'CatalogReadinessUntyped'],
    ] as const
  ).map(([action, declaration, tag]) => ({
    audience: catalogAudience,
    declarationKey: `commerce.catalog.${declaration}`,
    entrypointKey: `commerce.catalog.${action}`,
    moduleId: catalogModuleId,
    recoveryDeclarationKey: `commerce.catalog.${action}-recovery.read`,
    recoveryEntrypointKey: `commerce.catalog.api.${action}-recovery`,
    schemaVersion: '1',
    tag,
  })),
  {
    audience: catalogAudience,
    declarationKey: 'commerce.catalog.product.create',
    entrypointKey: 'commerce.catalog.create-product',
    moduleId: catalogModuleId,
    recoveryDeclarationKey: 'commerce.catalog.create-product-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.create-product-recovery',
    schemaVersion: '2',
    tag: 'CatalogCreateProduct',
  },
  {
    audience: catalogAudience,
    declarationKey: 'commerce.catalog.variant.create',
    entrypointKey: 'commerce.catalog.create-variant',
    moduleId: catalogModuleId,
    recoveryDeclarationKey: 'commerce.catalog.create-variant-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.create-variant-recovery',
    schemaVersion: '2',
    tag: 'CatalogCreateVariant',
  },
  {
    audience: catalogAudience,
    declarationKey: 'commerce.catalog.product.update',
    entrypointKey: 'commerce.catalog.update-product',
    moduleId: catalogModuleId,
    recoveryDeclarationKey: 'commerce.catalog.update-product-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.update-product-recovery',
    schemaVersion: '1',
    tag: 'CatalogUpdateProduct',
  },
  {
    audience: catalogAudience,
    declarationKey: 'commerce.catalog.variant-localized-facts.set',
    entrypointKey: 'commerce.catalog.set-variant-localized-facts',
    moduleId: catalogModuleId,
    recoveryDeclarationKey: 'commerce.catalog.set-variant-localized-facts-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.set-variant-localized-facts-recovery',
    schemaVersion: '1',
    tag: 'CatalogSetVariantLocalizedFacts',
  },
  {
    audience: catalogAudience,
    declarationKey: 'commerce.catalog.product-localized-facts.set',
    entrypointKey: 'commerce.catalog.set-product-localized-facts',
    moduleId: catalogModuleId,
    recoveryDeclarationKey: 'commerce.catalog.set-product-localized-facts-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.set-product-localized-facts-recovery',
    schemaVersion: '1',
    tag: 'CatalogSetProductLocalizedFacts',
  },
  {
    audience: catalogAudience,
    declarationKey: 'commerce.catalog.sku.assign',
    entrypointKey: 'commerce.catalog.assign-sku',
    moduleId: catalogModuleId,
    recoveryDeclarationKey: 'commerce.catalog.assign-sku-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.assign-sku-recovery',
    schemaVersion: '1',
    tag: 'CatalogAssignVariantSku',
  },
  {
    audience: catalogAudience,
    declarationKey: 'commerce.catalog.product.correct',
    entrypointKey: 'commerce.catalog.correct-product',
    moduleId: catalogModuleId,
    recoveryDeclarationKey: 'commerce.catalog.correct-product-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.correct-product-recovery',
    schemaVersion: '1',
    tag: 'CatalogCorrectProduct',
  },
  {
    audience: catalogAudience,
    declarationKey: 'commerce.catalog.initial-variant-source.bind',
    entrypointKey: 'commerce.catalog.bind-initial-variant-source',
    moduleId: catalogModuleId,
    recoveryDeclarationKey: 'commerce.catalog.bind-initial-variant-source-recovery.read',
    recoveryEntrypointKey: 'commerce.catalog.api.bind-initial-variant-source-recovery',
    schemaVersion: '1',
    tag: 'CatalogBindInitialVariantSource',
  },
  {
    audience: priceGroupAudience,
    declarationKey: 'pricing.price-group-catalog.price-group.create',
    entrypointKey: 'pricing.price-group-catalog.create-price-group',
    moduleId: priceGroupModuleId,
    recoveryDeclarationKey: 'pricing.price-group-catalog.price-group-result-lookup.read',
    recoveryEntrypointKey: 'pricing.price-group-catalog.api.price-group-result-lookup',
    schemaVersion: '1',
    tag: 'PriceGroupCreate',
  },
  {
    audience: priceGroupAudience,
    declarationKey: 'pricing.price-group-catalog.price-group-definition-revision.create',
    entrypointKey: 'pricing.price-group-catalog.create-price-group-definition-revision',
    moduleId: priceGroupModuleId,
    recoveryDeclarationKey: 'pricing.price-group-catalog.price-group-result-lookup.read',
    recoveryEntrypointKey: 'pricing.price-group-catalog.api.price-group-result-lookup',
    schemaVersion: '1',
    tag: 'PriceGroupRevise',
  },
  {
    audience: 'pricing',
    declarationKey: 'commerce.pricing.price.define',
    entrypointKey: 'commerce.pricing.define-price',
    moduleId: pricingModuleId,
    recoveryDeclarationKey: 'commerce.pricing.price-source-result-lookup.read',
    recoveryEntrypointKey: 'commerce.pricing.api.price-source-result-lookup',
    schemaVersion: '2',
    tag: 'PriceDefine',
  },
  {
    audience: 'pricing',
    declarationKey: 'commerce.pricing.price.revise',
    entrypointKey: 'commerce.pricing.revise-price',
    moduleId: pricingModuleId,
    recoveryDeclarationKey: 'commerce.pricing.price-source-result-lookup.read',
    recoveryEntrypointKey: 'commerce.pricing.api.price-source-result-lookup',
    schemaVersion: '2',
    tag: 'PriceRevise',
  },
  {
    audience: 'inventory',
    declarationKey: 'commerce.inventory.source-stock-item.provision',
    entrypointKey: inventoryProvisionActionKey,
    moduleId: inventoryModuleId,
    recoveryDeclarationKey: 'commerce.inventory.source-stock-item-provisioning-receipt.read',
    recoveryEntrypointKey: inventoryProvisioningReceiptRead,
    schemaVersion: '1',
    tag: 'InventoryProvision',
  },
  {
    audience: 'inventory',
    declarationKey: 'commerce.inventory.source-assertion.import',
    entrypointKey: 'commerce.inventory.import-source-assertion',
    moduleId: inventoryModuleId,
    recoveryDeclarationKey: 'commerce.inventory.inventory-source-import-receipt.read',
    recoveryEntrypointKey: 'commerce.inventory.api.inventory-source-import-receipt',
    schemaVersion: '1',
    tag: 'InventoryImport',
  },
];

const freshGateway = Effect.fn('SymmyOwnerAdapters.freshGateway')(function* fresh(
  input: SymmyEffectAdapterInput,
  contract: AdapterContract,
  recovery: boolean,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const requestCorrelation = yield* crypto.uuidV4();
  const needsLegalEntity = contract.audience === 'pricing';
  const legalEntityId = needsLegalEntity ? input.legalEntityId : undefined;
  if (needsLegalEntity && legalEntityId === undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const declarationKey = recovery ? contract.recoveryDeclarationKey : contract.declarationKey;
  const providerEntrypointKey = recovery ? contract.recoveryEntrypointKey : contract.entrypointKey;
  const operationRequirementKey = symmyOwnerOperationRequirementKey(
    input.context === undefined ? 'admission' : 'worker',
    providerEntrypointKey,
  );
  let subject: GatewayDelegationSubject;
  if (input.context === undefined) {
    if (input.admission === undefined) {
      return yield* symmyJobWorkerInvalid();
    }
    subject = { ...input.admission, _tag: 'RegisteredAdmission', declarationKey, operationRequirementKey };
  } else {
    subject = { _tag: 'RegisteredWorkload', context: input.context, declarationKey, operationRequirementKey };
  }
  if (legalEntityId !== undefined) {
    subject = { ...subject, legalEntityId };
  }
  if (!recovery && input.originalExecutorPrincipalId !== undefined) {
    subject = { ...subject, expectedPrincipalId: input.originalExecutorPrincipalId };
  }
  const gateway = yield* acquireDelegatedGatewayContext(
    {
      audience: contract.audience,
      callingAppId: 'symmy-integration',
      legalEntityScope: legalEntityId === undefined ? 'tenant' : 'subject',
      requestCorrelation,
      subject,
    },
    crypto,
  ).pipe(Effect.catch(symmyJobWorkerDelegationFailure));
  return {
    credential: gateway.authorization,
    machineContext: 'machineContext' in gateway ? gateway.machineContext : undefined,
    options: {
      baseUrl: gateway.apiBaseUrl,
      compositionRevision: gateway.compositionRevision,
      idempotencyKey: input.effect.ref.effectId,
    },
    requestCorrelation,
  };
});
type GatewayAttempt = Effect.Success<ReturnType<typeof freshGateway>>;

const recoveryReadRequestHash = Effect.fn('SymmyOwnerAdapters.recoveryReadRequestHash')(function* readHash(
  requestIntent: SymmyCatalogPricingInventoryIntent,
  invocationId: string,
) {
  const catalog = Schema.decodeUnknownEffect(CreateProductRecoveryRequestSchema)({ invocationId });
  const price = Schema.decodeUnknownEffect(PriceSourceResultLookupRequestSchema)({ actionInvocationId: invocationId });
  const group = Schema.decodeUnknownEffect(PriceGroupResultLookupRequestSchema)({ actionInvocationId: invocationId });
  const result = yield* Match.value(requestIntent).pipe(
    Match.tags({
      CatalogAddProductCategoryAssignment: () => catalog,
      CatalogAssignVariantSku: () => catalog,
      CatalogBindInitialVariantSource: () => catalog,
      CatalogConfirmGtin: () => catalog,
      CatalogCorrectProduct: () => catalog,
      CatalogCreateProduct: () => catalog,
      CatalogCreateVariant: () => catalog,
      CatalogCreateVariantFromProductEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogProductDependentEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReadinessAxes: () => catalog,
      CatalogReadinessComplete: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReadinessConfirm: () => catalog,
      CatalogReadinessName: () => catalog,
      CatalogReadinessUnit: () => catalog,
      CatalogReadinessUntyped: () => catalog,
      CatalogSetProductLocalizedFacts: () => catalog,
      CatalogSetVariantLocalizedFacts: () => catalog,
      CatalogUpdateProduct: () => catalog,
      InventoryImport: ({ payload }) => {
        const [proposal] = payload.items;
        return proposal === undefined
          ? Effect.fail(symmyJobWorkerInvalid())
          : Schema.encodeUnknownEffect(InventorySourceImportReceiptRequestSchema)({
              actionInvocationId: invocationId,
              itemIndex: 0,
              proposal,
            }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(InventorySourceImportReceiptRequestSchema)));
      },
      InventoryProvision: ({ payload }) =>
        Schema.decodeUnknownEffect(SourceStockItemProvisioningReceiptRequestSchema)({
          actionInvocationId: invocationId,
          input: payload,
        }),
      PriceDefine: () => price,
      PriceDefineFromGroupEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupCreate: () => group,
      PriceGroupCreateAtCatalogHead: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupRevise: () => group,
      PriceRevise: () => price,
    }),
    Match.exhaustive,
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  return computeCanonicalValueHash(result);
});

const freshRecoveryGateway = Effect.fn('SymmyOwnerAdapters.freshRecoveryGateway')(function* recoveryGateway(
  input: SymmyEffectAdapterInput,
  intent: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
  invocationId: string,
) {
  if (
    input.originalExecutorPrincipalId === undefined ||
    input.originalRequestHash === undefined ||
    input.originalAuthContextRef === undefined
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  const [requestHash, requestCorrelation] = yield* Effect.all(
    [recoveryReadRequestHash(intent, invocationId), Effect.suspend(() => crypto.uuidV4())],
    { concurrency: 1 },
  );
  type RecoverySubject = Extract<GatewayDelegationSubject, { readonly _tag: 'RegisteredRecovery' }>;
  let source: RecoverySubject['source'] =
    input.context === undefined
      ? { ...input.admission, _tag: 'Admission' }
      : { _tag: 'Worker', context: input.context };
  const legalEntityId = contract.audience === 'pricing' ? input.legalEntityId : undefined;
  if (legalEntityId !== undefined) {
    source = { ...source, legalEntityId };
  }
  const gateway = yield* acquireDelegatedGatewayContext(
    {
      audience: contract.audience,
      callingAppId: 'symmy-integration',
      legalEntityScope: legalEntityId === undefined ? 'tenant' : 'subject',
      requestCorrelation,
      subject: {
        _tag: 'RegisteredRecovery',
        declarationKey: contract.recoveryDeclarationKey,
        operationRequirementKey: symmyOwnerOperationRequirementKey(
          input.context === undefined ? 'admission' : 'worker',
          contract.recoveryEntrypointKey,
        ),
        originalActionKey: contract.entrypointKey,
        originalIdempotencyKey: input.effect.ref.effectId,
        originalPrincipalId: input.originalExecutorPrincipalId,
        originalRequestHash: input.originalRequestHash,
        requestHash,
        source,
      },
    },
    crypto,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  return {
    credential: gateway.authorization,
    machineContext: gateway.machineContext,
    options: {
      baseUrl: gateway.apiBaseUrl,
      compositionRevision: gateway.compositionRevision,
      idempotencyKey: input.effect.ref.effectId,
    },
    requestCorrelation,
  };
});

const catalogSourceProductsRead = {
  recoveryDeclarationKey: 'commerce.catalog.catalog-source-products.read',
  recoveryEntrypointKey: 'commerce.catalog.api.catalog-source-products',
};

/** The record Catalog binds to one exact source key, with its current text in one locale when the query names one. */
const lookupCatalogSource = Effect.fn('SymmyOwnerAdapters.lookupCatalogSource')(function* lookupSource(
  input: SymmyEffectAdapterInput,
  query: Pick<
    typeof CatalogSourceCorrelationSchema.Type,
    'issuerId' | 'recordId' | 'recordNamespace' | 'routeScope'
  > & { readonly entityKind: 'PRODUCT' | 'VARIANT'; readonly locale?: string },
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const wire = yield* freshGateway(input, { ...contract, ...catalogSourceProductsRead }, true, crypto);
  const key = Struct.pick(query, ['entityKind', 'issuerId', 'recordId', 'recordNamespace', 'routeScope']);
  const lookup = { ...key, operation: 'LOOKUP' } as const;
  const result = yield* executeCatalogSourceProductsWithAuthorization(
    query.locale === undefined ? lookup : { ...lookup, locale: query.locale },
    wire.credential,
    wire.requestCorrelation,
    wire.options,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  const [item] = result.items;
  return result.outcome === 'FOUND' && result.items.length === 1 && item !== undefined
    ? Option.some(item)
    : Option.none();
});
type CatalogSourceItem = Option.Option.Value<Effect.Success<ReturnType<typeof lookupCatalogSource>>>;

/** One fact the concurrent effects of a delivery need: the first one reads it while the others wait for its answer. */
interface SharedFact<Fact> {
  known: Option.Option<Fact>;
  readonly lock: Semaphore.Semaphore;
}
type SharedFacts<Fact> = Map<string, SharedFact<Fact>>;
/** What Catalog bound a source record to. It writes a binding once and never changes or removes it. */
interface CatalogBinding extends Pick<CatalogSourceItem, 'entityKind' | 'originalActionInvocationId' | 'source'> {
  readonly productRef: ProductRef;
  readonly variantId: CatalogSourceItem['variantId'];
}
type PriceGroupAssociation = Effect.Success<
  ReturnType<typeof executePriceGroupSourceAssociationsWithAuthorization>
>['associations'][number];
/**
 * What one worker delivery read for its effects. Only facts their owner never changes are kept, so none can be out of
 * date: no text, revision, lifecycle or absence, and no failure. They are read under the authority of this delivery
 * and end with it, and every owner call still takes its own authorization.
 */
interface DeliveryFacts {
  readonly bindings: SharedFacts<CatalogBinding>;
  /** The payload a source record was first created with. */
  readonly creations: SharedFacts<typeof CreateProductPayloadSchema.Type>;
  /** The price list a source record is bound to. */
  readonly priceGroups: SharedFacts<PriceGroupAssociation>;
  /** The price lists seen among those the source of a route created. */
  readonly routePriceGroups: SharedFacts<Set<string>>;
}
interface AdapterRuntime {
  readonly crypto: SecureRandom.SecureRandom['Service'];
  /** An entry lives as long as the context of its delivery. */
  readonly deliveries: WeakMap<NonNullable<SymmyEffectAdapterInput['context']>, DeliveryFacts>;
}
const deliveryFactsOf = ({ deliveries }: AdapterRuntime, { context }: SymmyEffectAdapterInput): DeliveryFacts => {
  const known = context === undefined ? undefined : deliveries.get(context);
  if (known !== undefined) {
    return known;
  }
  const facts: DeliveryFacts = {
    bindings: new Map(),
    creations: new Map(),
    priceGroups: new Map(),
    routePriceGroups: new Map(),
  };
  if (context !== undefined) {
    deliveries.set(context, facts);
  }
  return facts;
};
const factKey = (parts: readonly string[]) => parts.join('\u0000');
/** Holds the one entry of a fact while `use` reads or completes it. */
const withSharedFact = <Fact, Value, Failure>(
  facts: SharedFacts<Fact>,
  key: string,
  use: (shared: SharedFact<Fact>) => Effect.Effect<Value, Failure>,
) =>
  Effect.suspend(() => {
    const shared = facts.get(key) ?? { known: Option.none(), lock: Semaphore.makeUnsafe(1) };
    facts.set(key, shared);
    return Semaphore.withPermit(
      shared.lock,
      Effect.suspend(() => use(shared)),
    );
  });
/** The fact as this delivery already read it, or read now. An absent fact is asked for again by the next effect. */
const readSharedFact = <Fact, Failure>(
  facts: SharedFacts<Fact>,
  key: string,
  read: Effect.Effect<Option.Option<Fact>, Failure>,
) =>
  withSharedFact(facts, key, (shared) =>
    Option.isSome(shared.known)
      ? Effect.succeed(shared.known)
      : read.pipe(
          Effect.tap((fact) =>
            Effect.sync(() => {
              shared.known = fact;
            }),
          ),
        ),
  );

const catalogBindingOf = (item: CatalogSourceItem): CatalogBinding => ({
  ...Struct.pick(item, ['entityKind', 'originalActionInvocationId', 'source', 'variantId']),
  productRef: item.product.productRef,
});
/** The binding of one exact source record, read once per delivery. */
const readCatalogBinding = (
  input: SymmyEffectAdapterInput,
  source: Omit<typeof CatalogSourceCorrelationSchema.Type, 'sourceOccurrenceId'> & {
    readonly entityKind: 'PRODUCT' | 'VARIANT';
  },
  contract: AdapterContract,
  runtime: AdapterRuntime,
) =>
  readSharedFact(
    deliveryFactsOf(runtime, input).bindings,
    factKey([
      input.effect.ref.occurrence.record.route.tenantId,
      source.issuerId,
      source.routeScope,
      source.recordNamespace,
      source.entityKind,
      source.recordId,
    ]),
    lookupCatalogSource(input, source, contract, runtime.crypto).pipe(Effect.map(Option.map(catalogBindingOf))),
  );

const readCatalogSourceProduct = Effect.fn('SymmyOwnerAdapters.readCatalogSourceProduct')(function* readSourceProduct(
  input: SymmyEffectAdapterInput,
  source: typeof CatalogSourceCorrelationSchema.Type,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const found = yield* lookupCatalogSource(input, { ...source, entityKind: 'PRODUCT' }, contract, crypto);
  return Option.isSome(found) ? found.value : yield* symmyJobWorkerUnavailable();
});

type CreateProductPayload = typeof CreateProductPayloadSchema.Type;
type CatalogSourceText = NonNullable<CatalogSourceItem['localized']>;
type EffectDependency = SymmyEffectAdapterInput['dependencies'][number];
/** `CREATED`: this job's own create wrote the binding and the record. `BOUND`: the create found an earlier one. */
const sourceBindingSchema = Schema.Literals(['BOUND', 'CREATED']);
type SourceBinding = typeof sourceBindingSchema.Type;
/**
 * What resolving an effect already read from Catalog. It serves the later checks of that same execution only: it is
 * never stored, so a resumed effect reads Catalog again.
 */
interface ResolutionEvidence {
  /** What the settled create of the effect's own source record proves about its binding, when that needs no read. */
  readonly binding?: SourceBinding;
  /** The Product's text in the readiness locale. */
  readonly nameText?: CatalogSourceText;
  /** The Product creation intent a readiness step carries. */
  readonly sourceProduct?: CreateProductPayload;
}

const hasDeclaredParentDependency = (
  effect: SymmyPinnedEffect,
  parentItemId: string,
  reference: { readonly effectKey: string; readonly itemKey: string },
) =>
  (effect.dependsOn ?? []).some((dependency) =>
    Schema.is(Schema.String)(dependency)
      ? dependency === reference.effectKey && parentItemId === effect.itemId
      : dependency.itemKey === reference.itemKey && dependency.effectKey === reference.effectKey,
  );

interface ProductEffectReference {
  readonly effectKey: string;
  readonly itemKey: string;
}

/**
 * What a settled Catalog create proves about the binding of its source record. Catalog writes that binding in the
 * create's own transaction, answers a replay only for the record's original creation intent, and never changes or
 * removes a binding, so the receipt names the same Product and Variant a source lookup would. The create must be of
 * the dependent effect's own issuer, route, namespace and mapping; the caller compares the record.
 */
const bindingOfCreate = (input: SymmyEffectAdapterInput, create: EffectDependency): SourceBinding | undefined => {
  const created = create.effect.ref.occurrence.record;
  const { record } = input.effect.ref.occurrence;
  if (
    create.effect.ref.mappingVersion !== input.effect.ref.mappingVersion ||
    created.issuerId !== record.issuerId ||
    created.sourceNamespace !== record.sourceNamespace ||
    created.route.integrationRouteId !== record.route.integrationRouteId ||
    created.route.tenantId !== record.route.tenantId
  ) {
    return undefined;
  }
  const status = Option.getOrUndefined(create.outcome)?.status;
  if (status === 'accepted_change') {
    return 'CREATED';
  }
  return status === 'duplicate' ? 'BOUND' : undefined;
};

/**
 * The id Catalog wrote a settled create of this job under: the invocation of a create sent alone, and the id its owner
 * derives for the one item of a bulk call, whose invocation the other items share.
 */
const createInvocationOf = ({ effect, ownerCall, ownerInvocationId }: EffectDependency) => {
  const invocationId = Option.getOrUndefined(ownerInvocationId ?? Option.none());
  return invocationId === undefined || Option.isNone(ownerCall ?? Option.none())
    ? invocationId
    : bulkOwnerActionItemInvocationId(invocationId, effect.ref.effectId);
};

/**
 * The receipt of the Product create effect a dependent effect names: the parent must be this job's settled Product
 * create, declared in the dependent's own dependencies, and its receipt must belong to the route's tenant.
 */
const requireCreatedProductParent = Effect.fn('SymmyOwnerAdapters.requireCreatedProductParent')(function* createdParent(
  input: SymmyEffectAdapterInput,
  reference: ProductEffectReference,
) {
  const parents = input.dependencies.filter(
    (dependency) => dependency.itemKey === reference.itemKey && dependency.effect.effectKey === reference.effectKey,
  );
  const [parent] = parents;
  if (
    parents.length !== 1 ||
    parent === undefined ||
    parent.state !== 'settled' ||
    Option.isNone(parent.outcome) ||
    parent.effect.ref.operation.moduleId !== catalogModuleId ||
    parent.effect.ref.operation.entrypointKey !== 'commerce.catalog.create-product'
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  if (
    !Schema.is(settledParentOutcomeSchema)(parent.outcome.value.status) ||
    !hasDeclaredParentDependency(input.effect, parent.effect.itemId, reference)
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  const receipt = yield* Option.fromUndefinedOr(parent.ownerReceipt).pipe(
    Option.flatten,
    Option.getOrUndefined,
    Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0]),
    Effect.mapError(symmyJobWorkerInvalid),
  );
  if (receipt.productRef.tenantId !== input.effect.ref.occurrence.record.route.tenantId) {
    return yield* symmyJobWorkerInvalid();
  }
  // A create this job made is its own original: a receipt that names another invocation is not that create's.
  const invocationId = createInvocationOf(parent);
  if (
    parent.outcome.value.status === 'accepted_change' &&
    invocationId !== undefined &&
    invocationId !== receipt.actionInvocationId
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  return { parent, receipt };
});
type CreatedProduct = Effect.Success<ReturnType<typeof requireCreatedProductParent>>;

type ProductDependentIntent = Extract<
  SymmyCatalogPricingInventoryIntent,
  { readonly _tag: 'CatalogProductDependentEffect' }
>;
type ProductCreatedReceipt = Extract<SymmyCatalogPricingInventoryReceipt, { readonly _tag: 'ProductCreated' }>;

const readinessReceipt = Effect.fn('SymmyOwnerAdapters.readinessReceipt')(function* readinessReceipt(
  input: SymmyEffectAdapterInput,
  parent: ProductEffectReference,
  effectKey: string,
) {
  const candidates = input.dependencies.filter(
    (dependency) => dependency.itemKey === parent.itemKey && dependency.effect.effectKey === effectKey,
  );
  const [candidate] = candidates;
  if (
    candidates.length !== 1 ||
    candidate === undefined ||
    candidate.state !== 'settled' ||
    Option.isNone(candidate.outcome) ||
    !Schema.is(settledParentOutcomeSchema)(candidate.outcome.value.status) ||
    !hasDeclaredParentDependency(input.effect, candidate.effect.itemId, { effectKey, itemKey: parent.itemKey })
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  return yield* Option.fromUndefinedOr(candidate.ownerReceipt).pipe(
    Option.flatten,
    Option.getOrUndefined,
    Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema),
    Effect.mapError(symmyJobWorkerInvalid),
  );
});

/**
 * The Variant a text or a price of the Product is about: the further Variant its `variantParent` create effect
 * settled on (the owner's own answer, so a replayed source record keeps its Variant) or, without one, the initial
 * Variant of the Product the create receipt names.
 */
const requireCreatedVariant = Effect.fn('SymmyOwnerAdapters.requireCreatedVariant')(function* createdVariant(
  input: SymmyEffectAdapterInput,
  intent: ProductDependentIntent,
  product: ProductCreatedReceipt,
) {
  const reference = intent.variantParent;
  if (reference === undefined) {
    return product.initialVariantRef;
  }
  const parents = input.dependencies.filter(
    (dependency) => dependency.itemKey === reference.itemKey && dependency.effect.effectKey === reference.effectKey,
  );
  const [parent] = parents;
  if (
    parents.length !== 1 ||
    parent === undefined ||
    parent.state !== 'settled' ||
    Option.isNone(parent.outcome) ||
    !Schema.is(settledParentOutcomeSchema)(parent.outcome.value.status) ||
    parent.effect.ref.operation.moduleId !== catalogModuleId ||
    parent.effect.ref.operation.entrypointKey !== 'commerce.catalog.create-variant' ||
    !hasDeclaredParentDependency(input.effect, parent.effect.itemId, reference)
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  const receipt = yield* Option.fromUndefinedOr(parent.ownerReceipt).pipe(
    Option.flatten,
    Option.getOrUndefined,
    Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[1]),
    Effect.mapError(symmyJobWorkerInvalid),
  );
  if (!sameRef(receipt.productRef, product.productRef) || receipt.variantRef.tenantId !== product.productRef.tenantId) {
    return yield* symmyJobWorkerInvalid();
  }
  return receipt.variantRef;
});

/** What the creates this effect depends on prove about the binding of its own source record; without proof it is read. */
const targetBinding = (
  input: SymmyEffectAdapterInput,
  intent: ProductDependentIntent,
  product: EffectDependency,
): SourceBinding | undefined => {
  const { entityKind, sourceRecordId } = input.effect.ref.occurrence.record;
  const { variantParent } = intent;
  if (variantParent !== undefined) {
    const variant = input.dependencies.find(
      ({ effect, itemKey }) => itemKey === variantParent.itemKey && effect.effectKey === variantParent.effectKey,
    );
    return entityKind === 'VARIANT' && variant?.effect.ref.occurrence.record.sourceRecordId === sourceRecordId
      ? bindingOfCreate(input, variant)
      : undefined;
  }
  if (entityKind === 'PRODUCT') {
    return product.effect.ref.occurrence.record.sourceRecordId === sourceRecordId
      ? bindingOfCreate(input, product)
      : undefined;
  }
  const created = product.effect.intent;
  return entityKind === 'VARIANT' &&
    Predicate.isTagged(created, 'CatalogCreateProduct') &&
    created.payload.sourceCorrelation?.initialVariantRecordId === sourceRecordId
    ? bindingOfCreate(input, product)
    : undefined;
};

/**
 * The record of this effect's occurrence as Catalog binds it, with its current localized text in one locale when the
 * lookup names one: the Product's for a Product record, the Variant's for a Variant record.
 */
const lookupOccurrenceSource = Effect.fn('SymmyOwnerAdapters.lookupOccurrenceSource')(function* lookupOccurrence(
  input: SymmyEffectAdapterInput,
  locale: string,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { record } = input.effect.ref.occurrence;
  if (record.entityKind !== 'PRODUCT' && record.entityKind !== 'VARIANT') {
    return yield* symmyJobWorkerInvalid();
  }
  const { entityKind } = record;
  return yield* lookupCatalogSource(input, { ...occurrenceSourceOf(input), entityKind, locale }, contract, crypto);
});

/**
 * What a text or a lifecycle of a source record expects of the fact it states: that it is as this same record left it.
 * Catalog decides that where it writes, so nothing is read first. It proves the record is bound to the Product (and
 * the Variant) the create receipts name, keeps a fact somebody else changed since the record's last statement, and
 * orders the statements of one record by the admission of their jobs, whichever of them arrives first.
 */
const currentOfSource = (
  input: SymmyEffectAdapterInput,
): Effect.Effect<CatalogSourceRevision, ReturnType<typeof symmyJobWorkerInvalid>> =>
  input.context === undefined
    ? Effect.fail(symmyJobWorkerInvalid())
    : Effect.succeed({
        kind: 'CURRENT_OF_SOURCE',
        order: String(input.context.tenantSequenceNo),
        source: occurrenceSourceOf(input),
      });

/** A fallback is authorized only by the Product's own source binding and its text in this exact locale. */
const readinessNameText = Effect.fn('SymmyOwnerAdapters.readinessNameText')(function* nameText(
  input: SymmyEffectAdapterInput,
  product: ProductCreatedReceipt,
  locale: string,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const item = Option.getOrUndefined(yield* lookupOccurrenceSource(input, locale, contract, crypto));
  if (
    item?.localized === undefined ||
    item.entityKind !== 'PRODUCT' ||
    item.product.lifecycle === 'RETIRED' ||
    item.originalActionInvocationId !== product.actionInvocationId ||
    item.variantId !== product.initialVariantRef.resourceId ||
    !sameRef(item.product.productRef, product.productRef) ||
    !isOccurrenceSource(input, item.source)
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  return item.localized;
});

/** The qualified source create intent of the Product this job creates, as Catalog recorded it for that source. */
const parentSourceProduct = Effect.fn('SymmyOwnerAdapters.parentSourceProduct')(function* parentSource(
  input: SymmyEffectAdapterInput,
  intent: ProductDependentIntent,
) {
  const parent = input.dependencies.find(
    (dependency) =>
      dependency.itemKey === intent.parent.itemKey && dependency.effect.effectKey === intent.parent.effectKey,
  );
  if (parent === undefined || intent.variantParent !== undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const parentIntent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema)(
    parent.effect.intent,
  ).pipe(Effect.mapError(symmyJobWorkerInvalid));
  const sourceIntent = materializeSymmyCatalogPricingInventorySourceOccurrence(
    parentIntent,
    parent.effect.ref.occurrence.occurrenceId,
  );
  if (
    !Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[0])(sourceIntent) ||
    !qualifiedSource({ ...input, effect: parent.effect }, sourceIntent.payload.sourceCorrelation)
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  return { parent, sourceProduct: sourceIntent.payload };
});

const recoveredCreationMatches = (
  recovered: typeof CreateProductRecoveryResponseSchema.Type,
  product: ProductCreatedReceipt,
) => {
  const variants = recovered.product.variants.filter(({ variantId }) => variantId === recovered.variantId);
  const [variant] = variants;
  return (
    recovered.businessOriginalCreateInvocationId === product.actionInvocationId &&
    sameRef(recovered.product.productRef, product.productRef) &&
    recovered.variantId === product.initialVariantRef.resourceId &&
    recovered.product.revision === product.productRevision &&
    recovered.initialVariantRevision === product.variantRevision &&
    variants.length === 1 &&
    variant !== undefined &&
    sameRef(variant.productRef, product.productRef) &&
    sameRef(variant.variantRef, product.initialVariantRef)
  );
};

/**
 * A resumed draft keeps the immutable creation witness, not the new delivery's text. Recover the current parent
 * invocation under its exact existing recovery authority: its saved semantic replay contains the original create
 * result. The business-original invocation and the qualified source binding must both name the parent receipt.
 */
const readinessSourceProduct = Effect.fn('SymmyOwnerAdapters.readinessSourceProduct')(function* readinessSource(
  input: SymmyEffectAdapterInput,
  intent: ProductDependentIntent,
  product: ProductCreatedReceipt,
  runtime: AdapterRuntime,
) {
  const { parent, sourceProduct } = yield* parentSourceProduct(input, intent);
  const invocationId = Option.getOrUndefined(parent.ownerInvocationId ?? Option.none());
  if (invocationId === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  // This job performed the original create: its admitted payload is already the exact creation witness.
  if (createInvocationOf(parent) === product.actionInvocationId) {
    return sourceProduct;
  }
  if (Option.isSome(parent.ownerCall ?? Option.none())) {
    // Catalog answered this item from the original creation, and compares the witness with its own under the lock.
    if (product.creation === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    const { description: _description, name: _name, ...identity } = sourceProduct;
    return { ...identity, ...product.creation };
  }
  const executorPrincipalId = Option.getOrUndefined(parent.ownerExecutorPrincipalId ?? Option.none());
  const requestHash = Option.getOrUndefined(parent.ownerRequestHash ?? Option.none());
  const authContextRef = Option.getOrUndefined(parent.ownerAuthContextRef ?? Option.none());
  const contract = symmyCatalogPricingInventoryContracts.find(({ tag }) => tag === 'CatalogCreateProduct');
  if (
    executorPrincipalId === undefined ||
    requestHash === undefined ||
    authContextRef === undefined ||
    contract === undefined ||
    sourceProduct.sourceCorrelation === undefined
  ) {
    return yield* symmyJobWorkerUnavailable();
  }
  const parentInput = {
    ...input,
    effect: parent.effect,
    originalAuthContextRef: authContextRef,
    originalExecutorPrincipalId: executorPrincipalId,
    originalInvocationId: invocationId,
    originalOwnerReceipt: product,
    originalRequestHash: requestHash,
  };
  const original = yield* readOriginalOwnerAttempt(parentInput);
  if (original.status !== 'committed' || original.invocationId !== invocationId) {
    return yield* symmyJobWorkerUnavailable();
  }
  const { sourceCorrelation } = sourceProduct;
  const readCreation = Effect.fn('SymmyOwnerAdapters.readCreationWitness')(function* readCreation() {
    const bound = Option.getOrUndefined(
      yield* readCatalogBinding(parentInput, { ...sourceCorrelation, entityKind: 'PRODUCT' }, contract, runtime),
    );
    if (bound === undefined) {
      return yield* symmyJobWorkerUnavailable();
    }
    if (
      bound.entityKind !== 'PRODUCT' ||
      !isOccurrenceSource(parentInput, bound.source) ||
      bound.originalActionInvocationId !== product.actionInvocationId ||
      bound.variantId !== product.initialVariantRef.resourceId ||
      !sameRef(bound.productRef, product.productRef)
    ) {
      return yield* symmyJobWorkerInvalid();
    }
    const wire = yield* freshRecoveryGateway(
      parentInput,
      { _tag: 'CatalogCreateProduct', payload: sourceProduct },
      contract,
      runtime.crypto,
      invocationId,
    );
    const recovered = yield* executeCreateProductRecoveryWithAuthorization(
      { invocationId },
      wire.credential,
      wire.requestCorrelation,
      wire.options,
    ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    if (!recoveredCreationMatches(recovered, product)) {
      return yield* symmyJobWorkerInvalid();
    }
    const { description: _description, name: _name, ...identity } = sourceProduct;
    return Option.some({ ...identity, ...Struct.pick(recovered.product, ['name', 'description']) });
  });
  // Every readiness step of the draft carries the same witness of the same saved creation.
  const creation = yield* readSharedFact(
    deliveryFactsOf(runtime, input).creations,
    factKey([parent.effect.ref.effectId, invocationId]),
    readCreation(),
  );
  return yield* Effect.fromOption(creation).pipe(Effect.mapError(symmyJobWorkerUnavailable));
});

/**
 * The plain intent a command on the Product of this job becomes once the receipts of its create effects exist.
 * The Product update takes the Product as its owner target, a text of the Product takes the Product, a text of a
 * Variant takes its Variant (each as the source's own current fact) and a price keeps the planned Price ref and names
 * the Variant.
 */
const productDependentIntent = Effect.fn('SymmyOwnerAdapters.productDependentIntent')(function* dependentIntent(
  input: SymmyEffectAdapterInput,
  intent: ProductDependentIntent,
  { parent, receipt: product }: CreatedProduct,
  contract: AdapterContract,
  runtime: AdapterRuntime,
  pinnedNameBasis?: { readonly description?: string; readonly revision: number },
  resolvedSourceProduct?: CreateProductPayload,
) {
  const { originalTarget: target } = input.effect.ref;
  const { productRef } = product;
  const binding = targetBinding(input, intent, parent);
  const bindingEvidence: ResolutionEvidence = binding === undefined ? {} : { binding };
  return yield* Match.value(intent.request).pipe(
    Match.tag('AddProductCategoryAssignment', ({ payload }) =>
      target === undefined && payload.categoryRef.tenantId === productRef.tenantId && intent.variantParent === undefined
        ? Effect.succeed({
            evidence: bindingEvidence,
            intent: { _tag: 'CatalogAddProductCategoryAssignment', payload: { ...payload, productRef } },
            target: productRef,
          })
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    // The source that imported a Product states its lifecycle, a retirement included, against its own current one.
    Match.tag('UpdateProduct', ({ payload }) =>
      target === undefined && intent.variantParent === undefined
        ? currentOfSource(input).pipe(
            Effect.map((expectedRevision) => ({
              evidence: bindingEvidence,
              intent: { _tag: 'CatalogUpdateProduct', payload: { ...payload, expectedRevision, productRef } },
              target: productRef,
            })),
          )
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('SetVariantLocalizedFacts', ({ payload }) =>
      target === undefined
        ? Effect.all([requireCreatedVariant(input, intent, product), currentOfSource(input)], { concurrency: 1 }).pipe(
            Effect.map(([variantRef, expectedRevision]) => ({
              evidence: bindingEvidence,
              intent: {
                _tag: 'CatalogSetVariantLocalizedFacts',
                payload: { ...payload, expectedRevision, productRef, variantRef },
              },
              target: variantRef,
            })),
          )
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('SetProductLocalizedFacts', ({ payload }) =>
      target === undefined
        ? currentOfSource(input).pipe(
            Effect.map((expectedRevision) => ({
              evidence: bindingEvidence,
              intent: {
                _tag: 'CatalogSetProductLocalizedFacts',
                payload: { ...payload, expectedRevision, productRef },
              },
              target: productRef,
            })),
          )
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('ConfirmVariantGtin', ({ payload: { candidateJson, ...payload } }) =>
      target === undefined
        ? requireCreatedVariant(input, intent, product).pipe(
            Effect.flatMap((variantRef) =>
              decodeSymmyGtinCandidate(candidateJson).pipe(
                Effect.map((code) => ({
                  evidence: bindingEvidence,
                  intent: {
                    _tag: 'CatalogConfirmGtin',
                    payload: {
                      ...payload,
                      code,
                      expectedRevision: 0,
                      target: { kind: 'VARIANT', tenantId: variantRef.tenantId, variantId: variantRef.resourceId },
                    },
                    productRef,
                  },
                  target: variantRef,
                })),
                Effect.mapError(symmyJobWorkerUnavailable),
              ),
            ),
          )
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('AssignVariantSku', ({ payload }) =>
      target === undefined
        ? requireCreatedVariant(input, intent, product).pipe(
            Effect.map((variantRef) => ({
              intent: {
                _tag: 'CatalogAssignVariantSku',
                payload: {
                  ...payload,
                  expectedRevision: 0,
                  sourceCorrelation: occurrenceSourceOf(input),
                  target: { kind: 'VARIANT', tenantId: variantRef.tenantId, variantId: variantRef.resourceId },
                },
              },
              target: variantRef,
            })),
          )
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag(
      'CatalogReadiness',
      Effect.fn('SymmyOwnerAdapters.readinessIntent')(function* readiness(
        request: Extract<ProductDependentIntent['request'], { readonly _tag: 'CatalogReadiness' }>,
      ) {
        if (
          target !== undefined ||
          !input.canExecuteNewEffects ||
          product.productRevision === undefined ||
          product.variantRevision === undefined ||
          request.unitRef.tenantId !== productRef.tenantId
        ) {
          return yield* symmyJobWorkerInvalid();
        }
        if (request.step === 'COMPLETE') {
          const { sourceProduct: admitted } = yield* parentSourceProduct(input, intent);
          const payload = yield* Effect.fromOption(
            symmyProductCompletionCommand(request, {
              admitted,
              receipt: product,
              resumed: Option.exists(parent.outcome, ({ status }) => status === 'duplicate'),
            }),
          ).pipe(Effect.mapError(symmyJobWorkerInvalid));
          return {
            evidence: { sourceProduct: payload.sourceProduct },
            intent: { _tag: 'CatalogReadinessComplete', payload },
            target: productRef,
          };
        }
        const variantRef = yield* requireCreatedVariant(input, intent, product);
        const sourceProduct = resolvedSourceProduct ?? (yield* readinessSourceProduct(input, intent, product, runtime));
        const evidence = { sourceProduct };
        const reason = 'Symmy product import';
        const { evidenceRefs } = request;
        if (request.step === 'AXES') {
          const payload = yield* decodeReadinessInput(GovernVariantAxesPayloadSchema, {
            axes: [],
            classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
            expectedAxisRevision: 0,
            productRef,
            reason,
            sourceProduct,
          });
          return { evidence, intent: { _tag: 'CatalogReadinessAxes', payload }, target: productRef };
        }
        const axes = yield* readinessReceipt(input, intent.parent, 'readiness-axes');
        if (!Schema.is(SymmyCatalogPricingInventoryReceiptSchema.members[3])(axes)) {
          return yield* symmyJobWorkerInvalid();
        }
        if (request.step === 'CONFIRM') {
          const payload = yield* decodeReadinessInput(ConfirmVariantCombinationPayloadSchema, {
            evidenceRefs,
            expectedAxisRevision: axes.axisRevision,
            expectedVariantRevision: product.variantRevision,
            productRef,
            reason,
            sourceProduct,
            variantRef,
          });
          return { evidence, intent: { _tag: 'CatalogReadinessConfirm', payload }, target: productRef };
        }
        const confirmed = yield* readinessReceipt(input, intent.parent, 'readiness-confirm');
        if (!Schema.is(SymmyCatalogPricingInventoryReceiptSchema.members[4])(confirmed)) {
          return yield* symmyJobWorkerInvalid();
        }
        if (request.step === 'NAME') {
          const current =
            pinnedNameBasis ?? (yield* readinessNameText(input, product, request.locale, contract, runtime.crypto));
          let facts: typeof SetProductLocalizedFactsPayloadSchema.Type.facts = { name: request.name };
          if (current.description !== undefined) {
            facts = { ...facts, description: current.description };
          }
          const payload = yield* decodeReadinessInput(SetProductLocalizedFactsPayloadSchema, {
            evidenceRefs,
            expectedRevision: current.revision,
            facts,
            locale: request.locale,
            productRef,
            reason,
            sourceProduct,
          });
          return {
            evidence: { ...evidence, nameText: current },
            intent: { _tag: 'CatalogReadinessName', payload },
            target: productRef,
          };
        }
        if (request.step === 'ACTIVATE') {
          const payload = yield* decodeReadinessInput(UpdateProductPayloadSchema, {
            expectedRevision: product.productRevision,
            productRef,
            reason,
            sourceProduct,
            targetLifecycle: 'ACTIVE',
          });
          return { evidence, intent: { _tag: 'CatalogUpdateProduct', payload }, target: productRef };
        }
        const activated = yield* readinessReceipt(input, intent.parent, readinessActivateKey);
        if (!Schema.is(SymmyCatalogPricingInventoryReceiptSchema.members[5])(activated)) {
          return yield* symmyJobWorkerInvalid();
        }
        if (request.step === 'UNIT') {
          const payload = yield* decodeReadinessInput(SetProductUnitTargetDivisibilityPayloadSchema, {
            divisible: request.divisible,
            evidenceRefs,
            expectedSources: {
              product: { resourceRef: productRef, revision: activated.productRevision },
              variant: { resourceRef: variantRef, revision: confirmed.variantRevision },
            },
            reason,
            sourceProduct,
            target: {
              targetId: variantRef.resourceId,
              targetType: 'commerce.catalog.variant',
              tenantId: productRef.tenantId,
              unit: request.unitRef,
            },
          });
          return { evidence, intent: { _tag: 'CatalogReadinessUnit', payload }, target: productRef };
        }
        const payload = yield* decodeReadinessInput(DecideProductTypeUnnecessaryPayloadSchema, {
          decisionState: 'CONFIRMED',
          evidenceRefs,
          expectedAxisRevision: axes.axisRevision,
          expectedDecisionRevision: 0,
          expectedProductRevision: activated.productRevision,
          expectedValueRevisionTokens: [],
          expectedVariantRevisionTokens: [`${variantRef.resourceId}:${confirmed.variantRevision}`],
          productRef,
          reason,
          sourceProduct,
          structuredAttributesRequired: false,
          variantAxesRequired: false,
        });
        return { evidence, intent: { _tag: 'CatalogReadinessUntyped', payload }, target: productRef };
      }),
    ),
    Match.tag('ProvisionSourceStockItem', ({ itemKey, source, unitRef = source.unitRef }) =>
      target === undefined &&
      (sameRef(unitRef, source.unitRef) ||
        source.additionalUnits?.some((unit) => sameRef(unitRef, unit.unitRef)) === true) &&
      input.canExecuteNewEffects &&
      source.policyRef.tenantId === productRef.tenantId &&
      input.inventoryBackendId === source.issuer.backendId
        ? requireCreatedVariant(input, intent, product).pipe(
            Effect.flatMap((variantRef) =>
              Schema.decodeUnknownEffect(SourceProvisioningExpectedPolicySchema)({
                customerConfigurationId: source.customerConfigurationId,
                externalScope: source.externalScope,
                issuer: source.issuer,
                locations: source.locations,
                namespace: source.namespace,
                unitRef,
              }).pipe(
                Effect.flatMap((expectedPolicy) =>
                  Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
                    catalogSelection: { productRef, variantRef },
                    exactSelectionMeaning: { id: `catalog-variant:${variantRef.resourceId}`, kind: 'PRODUCT_VARIANT' },
                    expectedPolicy,
                    itemKey,
                    policyRef: source.policyRef,
                  }),
                ),
              ),
            ),
            Effect.map((payload) => ({
              intent: { _tag: 'InventoryProvision', payload, source },
              target: source.policyRef,
            })),
            Effect.mapError(symmyJobWorkerInvalid),
          )
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('DefinePrice', ({ payload }) =>
      target !== undefined &&
      sameRef(target, payload.priceRef) &&
      input.canExecuteNewEffects &&
      priceSourceMatches(input, payload.sourceAssertion) &&
      input.legalEntityId === payload.identityKey.commercialScope.sellingLegalEntityId
        ? requireCreatedVariant(input, intent, product).pipe(
            Effect.map((variantRef) => ({
              intent: {
                _tag: 'PriceDefine',
                payload: {
                  ...payload,
                  identityKey: { ...payload.identityKey, catalogSelection: { productRef, variantRef } },
                },
              },
              target,
            })),
          )
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.exhaustive,
  );
});

const preflightDependentGtin = Effect.fn('SymmyOwnerAdapters.preflightDependentGtin')(function* preflight(
  input: SymmyEffectAdapterInput,
  intent: SymmyCatalogPricingInventoryIntent,
) {
  if (
    input.effect.ref.operation.entrypointKey !== 'commerce.catalog.confirm-gtin' ||
    !Predicate.isTagged(intent, 'CatalogProductDependentEffect') ||
    !Predicate.isTagged(intent.request, 'ConfirmVariantGtin')
  ) {
    return Option.none();
  }
  const originals =
    input.acceptedPlan?.items.flatMap(({ effects }) =>
      effects.filter(({ ref }) => ref.effectId === input.effect.ref.effectId),
    ) ?? [];
  const [original] = originals;
  if (
    !input.canExecuteNewEffects ||
    originals.length !== 1 ||
    original === undefined ||
    computeCanonicalValueHash(original) !== computeCanonicalValueHash(input.effect) ||
    input.originalExecutorPrincipalId !== undefined ||
    input.originalInvocationId !== undefined ||
    input.effect.ref.originalTarget !== undefined ||
    input.effect.ref.occurrence.record.entityKind !== 'VARIANT'
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  const { receipt } = yield* requireCreatedProductParent(input, intent.parent);
  yield* requireCreatedVariant(input, intent, receipt);
  const code = yield* decodeSymmyGtinCandidate(intent.request.payload.candidateJson).pipe(
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  return Schema.is(ValidGtinCodeSchema)(code) ? Option.none() : Option.some(safeOutcome(input, 'invalid'));
});

const resolveProductDependency = Effect.fn('SymmyOwnerAdapters.resolveProductDependency')(function* resolveDependency(
  input: SymmyEffectAdapterInput,
  requested: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  runtime: AdapterRuntime,
) {
  const sourceValid = Match.value(requested).pipe(
    Match.tag('CatalogCreateVariantFromProductEffect', ({ payload }) =>
      qualifiedSource(input, payload.sourceCorrelation),
    ),
    Match.orElse(() => true),
  );
  if (!sourceValid) {
    return yield* symmyJobWorkerInvalid();
  }
  return yield* Match.value(requested).pipe(
    Match.tag(
      'CatalogCreateVariantFromProductEffect',
      Effect.fn('SymmyOwnerAdapters.resolveVariantParent')(function* resolveVariantParent(
        intent: Extract<SymmyCatalogPricingInventoryIntent, { readonly _tag: 'CatalogCreateVariantFromProductEffect' }>,
      ) {
        if (
          input.originalExecutorPrincipalId !== undefined ||
          input.originalInvocationId !== undefined ||
          input.effect.ref.originalTarget !== undefined
        ) {
          return yield* symmyJobWorkerInvalid();
        }
        const { record } = input.effect.ref.occurrence;
        if (
          intent.productSource.issuerId !== record.issuerId ||
          intent.productSource.recordNamespace !== record.sourceNamespace ||
          intent.productSource.routeScope !== record.route.integrationRouteId ||
          intent.productSource.mappingRevision !== input.effect.ref.mappingVersion
        ) {
          return yield* symmyJobWorkerInvalid();
        }
        const { parent, receipt } = yield* requireCreatedProductParent(input, intent.parent);
        const binding =
          parent.effect.ref.occurrence.record.sourceRecordId === intent.productSource.recordId
            ? bindingOfCreate(input, parent)
            : undefined;
        if (binding === undefined) {
          const bound = Option.getOrUndefined(
            yield* readCatalogBinding(input, { ...intent.productSource, entityKind: 'PRODUCT' }, contract, runtime),
          );
          if (bound === undefined) {
            return yield* symmyJobWorkerUnavailable();
          }
          if (
            !sameRef(bound.productRef, receipt.productRef) ||
            bound.variantId !== receipt.initialVariantRef.resourceId ||
            bound.originalActionInvocationId !== receipt.actionInvocationId
          ) {
            return yield* symmyJobWorkerInvalid();
          }
        }
        const payload = yield* Schema.decodeUnknownEffect(CreateVariantPayloadSchema)({
          ...intent.payload,
          classification: { ...intent.payload.classification, productRef: receipt.productRef },
          productRef: receipt.productRef,
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        const resolved = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...input.effect,
          intent: { _tag: 'CatalogCreateVariant', payload, productSource: intent.productSource },
          ref: { ...input.effect.ref, originalTarget: receipt.productRef },
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        yield* input.recordResolvedEffect(resolved);
        const evidence: ResolutionEvidence = binding === undefined ? {} : { binding };
        return { evidence, input: { ...input, effect: resolved } };
      }),
    ),
    Match.tag(
      'CatalogProductDependentEffect',
      Effect.fn('SymmyOwnerAdapters.resolveProductDependent')(function* resolveProductDependent(
        intent: ProductDependentIntent,
      ) {
        if (input.originalExecutorPrincipalId !== undefined || input.originalInvocationId !== undefined) {
          return yield* symmyJobWorkerInvalid();
        }
        const created = yield* requireCreatedProductParent(input, intent.parent);
        const dependent = yield* productDependentIntent(input, intent, created, contract, runtime);
        const resolved = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...input.effect,
          intent: dependent.intent,
          ref: { ...input.effect.ref, originalTarget: dependent.target },
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        yield* input.recordResolvedEffect(resolved);
        const evidence: ResolutionEvidence = 'evidence' in dependent ? dependent.evidence : {};
        return { evidence, input: { ...input, effect: resolved } };
      }),
    ),
    Match.orElse(() => {
      const evidence: ResolutionEvidence = {};
      return Effect.succeed({ evidence, input });
    }),
  );
});

const recordCurrentNativeInvocation = Effect.fn('SymmyOwnerAdapters.recordCurrentNativeInvocation')(
  function* recordCurrent(input: SymmyEffectAdapterInput, contract: AdapterContract) {
    if (
      input.originalExecutorPrincipalId === undefined ||
      input.originalRequestHash === undefined ||
      input.originalAuthContextRef === undefined
    ) {
      return yield* symmyJobWorkerUnavailable();
    }
    const original = yield* input.readOriginalActionInvocation({
      actionKey: contract.entrypointKey,
      idempotencyKey: input.effect.ref.effectId,
      originalPrincipalId: input.originalExecutorPrincipalId,
      requestHash: input.originalRequestHash,
    });
    if (Option.isNone(original) || original.value.status !== 'succeeded') {
      return yield* symmyJobWorkerUnavailable();
    }
    yield* input.recordInvocationId(original.value.actionInvocationId);
    return original.value.actionInvocationId;
  },
);
const createdSourceOutcome = (
  input: SymmyEffectAdapterInput,
  currentInvocationId: string,
  businessOriginalCreateId: string,
): SymmyExecutionOutcome =>
  currentInvocationId === businessOriginalCreateId
    ? safeOutcome(input, 'accepted_change')
    : {
        effectId: input.effect.ref.effectId,
        originalStatus: 'accepted_change',
        owner: input.effect.ref.operation.moduleId,
        status: 'duplicate',
      };

/**
 * Records the receipt of a settled Product create. A create this invocation committed answers the new draft. A replay
 * answers the original creation result, so when the job plans readiness Catalog's current Product decides it: a draft
 * needs the original revisions (a create stored before readiness existed has none, and stays unresolved), while a
 * Product already ACTIVE or RETIRED records that lifecycle and its readiness has nothing to prepare.
 */
const captureCreatedProduct = Effect.fn('SymmyOwnerAdapters.captureCreatedProduct')(function* captureProduct(
  input: SymmyEffectAdapterInput,
  { sourceCorrelation: source }: CreateProductPayload,
  result: typeof CreateProductRecoveryResponseSchema.Type,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
  currentInvocationId: string,
  recovering: boolean,
) {
  if (source === undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const variants = result.product.variants.filter((variant) => variant.variantId === result.variantId);
  const [initialVariant] = variants;
  if (variants.length !== 1 || initialVariant === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  const needsReadiness = readinessEffectInPlan(input);
  let actionInvocationId = result.businessOriginalCreateInvocationId;
  let { lifecycle } = result.product;
  if (actionInvocationId === undefined && recovering) {
    return yield* symmyJobWorkerUnavailable();
  }
  if (actionInvocationId === undefined || (needsReadiness && actionInvocationId !== currentInvocationId)) {
    const bound = yield* readCatalogSourceProduct(input, source, contract, crypto);
    if (!sameRef(bound.product.productRef, result.product.productRef) || bound.variantId !== result.variantId) {
      return yield* symmyJobWorkerUnavailable();
    }
    actionInvocationId ??= bound.originalActionInvocationId;
    ({ lifecycle } = bound.product);
  }
  const drafting = needsReadiness && lifecycle === 'DRAFT';
  if (drafting && result.initialVariantRevision === undefined) {
    return Option.none<string>();
  }
  const receipt: SymmyCatalogPricingInventoryReceipt = {
    _tag: 'ProductCreated',
    actionInvocationId,
    initialVariantRef: initialVariant.variantRef,
    productRef: result.product.productRef,
  };
  if (drafting) {
    Object.assign(receipt, {
      productRevision: result.product.revision,
      variantRevision: result.initialVariantRevision,
    });
    // A completion states the first creation from this receipt alone. The six steps read it back from Catalog.
    if (actionInvocationId !== currentInvocationId && readinessEffectInPlan(input, 'COMPLETE')) {
      Object.assign(receipt, { creation: Struct.pick(result.product, ['name', 'description']) });
    }
  } else if (needsReadiness) {
    Object.assign(receipt, { lifecycle });
  }
  yield* input.recordOwnerReceipt(receipt);
  return Option.some(actionInvocationId);
});

type CatalogSourceKey = Pick<
  typeof CatalogSourceCorrelationSchema.Type,
  'issuerId' | 'routeScope' | 'recordNamespace' | 'recordId' | 'mappingRevision'
>;
const sameCatalogSourceKey = (actual: CatalogSourceKey, expected: CatalogSourceKey) =>
  actual.issuerId === expected.issuerId &&
  actual.routeScope === expected.routeScope &&
  actual.recordNamespace === expected.recordNamespace &&
  actual.recordId === expected.recordId &&
  actual.mappingRevision === expected.mappingRevision;

/** The text a command writes to a Product or a Variant in one locale, if it writes one. */
const localizedText = (requestIntent: SymmyCatalogPricingInventoryIntent) =>
  Match.value(requestIntent).pipe(
    Match.tag('CatalogSetProductLocalizedFacts', 'CatalogSetVariantLocalizedFacts', ({ payload }) =>
      Option.some(payload),
    ),
    Match.orElse(() => Option.none()),
  );

/**
 * Whether the owner call holds the existing Catalog target the source record is bound to. The settled create that
 * wrote the binding answers it, and so does the owner when the command names its source record; any other effect reads
 * the binding, once per delivery. A text resolved at a revision is read with its current value, which the answer
 * carries.
 */
const verifyExistingCatalogTarget = Effect.fn('SymmyOwnerAdapters.verifyCatalogSourceTarget')(
  function* verifySourceTarget(
    input: SymmyEffectAdapterInput,
    requestIntent: SymmyCatalogPricingInventoryIntent,
    contract: AdapterContract,
    runtime: AdapterRuntime,
    evidence: ResolutionEvidence,
  ): Effect.fn.Return<
    { readonly item?: Option.Option<CatalogSourceItem>; readonly matches: boolean },
    Effect.Error<ReturnType<typeof freshGateway>>
  > {
    if (evidence.binding !== undefined) {
      return { matches: true };
    }
    const { record } = input.effect.ref.occurrence;
    const occurrenceSource = occurrenceSourceOf(input);
    // Catalog matches a readiness command's `sourceProduct` with its own binding of that source record, Product and
    // creation intent under the Product lock and refuses another one, so a read before the call proves nothing more.
    const readinessSource = ({ sourceProduct }: { readonly sourceProduct?: CreateProductPayload | undefined }) =>
      sourceProduct?.sourceCorrelation !== undefined &&
      sameCatalogSourceKey(sourceProduct.sourceCorrelation, occurrenceSource)
        ? Option.none()
        : Option.some(occurrenceSource);
    // Catalog proves the binding of the record a command names as the one its fact is current of, as it writes.
    const revisionSource = ({ expectedRevision }: { readonly expectedRevision: CatalogSourceRevision | number }) =>
      Predicate.isNumber(expectedRevision) ? Option.some(occurrenceSource) : Option.none();
    const selectedSource = Match.value(requestIntent).pipe(
      Match.tags({
        CatalogAddProductCategoryAssignment: () => Option.some(occurrenceSource),
        CatalogAssignVariantSku: () => Option.none(),
        CatalogBindInitialVariantSource: ({ payload }) => Option.some(payload.productSource),
        CatalogConfirmGtin: () => Option.some(occurrenceSource),
        CatalogCorrectProduct: () => Option.some(occurrenceSource),
        CatalogCreateProduct: () => Option.none(),
        CatalogCreateVariant: ({ productSource }) => Option.some(productSource),
        CatalogCreateVariantFromProductEffect: () => Option.none(),
        CatalogProductDependentEffect: () => Option.none(),
        CatalogReadinessAxes: ({ payload }) => readinessSource(payload),
        CatalogReadinessComplete: () => Option.none(),
        CatalogReadinessConfirm: ({ payload }) => readinessSource(payload),
        CatalogReadinessName: () => Option.some(occurrenceSource),
        CatalogReadinessUnit: ({ payload }) => readinessSource(payload),
        CatalogReadinessUntyped: ({ payload }) => readinessSource(payload),
        CatalogSetProductLocalizedFacts: ({ payload }) => revisionSource(payload),
        CatalogSetVariantLocalizedFacts: ({ payload }) => revisionSource(payload),
        CatalogUpdateProduct: ({ payload }) =>
          input.effect.effectKey === readinessActivateKey ? readinessSource(payload) : revisionSource(payload),
        InventoryImport: () => Option.none(),
        InventoryProvision: () => Option.none(),
        PriceDefine: () => Option.none(),
        PriceDefineFromGroupEffect: () => Option.none(),
        PriceGroupCreate: () => Option.none(),
        PriceGroupCreateAtCatalogHead: () => Option.none(),
        PriceGroupRevise: () => Option.none(),
        PriceRevise: () => Option.none(),
      }),
      Match.exhaustive,
    );
    const source = Option.getOrUndefined(selectedSource);
    if (source === undefined) {
      return { matches: true };
    }
    if (
      source.issuerId !== record.issuerId ||
      source.mappingRevision !== input.effect.ref.mappingVersion ||
      source.recordNamespace !== record.sourceNamespace ||
      source.routeScope !== record.route.integrationRouteId
    ) {
      return { matches: false };
    }
    const target = input.effect.ref.originalTarget;
    if (target === undefined) {
      return { matches: false };
    }
    const variantProduct = Match.value(requestIntent).pipe(
      Match.tag('CatalogSetVariantLocalizedFacts', ({ payload }) => Option.some(payload.productRef)),
      Match.tag('CatalogConfirmGtin', ({ productRef }) => Option.some(productRef)),
      Match.orElse(Option.none<ProductRef>),
    );
    const entityKind = Option.isSome(variantProduct) ? 'VARIANT' : 'PRODUCT';
    const query = { ...source, entityKind } as const;
    const text = Option.getOrUndefined(localizedText(requestIntent));
    const item =
      text === undefined
        ? Option.none<CatalogSourceItem>()
        : yield* lookupCatalogSource(input, { ...query, locale: text.locale }, contract, runtime.crypto);
    const binding = Option.getOrUndefined(
      text === undefined
        ? yield* readCatalogBinding(input, query, contract, runtime)
        : item.pipe(Option.map(catalogBindingOf)),
    );
    if (binding?.entityKind !== entityKind || !sameCatalogSourceKey(binding.source, source)) {
      return { matches: false };
    }
    const matches = Option.match(variantProduct, {
      onNone: () => sameRef(binding.productRef, target),
      onSome: (product) => binding.variantId === target.resourceId && sameRef(binding.productRef, product),
    });
    return { item, matches };
  },
);

/**
 * Whether a text the owner has not been asked for yet is the one it already holds at the revision the command
 * expects: a re-sent unchanged text writes nothing and is reported as no change instead of a new revision.
 */
const unchangedLocalizedText = (
  input: SymmyEffectAdapterInput,
  requestIntent: SymmyCatalogPricingInventoryIntent,
  item: Option.Option<CatalogSourceItem> = Option.none(),
) => {
  const text = localizedText(requestIntent);
  if (Option.isNone(text) || input.originalExecutorPrincipalId !== undefined) {
    return false;
  }
  const { expectedRevision, facts } = text.value;
  const current = Option.getOrUndefined(item)?.localized;
  return (
    current !== undefined &&
    current.revision === expectedRevision &&
    current.name === facts.name &&
    current.description === facts.description
  );
};

const priceOutcome = (input: SymmyEffectAdapterInput, outcome: string): SymmyExecutionOutcome =>
  Match.value(outcome).pipe(
    Match.whenOr('CREATED', 'REVISED', 'PRICE_REVISION_CREATED', () => safeOutcome(input, 'accepted_change')),
    Match.whenOr('REUSED', 'UNCHANGED', 'PRICE_REVISION_UNCHANGED', () => safeOutcome(input, 'accepted_no_change')),
    Match.when('CONFLICT', () => safeOutcome(input, 'conflict')),
    Match.whenOr('EFFECTIVE_TIME_INVALID', 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID', () => safeOutcome(input, 'invalid')),
    Match.orElse(() => safeOutcome(input, 'unresolved')),
  );

const recoveryOutcome = Effect.fn('SymmyOwnerAdapters.recoveryOutcome')(function* recover(
  input: SymmyEffectAdapterInput,
  requestIntent: SymmyCatalogPricingInventoryIntent,
  wire: GatewayAttempt,
  invocationId: string,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { credential, options, requestCorrelation } = wire;
  const catalogRequest = yield* Schema.decodeUnknownEffect(catalogRecoveryRequest)({ invocationId }).pipe(
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  return yield* Match.value(requestIntent).pipe(
    Match.tags({
      CatalogAddProductCategoryAssignment: Effect.fn('SymmyOwnerAdapters.recoverCategoryAssignment')(
        function* recoverCategoryAssignment({ payload }) {
          const result = yield* executeAddProductCategoryAssignmentRecoveryWithAuthorization(
            catalogRequest,
            credential,
            requestCorrelation,
            options,
          ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
          if (!sameRef(result.categoryRef, payload.categoryRef) || !sameRef(result.productRef, payload.productRef)) {
            return yield* symmyJobWorkerUnavailable();
          }
          return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
        },
      ),
      CatalogAssignVariantSku: Effect.fn('SymmyOwnerAdapters.recoverAssignVariantSku')(
        function* recoverAssignVariantSku() {
          const result = yield* executeAssignSkuRecoveryWithAuthorization(
            catalogRequest,
            credential,
            requestCorrelation,
            options,
          ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
          return safeOutcome(input, result.changed === false ? 'accepted_no_change' : 'accepted_change');
        },
      ),
      CatalogBindInitialVariantSource: Effect.fn('SymmyOwnerAdapters.CatalogBindInitialVariantSource')(
        function* CatalogBindInitialVariantSource() {
          const result = yield* executeBindInitialVariantSourceRecoveryWithAuthorization(
            catalogRequest,
            credential,
            requestCorrelation,
            options,
          ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
          return initialVariantBindingOutcome(input, result);
        },
      ),
      CatalogConfirmGtin: Effect.fn('SymmyOwnerAdapters.recoverConfirmGtin')(function* recoverConfirmGtin() {
        const result = yield* executeConfirmGtinRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return result.revision === 1 ? safeOutcome(input, 'accepted_change') : safeOutcome(input, 'unresolved');
      }),
      CatalogCorrectProduct: Effect.fn('SymmyOwnerAdapters.CatalogCorrectProduct')(function* CatalogCorrectProduct() {
        const result = yield* executeCorrectProductRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogCreateProduct: Effect.fn('SymmyOwnerAdapters.CatalogCreateProduct')(function* CatalogCreateProduct({
        payload,
      }) {
        const result = yield* executeCreateProductRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        const businessOriginalCreateId = yield* captureCreatedProduct(
          input,
          payload,
          result,
          contract,
          crypto,
          invocationId,
          true,
        );
        if (Option.isNone(businessOriginalCreateId)) {
          return safeOutcome(input, 'unresolved');
        }
        return createdSourceOutcome(input, invocationId, businessOriginalCreateId.value);
      }),
      CatalogCreateVariant: Effect.fn('SymmyOwnerAdapters.CatalogCreateVariant')(function* CatalogCreateVariant() {
        const result = yield* executeCreateVariantRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        if (result.businessOriginalCreateInvocationId === undefined) {
          return yield* symmyJobWorkerUnavailable();
        }
        yield* input.recordOwnerReceipt({
          _tag: 'VariantCreated',
          productRef: result.variant.productRef,
          variantRef: result.variant.variantRef,
        });
        return createdSourceOutcome(input, invocationId, result.businessOriginalCreateInvocationId);
      }),
      CatalogCreateVariantFromProductEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogProductDependentEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReadinessAxes: Effect.fn('SymmyOwnerAdapters.recoverReadinessAxes')(function* recoverAxes() {
        const result = yield* executeGovernVariantAxesRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        yield* input.recordOwnerReceipt({ _tag: 'ReadinessAxes', axisRevision: result.axisRevision });
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogReadinessComplete: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReadinessConfirm: Effect.fn('SymmyOwnerAdapters.recoverReadinessConfirm')(function* recoverConfirm() {
        const receipt = yield* executeConfirmVariantCombinationRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return yield* Match.value(receipt).pipe(
          Match.tags({
            CurrentReceipt: Effect.fn('SymmyOwnerAdapters.currentConfirmationReceipt')(
              function* currentConfirmationReceipt({ result }) {
                if (result.variantRevision === undefined) {
                  return yield* symmyJobWorkerUnavailable();
                }
                yield* input.recordOwnerReceipt({ _tag: 'ReadinessVariant', variantRevision: result.variantRevision });
                return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
              },
            ),
            HistoricalReceipt: () => Effect.succeed(safeOutcome(input, 'unresolved')),
          }),
          Match.exhaustive,
        );
      }),
      CatalogReadinessName: Effect.fn('SymmyOwnerAdapters.recoverReadinessName')(function* recoverName() {
        const result = yield* executeSetProductLocalizedFactsRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogReadinessUnit: Effect.fn('SymmyOwnerAdapters.recoverReadinessUnit')(function* recoverUnit() {
        const receipt = yield* executeSetProductUnitTargetDivisibilityRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return Match.value(receipt).pipe(
          Match.tags({
            CurrentReceipt: ({ result }) =>
              safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change'),
            HistoricalReceipt: () => safeOutcome(input, 'unresolved'),
          }),
          Match.exhaustive,
        );
      }),
      CatalogReadinessUntyped: Effect.fn('SymmyOwnerAdapters.recoverReadinessUntyped')(function* recoverUntyped() {
        const receipt = yield* executeDecideProductTypeUnnecessaryRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return Match.value(receipt).pipe(
          Match.tags({
            CurrentReceipt: ({ result }) =>
              safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change'),
            HistoricalReceipt: () => safeOutcome(input, 'unresolved'),
          }),
          Match.exhaustive,
        );
      }),
      CatalogSetProductLocalizedFacts: Effect.fn('SymmyOwnerAdapters.recoverProductLocalizedFacts')(
        function* recoverProductLocalizedFacts() {
          const result = yield* executeSetProductLocalizedFactsRecoveryWithAuthorization(
            catalogRequest,
            credential,
            requestCorrelation,
            options,
          ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
          return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
        },
      ),
      CatalogSetVariantLocalizedFacts: Effect.fn('SymmyOwnerAdapters.recoverVariantLocalizedFacts')(
        function* recoverVariantLocalizedFacts() {
          const result = yield* executeSetVariantLocalizedFactsRecoveryWithAuthorization(
            catalogRequest,
            credential,
            requestCorrelation,
            options,
          ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
          return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
        },
      ),
      CatalogUpdateProduct: Effect.fn('SymmyOwnerAdapters.CatalogUpdateProduct')(function* CatalogUpdateProduct() {
        const result = yield* executeUpdateProductRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        if (input.effect.effectKey === readinessActivateKey) {
          yield* input.recordOwnerReceipt({ _tag: 'ReadinessProduct', productRevision: result.product.revision });
        }
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      InventoryImport: Effect.fn('SymmyOwnerAdapters.InventoryImport')(function* InventoryImport(intent) {
        const actionInvocationId = yield* Schema.decodeUnknownEffect(InventorySourceImportActionInvocationIdSchema)(
          invocationId,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        const [proposal] = intent.payload.items;
        if (proposal === undefined) {
          return yield* symmyJobWorkerInvalid();
        }
        const result = yield* executeInventorySourceImportReceiptWithAuthorization(
          { actionInvocationId, itemIndex: 0, proposal },
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return yield* Match.value(result).pipe(
          Match.tag('RECORDED', ({ receipt }) => Effect.succeed(projectSymmyInventoryOutcome(input, receipt.outcome))),
          Match.tag('INDETERMINATE', () => Effect.fail(symmyJobWorkerUnavailable())),
          Match.exhaustive,
        );
      }),
      InventoryProvision: Effect.fn('SymmyOwnerAdapters.recoverProvision')(function* recoverProvision({ payload }) {
        const request = yield* Schema.decodeUnknownEffect(SourceStockItemProvisioningReceiptRequestSchema)({
          actionInvocationId: invocationId,
          input: payload,
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        const result = yield* executeSourceStockItemProvisioningReceiptWithAuthorization(
          request,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return yield* Match.value(result).pipe(
          Match.tag('INDETERMINATE', () => Effect.fail(symmyJobWorkerUnavailable())),
          Match.tag('RECORDED', ({ receipt }) =>
            receipt.actionInvocationId === invocationId &&
            computeCanonicalValueHash(receipt.input) === computeCanonicalValueHash(payload)
              ? Effect.succeed(provisioningOutcome(input, receipt.provisioning))
              : Effect.fail(symmyJobWorkerUnavailable()),
          ),
          Match.exhaustive,
        );
      }),
      PriceDefine: Effect.fn('SymmyOwnerAdapters.PriceDefine')(function* PriceDefine() {
        const result = yield* executePriceSourceResultLookupWithAuthorization(
          { actionInvocationId: invocationId },
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        if (result.outcome !== 'PRICE_ACTION_RESULT_FOUND') {
          return yield* symmyJobWorkerUnavailable();
        }
        return priceOutcome(input, result.result.outcome);
      }),
      PriceDefineFromGroupEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupCreate: Effect.fn('SymmyOwnerAdapters.PriceGroupCreate')(function* PriceGroupCreate() {
        const result = yield* executePriceGroupResultLookupWithAuthorization(
          { actionInvocationId: invocationId },
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        if (
          result.outcome !== 'PRICE_GROUP_OPERATION_FOUND' ||
          result.receipt.actionInvocationId !== invocationId ||
          result.receipt.operationKind !== 'CREATE_PRICE_GROUP'
        ) {
          return yield* symmyJobWorkerUnavailable();
        }
        yield* input.recordOwnerReceipt({
          _tag: 'PriceGroupCreated',
          actionInvocationId: result.receipt.actionInvocationId,
          businessOriginalInvocationId:
            result.receipt.businessOriginalInvocationId ?? result.receipt.actionInvocationId,
          priceGroupRef: result.receipt.priceGroupRef,
        });
        return createdSourceOutcome(
          input,
          invocationId,
          result.receipt.businessOriginalInvocationId ?? result.receipt.actionInvocationId,
        );
      }),
      PriceGroupCreateAtCatalogHead: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupRevise: Effect.fn('SymmyOwnerAdapters.PriceGroupRevise')(function* PriceGroupRevise() {
        const result = yield* executePriceGroupResultLookupWithAuthorization(
          { actionInvocationId: invocationId },
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        if (
          result.outcome !== 'PRICE_GROUP_OPERATION_FOUND' ||
          result.receipt.operationKind !== 'CREATE_DEFINITION_REVISION'
        ) {
          return yield* symmyJobWorkerUnavailable();
        }
        return createdSourceOutcome(
          input,
          invocationId,
          result.receipt.businessOriginalInvocationId ?? result.receipt.actionInvocationId,
        );
      }),
      PriceRevise: Effect.fn('SymmyOwnerAdapters.PriceRevise')(function* PriceRevise() {
        const result = yield* executePriceSourceResultLookupWithAuthorization(
          { actionInvocationId: invocationId },
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        if (result.outcome !== 'PRICE_ACTION_RESULT_FOUND') {
          return yield* symmyJobWorkerUnavailable();
        }
        return priceOutcome(input, result.result.outcome);
      }),
    }),
    Match.exhaustive,
  );
});

const isHeldGtin = Schema.is(
  Schema.Struct({
    code: Schema.Literal('gtin_action_stale'),
    holder: GtinHolderSchema,
    status: Schema.Literal(409),
  }),
);
/**
 * What a code Catalog already holds means for the target of this effect. Catalog refuses to confirm it as new,
 * whatever its target, and names in that answer who holds it, so no code is looked up.
 */
const heldGtinStatus = ({ target }: typeof ConfirmGtinPayloadSchema.Type, holder: typeof GtinHolderSchema.Type) => {
  const sameTarget =
    holder.state === 'CONFIRMED' &&
    holder.target.kind === 'VARIANT' &&
    target.kind === 'VARIANT' &&
    holder.target.tenantId === target.tenantId &&
    holder.target.variantId === target.variantId;
  if (!sameTarget) {
    return 'conflict';
  }
  return holder.targetEligible ? 'accepted_no_change' : 'unresolved';
};

type AcceptedPrice = Extract<DefinePriceResult, { readonly outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' }>;

const executeNative = Effect.fn('SymmyOwnerAdapters.executeNative')(function* execute(
  input: SymmyEffectAdapterInput,
  requestIntent: SymmyCatalogPricingInventoryIntent,
  wire: GatewayAttempt,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { credential, options, requestCorrelation } = wire;
  return yield* Match.value(requestIntent).pipe(
    Match.tags({
      CatalogAddProductCategoryAssignment: Effect.fn('SymmyOwnerAdapters.assignCategory')(function* assignCategory({
        payload,
      }) {
        const result = yield* executeAddProductCategoryAssignmentWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('changed' in result)) {
          return safeOutcome(input, 'unresolved');
        }
        if (!sameRef(result.categoryRef, payload.categoryRef) || !sameRef(result.productRef, payload.productRef)) {
          return yield* symmyJobWorkerUnavailable();
        }
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogAssignVariantSku: Effect.fn('SymmyOwnerAdapters.assignVariantSku')(function* assignVariantSku({
        payload,
      }) {
        const result = yield* executeAssignSkuWithAuthorization(payload, credential, requestCorrelation, options);
        if (!('revision' in result)) {
          return safeOutcome(input, 'unresolved');
        }
        return safeOutcome(input, result.changed === false ? 'accepted_no_change' : 'accepted_change');
      }),
      CatalogBindInitialVariantSource: Effect.fn('SymmyOwnerAdapters.CatalogBindInitialVariantSource')(
        function* CatalogBindInitialVariantSource(intent) {
          const result = yield* executeBindInitialVariantSourceWithAuthorization(
            intent.payload,
            credential,
            requestCorrelation,
            options,
          );
          return 'variantId' in result ? initialVariantBindingOutcome(input, result) : safeOutcome(input, 'unresolved');
        },
      ),
      CatalogConfirmGtin: Effect.fn('SymmyOwnerAdapters.confirmGtin')(function* confirmGtin({ payload: candidate }) {
        const payload = yield* Schema.decodeUnknownEffect(ConfirmGtinPayloadSchema)(candidate).pipe(
          Effect.mapError(symmyJobWorkerInvalid),
        );
        const result = yield* executeConfirmGtinWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.catchIf(isHeldGtin, (refusal) => Effect.succeed(refusal)));
        if (isHeldGtin(result)) {
          return safeOutcome(input, heldGtinStatus(payload, result.holder));
        }
        if (!('revision' in result) || result.revision !== 1) {
          return safeOutcome(input, 'unresolved');
        }
        yield* recordCurrentNativeInvocation(input, contract);
        return safeOutcome(input, 'accepted_change');
      }),
      CatalogCorrectProduct: Effect.fn('SymmyOwnerAdapters.CatalogCorrectProduct')(
        function* CatalogCorrectProduct(intent) {
          const result = yield* executeCorrectProductWithAuthorization(
            intent.payload,
            credential,
            requestCorrelation,
            options,
          );
          if (!('changed' in result)) {
            return safeOutcome(input, 'unresolved');
          }
          return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
        },
      ),
      CatalogCreateProduct: Effect.fn('SymmyOwnerAdapters.CatalogCreateProduct')(
        function* CatalogCreateProduct(intent) {
          const result = yield* executeCreateProductWithAuthorization(
            intent.payload,
            credential,
            requestCorrelation,
            options,
          );
          if (!('product' in result)) {
            return safeOutcome(input, 'unresolved');
          }
          const currentInvocationId = yield* recordCurrentNativeInvocation(input, contract);
          const businessOriginalCreateId = yield* captureCreatedProduct(
            input,
            intent.payload,
            result,
            contract,
            crypto,
            currentInvocationId,
            false,
          );
          if (Option.isNone(businessOriginalCreateId)) {
            return safeOutcome(input, 'unresolved');
          }
          return createdSourceOutcome(input, currentInvocationId, businessOriginalCreateId.value);
        },
      ),
      CatalogCreateVariant: Effect.fn('SymmyOwnerAdapters.CatalogCreateVariant')(
        function* CatalogCreateVariant(intent) {
          const result = yield* executeCreateVariantWithAuthorization(
            intent.payload,
            credential,
            requestCorrelation,
            options,
          );
          if (!('variant' in result)) {
            return safeOutcome(input, 'unresolved');
          }
          const currentInvocationId = yield* recordCurrentNativeInvocation(input, contract);
          if (result.businessOriginalCreateInvocationId === undefined) {
            return yield* symmyJobWorkerUnavailable();
          }
          yield* input.recordOwnerReceipt({
            _tag: 'VariantCreated',
            productRef: result.variant.productRef,
            variantRef: result.variant.variantRef,
          });
          return createdSourceOutcome(input, currentInvocationId, result.businessOriginalCreateInvocationId);
        },
      ),
      CatalogCreateVariantFromProductEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogProductDependentEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReadinessAxes: Effect.fn('SymmyOwnerAdapters.readinessAxes')(function* axes({ payload }) {
        const result = yield* executeGovernVariantAxesWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('axisRevision' in result)) {
          return safeOutcome(input, 'unresolved');
        }
        yield* input.recordOwnerReceipt({ _tag: 'ReadinessAxes', axisRevision: result.axisRevision });
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogReadinessComplete: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReadinessConfirm: Effect.fn('SymmyOwnerAdapters.readinessConfirm')(function* confirm({ payload }) {
        const result = yield* executeConfirmVariantCombinationWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('variant' in result) || result.variantRevision === undefined) {
          return yield* symmyJobWorkerUnavailable();
        }
        yield* input.recordOwnerReceipt({ _tag: 'ReadinessVariant', variantRevision: result.variantRevision });
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogReadinessName: Effect.fn('SymmyOwnerAdapters.readinessName')(function* name({ payload }) {
        const result = yield* executeSetProductLocalizedFactsWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('changed' in result)) {
          return safeOutcome(input, 'unresolved');
        }
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogReadinessUnit: Effect.fn('SymmyOwnerAdapters.readinessUnit')(function* unit({ payload }) {
        const result = yield* executeSetProductUnitTargetDivisibilityWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('unit' in result)) {
          return safeOutcome(input, 'unresolved');
        }
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogReadinessUntyped: Effect.fn('SymmyOwnerAdapters.readinessUntyped')(function* untyped({ payload }) {
        const result = yield* executeDecideProductTypeUnnecessaryWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('decisionRevision' in result)) {
          return safeOutcome(input, 'unresolved');
        }
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogSetProductLocalizedFacts: Effect.fn('SymmyOwnerAdapters.setProductLocalizedFacts')(
        function* setProductLocalizedFacts({ payload }) {
          const result = yield* executeSetProductLocalizedFactsWithAuthorization(
            payload,
            credential,
            requestCorrelation,
            options,
          );
          if (!('changed' in result)) {
            return safeOutcome(input, 'unresolved');
          }
          return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
        },
      ),
      CatalogSetVariantLocalizedFacts: Effect.fn('SymmyOwnerAdapters.setVariantLocalizedFacts')(
        function* setVariantLocalizedFacts({ payload }) {
          const result = yield* executeSetVariantLocalizedFactsWithAuthorization(
            payload,
            credential,
            requestCorrelation,
            options,
          );
          if (!('changed' in result)) {
            return safeOutcome(input, 'unresolved');
          }
          return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
        },
      ),
      CatalogUpdateProduct: Effect.fn('SymmyOwnerAdapters.CatalogUpdateProduct')(
        function* CatalogUpdateProduct(intent) {
          const result = yield* executeUpdateProductWithAuthorization(
            intent.payload,
            credential,
            requestCorrelation,
            options,
          );
          if (!('changed' in result)) {
            return safeOutcome(input, 'unresolved');
          }
          if (input.effect.effectKey === readinessActivateKey) {
            yield* input.recordOwnerReceipt({ _tag: 'ReadinessProduct', productRevision: result.product.revision });
          }
          return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
        },
      ),
      InventoryImport: Effect.fn('SymmyOwnerAdapters.InventoryImport')(function* InventoryImport(intent) {
        const result = yield* executeImportSourceAssertionWithAuthorization(
          intent.payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('items' in result) || result.items.length !== 1 || result.items[0] === undefined) {
          return yield* symmyJobWorkerUnavailable();
        }
        return projectSymmyInventoryOutcome(input, result.items[0]);
      }),
      InventoryProvision: Effect.fn('SymmyOwnerAdapters.provision')(function* provision({ payload }) {
        const result = yield* executeProvisionSourceStockItemWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('stockItem' in result)) {
          return yield* symmyJobWorkerUnavailable();
        }
        return provisioningOutcome(input, result);
      }),
      PriceDefine: Effect.fn('SymmyOwnerAdapters.PriceDefine')(function* PriceDefine(intent) {
        const result = yield* executeDefinePriceWithAuthorization(
          intent.payload,
          credential,
          requestCorrelation,
          options,
        );
        const currentInvocationId = yield* recordCurrentNativeInvocation(input, contract);
        if ('outcome' in result && result.outcome !== 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED') {
          yield* Effect.logInfo('Symmy native Price definition assessment', {
            effectId: input.effect.ref.effectId,
            invocationId: currentInvocationId,
            operation: contract.tag,
            outcome: result.outcome,
            ...('reason' in result ? { reason: result.reason } : { dependency: result.dependency }),
          }).pipe(Effect.ignoreCause);
        }
        return yield* Match.value(result).pipe(
          Match.when(
            { outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' },
            Effect.fn('SymmyOwnerAdapters.resolveCanonicalPriceReceipt')(function* resolveCanonicalPriceReceipt({
              change,
            }: AcceptedPrice) {
              if (change !== undefined) {
                return priceOutcome(input, change);
              }
              // Only a reply Pricing saved before its answer stated the change: the receipt of that definition does.
              const recoveryWire = yield* freshRecoveryGateway(input, intent, contract, crypto, currentInvocationId);
              return yield* recoveryOutcome(input, intent, recoveryWire, currentInvocationId, contract, crypto);
            }),
          ),
          Match.when({ outcome: 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID' }, () =>
            Effect.succeed(safeOutcome(input, 'invalid')),
          ),
          Match.when({ outcome: 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD' }, () =>
            Effect.succeed(safeOutcome(input, 'unresolved')),
          ),
          Match.when({ outcome: 'PRICE_SOURCE_ASSERTION_DEPENDENCY_UNAVAILABLE' }, () =>
            Effect.succeed(safeOutcome(input, 'unavailable')),
          ),
          Match.orElse(() => Effect.fail(symmyJobWorkerUnavailable())),
        );
      }),
      PriceDefineFromGroupEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupCreate: Effect.fn('SymmyOwnerAdapters.PriceGroupCreate')(function* PriceGroupCreate(intent) {
        const result = yield* executeCreatePriceGroupWithAuthorization(
          intent.payload,
          credential,
          requestCorrelation,
          options,
        );
        if ('invocationId' in result) {
          yield* input.recordInvocationId(result.invocationId);
          return yield* symmyJobWorkerUnavailable();
        }
        const currentInvocationId = yield* recordCurrentNativeInvocation(input, contract);
        // The answer names the group and the invocation that created it, so its receipt needs no lookup.
        const businessOriginalInvocationId =
          result.businessOriginalInvocationId ?? result.identity.created.actionInvocationId;
        yield* input.recordOwnerReceipt({
          _tag: 'PriceGroupCreated',
          actionInvocationId: currentInvocationId,
          businessOriginalInvocationId,
          priceGroupRef: result.identity.priceGroupRef,
        });
        return createdSourceOutcome(input, currentInvocationId, businessOriginalInvocationId);
      }),
      PriceGroupCreateAtCatalogHead: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupRevise: Effect.fn('SymmyOwnerAdapters.PriceGroupRevise')(function* PriceGroupRevise(intent) {
        const result = yield* executeCreatePriceGroupDefinitionRevisionWithAuthorization(
          intent.payload,
          credential,
          requestCorrelation,
          options,
        );
        if ('invocationId' in result) {
          yield* input.recordInvocationId(result.invocationId);
          return yield* symmyJobWorkerUnavailable();
        }
        const currentInvocationId = yield* recordCurrentNativeInvocation(input, contract);
        return createdSourceOutcome(
          input,
          currentInvocationId,
          result.businessOriginalInvocationId ?? result.created.actionInvocationId,
        );
      }),
      PriceRevise: Effect.fn('SymmyOwnerAdapters.PriceRevise')(function* PriceRevise(intent) {
        const result = yield* executeRevisePriceWithAuthorization(
          intent.payload,
          credential,
          requestCorrelation,
          options,
        );
        return 'outcome' in result ? priceOutcome(input, result.outcome) : safeOutcome(input, 'unresolved');
      }),
    }),
    Match.exhaustive,
  );
});

type OriginalPrincipalFacts = Parameters<typeof computeActionRequestHash>[0]['principal'];

/** Pure native command fingerprint; this is checksum data, never a trusted Principal or permission. */
export const prepareSymmyCatalogPricingInventoryRequestHash = Effect.fn(
  'SymmyOwnerAdapters.prepareOriginalRequestHash',
)(function* prepareHash(
  requestIntent: SymmyCatalogPricingInventoryIntent,
  principal: OriginalPrincipalFacts,
  operationLegalEntityId?: string,
) {
  const tenantPrincipal = { principalId: principal.principalId, tenantId: principal.tenantId };
  const catalogReadinessHash = <Decoded, Encoded>(
    actionKey: string,
    schema: Schema.Codec<Decoded, Encoded>,
    payload: Decoded,
  ) =>
    Schema.encodeEffect(schema)(payload).pipe(
      Effect.map((normalizedPayload) =>
        computeActionRequestHash({
          actionKey,
          normalizedPayload,
          owningModuleKey: catalogModuleId,
          principal: tenantPrincipal,
          schemaVersion: '1',
          target: {},
        }),
      ),
    );
  const priceLegalEntity: Effect.Effect<string, ReturnType<typeof symmyJobWorkerInvalid>> = operationLegalEntityId ===
  undefined
    ? Effect.fail(symmyJobWorkerInvalid())
    : Effect.succeed(operationLegalEntityId);
  return yield* Match.value(requestIntent).pipe(
    Match.tags({
      CatalogAddProductCategoryAssignment: ({ payload }) =>
        catalogReadinessHash(
          'commerce.catalog.add-product-category-assignment',
          AddProductCategoryAssignmentPayloadSchema,
          payload,
        ),
      CatalogAssignVariantSku: ({ payload }) =>
        assignSkuRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      CatalogBindInitialVariantSource: ({ payload }) =>
        bindInitialVariantSourceRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      CatalogConfirmGtin: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.confirm-gtin', ConfirmGtinPayloadSchema, payload),
      CatalogCorrectProduct: ({ payload }) =>
        correctProductRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      CatalogCreateProduct: ({ payload }) =>
        createProductRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      CatalogCreateVariant: ({ payload }) =>
        createVariantRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      CatalogCreateVariantFromProductEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogProductDependentEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReadinessAxes: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.govern-variant-axes', GovernVariantAxesPayloadSchema, payload),
      // It is only ever sent as an item of a bulk call, whose hash is that of the whole call.
      CatalogReadinessComplete: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReadinessConfirm: ({ payload }) =>
        catalogReadinessHash(
          'commerce.catalog.confirm-variant-combination',
          ConfirmVariantCombinationPayloadSchema,
          payload,
        ),
      CatalogReadinessName: ({ payload }) =>
        catalogReadinessHash(
          'commerce.catalog.set-product-localized-facts',
          SetProductLocalizedFactsPayloadSchema,
          payload,
        ),
      CatalogReadinessUnit: ({ payload }) =>
        catalogReadinessHash(
          'commerce.catalog.set-product-unit-target-divisibility',
          SetProductUnitTargetDivisibilityPayloadSchema,
          payload,
        ),
      CatalogReadinessUntyped: ({ payload }) =>
        catalogReadinessHash(
          'commerce.catalog.decide-product-type-unnecessary',
          DecideProductTypeUnnecessaryPayloadSchema,
          payload,
        ),
      CatalogSetProductLocalizedFacts: ({ payload }) =>
        setProductLocalizedFactsRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      CatalogSetVariantLocalizedFacts: ({ payload }) =>
        setVariantLocalizedFactsRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      CatalogUpdateProduct: ({ payload }) =>
        updateProductRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      InventoryImport: ({ payload }) =>
        prepareImportSourceAssertionRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      InventoryProvision: ({ payload }) =>
        Schema.encodeEffect(ProvisionSourceStockItemPayloadSchema)(payload).pipe(
          Effect.map((normalizedPayload) =>
            computeActionRequestHash({
              actionKey: inventoryProvisionActionKey,
              normalizedPayload,
              owningModuleKey: inventoryModuleId,
              principal: tenantPrincipal,
              schemaVersion: '1',
              target: {},
            }),
          ),
        ),
      PriceDefine: ({ payload }) =>
        priceLegalEntity.pipe(
          Effect.flatMap((legalEntity) =>
            prepareDefinePriceOriginalRequestIdentity(payload, tenantPrincipal, legalEntity),
          ),
          Effect.map((identity) => identity.requestHash),
        ),
      PriceDefineFromGroupEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupCreate: ({ payload }) =>
        prepareCreatePriceGroupOriginalRequestIdentity(payload, tenantPrincipal).pipe(
          Effect.map((identity) => identity.requestHash),
        ),
      PriceGroupCreateAtCatalogHead: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupRevise: ({ payload }) =>
        prepareCreatePriceGroupDefinitionRevisionOriginalRequestIdentity(payload, tenantPrincipal).pipe(
          Effect.map((identity) => identity.requestHash),
        ),
      PriceRevise: ({ payload }) =>
        priceLegalEntity.pipe(
          Effect.flatMap((legalEntity) =>
            prepareRevisePriceOriginalRequestIdentity(payload, tenantPrincipal, legalEntity),
          ),
          Effect.map((identity) => identity.requestHash),
        ),
    }),
    Match.exhaustive,
    Effect.mapError(symmyJobWorkerUnavailable),
  );
});

const isResolvedProtectedIntent = Schema.is(
  Schema.Union([
    Schema.TaggedStruct('CatalogConfirmGtin', {}),
    Schema.TaggedStruct('InventoryProvision', {}),
    readinessResolvedIntentSchema,
  ]),
);
const isAdmittedProtectedRequest = Schema.is(
  Schema.Union([
    Schema.TaggedStruct('ProvisionSourceStockItem', {}),
    Schema.TaggedStruct('CatalogReadiness', {}),
    Schema.TaggedStruct('AddProductCategoryAssignment', {}),
    Schema.TaggedStruct('ConfirmVariantGtin', {}),
  ]),
);
/** A persisted dependent command is evidence, not authority to change the accepted facts or target. */
const validateProvisioningResolution = Effect.fn('SymmyOwnerAdapters.validateProvisioningResolution')(
  function* validate(
    input: SymmyEffectAdapterInput,
    pinned: SymmyCatalogPricingInventoryIntent,
    contract: AdapterContract,
    runtime: AdapterRuntime,
    resolvedSourceProduct?: CreateProductPayload,
  ) {
    const originals = input.acceptedPlan?.items.flatMap(({ effects }) =>
      effects.filter(({ ref }) => ref.effectId === input.effect.ref.effectId),
    );
    const [original] = originals ?? [];
    const resolvedProtected = input.effect.effectKey === readinessActivateKey || isResolvedProtectedIntent(pinned);
    if (originals?.length !== 1 || original === undefined) {
      if (!resolvedProtected) {
        return yield* Effect.void;
      }
      return yield* symmyJobWorkerInvalid();
    }
    const decoded = Schema.decodeUnknownOption(SymmyCatalogPricingInventoryIntentSchema.members[11])(original.intent);
    if (Option.isNone(decoded)) {
      if (!resolvedProtected) {
        return yield* Effect.void;
      }
      return yield* symmyJobWorkerInvalid();
    }
    const admitted = decoded.value;
    if (!isAdmittedProtectedRequest(admitted.request)) {
      if (!resolvedProtected) {
        return yield* Effect.void;
      }
      return yield* symmyJobWorkerInvalid();
    }
    if (Predicate.isTagged(pinned, 'CatalogProductDependentEffect')) {
      return yield* Effect.void;
    }
    const originalInput = { ...input, canExecuteNewEffects: true, effect: original };
    const created = yield* requireCreatedProductParent(originalInput, admitted.parent);
    const { receipt } = created;
    // Rebuild admitted fields and parent proofs, not today's locale. The write's CAS and
    // preserved description were pinned at resolution; recovery uses that exact request hash.
    const basis = Match.value(pinned).pipe(
      Match.tag('CatalogReadinessName', ({ payload: { expectedRevision, facts } }) => {
        if (!Predicate.isNumber(expectedRevision)) {
          return Option.none();
        }
        const revision = { revision: expectedRevision };
        return Option.some(
          facts.description === undefined ? revision : { ...revision, description: facts.description },
        );
      }),
      Match.orElse(() => Option.none()),
      Option.getOrUndefined,
    );
    if (
      Predicate.isTagged(admitted.request, 'CatalogReadiness') &&
      admitted.request.step === 'NAME' &&
      basis === undefined
    ) {
      return yield* symmyJobWorkerInvalid();
    }
    const expected = yield* productDependentIntent(
      originalInput,
      admitted,
      created,
      contract,
      runtime,
      basis,
      resolvedSourceProduct,
    );
    const reconstructed = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
      ...original,
      intent: expected.intent,
      ref: { ...original.ref, originalTarget: expected.target },
    }).pipe(Effect.mapError(symmyJobWorkerInvalid));
    if (computeCanonicalValueHash(reconstructed) !== computeCanonicalValueHash(input.effect)) {
      return yield* symmyJobWorkerInvalid();
    }
    return yield* Match.value(pinned).pipe(
      Match.tag(
        'CatalogReadinessName',
        Effect.fnUntraced(function* validateNameHash(
          name: Extract<SymmyCatalogPricingInventoryIntent, { readonly _tag: 'CatalogReadinessName' }>,
        ) {
          if (
            input.originalRequestHash !== undefined &&
            (input.originalExecutorPrincipalId === undefined ||
              input.originalRequestHash !==
                (yield* prepareSymmyCatalogPricingInventoryRequestHash(name, {
                  principalId: input.originalExecutorPrincipalId,
                  tenantId: receipt.productRef.tenantId,
                })))
          ) {
            return yield* symmyJobWorkerInvalid();
          }
          return receipt;
        }),
      ),
      Match.orElse(() => Effect.void),
    );
  },
);

const listPriceWriteTag = Schema.Literals(['PriceDefine', 'PriceRevise']);

/** The price list a price of the batch route is written to. The body names it, the route enrollment never does. */
const requestedPriceGroup = (requestIntent: SymmyCatalogPricingInventoryIntent) =>
  Match.value(requestIntent).pipe(
    Match.tag('PriceDefine', ({ payload }) => {
      const selector = payload.identityKey.priceGroupSelector;
      return selector.kind === 'PRICE_GROUP' ? Option.some(selector.priceGroupRef) : Option.none();
    }),
    Match.tag('PriceRevise', ({ priceGroupRef }) => Option.fromNullishOr(priceGroupRef)),
    Match.orElse(() => Option.none()),
  );

/** The price list the owner holds the price in now, or none when the price is not current in any list. */
const readCurrentPriceGroup = Effect.fn('SymmyOwnerAdapters.readCurrentPriceGroup')(function* readCurrentGroup(
  input: SymmyEffectAdapterInput,
  priceRef: Extract<SymmyCatalogPricingInventoryIntent, { readonly _tag: 'PriceRevise' }>['payload']['priceRef'],
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const wire = yield* freshGateway(
    input,
    {
      ...contract,
      recoveryDeclarationKey: 'commerce.pricing.price.read-definition',
      recoveryEntrypointKey: 'commerce.pricing.api.price-definition',
    },
    true,
    crypto,
  );
  const result = yield* executePriceDefinitionWithAuthorization(
    { priceRef },
    wire.credential,
    wire.requestCorrelation,
    wire.options,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  return Match.value(result).pipe(
    Match.when({ outcome: 'PRICE_DEFINITION_CURRENT' }, ({ definition }) => {
      const selector = definition.identityKey.priceGroupSelector;
      return selector.kind === 'PRICE_GROUP' ? Option.some(selector.priceGroupRef) : Option.none();
    }),
    Match.orElse(() => Option.none()),
  );
});

const sourceAssociationPageSize = 100;
const priceGroupKey = ({ moduleId, resourceId, resourceType, tenantId }: Parameters<typeof sameRef>[0]) =>
  factKey([tenantId, moduleId, resourceType, resourceId]);
/**
 * Whether Price Group Catalog holds the group as a list this route's source created: an association with the
 * issuer, namespace and source route of the price. The pages are read in order until the group is found, and every
 * list they name is added to `seen`.
 */
const sourceCreatedPriceGroup = Effect.fn('SymmyOwnerAdapters.sourceCreatedPriceGroup')(function* sourceCreatedGroup(
  input: SymmyEffectAdapterInput,
  priceGroupRef: Parameters<typeof sameRef>[0],
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
  seen: Set<string>,
) {
  const { record } = input.effect.ref.occurrence;
  const groupContract = {
    ...contract,
    audience: priceGroupAudience,
    recoveryDeclarationKey: 'pricing.price-group-catalog.price-group-source-associations.read',
    recoveryEntrypointKey: 'pricing.price-group-catalog.api.price-group-source-associations',
  };
  const readPage = Effect.fn('SymmyOwnerAdapters.readSourceAssociations')(function* readAssociations(offset: number) {
    const wire = yield* freshGateway(input, groupContract, true, crypto);
    const page = yield* executePriceGroupSourceAssociationsWithAuthorization(
      {
        issuer: record.issuerId,
        limit: sourceAssociationPageSize,
        namespace: record.sourceNamespace,
        offset,
        routeId: record.route.integrationRouteId,
      },
      wire.credential,
      wire.requestCorrelation,
      wire.options,
    ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    const next = offset + page.associations.length;
    for (const association of page.associations) {
      seen.add(priceGroupKey(association.priceGroupRef));
    }
    return [
      [page],
      page.associations.length === 0 || next >= page.count ? Option.none<number>() : Option.some(next),
    ] as const;
  });
  const found = yield* Stream.paginate(0, readPage).pipe(
    Stream.filter(() => seen.has(priceGroupKey(priceGroupRef))),
    Stream.runHead,
  );
  return Option.isSome(found);
});

/**
 * The same answer for the sibling prices of one worker delivery. Every price of a request names a few lists, and a
 * list never loses the association its source created, so each page serves every list it names. A list no page names
 * is looked up again. Each price still takes its own authorization to write.
 */
const routePriceGroup = (
  input: SymmyEffectAdapterInput,
  priceGroupRef: Parameters<typeof sameRef>[0],
  contract: AdapterContract,
  runtime: AdapterRuntime,
) => {
  const { record } = input.effect.ref.occurrence;
  const key = factKey([
    record.route.tenantId,
    record.route.integrationRouteId,
    record.issuerId,
    record.sourceNamespace,
  ]);
  return withSharedFact(deliveryFactsOf(runtime, input).routePriceGroups, key, (shared) => {
    const seen = Option.getOrElse(shared.known, () => new Set<string>());
    shared.known = Option.some(seen);
    return seen.has(priceGroupKey(priceGroupRef))
      ? Effect.succeed(true)
      : sourceCreatedPriceGroup(input, priceGroupRef, contract, runtime.crypto, seen);
  });
};

/**
 * A price of the batch route is written only to the list its body named, and only when that list was created
 * by this route's own source. A REVISE additionally needs the price to be current in that same list.
 */
const verifyBatchPriceGroup = Effect.fn('SymmyOwnerAdapters.verifyBatchPriceGroup')(function* batchPriceGroup(
  input: SymmyEffectAdapterInput,
  requestIntent: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  runtime: AdapterRuntime,
) {
  if (input.routeKey !== 'priceListPricesBatch' || !Schema.is(listPriceWriteTag)(requestIntent._tag)) {
    return true;
  }
  const requested = requestedPriceGroup(requestIntent);
  if (Option.isNone(requested) || requested.value.tenantId !== input.effect.ref.occurrence.record.route.tenantId) {
    return false;
  }
  const revised = Match.value(requestIntent).pipe(
    Match.tag('PriceRevise', ({ payload }) => Option.some(payload.priceRef)),
    Match.orElse(() => Option.none()),
  );
  if (Option.isSome(revised)) {
    const current = yield* readCurrentPriceGroup(input, revised.value, contract, runtime.crypto);
    if (Option.isNone(current) || !sameRef(current.value, requested.value)) {
      return false;
    }
  }
  return yield* routePriceGroup(input, requested.value, contract, runtime);
});

type PriceGroupAtHeadIntent = Extract<
  SymmyCatalogPricingInventoryIntent,
  { readonly _tag: 'PriceGroupCreateAtCatalogHead' }
>;
type PriceFromGroupIntent = Extract<
  SymmyCatalogPricingInventoryIntent,
  { readonly _tag: 'PriceDefineFromGroupEffect' }
>;
const requireCreatedGroupDependency = Effect.fn('SymmyOwnerAdapters.requireCreatedGroupDependency')(
  function* groupParent(input: SymmyEffectAdapterInput, intent: PriceFromGroupIntent) {
    const parents = input.dependencies.filter(
      (parent) =>
        parent.itemKey === intent.fromPriceGroupEffect.itemKey &&
        parent.effect.effectKey === intent.fromPriceGroupEffect.effectKey,
    );
    const [parent] = parents;
    if (parents.length !== 1 || parent === undefined || parent.state !== 'settled' || Option.isNone(parent.outcome)) {
      return yield* symmyJobWorkerInvalid();
    }
    if (
      !Schema.is(settledParentOutcomeSchema)(parent.outcome.value.status) ||
      !hasDeclaredParentDependency(input.effect, parent.effect.itemId, intent.fromPriceGroupEffect)
    ) {
      return yield* symmyJobWorkerInvalid();
    }
    // The admitted parent is a create whose fence the adapter resolved when it ran, or one that never needed it.
    const parentIntent = yield* Schema.decodeUnknownEffect(
      Schema.Union([
        SymmyCatalogPricingInventoryIntentSchema.members[5],
        SymmyCatalogPricingInventoryIntentSchema.members[14],
      ]),
    )(parent.effect.intent).pipe(Effect.mapError(symmyJobWorkerInvalid));
    const receipt = yield* Option.fromUndefinedOr(parent.ownerReceipt).pipe(
      Option.flatten,
      Option.getOrUndefined,
      Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[2]),
      Effect.mapError(symmyJobWorkerInvalid),
    );
    const originalInvocationId = Option.fromUndefinedOr(parent.ownerInvocationId).pipe(
      Option.flatten,
      Option.getOrUndefined,
    );
    if (
      receipt.actionInvocationId !== originalInvocationId ||
      receipt.priceGroupRef.tenantId !== input.effect.ref.occurrence.record.route.tenantId ||
      parent.effect.ref.operation.entrypointKey !== 'pricing.price-group-catalog.create-price-group' ||
      parent.effect.ref.operation.moduleId !== priceGroupModuleId ||
      !priceGroupSourceMatches({ ...input, effect: parent.effect }, parentIntent.payload.sourceCorrelation)
    ) {
      return yield* symmyJobWorkerInvalid();
    }
    const source = parentIntent.payload.sourceCorrelation;
    if (source === undefined) {
      return yield* symmyJobWorkerInvalid();
    }
    return { receipt, source };
  },
);

/** The price list bound to the source record of a create, read once per delivery for the prices that name it. */
const readPriceGroupAssociation = (
  input: SymmyEffectAdapterInput,
  source: PriceGroupSourceCorrelation,
  contract: AdapterContract,
  runtime: AdapterRuntime,
) =>
  readSharedFact(
    deliveryFactsOf(runtime, input).priceGroups,
    factKey([
      input.effect.ref.occurrence.record.route.tenantId,
      source.issuer,
      source.routeId,
      source.namespace,
      source.recordKey,
    ]),
    Effect.gen(function* readAssociation() {
      const wire = yield* freshGateway(
        input,
        {
          ...contract,
          audience: priceGroupAudience,
          moduleId: priceGroupModuleId,
          recoveryDeclarationKey: 'pricing.price-group-catalog.price-group-source-associations.read',
          recoveryEntrypointKey: 'pricing.price-group-catalog.api.price-group-source-associations',
        },
        true,
        runtime.crypto,
      );
      const bound = yield* executePriceGroupSourceAssociationsWithAuthorization(
        {
          issuer: source.issuer,
          limit: 2,
          namespace: source.namespace,
          offset: 0,
          recordKey: source.recordKey,
          routeId: source.routeId,
        },
        wire.credential,
        wire.requestCorrelation,
        wire.options,
      ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
      const [association] = bound.associations;
      return bound.count === 1 && bound.associations.length === 1 ? Option.fromUndefinedOr(association) : Option.none();
    }),
  );

const readCreatedPriceGroup = Effect.fn('SymmyOwnerAdapters.readCreatedPriceGroup')(function* readCreatedGroup(
  input: SymmyEffectAdapterInput,
  intent: PriceFromGroupIntent,
  contract: AdapterContract,
  runtime: AdapterRuntime,
) {
  const { receipt, source } = yield* requireCreatedGroupDependency(input, intent);
  const association = Option.getOrUndefined(yield* readPriceGroupAssociation(input, source, contract, runtime));
  if (
    association === undefined ||
    !sameRef(association.priceGroupRef, receipt.priceGroupRef) ||
    !samePriceGroupBinding(association.sourceCorrelation, source)
  ) {
    return yield* symmyJobWorkerInvalid();
  }
  return receipt.priceGroupRef;
});

/**
 * Reads the tenant catalog head right before a Price Group is created, so the fence of every create is the head
 * the create actually meets, whichever lists before it were created, existed already or ended otherwise.
 */
const readCatalogHead = Effect.fn('SymmyOwnerAdapters.readCatalogHead')(function* readHead(
  input: SymmyEffectAdapterInput,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const wire = yield* freshGateway(
    input,
    {
      ...contract,
      audience: priceGroupAudience,
      moduleId: priceGroupModuleId,
      recoveryDeclarationKey: 'pricing.price-group-catalog.price-group-catalog-head.read',
      recoveryEntrypointKey: 'pricing.price-group-catalog.api.price-group-catalog-head',
    },
    true,
    crypto,
  );
  const head = yield* executePriceGroupCatalogHeadWithAuthorization(
    {},
    wire.credential,
    wire.requestCorrelation,
    wire.options,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  return head.catalogRevision;
});

const resolveGroupDependency = Effect.fn('SymmyOwnerAdapters.resolveGroupDependency')(function* resolveGroup(
  input: SymmyEffectAdapterInput,
  requestIntent: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  runtime: AdapterRuntime,
) {
  return yield* Match.value(requestIntent).pipe(
    Match.tag(
      'PriceGroupCreateAtCatalogHead',
      Effect.fn('SymmyOwnerAdapters.resolveCatalogHead')(function* materializeFence(intent: PriceGroupAtHeadIntent) {
        // A resolved fence is recorded before the owner call and a resumed effect carries it, so only a new one resolves.
        if (
          input.originalExecutorPrincipalId !== undefined ||
          input.originalInvocationId !== undefined ||
          !input.canExecuteNewEffects ||
          input.effect.ref.originalTarget !== undefined
        ) {
          return yield* symmyJobWorkerInvalid();
        }
        const payload = yield* Schema.decodeUnknownEffect(CreatePriceGroupPayloadSchema)({
          ...intent.payload,
          expectedCatalogRevision: yield* readCatalogHead(input, contract, runtime.crypto),
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        const effect = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...input.effect,
          intent: { _tag: 'PriceGroupCreate', payload },
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        yield* input.recordResolvedEffect(effect);
        return { ...input, effect };
      }),
    ),
    Match.tag(
      'PriceDefineFromGroupEffect',
      Effect.fn('SymmyOwnerAdapters.resolvePriceGroupParent')(function* materializePrice(intent: PriceFromGroupIntent) {
        if (
          input.originalExecutorPrincipalId !== undefined ||
          input.originalInvocationId !== undefined ||
          !input.canExecuteNewEffects ||
          input.effect.ref.originalTarget === undefined ||
          !sameRef(input.effect.ref.originalTarget, intent.payload.priceRef) ||
          !priceSourceMatches(input, intent.payload.sourceAssertion) ||
          input.legalEntityId !== intent.payload.identityKey.commercialScope.sellingLegalEntityId
        ) {
          return yield* symmyJobWorkerInvalid();
        }
        const priceGroupRef = yield* readCreatedPriceGroup(input, intent, contract, runtime);
        const payload = yield* Schema.decodeUnknownEffect(DefinePricePayloadSchema)({
          ...intent.payload,
          identityKey: {
            ...intent.payload.identityKey,
            priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef },
          },
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        const effect = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...input.effect,
          intent: { _tag: 'PriceDefine', payload },
          ref: { ...input.effect.ref, originalTarget: payload.priceRef },
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        yield* input.recordResolvedEffect(effect);
        return { ...input, effect };
      }),
    ),
    Match.orElse(() => Effect.succeed(input)),
  );
});

const priceGroupDependency = (intent: SymmyPinnedEffect['intent']) =>
  Match.value(intent).pipe(
    Match.tag('PriceDefineFromGroupEffect', (selected) => Option.some(selected)),
    Match.orElse(() => Option.none()),
  );

const verifyPriceListDependency = Effect.fn('SymmyOwnerAdapters.verifyPriceListDependency')(function* verifyDependency(
  input: SymmyEffectAdapterInput,
  originalEffect: SymmyPinnedEffect,
  intent: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  runtime: AdapterRuntime,
) {
  if (input.routeKey !== 'priceListsBatchUpsert' || !Schema.is(listPriceWriteTag)(intent._tag)) {
    return true;
  }
  const requestedGroup = requestedPriceGroup(intent);
  if (Option.isNone(requestedGroup)) {
    return false;
  }
  // Fresh dependency resolution checked the named parent receipt and current owner source binding.
  if (Option.isSome(priceGroupDependency(originalEffect.intent))) {
    return true;
  }
  // A resumed materialized command must still prove that its original admitted intent named that parent.
  const admittedEffect = input.acceptedPlan?.items
    .find((item) => item.itemId === input.effect.itemId)
    ?.effects.find((effect) => effect.ref.effectId === input.effect.ref.effectId);
  const dependency = priceGroupDependency(admittedEffect?.intent);
  if (Option.isNone(dependency)) {
    return false;
  }
  const priceGroupRef = yield* readCreatedPriceGroup(input, dependency.value, contract, runtime);
  return sameRef(priceGroupRef, requestedGroup.value);
});

const isProductUpdate = Schema.is(Schema.TaggedStruct('CatalogUpdateProduct', {}));
const isVariantSku = Schema.is(Schema.TaggedStruct('CatalogAssignVariantSku', {}));
/** Catalog refuses a lifecycle change of a Product that is not ready for it; the change is never retried. */
const isNotCatalogReady = Schema.is(
  Schema.Struct({ code: Schema.Literal('product_not_catalog_ready'), status: Schema.Literal(422) }),
);
const heldPriceReviseCode = Schema.Literals([
  'price_schedule_absent',
  'price_schedule_acknowledgement_required',
  'revise_price_source_held',
]);
/**
 * The owner refuses a revision as a problem, not as a result: a price it does not hold, a change that needs an
 * acknowledgement it cannot be given, or held source evidence leaves the item unresolved with nothing written, and
 * any other refusal makes the revision invalid. Neither is retried.
 */
const isHeldPriceRevise = Schema.is(Schema.Struct({ code: heldPriceReviseCode }));
const priceReviseRefusalStatus = (error: typeof problemStatus.Type): 'invalid' | 'unresolved' =>
  isHeldPriceRevise(error) ? 'unresolved' : 'invalid';

const gtinRefusalStatus = (error: typeof problemStatus.Type): 'invalid' | 'unresolved' | null => {
  if (error.status === 400) {
    return 'invalid';
  }
  if (error.status === 422) {
    return 'unresolved';
  }
  return null;
};

const isInvalidReadinessRefusal = (
  input: SymmyEffectAdapterInput,
  intent: SymmyCatalogPricingInventoryIntent,
  error: Effect.Error<ReturnType<typeof executeNative>>,
) =>
  Schema.is(problemStatus)(error) &&
  (error.status === 400 || error.status === 422) &&
  (Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[15])(intent) ||
    (input.effect.effectKey === readinessActivateKey &&
      Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[2])(intent)) ||
    Schema.is(readinessResolvedIntentSchema)(intent));

const ownerProblemCode = Schema.Struct({ code: Schema.String });
const refusalOf = <const Status extends number, const Code extends string>(status: Status, codes: readonly Code[]) =>
  Schema.is(Schema.Struct({ code: Schema.Literals(codes), status: Schema.Literal(status) }));
const refusalCode = (error: Effect.Error<ReturnType<typeof executeNative>>) =>
  Schema.decodeUnknownOption(ownerProblemCode)(error).pipe(Option.map(({ code }) => code));
const isPolicyDenial = refusalOf(422, ['action_policy_denied']);
/** Core does not find the invocation it was completing: its own fault, not an answer about the command. */
const isLostInvocation = refusalOf(404, ['action_invocation_not_found']);
/** The problem contract an owner declares. A refusal of the transport in front of it has no `_tag` and stays an outage. */
const isTypedRefusal = Schema.is(
  Schema.Struct({
    _tag: Schema.String,
    code: Schema.optionalKey(Schema.String),
    status: Schema.Literals([400, 404, 422]),
  }),
);
/**
 * What a refusal an owner declares settles as. The owner decided on the exact command and wrote nothing, so the same
 * command gets the same answer: a missing owner record leaves the effect unresolved, a refused payload is invalid.
 */
const ownerRefusalStatus = (error: typeof problemStatus.Type) => {
  if (isLostInvocation(error)) {
    return null;
  }
  if (isPolicyDenial(error)) {
    return 'denied';
  }
  return error.status === 404 ? 'unresolved' : 'invalid';
};

const nativeAbsentOrHeldStatus = (intent: SymmyCatalogPricingInventoryIntent, error: typeof problemStatus.Type) =>
  Match.value(intent).pipe(
    Match.tag('CatalogConfirmGtin', () => gtinRefusalStatus(error)),
    Match.tag('CatalogAddProductCategoryAssignment', () => (error.status === 404 ? ('unresolved' as const) : null)),
    Match.tag('PriceRevise', () =>
      error.status === 404 || error.status === 422 ? priceReviseRefusalStatus(error) : null,
    ),
    Match.orElse(() => null),
  );

/** The settlement of a refusal this command does not get again another way, or none when the owner is unavailable. */
const refusedCommandStatus = (
  input: SymmyEffectAdapterInput,
  intent: SymmyCatalogPricingInventoryIntent,
  error: Effect.Error<ReturnType<typeof executeNative>>,
) => {
  if (isInvalidReadinessRefusal(input, intent, error)) {
    return 'invalid';
  }
  const native = Schema.is(problemStatus)(error) ? nativeAbsentOrHeldStatus(intent, error) : null;
  if (native !== null) {
    return native;
  }
  if (isNotCatalogReady(error) && isProductUpdate(intent)) {
    return 'unresolved';
  }
  // Catalog refuses a code for a Variant it cannot take one (Retired, or not this route's) or does not hold.
  if (Schema.is(problemStatus)(error) && (error.status === 404 || error.status === 422) && isVariantSku(intent)) {
    return 'invalid';
  }
  return isTypedRefusal(error) ? ownerRefusalStatus(error) : null;
};

const recoverCommandFailure = Effect.fn('SymmyOwnerAdapters.commandFailure')(function* commandFailure(
  input: SymmyEffectAdapterInput,
  intent: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
  error: Effect.Error<ReturnType<typeof executeNative>>,
) {
  if (Schema.is(committedEvidence)(error)) {
    yield* input.recordInvocationId(error.invocationId);
    const recoveryWire = yield* freshRecoveryGateway(input, intent, contract, crypto, error.invocationId);
    return yield* recoveryOutcome(input, intent, recoveryWire, error.invocationId, contract, crypto);
  }
  if (awaitsWorkloadBinding(input.context)(error)) {
    return yield* symmyJobWorkerUnavailable(error);
  }
  if (Schema.is(problemStatus)(error) && (error.status === 401 || error.status === 403)) {
    return safeOutcome(input, 'denied');
  }
  if (Schema.is(problemStatus)(error) && error.status === 409) {
    if (
      (Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[16])(intent) &&
        Schema.is(GovernVariantAxesActionConflictProblemSchema)(error)) ||
      (isVariantSku(intent) && Schema.is(AssignSkuActionConflictProblemSchema)(error))
    ) {
      yield* Effect.logInfo('Symmy native owner refusal', {
        code: error.code,
        effectId: input.effect.ref.effectId,
        operation: contract.tag,
      }).pipe(Effect.ignoreCause);
    }
    return safeOutcome(input, 'conflict');
  }
  const status = refusedCommandStatus(input, intent, error);
  if (status === null) {
    return yield* symmyJobWorkerUnavailable(error);
  }
  yield* Effect.logInfo('Symmy native owner refusal', {
    code: Option.getOrUndefined(refusalCode(error)),
    effectId: input.effect.ref.effectId,
    operation: contract.tag,
    status,
  }).pipe(Effect.ignoreCause);
  return safeOutcome(input, status);
});

const productDependencyStage = 'product-dependency';
const batchPriceGroupStage = 'batch-price-group';
const priceListDependencyStage = 'price-list-dependency';
const targetValidationStage = 'target-validation';
const preDispatchStage = Schema.Literals([
  productDependencyStage,
  'group-dependency',
  'provisioning-validation',
  'intent-validation',
  batchPriceGroupStage,
  priceListDependencyStage,
  targetValidationStage,
  'fresh-gateway',
  'machine-context',
  'request-hash',
  'request-identity',
  'record-owner-request',
]);

// Readiness NAME and ordinary source text share an owner operation, not replay or receipt semantics.
const acceptsResolvedIntent = (contract: AdapterContract) =>
  Schema.is(
    contract.tag === 'CatalogSetProductLocalizedFacts'
      ? Schema.Literals([contract.tag, 'CatalogReadinessName'])
      : Schema.Literal(contract.tag),
  );

/**
 * Readiness turns the draft a job creates into an active Product. When the job's create settled on a Product Catalog
 * already holds ACTIVE (a re-import), every step is already satisfied and settles unchanged without an owner call, so
 * the price, texts and stock of the Product run as without readiness. A RETIRED Product is not reactivated by an
 * update: its activation is a conflict (staff restore a retired Product in the admin) and the steps before it have
 * nothing to do. A step an earlier attempt already sent keeps its owner path.
 */
const readinessOfSettledProduct = Effect.fn('SymmyOwnerAdapters.readinessOfSettledProduct')(function* settled(
  input: SymmyEffectAdapterInput,
  intent: SymmyCatalogPricingInventoryIntent,
) {
  if (
    !Predicate.isTagged(intent, 'CatalogProductDependentEffect') ||
    !Predicate.isTagged(intent.request, 'CatalogReadiness') ||
    !input.canExecuteNewEffects ||
    input.effect.ref.originalTarget !== undefined ||
    input.originalExecutorPrincipalId !== undefined ||
    input.originalInvocationId !== undefined ||
    input.originalRequestHash !== undefined ||
    input.originalAuthContextRef !== undefined ||
    input.originalOwnerReceipt !== undefined
  ) {
    return Option.none<SymmyExecutionOutcome>();
  }
  const {
    receipt: { lifecycle },
  } = yield* requireCreatedProductParent(input, intent.parent);
  if (lifecycle === undefined) {
    return Option.none<SymmyExecutionOutcome>();
  }
  const activatingRetired =
    lifecycle === 'RETIRED' && (intent.request.step === 'ACTIVATE' || intent.request.step === 'COMPLETE');
  return Option.some(safeOutcome(input, activatingRetired ? 'conflict' : 'accepted_no_change'));
});

/** Commands that record their own current invocation, because they read its receipt or answer without one. */
const recordsOwnInvocation = Schema.is(
  Schema.Literals([
    'CatalogConfirmGtin',
    'CatalogCreateProduct',
    'CatalogCreateVariant',
    'PriceDefine',
    'PriceGroupCreate',
    'PriceGroupRevise',
  ]),
);

/** What the owner's current state already settles before the command is sent, or undefined when it must be sent. */
const existingTargetOutcome = Effect.fn('SymmyOwnerAdapters.existingTargetOutcome')(function* existingTarget(
  input: SymmyEffectAdapterInput,
  intent: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  runtime: AdapterRuntime,
  evidence: ResolutionEvidence,
) {
  const { item, matches } = yield* verifyExistingCatalogTarget(input, intent, contract, runtime, evidence);
  if (!matches) {
    return safeOutcome(input, 'unresolved');
  }
  return unchangedLocalizedText(input, intent, item) ? safeOutcome(input, 'accepted_no_change') : undefined;
});

/** The receipt a completed readiness step leaves for the later ones; no other command of a bulk call leaves one here. */
const readinessReceiptTags = new Map<SymmyBulkOwnerOperation['intentTag'], SymmyCatalogPricingInventoryReceipt['_tag']>(
  [
    ['CatalogReadinessAxes', 'ReadinessAxes'],
    ['CatalogReadinessComplete', 'ReadinessCompleted'],
    ['CatalogReadinessConfirm', 'ReadinessVariant'],
    ['CatalogUpdateProduct', 'ReadinessProduct'],
  ],
);
const isCatalogReceipt = Schema.is(SymmyCatalogPricingInventoryReceiptSchema);
const isCompletedReceipt = Schema.is(
  SymmyCatalogPricingInventoryReceiptSchema.pipe(Schema.toTaggedUnion('_tag')).cases.ReadinessCompleted,
);

/** An answer that lacks the receipt of its command, or carries another, settles nothing and leaves the call open. */
const settleBulkAnswer =
  ({ intentTag }: SymmyBulkOwnerOperation): SymmyBulkOwnerCommand['settle'] =>
  (effect, { completed, receipt, settledAs }) => {
    const expected = completed ? readinessReceiptTags.get(intentTag) : undefined;
    const stated = Option.getOrUndefined(receipt);
    const settled = {
      outcome: { effectId: effect.ref.effectId, owner: effect.ref.operation.moduleId, status: settledAs },
    };
    if (stated === undefined) {
      return expected === undefined
        ? Effect.succeed({ ...settled, receipt: Option.none() })
        : Effect.fail(symmyJobWorkerUnavailable());
    }
    return isCatalogReceipt(stated) && Predicate.isTagged(stated, expected ?? '')
      ? Effect.succeed({ ...settled, receipt: Option.some(stated) })
      : Effect.fail(symmyJobWorkerUnavailable());
  };

/** Settling an answer of a committed call reads no other invocation and records nothing through its command. */
const unexpectedInSettlement = () => Effect.fail(symmyJobWorkerInvalid());
/**
 * A Product one item of a committed call created or found, settled as a single creation is. Catalog wrote the item under
 * an id of its own, so that id, and not the invocation the items share, tells a new Product from an earlier one. The
 * text an earlier creation gave a draft is kept with the receipt, because no saved reply is read for one item later.
 */
const settleBulkCreation = (
  contract: AdapterContract,
  { crypto }: AdapterRuntime,
): NonNullable<SymmyBulkOwnerCommand['settleCreated']> =>
  Effect.fn('SymmyOwnerAdapters.settleBulkCreation')(function* settleCreation(
    effect,
    created,
    { acceptedPlan, context, itemInvocationId },
  ) {
    const intent = yield* strictIntentOf(effect);
    if (!Predicate.isTagged(intent, 'CatalogCreateProduct')) {
      return yield* symmyJobWorkerInvalid();
    }
    const captured = yield* Ref.make(Option.none<SymmyOwnerReceipt>());
    const input: SymmyEffectAdapterInput = {
      acceptedPlan,
      canExecuteNewEffects: false,
      context,
      dependencies: [],
      effect,
      readOriginalActionInvocation: unexpectedInSettlement,
      recordInvocationId: unexpectedInSettlement,
      recordOwnerReceipt: (receipt) => Ref.set(captured, Option.some(receipt)),
      recordOwnerRequest: unexpectedInSettlement,
      recordResolvedEffect: unexpectedInSettlement,
    };
    const original = yield* captureCreatedProduct(
      input,
      intent.payload,
      created,
      contract,
      crypto,
      itemInvocationId,
      false,
    );
    if (Option.isNone(original)) {
      return { outcome: safeOutcome(input, 'unresolved'), receipt: Option.none() };
    }
    const receipt = yield* Ref.get(captured).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.flatMap(Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0])),
      Effect.mapError(symmyJobWorkerUnavailable),
    );
    const resumesDraft = receipt.productRevision !== undefined && original.value !== itemInvocationId;
    return {
      outcome: createdSourceOutcome(input, itemInvocationId, original.value),
      receipt: Option.some(
        resumesDraft ? { ...receipt, creation: Struct.pick(created.product, ['name', 'description']) } : receipt,
      ),
    };
  });

const makeAdapter = (contract: AdapterContract, runtime: AdapterRuntime): SymmyEffectAdapter => {
  const { crypto } = runtime;
  const acceptsIntent = acceptsResolvedIntent(contract);
  // Single sends and new bulk calls must decide the same dependencies, scope and target before pinning any request.
  const prepare = Effect.fn('SymmyOwnerAdapters.prepare')(function* prepare(originalInput: SymmyEffectAdapterInput) {
    const requested = yield* strictIntentOf(originalInput.effect);
    const invalidCandidate = yield* preflightDependentGtin(originalInput, requested);
    if (Option.isSome(invalidCandidate)) {
      return { outcome: invalidCandidate.value } as const;
    }
    const logStage = (stage: typeof preDispatchStage.Type, status: 'succeeded' | 'failed' | 'unresolved') => {
      const log = status === 'succeeded' ? Effect.logDebug : Effect.logInfo;
      return log('Symmy owner pre-dispatch stage', {
        effectId: originalInput.effect.ref.effectId,
        operation: contract.tag,
        stage,
        status,
      }).pipe(Effect.ignoreCause);
    };
    const observe = <A, E, R>(stage: typeof preDispatchStage.Type, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.onExit((exit) => logStage(stage, Exit.isSuccess(exit) ? 'succeeded' : 'failed')));
    const settledReadiness = yield* observe(
      productDependencyStage,
      readinessOfSettledProduct(originalInput, requested),
    );
    if (Option.isSome(settledReadiness)) {
      return { outcome: settledReadiness.value } as const;
    }
    const { evidence, input: productInput } = yield* observe(
      productDependencyStage,
      resolveProductDependency(originalInput, requested, contract, runtime),
    );
    const input = yield* observe(
      'group-dependency',
      resolveGroupDependency(productInput, requested, contract, runtime),
    );
    const pinned = input.effect === originalInput.effect ? requested : yield* strictIntentOf(input.effect);
    const [readinessProduct, intent] = yield* Effect.all(
      [
        observe(
          'provisioning-validation',
          validateProvisioningResolution(input, pinned, contract, runtime, evidence.sourceProduct),
        ),
        observe('intent-validation', checkedIntent(input, pinned)),
      ],
      { concurrency: 1 },
    );
    if (!acceptsIntent(intent._tag)) {
      return yield* symmyJobWorkerInvalid();
    }
    if (!input.canExecuteNewEffects) {
      return yield* symmyJobWorkerInvalid();
    }
    if (Predicate.isTagged(intent, 'CatalogConfirmGtin')) {
      if (!Schema.is(ValidGtinCodeSchema)(intent.payload.code)) {
        return { outcome: safeOutcome(input, 'invalid') } as const;
      }
      if (input.legalEntityId === undefined) {
        return { outcome: { owner: catalogModuleId, reason: 'missing_context', status: 'unsupported' } } as const;
      }
    }
    const batchGroupMatches = yield* observe(
      batchPriceGroupStage,
      verifyBatchPriceGroup(input, intent, contract, runtime),
    );
    if (!batchGroupMatches) {
      yield* logStage(batchPriceGroupStage, 'unresolved');
      return { outcome: safeOutcome(input, 'unresolved') } as const;
    }
    if (
      !(yield* observe(
        priceListDependencyStage,
        verifyPriceListDependency(input, originalInput.effect, intent, contract, runtime),
      ))
    ) {
      yield* logStage(priceListDependencyStage, 'unresolved');
      return { outcome: safeOutcome(input, 'unresolved') } as const;
    }
    const targetOutcome = yield* Match.value(intent).pipe(
      Match.tag(
        'CatalogReadinessName',
        Effect.fnUntraced(function* validateNameTarget({
          payload: { expectedRevision, facts, locale },
        }: Extract<SymmyCatalogPricingInventoryIntent, { readonly _tag: 'CatalogReadinessName' }>) {
          if (readinessProduct === undefined || !Predicate.isNumber(expectedRevision)) {
            return yield* symmyJobWorkerInvalid();
          }
          const localized =
            evidence.nameText ??
            (yield* observe(
              targetValidationStage,
              readinessNameText(input, readinessProduct, locale, contract, crypto),
            ));
          const attempted =
            input.originalExecutorPrincipalId !== undefined ||
            input.originalRequestHash !== undefined ||
            input.originalInvocationId !== undefined ||
            input.originalAuthContextRef !== undefined ||
            input.originalOwnerReceipt !== undefined;
          if (localized.revision < expectedRevision) {
            return yield* symmyJobWorkerInvalid();
          }
          if (localized.name !== undefined && !attempted) {
            return safeOutcome(input, 'accepted_no_change');
          }
          if (localized.revision === expectedRevision) {
            if (localized.name !== undefined || localized.description !== facts.description) {
              return yield* symmyJobWorkerInvalid();
            }
          } else if (!attempted) {
            return safeOutcome(input, 'stale');
          } else if (input.originalRequestHash === undefined || input.originalAuthContextRef === undefined) {
            return yield* symmyJobWorkerUnavailable();
          }
          // An attempted write must re-enter Core with its original key and hash, never a read-based receipt.
          // At a newer locale revision even an uncommitted original request cannot overwrite the current text.
          return yield* Effect.void;
        }),
      ),
      Match.orElse((targetIntent) =>
        observe(targetValidationStage, existingTargetOutcome(input, targetIntent, contract, runtime, evidence)),
      ),
    );
    if (targetOutcome !== undefined) {
      if (targetOutcome.status === 'unresolved') {
        yield* logStage(targetValidationStage, 'unresolved');
      }
      return { outcome: targetOutcome } as const;
    }
    return { input, intent, observe } as const;
  });
  const operation = symmyBulkOwnerOperationOf(contract.entrypointKey);
  const bulk =
    operation === undefined
      ? undefined
      : symmyBulkAdapterOf(crypto, {
          bulk: operation,
          resolve: (input) =>
            prepare(input).pipe(
              Effect.map((prepared) => ('outcome' in prepared ? prepared.outcome : prepared.input.effect)),
            ),
          settle: settleBulkAnswer(operation),
          ...(operation.intentTag === 'CatalogCreateProduct' && {
            settleCreated: settleBulkCreation(contract, runtime),
          }),
        });
  return {
    ...(bulk !== undefined && { bulk: { ...bulk, singleWhenAlone: contract.moduleId !== pricingModuleId } }),
    execute: Effect.fn('SymmyOwnerAdapters.execute')(function* execute(originalInput) {
      const prepared = yield* prepare(originalInput);
      if ('outcome' in prepared) {
        return prepared.outcome;
      }
      const { input, intent, observe } = prepared;
      const wire = yield* observe('fresh-gateway', freshGateway(input, contract, false, crypto));
      const machineContext = yield* observe(
        'machine-context',
        wire.machineContext === undefined
          ? Effect.fail(symmyJobWorkerUnavailable())
          : Effect.succeed(wire.machineContext),
      );
      const originalRequestHash = yield* observe(
        'request-hash',
        prepareSymmyCatalogPricingInventoryRequestHash(
          intent,
          { principalId: machineContext.principalId, tenantId: input.effect.ref.occurrence.record.route.tenantId },
          input.legalEntityId,
        ),
      );
      yield* observe(
        'request-identity',
        (input.originalExecutorPrincipalId !== undefined &&
          input.originalExecutorPrincipalId !== machineContext.principalId) ||
          (input.originalAuthContextRef !== undefined &&
            input.originalAuthContextRef !== machineContext.authContextRef) ||
          (input.originalRequestHash !== undefined && input.originalRequestHash !== originalRequestHash)
          ? Effect.fail(symmyJobWorkerInvalid())
          : Effect.void,
      );
      yield* observe(
        'record-owner-request',
        input.recordOwnerRequest({
          authContextRef: machineContext.authContextRef,
          executorPrincipalId: machineContext.principalId,
          requestHash: originalRequestHash,
        }),
      );
      const executionInput = {
        ...input,
        originalAuthContextRef: machineContext.authContextRef,
        originalExecutorPrincipalId: machineContext.principalId,
        originalRequestHash,
      };
      return yield* executeNative(executionInput, intent, wire, contract, crypto).pipe(
        Effect.flatMap((outcome) =>
          recordsOwnInvocation(intent._tag)
            ? Effect.succeed(outcome)
            : recordCurrentNativeInvocation(executionInput, contract).pipe(Effect.as(outcome)),
        ),
        Effect.catch((error) => recoverCommandFailure(executionInput, intent, contract, crypto, error)),
      );
    }),
    operation: {
      entrypointKey: contract.entrypointKey,
      moduleId: contract.moduleId,
      schemaVersion: contract.schemaVersion,
    },
    recover: Effect.fn('SymmyOwnerAdapters.recover')(function* recover(originalInput): Effect.fn.Return<
      SymmyOriginalEffectRecovery,
      ReturnType<typeof symmyJobWorkerUnavailable>
    > {
      const pinned = yield* strictIntentOf(originalInput.effect);
      yield* validateProvisioningResolution(originalInput, pinned, contract, runtime);
      // Core rejects an invocation only for a denied permission or policy and answers every resend of it the same.
      const original = yield* readOriginalOwnerAttempt(originalInput, {
        outcome: safeOutcome(originalInput, 'denied'),
        when: 'rejected',
      });
      if (original.status !== 'committed') {
        return original;
      }
      // A committed original names its executor, and no unresolved effect does: nothing is resolved here, so the check
      // above already covers this exact effect.
      const { input: productInput } = yield* resolveProductDependency(originalInput, pinned, contract, runtime);
      const input = yield* resolveGroupDependency(productInput, pinned, contract, runtime);
      const intent = yield* checkedIntent(input, pinned);
      if (!acceptsIntent(intent._tag)) {
        return yield* symmyJobWorkerInvalid();
      }
      const { invocationId } = original;
      if (input.originalInvocationId === undefined) {
        yield* input.recordInvocationId(invocationId);
      }
      const wire = yield* freshRecoveryGateway(input, intent, contract, crypto, invocationId);
      const outcome = yield* recoveryOutcome(input, intent, wire, invocationId, contract, crypto);
      return { outcome, status: 'settled' };
    }),
  };
};

/** The answer of a completion settles only the Product its command names; one of another leaves the call open. */
const settleCompletion =
  (bulk: SymmyBulkOwnerOperation): SymmyBulkOwnerCommand['settle'] =>
  (effect, answer) =>
    Effect.all(
      { intent: strictIntentOf(effect), settled: settleBulkAnswer(bulk)(effect, answer) },
      { concurrency: 1 },
    ).pipe(
      Effect.flatMap(({ intent, settled }) =>
        Predicate.isTagged(intent, 'CatalogReadinessComplete') &&
        Option.match(settled.receipt, {
          onNone: () => !answer.completed,
          onSome: (receipt) => isCompletedReceipt(receipt) && sameRef(receipt.productRef, intent.payload.productRef),
        })
          ? Effect.succeed(settled)
          : Effect.fail(symmyJobWorkerUnavailable()),
      ),
    );

const neverAlone = () => Effect.fail(symmyJobWorkerUnavailable());
/**
 * The adapter of a Product completed at once. The owner takes it in a call of up to sixteen and in no other form, so it
 * never runs as a single command. Only a job stored with it has one.
 */
const completionAdapterOf = (runtime: AdapterRuntime): readonly SymmyEffectAdapter[] => {
  const bulk = symmyBulkOwnerOperationOf(symmyProductCompletionOperation.entrypointKey);
  // Resolving a completion reads only the receipt of the creation it depends on, under that creation's contract.
  const contract = symmyCatalogPricingInventoryContracts.find(({ tag }) => tag === 'CatalogCreateProduct');
  if (bulk === undefined || contract === undefined) {
    return [];
  }
  return [
    {
      bulk: symmyBulkAdapterOf(runtime.crypto, {
        bulk,
        resolve: Effect.fn('SymmyOwnerAdapters.resolveCompletion')(function* resolveCompletion(input) {
          const requested = yield* strictIntentOf(input.effect);
          const { input: resolved } = yield* resolveProductDependency(input, requested, contract, runtime);
          const command = yield* strictIntentOf(resolved.effect);
          // An effect that left an earlier call holds its command already: it must still be the one the plan makes.
          yield* validateProvisioningResolution(resolved, command, contract, runtime);
          const checked = yield* checkedIntent(resolved, command);
          return Predicate.isTagged(checked, 'CatalogReadinessComplete')
            ? resolved.effect
            : yield* symmyJobWorkerInvalid();
        }),
        settle: settleCompletion(bulk),
        settleUnsent: (input) =>
          strictIntentOf(input.effect).pipe(Effect.flatMap((intent) => readinessOfSettledProduct(input, intent))),
      }),
      execute: neverAlone,
      operation: symmyProductCompletionOperation,
      recover: neverAlone,
    },
  ];
};

export const makeSymmyCatalogPricingInventoryAdapters = Effect.gen(function* makeOwnerAdapters() {
  const crypto = yield* SecureRandom.SecureRandom;
  // oxlint-disable-next-line effect-native/no-unmanaged-mutable-state -- Owned by this adapter layer; the delivery's own context keys each entry, so it ends with that delivery; expires: 2027-03-31.
  const deliveries: AdapterRuntime['deliveries'] = new WeakMap();
  const runtime = { crypto, deliveries };
  return [
    ...symmyCatalogPricingInventoryContracts.map((contract) => makeAdapter(contract, runtime)),
    ...completionAdapterOf(runtime),
  ];
});

export class SymmyCatalogPricingInventoryAdapters extends Context.Service<
  SymmyCatalogPricingInventoryAdapters,
  { readonly adapters: readonly SymmyEffectAdapter[] }
>()('@app/symmy-integration/services/symmy-catalog-pricing-inventory-adapters/SymmyCatalogPricingInventoryAdapters') {}

export const SymmyCatalogPricingInventoryAdaptersLive = Layer.effect(
  SymmyCatalogPricingInventoryAdapters,
  makeSymmyCatalogPricingInventoryAdapters.pipe(Effect.map((adapters) => ({ adapters }))),
);
