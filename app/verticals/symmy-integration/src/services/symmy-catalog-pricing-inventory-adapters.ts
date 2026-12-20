import { computeActionRequestHash, computeCanonicalValueHash } from '@app/core-runtime/access/enforcement';
import {
  bindInitialVariantSourceRequestIdentity,
  correctProductRequestIdentity,
  createProductRequestIdentity,
  createVariantRequestIdentity,
  setVariantLocalizedFactsRequestIdentity,
  updateProductRequestIdentity,
} from '@app/catalog/api/native-action-request-identity';
import { ConfirmGtinPayloadSchema, ValidGtinCodeSchema } from '@app/catalog/api/confirm-gtin-action';
import { executeConfirmGtinWithAuthorization } from '@app/catalog/api/confirm-gtin-action-client';
import { executeConfirmGtinRecoveryWithAuthorization } from '@app/catalog/api/confirm-gtin-recovery-client';
import { executeGtinCurrentWithAuthorization } from '@app/catalog/api/gtin-current-client';
import { AddProductCategoryAssignmentPayloadSchema } from '@app/catalog/api/add-product-category-assignment-action';
import { executeAddProductCategoryAssignmentWithAuthorization } from '@app/catalog/api/client';
import { executeAddProductCategoryAssignmentRecoveryWithAuthorization } from '@app/catalog/api/add-product-category-assignment-recovery-client';
import { CreateProductUnitPayloadSchema } from '@app/catalog/api/create-product-unit-action';
import { executeCreateProductUnitWithAuthorization } from '@app/catalog/api/create-product-unit-action-client';
import { executeCreateProductUnitRecoveryWithAuthorization } from '@app/catalog/api/create-product-unit-recovery-client';
import { executeProductImportStateWithAuthorization } from '@app/catalog/api/product-import-state-client';
import { SetProductCategoryAssignmentsPayloadSchema } from '@app/catalog/api/set-product-category-assignments-action';
import { executeSetProductCategoryAssignmentsWithAuthorization } from '@app/catalog/api/set-product-category-assignments-action-client';
import { executeSetProductCategoryAssignmentsRecoveryWithAuthorization } from '@app/catalog/api/set-product-category-assignments-recovery-client';
import { ReactivateProductPayloadSchema } from '@app/catalog/api/reactivate-product-action';
import { executeReactivateProductWithAuthorization } from '@app/catalog/api/reactivate-product-action-client';
import { executeReactivateProductRecoveryWithAuthorization } from '@app/catalog/api/reactivate-product-recovery-client';
import { ReactivateVariantPayloadSchema } from '@app/catalog/api/reactivate-variant-action';
import { executeReactivateVariantWithAuthorization } from '@app/catalog/api/reactivate-variant-action-client';
import { executeReactivateVariantRecoveryWithAuthorization } from '@app/catalog/api/reactivate-variant-recovery-client';
import { RemoveVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/remove-variant-localized-facts-action';
import { executeRemoveVariantLocalizedFactsWithAuthorization } from '@app/catalog/api/remove-variant-localized-facts-action-client';
import { executeRemoveVariantLocalizedFactsRecoveryWithAuthorization } from '@app/catalog/api/remove-variant-localized-facts-recovery-client';
import { RetireGtinPayloadSchema } from '@app/catalog/api/retire-gtin-action';
import { RetireProductPayloadSchema } from '@app/catalog/api/retire-product-action';
import { executeRetireProductWithAuthorization } from '@app/catalog/api/retire-product-action-client';
import { executeRetireProductRecoveryWithAuthorization } from '@app/catalog/api/retire-product-recovery-client';
import { RetireVariantPayloadSchema } from '@app/catalog/api/retire-variant-action';
import { executeRetireVariantWithAuthorization } from '@app/catalog/api/retire-variant-action-client';
import { executeRetireVariantRecoveryWithAuthorization } from '@app/catalog/api/retire-variant-recovery-client';
import { executeRetireGtinWithAuthorization } from '@app/catalog/api/retire-gtin-action-client';
import { executeRetireGtinRecoveryWithAuthorization } from '@app/catalog/api/retire-gtin-recovery-client';
import { SetProductSupplementaryFactsPayloadSchema } from '@app/catalog/api/set-product-supplementary-facts-action';
import { executeSetProductSupplementaryFactsWithAuthorization } from '@app/catalog/api/set-product-supplementary-facts-action-client';
import { executeSetProductSupplementaryFactsRecoveryWithAuthorization } from '@app/catalog/api/set-product-supplementary-facts-recovery-client';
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
import { executeSetProductLocalizedFactsWithAuthorization } from '@app/catalog/api/set-product-localized-facts-action-client';
import { executeSetProductLocalizedFactsRecoveryWithAuthorization } from '@app/catalog/api/set-product-localized-facts-recovery-client';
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
import { PriceSourceResultLookupRequestSchema } from '@app/pricing/apis/price-source-result-lookup';
import {
  prepareDefinePriceOriginalRequestIdentity,
  prepareRevisePriceOriginalRequestIdentity,
} from '@app/pricing/source-request-identity';
import type { SymmyHeldPrice } from '../persistence/symmy-price-write.ts';
import { executeBindInitialVariantSourceWithAuthorization } from '@app/catalog/api/bind-initial-variant-source-action-client';
import { executeBindInitialVariantSourceRecoveryWithAuthorization } from '@app/catalog/api/bind-initial-variant-source-recovery-client';
import { executeCatalogSourceProductsWithAuthorization } from '@app/catalog/api/catalog-source-products-client';
import { executeCorrectProductWithAuthorization } from '@app/catalog/api/correct-product-action-client';
import { executeCorrectProductRecoveryWithAuthorization } from '@app/catalog/api/correct-product-recovery-client';
import { executeCreateProductWithAuthorization } from '@app/catalog/api/create-product-action-client';
import { executeCreateProductRecoveryWithAuthorization } from '@app/catalog/api/create-product-recovery-client';
import { executeCreateVariantWithAuthorization } from '@app/catalog/api/create-variant-action-client';
import { executeCreateVariantRecoveryWithAuthorization } from '@app/catalog/api/create-variant-recovery-client';
import { executeSetVariantLocalizedFactsWithAuthorization } from '@app/catalog/api/set-variant-localized-facts-action-client';
import { executeSetVariantLocalizedFactsRecoveryWithAuthorization } from '@app/catalog/api/set-variant-localized-facts-recovery-client';
import { executeUpdateProductWithAuthorization } from '@app/catalog/api/update-product-action-client';
import { executeUpdateProductRecoveryWithAuthorization } from '@app/catalog/api/update-product-recovery-client';
import type { CreateProductRecoveryResponseSchema } from '@app/catalog/api/create-product-recovery';
import { CreateVariantPayloadSchema } from '@app/catalog/api/create-variant-action';
import { UpdateProductPayloadSchema } from '@app/catalog/api/update-product-action';
import type { CatalogSourceCorrelationSchema } from '@app/catalog/domain/catalog-source-correlation';
import { ProductActionInvocationIdSchema } from '@app/catalog/domain/product';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  executeProvisionSourceStockItemWithAuthorization,
  executeSourceStockItemProvisioningReceiptWithAuthorization,
  executeImportSourceAssertionWithAuthorization,
  executeInventorySourceImportReceiptWithAuthorization,
} from '@app/inventory/api/client';
import {
  InventorySourceImportActionInvocationIdSchema,
  UNCHANGED_QUANTITY_DUPLICATE_REASON,
} from '@app/inventory/source-import-outcome';
import type { InventorySourceImportOutcome } from '@app/inventory/source-import-outcome';
import { CreatePriceGroupPayloadSchema } from '@app/price-group-catalog/actions/create-price-group';
import {
  executeCreatePriceGroupWithAuthorization,
  executePriceGroupCatalogHeadWithAuthorization,
  executePriceGroupSourceAssociationsWithAuthorization,
  executeCreatePriceGroupDefinitionRevisionWithAuthorization,
  executePriceGroupResultLookupWithAuthorization,
} from '@app/price-group-catalog/api/client';
import {
  executeDefinePriceWithAuthorization,
  executeRevisePriceWithAuthorization,
  executePriceSourceResultLookupWithAuthorization,
  executeCurrentPricesByIdentityWithAuthorization,
} from '@app/pricing/api/client';
import type { PriceIdentityKey } from '@app/pricing-contracts/domain/price-definition';
import { PriceScheduleAcknowledgementSchema } from '@app/pricing-contracts/domain/price-schedule';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { Context, Effect, Exit, Layer, Match, Option, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';

import {
  SymmyCatalogPricingInventoryReceiptSchema,
  SymmyCatalogPricingInventoryIntentSchema,
} from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import type {
  SymmyCatalogPricingInventoryReceipt,
  SymmyCatalogPricingInventoryIntent,
} from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import { SYMMY_PRODUCT_REASON } from '../../shared/domain/symmy-product-batch.ts';
import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import { SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { decodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import type { SymmyExecutionOutcome, SymmyPinnedEffect } from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
  SymmyOriginalEffectRecovery,
} from './symmy-effect-adapters.service.ts';
import { symmyJobWorkerInvalid, symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';
import { readOriginalOwnerAttempt } from './symmy-owner-request-recovery.ts';

const committedEvidence = Schema.Struct({ invocationId: ProductActionInvocationIdSchema });
const problemStatus = Schema.Struct({ status: Schema.Int });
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
  Schema.TaggedStruct('CatalogAddProductCategoryAssignment', {}),
]);
/** The writes a refused payload (400 or 422) makes an invalid row, never a retried one. */
const refusablePayloadSchema = Schema.Union([
  readinessResolvedIntentSchema,
  Schema.TaggedStruct('CatalogCreateProductUnit', {}),
  Schema.TaggedStruct('CatalogSetProductSupplementaryFacts', {}),
  Schema.TaggedStruct('CatalogSetProductCategories', {}),
  Schema.TaggedStruct('CatalogRetireGtin', {}),
  Schema.TaggedStruct('CatalogReactivateProduct', {}),
  Schema.TaggedStruct('CatalogReactivateVariant', {}),
  Schema.TaggedStruct('CatalogRemoveVariantLocalizedFacts', {}),
  Schema.TaggedStruct('CatalogRetireProduct', {}),
  Schema.TaggedStruct('CatalogRetireVariant', {}),
]);
const readinessEffectInPlan = (input: SymmyEffectAdapterInput) => {
  const item = input.acceptedPlan?.items.find(({ itemId }) => itemId === input.effect.itemId);
  return (
    item !== undefined &&
    input.acceptedPlan?.items.some(({ effects }) =>
      effects.some(({ intent }) =>
        Schema.is(
          Schema.TaggedStruct('CatalogProductDependentEffect', {
            parent: Schema.Struct({
              effectKey: Schema.Literal(input.effect.effectKey),
              itemKey: Schema.Literal(item.itemKey),
            }),
            request: Schema.TaggedStruct('CatalogReadiness', {}),
          }),
        )(intent),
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
      DUPLICATE: ({ reason }): SymmyExecutionOutcome =>
        reason === UNCHANGED_QUANTITY_DUPLICATE_REASON
          ? safeOutcome(input, 'accepted_no_change')
          : {
              effectId: input.effect.ref.effectId,
              originalStatus: 'accepted_change',
              owner: input.effect.ref.operation.moduleId,
              status: 'duplicate',
            },
      INDETERMINATE: () => safeOutcome(input, 'indeterminate'),
      REJECTED: ({ reason }) =>
        Match.value(reason).pipe(
          Match.when('No selected Inventory Backend exists for the source assertion scope', () =>
            safeOutcome(input, 'unavailable'),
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

const heldInTenant = ({ catalogSelection }: PriceIdentityKey, tenantId: string) =>
  catalogSelection.productRef.tenantId === tenantId;
/** The price list a held price is in, or none for a price outside any list. */
const heldPriceGroup = ({ priceGroupSelector }: PriceIdentityKey) =>
  priceGroupSelector.kind === 'PRICE_GROUP' ? Option.some(priceGroupSelector.priceGroupRef) : Option.none();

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
    Match.tag('PriceGroupKeep', (intent) => {
      const source = intent.sourceCorrelation;
      return source === undefined || source.sourceOccurrenceId !== undefined
        ? intent
        : { ...intent, sourceCorrelation: { ...source, sourceOccurrenceId } };
    }),
    Match.orElse((intent) => intent),
  );

const checkedIntent = Effect.fn('SymmyOwnerAdapters.checkedIntent')(function* checked(input: SymmyEffectAdapterInput) {
  const decodedIntent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema, {
    onExcessProperty: 'error',
  })(input.effect.intent).pipe(Effect.mapError(symmyJobWorkerInvalid));
  const { entityKind, route } = input.effect.ref.occurrence.record;
  const { tenantId } = route;
  const { originalTarget: target } = input.effect.ref;
  const expectedTarget = (ref: Parameters<typeof sameRef>[0]) =>
    ref.tenantId === tenantId && target !== undefined && sameRef(target, ref);
  const valid = Match.value(decodedIntent).pipe(
    Match.tags({
      CatalogAddProductCategoryAssignment: ({ payload }) =>
        entityKind === 'PRODUCT' && expectedTarget(payload.productRef) && payload.categoryRef.tenantId === tenantId,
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
      CatalogCreateProductUnit: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.unitRef),
      CatalogCreateVariant: ({ payload }) =>
        expectedTarget(payload.productRef) &&
        payload.variantRef.tenantId === tenantId &&
        qualifiedSource(input, payload.sourceCorrelation),
      CatalogCreateVariantFromProductEffect: () => false,
      CatalogProductDependentEffect: () => false,
      CatalogReadinessAxes: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      // A further Variant of a Product is confirmed from its own item.
      CatalogReadinessConfirm: ({ payload }) =>
        (entityKind === 'PRODUCT' || entityKind === 'VARIANT') && expectedTarget(payload.productRef),
      CatalogReadinessName: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      // A further Variant of a Product writes its own Unit from its own item.
      CatalogReactivateProduct: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogReactivateVariant: ({ payload, productRef }) =>
        entityKind === 'VARIANT' && expectedTarget(payload.variantRef) && productRef.tenantId === tenantId,
      CatalogReadinessUnit: ({ payload }) =>
        (entityKind === 'PRODUCT' || entityKind === 'VARIANT') &&
        expectedTarget(payload.expectedSources.product.resourceRef),
      CatalogReadinessUntyped: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogRemoveVariantLocalizedFacts: ({ payload }) =>
        entityKind === 'VARIANT' && expectedTarget(payload.variantRef) && payload.productRef.tenantId === tenantId,
      CatalogRetireGtin: ({ payload, productRef }) =>
        entityKind === 'VARIANT' &&
        target !== undefined &&
        payload.previousTarget.kind === 'VARIANT' &&
        payload.previousTarget.tenantId === tenantId &&
        payload.previousTarget.variantId === target.resourceId &&
        target.tenantId === tenantId &&
        productRef.tenantId === tenantId,
      CatalogRetireProduct: ({ payload }) => entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
      CatalogRetireVariant: ({ payload, productRef }) =>
        entityKind === 'VARIANT' && expectedTarget(payload.variantRef) && productRef.tenantId === tenantId,
      CatalogSetProductCategories: ({ payload }) =>
        entityKind === 'PRODUCT' &&
        expectedTarget(payload.productRef) &&
        payload.categoryRefs.every((categoryRef) => categoryRef.tenantId === tenantId),
      CatalogSetProductSupplementaryFacts: ({ payload }) =>
        entityKind === 'PRODUCT' && expectedTarget(payload.productRef),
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
      PriceGroupKeep: ({ priceGroupRef, sourceCorrelation }) =>
        expectedTarget(priceGroupRef) && priceGroupSourceMatches(input, sourceCorrelation),
      PriceGroupRevise: ({ payload }) =>
        expectedTarget(payload.expectedCurrent.priceGroupRef) &&
        priceGroupSourceMatches(input, payload.sourceCorrelation),
      PriceKeep: (kept) =>
        expectedTarget(kept.priceRef) && heldInTenant(kept.identity, tenantId) && priceSourceMatches(input, kept),
      PriceRevise: ({ identity, payload }) =>
        expectedTarget(payload.priceRef) &&
        heldInTenant(identity, tenantId) &&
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
const sourceAssociationsRead = {
  audience: priceGroupAudience,
  moduleId: priceGroupModuleId,
  recoveryDeclarationKey: 'pricing.price-group-catalog.price-group-source-associations.read',
  recoveryEntrypointKey: 'pricing.price-group-catalog.api.price-group-source-associations',
} as const;
const catalogModuleId = 'commerce.catalog' as const;
const catalogVariantType = 'commerce.catalog.variant' as const;
const symmyCatalogPricingInventoryContracts: readonly AdapterContract[] = [
  ...(
    [
      ['add-product-category-assignment', 'product-category-assignment.add', 'CatalogAddProductCategoryAssignment'],
      ['confirm-gtin', 'gtin.confirm', 'CatalogConfirmGtin'],
      ['govern-variant-axes', 'variant-axes.govern', 'CatalogReadinessAxes'],
      ['confirm-variant-combination', 'variant-combination.confirm', 'CatalogReadinessConfirm'],
      ['set-product-localized-facts', 'product-localized-facts.set', 'CatalogReadinessName'],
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
  ...(
    [
      ['create-product-unit', 'product-unit.create', 'CatalogCreateProductUnit'],
      ['set-product-supplementary-facts', 'product-supplementary-facts.set', 'CatalogSetProductSupplementaryFacts'],
      ['set-product-category-assignments', 'product-category-assignment.set', 'CatalogSetProductCategories'],
      ['retire-gtin', 'gtin.retire', 'CatalogRetireGtin'],
      ['reactivate-product', 'product.reactivate', 'CatalogReactivateProduct'],
      ['reactivate-variant', 'variant.reactivate', 'CatalogReactivateVariant'],
      ['retire-product', 'product.retire', 'CatalogRetireProduct'],
      ['retire-variant', 'variant.retire', 'CatalogRetireVariant'],
      ['remove-variant-localized-facts', 'variant-localized-facts.remove', 'CatalogRemoveVariantLocalizedFacts'],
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
    moduleId: 'commerce.pricing',
    recoveryDeclarationKey: 'commerce.pricing.price-source-result-lookup.read',
    recoveryEntrypointKey: 'commerce.pricing.api.price-source-result-lookup',
    schemaVersion: '2',
    tag: 'PriceDefine',
  },
  {
    audience: 'pricing',
    declarationKey: 'commerce.pricing.price.revise',
    entrypointKey: 'commerce.pricing.revise-price',
    moduleId: 'commerce.pricing',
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
  const needsLegalEntity =
    contract.audience === 'pricing' ||
    (recovery && contract.recoveryEntrypointKey === 'commerce.catalog.api.gtin-current');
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
      legalEntityScope: legalEntityId === undefined ? 'tenant' : 'subject',
      requestCorrelation,
      subject,
    },
    crypto,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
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

const readCatalogSourceProduct = Effect.fn('SymmyOwnerAdapters.readCatalogSourceProduct')(function* readSourceProduct(
  input: SymmyEffectAdapterInput,
  source: typeof CatalogSourceCorrelationSchema.Type,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const wire = yield* freshGateway(
    input,
    {
      ...contract,
      recoveryDeclarationKey: 'commerce.catalog.catalog-source-products.read',
      recoveryEntrypointKey: 'commerce.catalog.api.catalog-source-products',
    },
    true,
    crypto,
  );
  const result = yield* executeCatalogSourceProductsWithAuthorization(
    {
      entityKind: 'PRODUCT',
      issuerId: source.issuerId,
      operation: 'LOOKUP',
      recordId: source.recordId,
      recordNamespace: source.recordNamespace,
      routeScope: source.routeScope,
    },
    wire.credential,
    wire.requestCorrelation,
    wire.options,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  const [item] = result.items;
  return result.outcome === 'FOUND' && result.items.length === 1 && item !== undefined
    ? item
    : yield* symmyJobWorkerUnavailable();
});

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

/** The effects whose receipt names a Product: its create, or the binding that starts the plan of a held one. */
const productRootOperation = Schema.Literals([
  'commerce.catalog.create-product',
  'commerce.catalog.bind-initial-variant-source',
]);

/**
 * The receipt of the Product effect a dependent effect names: the parent must be this job's settled Product
 * create or binding, declared in the dependent's own dependencies, and its receipt must belong to the route's tenant.
 */
export const requireCreatedProductParent = Effect.fn('SymmyOwnerAdapters.requireCreatedProductParent')(
  function* createdParent(input: SymmyEffectAdapterInput, reference: ProductEffectReference) {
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
      !Schema.is(productRootOperation)(parent.effect.ref.operation.entrypointKey)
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
    return receipt;
  },
);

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
 * settled on (the owner's own answer, so a replayed source record keeps its Variant), the held further Variant it
 * names, or else the initial Variant of the Product the parent receipt names.
 */
const requireCreatedVariant = Effect.fn('SymmyOwnerAdapters.requireCreatedVariant')(function* createdVariant(
  input: SymmyEffectAdapterInput,
  intent: ProductDependentIntent,
  product: ProductCreatedReceipt,
) {
  const reference = intent.variantParent;
  if (reference === undefined) {
    const held = intent.variantRef;
    if (held !== undefined && held.tenantId !== product.productRef.tenantId) {
      return yield* symmyJobWorkerInvalid();
    }
    return held ?? product.initialVariantRef;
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

/**
 * The plain intent a command on the Product of this job becomes once the receipts of its create effects exist.
 * The Product update takes the Product as its owner target, a text takes its Variant and a price keeps the planned
 * Price ref and names the Variant.
 */
const productDependentIntent = Effect.fn('SymmyOwnerAdapters.productDependentIntent')(function* dependentIntent(
  input: SymmyEffectAdapterInput,
  intent: ProductDependentIntent,
  product: ProductCreatedReceipt,
) {
  const { originalTarget: target } = input.effect.ref;
  const { productRef } = product;
  return yield* Match.value(intent.request).pipe(
    Match.tag('AddProductCategoryAssignment', ({ payload }) =>
      target === undefined && payload.categoryRef.tenantId === productRef.tenantId && intent.variantParent === undefined
        ? Effect.succeed({
            intent: { _tag: 'CatalogAddProductCategoryAssignment', payload: { ...payload, productRef } },
            target: productRef,
          })
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('SetProductLocalizedFacts', ({ payload }) =>
      target === undefined && intent.variantParent === undefined
        ? Effect.succeed({
            intent: { _tag: 'CatalogReadinessName', payload: { ...payload, productRef } },
            target: productRef,
          })
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('SetProductSupplementaryFacts', ({ payload }) =>
      target === undefined && intent.variantParent === undefined
        ? Effect.succeed({
            intent: { _tag: 'CatalogSetProductSupplementaryFacts', payload: { ...payload, productRef } },
            target: productRef,
          })
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('SetProductCategories', ({ payload }) =>
      target === undefined &&
      intent.variantParent === undefined &&
      payload.categoryRefs.every((categoryRef) => categoryRef.tenantId === productRef.tenantId)
        ? Effect.succeed({
            intent: { _tag: 'CatalogSetProductCategories', payload: { ...payload, productRef } },
            target: productRef,
          })
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('RetireVariantGtin', ({ payload }) =>
      target === undefined
        ? requireCreatedVariant(input, intent, product).pipe(
            Effect.flatMap((variantRef) =>
              payload.previousTarget.kind === 'VARIANT' && payload.previousTarget.variantId === variantRef.resourceId
                ? Effect.succeed({
                    intent: { _tag: 'CatalogRetireGtin', payload, productRef },
                    target: variantRef,
                  })
                : Effect.fail(symmyJobWorkerInvalid()),
            ),
          )
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    // Their revisions are read when the effect runs (`heldDependentIntent`), never reconstructed from receipts.
    Match.tag('SetVariantUnit', 'HeldCatalogReadiness', () => Effect.fail(symmyJobWorkerInvalid())),
    Match.tag('UpdateProduct', ({ payload }) =>
      target === undefined
        ? Effect.succeed({
            intent: { _tag: 'CatalogUpdateProduct', payload: { ...payload, productRef } },
            target: productRef,
          })
        : Effect.fail(symmyJobWorkerInvalid()),
    ),
    Match.tag('ConfirmVariantGtin', ({ payload: { candidateJson, ...payload } }) =>
      target === undefined
        ? requireCreatedVariant(input, intent, product).pipe(
            Effect.flatMap((variantRef) =>
              decodeSymmyGtinCandidate(candidateJson).pipe(
                Effect.map((code) => ({
                  intent: {
                    _tag: 'CatalogConfirmGtin',
                    payload: {
                      ...payload,
                      code,
                      expectedRevision: payload.expectedRevision ?? 0,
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
    Match.tag('SetVariantLocalizedFacts', ({ payload }) =>
      target === undefined
        ? requireCreatedVariant(input, intent, product).pipe(
            Effect.map((variantRef) => ({
              intent: { _tag: 'CatalogSetVariantLocalizedFacts', payload: { ...payload, productRef, variantRef } },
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
        const variantRef = yield* requireCreatedVariant(input, intent, product);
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
        const sourceProduct = sourceIntent.payload;
        const reason = SYMMY_PRODUCT_REASON;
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
          return { intent: { _tag: 'CatalogReadinessAxes', payload }, target: productRef };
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
          return { intent: { _tag: 'CatalogReadinessConfirm', payload }, target: productRef };
        }
        const confirmed = yield* readinessReceipt(input, intent.parent, 'readiness-confirm');
        if (!Schema.is(SymmyCatalogPricingInventoryReceiptSchema.members[4])(confirmed)) {
          return yield* symmyJobWorkerInvalid();
        }
        if (request.step === 'NAME') {
          const facts = { name: request.name };
          if (request.description !== undefined) {
            Object.assign(facts, { description: request.description });
          }
          if (request.shortDescription !== undefined) {
            Object.assign(facts, { shortDescription: request.shortDescription });
          }
          const payload = yield* decodeReadinessInput(SetProductLocalizedFactsPayloadSchema, {
            evidenceRefs,
            expectedRevision: 0,
            facts,
            locale: request.locale,
            productRef,
            reason,
            sourceProduct,
          });
          return { intent: { _tag: 'CatalogReadinessName', payload }, target: productRef };
        }
        if (request.step === 'ACTIVATE') {
          const payload = yield* decodeReadinessInput(UpdateProductPayloadSchema, {
            expectedRevision: product.productRevision,
            productRef,
            reason,
            sourceProduct,
            targetLifecycle: 'ACTIVE',
          });
          return { intent: { _tag: 'CatalogUpdateProduct', payload }, target: productRef };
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
              targetType: catalogVariantType,
              tenantId: productRef.tenantId,
              unit: request.unitRef,
            },
          });
          return { intent: { _tag: 'CatalogReadinessUnit', payload }, target: productRef };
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
        return { intent: { _tag: 'CatalogReadinessUntyped', payload }, target: productRef };
      }),
    ),
    Match.tag('ProvisionSourceStockItem', ({ itemKey, source }) =>
      target === undefined &&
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
                unitRef: source.unitRef,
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

type HeldRequest = Extract<
  ProductDependentIntent['request'],
  { readonly _tag: 'SetVariantUnit' | 'HeldCatalogReadiness' }
>;
const heldRequestSchema = Schema.Union([
  Schema.TaggedStruct('SetVariantUnit', {}),
  Schema.TaggedStruct('HeldCatalogReadiness', {}),
]);

const productImportStateRead = {
  recoveryDeclarationKey: 'commerce.catalog.product-import-state.read',
  recoveryEntrypointKey: 'commerce.catalog.api.product-import-state',
} as const;

interface HeldOwnerFacts {
  readonly productRef: ProductRef;
  readonly state: Extract<Effect.Success<ReturnType<typeof executeProductImportStateWithAuthorization>>, object>;
  readonly variantRef: ProductCreatedReceipt['initialVariantRef'];
  readonly variantRevision: number;
}

const heldUnitIntent = Effect.fn('SymmyOwnerAdapters.heldUnitIntent')(function* unitIntent(
  facts: HeldOwnerFacts,
  request: Extract<HeldRequest, { readonly _tag: 'SetVariantUnit' }>,
  held: { readonly revision: number } | undefined,
) {
  const { productRef, state, variantRef, variantRevision } = facts;
  const unit = {
    divisible: request.divisible,
    evidenceRefs: request.evidenceRefs,
    expectedSources: {
      product: { resourceRef: productRef, revision: state.revision },
      variant: { resourceRef: variantRef, revision: variantRevision },
    },
    reason: SYMMY_PRODUCT_REASON,
    target: {
      targetId: variantRef.resourceId,
      targetType: catalogVariantType,
      tenantId: productRef.tenantId,
      unit: request.unitRef,
    },
  };
  if (held !== undefined) {
    Object.assign(unit, { expectedCurrentRevision: held.revision });
  }
  const payload = yield* decodeReadinessInput(SetProductUnitTargetDivisibilityPayloadSchema, unit);
  return { intent: { _tag: 'CatalogReadinessUnit', payload }, target: productRef };
});

const heldReadinessIntent = (
  { productRef, state, variantRef, variantRevision }: HeldOwnerFacts,
  { evidenceRefs, step }: Extract<HeldRequest, { readonly _tag: 'HeldCatalogReadiness' }>,
) => {
  const reason = SYMMY_PRODUCT_REASON;
  const resolved = <Decoded>(
    tag: SymmyCatalogPricingInventoryIntent['_tag'],
    schema: Schema.Decoder<Decoded>,
    value: typeof Schema.Json.Type,
  ) =>
    decodeReadinessInput(schema, value).pipe(
      Effect.map((payload) => ({ intent: { _tag: tag, payload }, target: productRef })),
    );
  return Match.value(step).pipe(
    Match.when('RETIRE', () =>
      resolved('CatalogRetireProduct', RetireProductPayloadSchema, {
        expectedRevision: state.revision,
        productRef,
        reason,
      }),
    ),
    Match.when('AXES', () =>
      resolved('CatalogReadinessAxes', GovernVariantAxesPayloadSchema, {
        axes: [],
        classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
        expectedAxisRevision: state.axisRevision,
        productRef,
        reason,
      }),
    ),
    Match.when('CONFIRM', () =>
      resolved('CatalogReadinessConfirm', ConfirmVariantCombinationPayloadSchema, {
        evidenceRefs,
        expectedAxisRevision: state.axisRevision,
        expectedVariantRevision: variantRevision,
        productRef,
        reason,
        variantRef,
      }),
    ),
    Match.when('ACTIVATE', () =>
      resolved('CatalogUpdateProduct', UpdateProductPayloadSchema, {
        expectedRevision: state.revision,
        productRef,
        reason,
        targetLifecycle: 'ACTIVE',
      }),
    ),
    Match.when('UNTYPED', () =>
      resolved('CatalogReadinessUntyped', DecideProductTypeUnnecessaryPayloadSchema, {
        decisionState: 'CONFIRMED',
        evidenceRefs,
        expectedAxisRevision: state.axisRevision,
        expectedDecisionRevision: state.untypedDecision.revision,
        expectedProductRevision: state.revision,
        expectedValueRevisionTokens: state.untypedDecision.expectedValueRevisionTokens,
        expectedVariantRevisionTokens: state.untypedDecision.expectedVariantRevisionTokens,
        productRef,
        reason,
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      }),
    ),
    Match.exhaustive,
  );
};

/**
 * The owner command of a write on a Product Catalog already holds: every revision it fences on is read now, after the
 * job's earlier writes moved them.
 */
const heldDependentIntent = Effect.fn('SymmyOwnerAdapters.heldDependentIntent')(function* heldIntent(
  input: SymmyEffectAdapterInput,
  intent: ProductDependentIntent,
  request: HeldRequest,
  product: ProductCreatedReceipt,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { productRef } = product;
  if (input.effect.ref.originalTarget !== undefined || !input.canExecuteNewEffects) {
    return yield* symmyJobWorkerInvalid();
  }
  const variantRef = yield* requireCreatedVariant(input, intent, product);
  const wire = yield* freshGateway(input, { ...contract, ...productImportStateRead }, true, crypto);
  const state = yield* executeProductImportStateWithAuthorization(
    { productRef },
    wire.credential,
    wire.requestCorrelation,
    wire.options,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  if (!('variants' in state)) {
    return yield* symmyJobWorkerUnavailable();
  }
  const variant = state.variants.find((candidate) => candidate.variantRef.resourceId === variantRef.resourceId);
  if (variant === undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const facts = { productRef, state, variantRef, variantRevision: variant.revision };
  return yield* Match.value(request).pipe(
    Match.tag('SetVariantUnit', (unit) => heldUnitIntent(facts, unit, variant.unit)),
    Match.tag('HeldCatalogReadiness', (step) => heldReadinessIntent(facts, step)),
    Match.exhaustive,
  );
});

const preflightDependentGtin = Effect.fn('SymmyOwnerAdapters.preflightDependentGtin')(function* preflight(
  input: SymmyEffectAdapterInput,
) {
  if (input.effect.ref.operation.entrypointKey !== 'commerce.catalog.confirm-gtin') {
    return Option.none();
  }
  const intent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema, {
    onExcessProperty: 'error',
  })(input.effect.intent).pipe(Effect.mapError(symmyJobWorkerInvalid));
  if (
    !Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[11])(intent) ||
    !Schema.is(Schema.TaggedStruct('ConfirmVariantGtin', {}))(intent.request)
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
  const product = yield* requireCreatedProductParent(input, intent.parent);
  yield* requireCreatedVariant(input, intent, product);
  const code = yield* decodeSymmyGtinCandidate(intent.request.payload.candidateJson).pipe(
    Effect.mapError(symmyJobWorkerUnavailable),
  );
  return Schema.is(ValidGtinCodeSchema)(code) ? Option.none() : Option.some(safeOutcome(input, 'invalid'));
});

const resolveProductDependency = Effect.fn('SymmyOwnerAdapters.resolveProductDependency')(function* resolveDependency(
  input: SymmyEffectAdapterInput,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const requested = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema, {
    onExcessProperty: 'error',
  })(input.effect.intent).pipe(Effect.mapError(symmyJobWorkerInvalid));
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
        const receipt = yield* requireCreatedProductParent(input, intent.parent);
        const bound = yield* readCatalogSourceProduct(input, intent.productSource, contract, crypto);
        if (
          !sameRef(bound.product.productRef, receipt.productRef) ||
          bound.variantId !== receipt.initialVariantRef.resourceId ||
          bound.originalActionInvocationId !== receipt.actionInvocationId
        ) {
          return yield* symmyJobWorkerInvalid();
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
        return { ...input, effect: resolved };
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
        const receipt = yield* requireCreatedProductParent(input, intent.parent);
        const dependent = Schema.is(heldRequestSchema)(intent.request)
          ? yield* heldDependentIntent(input, intent, intent.request, receipt, contract, crypto)
          : yield* productDependentIntent(input, intent, receipt);
        const resolved = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
          ...input.effect,
          intent: dependent.intent,
          ref: { ...input.effect.ref, originalTarget: dependent.target },
        }).pipe(Effect.mapError(symmyJobWorkerInvalid));
        yield* input.recordResolvedEffect(resolved);
        return { ...input, effect: resolved };
      }),
    ),
    Match.orElse(() => Effect.succeed(input)),
  );
});

/** A persisted dependent command is evidence, not authority to change the accepted facts or target. */
const validateProvisioningResolution = Effect.fn('SymmyOwnerAdapters.validateProvisioningResolution')(
  function* validate(input: SymmyEffectAdapterInput) {
    const originals = input.acceptedPlan?.items.flatMap(({ effects }) =>
      effects.filter(({ ref }) => ref.effectId === input.effect.ref.effectId),
    );
    const [original] = originals ?? [];
    const resolvedProtected =
      input.effect.effectKey === readinessActivateKey ||
      Schema.is(
        Schema.Union([
          Schema.TaggedStruct('CatalogConfirmGtin', {}),
          Schema.TaggedStruct('InventoryProvision', {}),
          readinessResolvedIntentSchema,
        ]),
      )(input.effect.intent);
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
    if (Schema.is(heldRequestSchema)(admitted.request)) {
      return yield* Effect.void;
    }
    if (
      !Schema.is(
        Schema.Union([
          Schema.TaggedStruct('ProvisionSourceStockItem', {}),
          Schema.TaggedStruct('CatalogReadiness', {}),
          Schema.TaggedStruct('AddProductCategoryAssignment', {}),
          Schema.TaggedStruct('ConfirmVariantGtin', {}),
          Schema.TaggedStruct('SetProductLocalizedFacts', {}),
        ]),
      )(admitted.request)
    ) {
      if (!resolvedProtected) {
        return yield* Effect.void;
      }
      return yield* symmyJobWorkerInvalid();
    }
    if (Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[11])(input.effect.intent)) {
      return yield* Effect.void;
    }
    const originalInput = { ...input, canExecuteNewEffects: true, effect: original };
    const receipt = yield* requireCreatedProductParent(originalInput, admitted.parent);
    const expected = yield* productDependentIntent(originalInput, admitted, receipt);
    const reconstructed = yield* Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)({
      ...original,
      intent: expected.intent,
      ref: { ...original.ref, originalTarget: expected.target },
    }).pipe(Effect.mapError(symmyJobWorkerInvalid));
    if (computeCanonicalValueHash(reconstructed) !== computeCanonicalValueHash(input.effect)) {
      return yield* symmyJobWorkerInvalid();
    }
    return yield* Effect.void;
  },
);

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
/**
 * A binding answers with the Product and its initial Variant, which its dependents read as they would read a create
 * receipt. The invocation it names is the original create, never the binding's own.
 */
const captureBoundProduct = Effect.fn('SymmyOwnerAdapters.captureBoundProduct')(function* captureBinding(
  input: SymmyEffectAdapterInput,
  result: { readonly originalCreateInvocationId: string; readonly productId: string; readonly variantId: string },
) {
  const target = input.effect.ref.originalTarget;
  if (target === undefined || target.resourceId !== result.productId) {
    return yield* symmyJobWorkerUnavailable();
  }
  const receipt = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0])({
    _tag: 'ProductCreated',
    actionInvocationId: result.originalCreateInvocationId,
    initialVariantRef: {
      moduleId: catalogModuleId,
      resourceId: result.variantId,
      resourceType: 'commerce.catalog.variant',
      tenantId: target.tenantId,
    },
    productRef: target,
  }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  return yield* input.recordOwnerReceipt(receipt);
});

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

const captureCreatedProduct = Effect.fn('SymmyOwnerAdapters.captureCreatedProduct')(function* captureProduct(
  input: SymmyEffectAdapterInput,
  result: typeof CreateProductRecoveryResponseSchema.Type,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
  expectedInvocationId?: string,
) {
  const intent = yield* checkedIntent(input);
  return yield* Match.value(intent).pipe(
    Match.tag(
      'CatalogCreateProduct',
      Effect.fn('SymmyOwnerAdapters.captureProductReceipt')(function* captureReceipt({
        payload,
      }: Extract<SymmyCatalogPricingInventoryIntent, { readonly _tag: 'CatalogCreateProduct' }>) {
        const source = payload.sourceCorrelation;
        if (source === undefined) {
          return yield* symmyJobWorkerInvalid();
        }
        const variants = result.product.variants.filter((variant) => variant.variantId === result.variantId);
        const [initialVariant] = variants;
        if (variants.length !== 1 || initialVariant === undefined) {
          return yield* symmyJobWorkerUnavailable();
        }
        const needsReadiness = readinessEffectInPlan(input);
        if (needsReadiness && result.initialVariantRevision === undefined) {
          return Option.none<string>();
        }
        let actionInvocationId = result.businessOriginalCreateInvocationId;
        if (actionInvocationId === undefined) {
          if (expectedInvocationId !== undefined) {
            return yield* symmyJobWorkerUnavailable();
          }
          const bound = yield* readCatalogSourceProduct(input, source, contract, crypto);
          if (!sameRef(bound.product.productRef, result.product.productRef) || bound.variantId !== result.variantId) {
            return yield* symmyJobWorkerUnavailable();
          }
          actionInvocationId = bound.originalActionInvocationId;
        }
        const receipt: SymmyCatalogPricingInventoryReceipt = {
          _tag: 'ProductCreated',
          actionInvocationId,
          initialVariantRef: initialVariant.variantRef,
          productRef: result.product.productRef,
        };
        if (needsReadiness) {
          Object.assign(receipt, {
            productRevision: result.product.revision,
            variantRevision: result.initialVariantRevision,
          });
        }
        yield* input.recordOwnerReceipt(receipt);
        return Option.some(actionInvocationId);
      }),
    ),
    Match.orElse(() => Effect.fail(symmyJobWorkerInvalid())),
  );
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

const verifyExistingCatalogTarget = Effect.fn('SymmyOwnerAdapters.verifyCatalogSourceTarget')(
  function* verifySourceTarget(
    input: SymmyEffectAdapterInput,
    requestIntent: SymmyCatalogPricingInventoryIntent,
    contract: AdapterContract,
    crypto: SecureRandom.SecureRandom['Service'],
  ) {
    const { record } = input.effect.ref.occurrence;
    const occurrenceSource = {
      issuerId: record.issuerId,
      mappingRevision: input.effect.ref.mappingVersion,
      recordId: record.sourceRecordId,
      recordNamespace: record.sourceNamespace,
      routeScope: record.route.integrationRouteId,
    };
    const selectedSource = Match.value(requestIntent).pipe(
      Match.tags({
        CatalogAddProductCategoryAssignment: () => Option.some(occurrenceSource),
        CatalogBindInitialVariantSource: ({ payload }) => Option.some(payload.productSource),
        CatalogConfirmGtin: () => Option.some(occurrenceSource),
        CatalogCorrectProduct: () => Option.some(occurrenceSource),
        CatalogCreateProduct: () => Option.none(),
        CatalogCreateProductUnit: () => Option.none(),
        CatalogCreateVariant: ({ productSource }) => Option.some(productSource),
        CatalogCreateVariantFromProductEffect: () => Option.none(),
        CatalogProductDependentEffect: () => Option.none(),
        CatalogReactivateProduct: () => Option.some(occurrenceSource),
        CatalogReactivateVariant: () => Option.some(occurrenceSource),
        CatalogReadinessAxes: () => Option.some(occurrenceSource),
        CatalogReadinessConfirm: () => Option.some(occurrenceSource),
        CatalogReadinessName: () => Option.some(occurrenceSource),
        CatalogReadinessUnit: () => Option.some(occurrenceSource),
        CatalogReadinessUntyped: () => Option.some(occurrenceSource),
        CatalogRemoveVariantLocalizedFacts: () => Option.some(occurrenceSource),
        CatalogRetireGtin: () => Option.some(occurrenceSource),
        CatalogRetireProduct: () => Option.some(occurrenceSource),
        CatalogRetireVariant: () => Option.some(occurrenceSource),
        CatalogSetProductCategories: () => Option.some(occurrenceSource),
        CatalogSetProductSupplementaryFacts: () => Option.some(occurrenceSource),
        CatalogSetVariantLocalizedFacts: () => Option.some(occurrenceSource),
        CatalogUpdateProduct: () => Option.some(occurrenceSource),
        InventoryImport: () => Option.none(),
        InventoryProvision: () => Option.none(),
        PriceDefine: () => Option.none(),
        PriceDefineFromGroupEffect: () => Option.none(),
        PriceGroupCreate: () => Option.none(),
        PriceGroupCreateAtCatalogHead: () => Option.none(),
        PriceGroupKeep: () => Option.none(),
        PriceGroupRevise: () => Option.none(),
        PriceKeep: () => Option.none(),
        PriceRevise: () => Option.none(),
      }),
      Match.exhaustive,
    );
    const source = Option.getOrUndefined(selectedSource);
    if (source === undefined) {
      return true;
    }
    if (
      source.issuerId !== record.issuerId ||
      source.mappingRevision !== input.effect.ref.mappingVersion ||
      source.recordNamespace !== record.sourceNamespace ||
      source.routeScope !== record.route.integrationRouteId
    ) {
      return false;
    }
    const target = input.effect.ref.originalTarget;
    if (target === undefined) {
      return false;
    }
    // The Variant and Product a command from a Variant's own item writes. A confirmation and a Unit write take the
    // Product as their target and name the Variant in the payload.
    const written = (productRef: ProductRef, variantId: string = target.resourceId) =>
      Option.some({ productRef, variantId });
    const fromVariantItem = record.entityKind === 'VARIANT';
    const variantWrite = Match.value(requestIntent).pipe(
      Match.tag('CatalogSetVariantLocalizedFacts', ({ payload }) => written(payload.productRef)),
      Match.tag('CatalogConfirmGtin', ({ productRef }) => written(productRef)),
      Match.tag('CatalogRetireGtin', ({ productRef }) => written(productRef)),
      Match.tag('CatalogReactivateVariant', ({ productRef }) => written(productRef)),
      Match.tag('CatalogRetireVariant', ({ productRef }) => written(productRef)),
      Match.tag('CatalogRemoveVariantLocalizedFacts', ({ payload }) => written(payload.productRef)),
      Match.tag('CatalogReadinessConfirm', ({ payload }) =>
        fromVariantItem ? written(payload.productRef, payload.variantRef.resourceId) : Option.none(),
      ),
      Match.tag('CatalogReadinessUnit', ({ payload }) =>
        fromVariantItem ? written(payload.expectedSources.product.resourceRef, payload.target.targetId) : Option.none(),
      ),
      Match.orElse(() => Option.none<{ readonly productRef: ProductRef; readonly variantId: string }>()),
    );
    const wire = yield* freshGateway(
      input,
      {
        ...contract,
        recoveryDeclarationKey: 'commerce.catalog.catalog-source-products.read',
        recoveryEntrypointKey: 'commerce.catalog.api.catalog-source-products',
      },
      true,
      crypto,
    );
    const result = yield* executeCatalogSourceProductsWithAuthorization(
      {
        entityKind: Option.isSome(variantWrite) ? 'VARIANT' : 'PRODUCT',
        issuerId: source.issuerId,
        operation: 'LOOKUP',
        recordId: source.recordId,
        recordNamespace: source.recordNamespace,
        routeScope: source.routeScope,
      },
      wire.credential,
      wire.requestCorrelation,
      wire.options,
    ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
    const [item] = result.items;
    if (result.outcome !== 'FOUND' || result.items.length !== 1 || item === undefined) {
      return false;
    }
    if (!sameCatalogSourceKey(item.source, source)) {
      return false;
    }
    if (Option.isSome(variantWrite)) {
      const { productRef, variantId } = variantWrite.value;
      return (
        item.entityKind === 'VARIANT' &&
        item.variantId === variantId &&
        sameRef(item.product.productRef, productRef) &&
        item.product.variants.some((variant) => variant.variantRef.resourceId === variantId)
      );
    }
    return item.entityKind === 'PRODUCT' && sameRef(item.product.productRef, target);
  },
);

const priceOutcome = (input: SymmyEffectAdapterInput, outcome: string): SymmyExecutionOutcome =>
  Match.value(outcome).pipe(
    Match.whenOr('CREATED', 'REVISED', 'PRICE_REVISION_CREATED', () => safeOutcome(input, 'accepted_change')),
    Match.whenOr('REUSED', 'UNCHANGED', 'PRICE_REVISION_UNCHANGED', () => safeOutcome(input, 'accepted_no_change')),
    Match.when('CONFLICT', () => safeOutcome(input, 'conflict')),
    Match.when('EFFECTIVE_TIME_INVALID', () => safeOutcome(input, 'invalid')),
    Match.orElse(() => safeOutcome(input, 'unresolved')),
  );

type PriceReviseIntent = Extract<SymmyCatalogPricingInventoryIntent, { readonly _tag: 'PriceRevise' }>;

const acknowledgementRequired = Schema.Struct({
  acknowledgement: PriceScheduleAcknowledgementSchema,
  code: Schema.Literal('price_schedule_acknowledgement_required'),
});
const alreadyCommitted = Schema.Struct({ code: Schema.Literal('action_already_committed') });
const commitUncertain = Schema.Struct({ resolution: Schema.Literal('RESOLVE_COMMIT') });

/**
 * Pricing asks to have the scheduled revisions acknowledged before the amount in force changes over them. The ERP's
 * current amount leaves them as they are, so it is confirmed at once, under its own Idempotency-Key: the first key
 * keeps answering with the same acknowledgement, so a retry sends the same confirmation again.
 */
const reviseAcknowledged = Effect.fn('SymmyOwnerAdapters.reviseAcknowledged')(function* reviseAcknowledged(
  input: SymmyEffectAdapterInput,
  intent: PriceReviseIntent,
  acknowledgement: typeof PriceScheduleAcknowledgementSchema.Type,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  if (intent.payload.intent !== 'VALUE_ONLY_CURRENT') {
    return safeOutcome(input, 'unresolved');
  }
  // The acknowledgement carries the period, so the two never travel together.
  const { effectiveFrom: _acknowledged, ...payload } = intent.payload;
  const wire = yield* freshGateway(input, contract, false, crypto);
  return yield* executeRevisePriceWithAuthorization(
    { ...payload, acknowledgement, monetaryAmount: acknowledgement.intendedMonetaryAmount },
    wire.credential,
    wire.requestCorrelation,
    { ...wire.options, idempotencyKey: `${input.effect.ref.effectId}:acknowledged` },
  ).pipe(
    Effect.map((result) =>
      'outcome' in result ? priceOutcome(input, result.outcome) : safeOutcome(input, 'unresolved'),
    ),
    // The confirmation committed and only its answer was lost.
    Effect.catchIf(Schema.is(alreadyCommitted), () => Effect.succeed(safeOutcome(input, 'accepted_change'))),
    Effect.catchIf(Schema.is(commitUncertain), () => Effect.fail(symmyJobWorkerUnavailable())),
    Effect.catchIf(
      (error) => Schema.is(problemStatus)(error) && error.status === 409,
      () => Effect.succeed(safeOutcome(input, 'conflict')),
    ),
  );
});

const recoveryOutcome = Effect.fn('SymmyOwnerAdapters.recoveryOutcome')(function* recover(
  input: SymmyEffectAdapterInput,
  requestIntent: SymmyCatalogPricingInventoryIntent,
  wire: GatewayAttempt,
  invocationId: string,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { credential, options, requestCorrelation } = wire;
  const catalogRequest = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ invocationId: ProductActionInvocationIdSchema }),
  )({ invocationId }).pipe(Effect.mapError(symmyJobWorkerUnavailable));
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
      CatalogBindInitialVariantSource: Effect.fn('SymmyOwnerAdapters.CatalogBindInitialVariantSource')(
        function* CatalogBindInitialVariantSource() {
          const result = yield* executeBindInitialVariantSourceRecoveryWithAuthorization(
            catalogRequest,
            credential,
            requestCorrelation,
            options,
          ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
          yield* captureBoundProduct(input, result);
          return initialVariantBindingOutcome(input, result);
        },
      ),
      CatalogConfirmGtin: Effect.fn('SymmyOwnerAdapters.recoverConfirmGtin')(function* recoverConfirmGtin({ payload }) {
        const result = yield* executeConfirmGtinRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return result.revision === payload.expectedRevision + 1
          ? safeOutcome(input, 'accepted_change')
          : safeOutcome(input, 'unresolved');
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
      CatalogCreateProduct: Effect.fn('SymmyOwnerAdapters.CatalogCreateProduct')(function* CatalogCreateProduct() {
        const result = yield* executeCreateProductRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        const businessOriginalCreateId = yield* captureCreatedProduct(input, result, contract, crypto, invocationId);
        if (Option.isNone(businessOriginalCreateId)) {
          return safeOutcome(input, 'unresolved');
        }
        return createdSourceOutcome(input, invocationId, businessOriginalCreateId.value);
      }),
      CatalogCreateProductUnit: Effect.fn('SymmyOwnerAdapters.recoverUnitCreate')(function* recoverUnit({ payload }) {
        const result = yield* executeCreateProductUnitRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return sameRef(result.unit, payload.unitRef)
          ? safeOutcome(input, 'accepted_change')
          : safeOutcome(input, 'unresolved');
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
      CatalogReactivateProduct: Effect.fn('SymmyOwnerAdapters.recoverReactivateProduct')(function* recoverProduct() {
        yield* executeReactivateProductRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return safeOutcome(input, 'accepted_change');
      }),
      CatalogReactivateVariant: Effect.fn('SymmyOwnerAdapters.recoverReactivateVariant')(function* recoverVariant() {
        yield* executeReactivateVariantRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return safeOutcome(input, 'accepted_change');
      }),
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
      CatalogRemoveVariantLocalizedFacts: Effect.fn('SymmyOwnerAdapters.recoverVariantTextRemoval')(
        function* recoverTextRemoval() {
          const result = yield* executeRemoveVariantLocalizedFactsRecoveryWithAuthorization(
            catalogRequest,
            credential,
            requestCorrelation,
            options,
          ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
          return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
        },
      ),
      CatalogRetireGtin: Effect.fn('SymmyOwnerAdapters.recoverRetireGtin')(function* recoverRetire({ payload }) {
        const result = yield* executeRetireGtinRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return result.revision === payload.expectedRevision + 1
          ? safeOutcome(input, 'accepted_change')
          : safeOutcome(input, 'unresolved');
      }),
      CatalogRetireProduct: Effect.fn('SymmyOwnerAdapters.recoverRetireProduct')(function* recoverRetiredProduct() {
        yield* executeRetireProductRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return safeOutcome(input, 'accepted_change');
      }),
      CatalogRetireVariant: Effect.fn('SymmyOwnerAdapters.recoverRetireVariant')(function* recoverRetiredVariant() {
        yield* executeRetireVariantRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        return safeOutcome(input, 'accepted_change');
      }),
      CatalogSetProductCategories: Effect.fn('SymmyOwnerAdapters.recoverCategorySet')(function* recoverSet({
        payload,
      }) {
        const result = yield* executeSetProductCategoryAssignmentsRecoveryWithAuthorization(
          catalogRequest,
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        if (!sameRef(result.productRef, payload.productRef)) {
          return yield* symmyJobWorkerUnavailable();
        }
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogSetProductSupplementaryFacts: Effect.fn('SymmyOwnerAdapters.recoverSupplementaryFacts')(
        function* recoverSupplementary() {
          const result = yield* executeSetProductSupplementaryFactsRecoveryWithAuthorization(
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
      PriceGroupKeep: () => Effect.fail(symmyJobWorkerInvalid()),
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
      PriceKeep: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceRevise: Effect.fn('SymmyOwnerAdapters.PriceRevise')(function* PriceRevise(intent) {
        const result = yield* executePriceSourceResultLookupWithAuthorization(
          { actionInvocationId: invocationId },
          credential,
          requestCorrelation,
          options,
        ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
        if (result.outcome !== 'PRICE_ACTION_RESULT_FOUND') {
          return yield* symmyJobWorkerUnavailable();
        }
        // The first call of a change over a scheduled price only answered with what to acknowledge.
        return 'acknowledgement' in result.result && input.canExecuteNewEffects
          ? yield* reviseAcknowledged(input, intent, result.result.acknowledgement, contract, crypto).pipe(
              Effect.mapError(symmyJobWorkerUnavailable),
            )
          : priceOutcome(input, result.result.outcome);
      }),
    }),
    Match.exhaustive,
  );
});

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
      CatalogBindInitialVariantSource: () => catalog,
      CatalogConfirmGtin: () => catalog,
      CatalogCorrectProduct: () => catalog,
      CatalogCreateProduct: () => catalog,
      CatalogCreateProductUnit: () => catalog,
      CatalogCreateVariant: () => catalog,
      CatalogCreateVariantFromProductEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogProductDependentEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReactivateProduct: () => catalog,
      CatalogReactivateVariant: () => catalog,
      CatalogReadinessAxes: () => catalog,
      CatalogReadinessConfirm: () => catalog,
      CatalogReadinessName: () => catalog,
      CatalogReadinessUnit: () => catalog,
      CatalogReadinessUntyped: () => catalog,
      CatalogRemoveVariantLocalizedFacts: () => catalog,
      CatalogRetireGtin: () => catalog,
      CatalogRetireProduct: () => catalog,
      CatalogRetireVariant: () => catalog,
      CatalogSetProductCategories: () => catalog,
      CatalogSetProductSupplementaryFacts: () => catalog,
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
      PriceGroupKeep: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupRevise: () => group,
      PriceKeep: () => Effect.fail(symmyJobWorkerInvalid()),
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
      CatalogBindInitialVariantSource: Effect.fn('SymmyOwnerAdapters.CatalogBindInitialVariantSource')(
        function* CatalogBindInitialVariantSource(intent) {
          const result = yield* executeBindInitialVariantSourceWithAuthorization(
            intent.payload,
            credential,
            requestCorrelation,
            options,
          );
          if (!('variantId' in result)) {
            return safeOutcome(input, 'unresolved');
          }
          yield* captureBoundProduct(input, result);
          return initialVariantBindingOutcome(input, result);
        },
      ),
      CatalogConfirmGtin: Effect.fn('SymmyOwnerAdapters.confirmGtin')(function* confirmGtin({ payload: candidate }) {
        const payload = yield* Schema.decodeUnknownEffect(ConfirmGtinPayloadSchema)(candidate).pipe(
          Effect.mapError(symmyJobWorkerInvalid),
        );
        const readWire = yield* freshGateway(
          input,
          {
            ...contract,
            recoveryDeclarationKey: 'commerce.catalog.gtin-current.read',
            recoveryEntrypointKey: 'commerce.catalog.api.gtin-current',
          },
          true,
          crypto,
        );
        const current = yield* executeGtinCurrentWithAuthorization(
          { code: payload.code },
          readWire.credential,
          readWire.requestCorrelation,
          readWire.options,
        ).pipe(
          Effect.map(Option.some),
          Effect.catch((error) =>
            Schema.is(
              Schema.Struct({
                status: Schema.Literal(404),
                type: Schema.Literal('https://ontos.dev/problems/read-not-found'),
              }),
            )(error)
              ? Effect.succeed(Option.none())
              : Effect.fail(error),
          ),
        );
        const retired = Option.exists(
          current,
          ({ revision, state }) => state === 'RETIRED' && revision === payload.expectedRevision,
        );
        if (Option.isSome(current) && !retired) {
          const existing = current.value;
          if (existing.code !== payload.code) {
            return safeOutcome(input, 'unavailable');
          }
          const sameTarget =
            existing.state === 'CONFIRMED' &&
            existing.target.kind === 'VARIANT' &&
            payload.target.kind === 'VARIANT' &&
            existing.target.tenantId === payload.target.tenantId &&
            existing.target.variantId === payload.target.variantId;
          if (!sameTarget) {
            return safeOutcome(input, 'conflict');
          }
          if (!existing.targetEligible) {
            return safeOutcome(input, 'unresolved');
          }
          return safeOutcome(input, 'accepted_no_change');
        }
        const result = yield* executeConfirmGtinWithAuthorization(payload, credential, requestCorrelation, options);
        if (!('revision' in result) || result.revision !== payload.expectedRevision + 1) {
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
          const businessOriginalCreateId = yield* captureCreatedProduct(input, result, contract, crypto);
          if (Option.isNone(businessOriginalCreateId)) {
            return safeOutcome(input, 'unresolved');
          }
          return createdSourceOutcome(input, currentInvocationId, businessOriginalCreateId.value);
        },
      ),
      CatalogCreateProductUnit: Effect.fn('SymmyOwnerAdapters.createProductUnit')(function* createUnit({ payload }) {
        const result = yield* executeCreateProductUnitWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        return 'unit' in result ? safeOutcome(input, 'accepted_change') : safeOutcome(input, 'unresolved');
      }),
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
      CatalogReactivateProduct: Effect.fn('SymmyOwnerAdapters.reactivateProduct')(function* reactivate({ payload }) {
        const result = yield* executeReactivateProductWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        return 'product' in result ? safeOutcome(input, 'accepted_change') : safeOutcome(input, 'unresolved');
      }),
      CatalogReactivateVariant: Effect.fn('SymmyOwnerAdapters.reactivateVariant')(function* reactivate({ payload }) {
        const result = yield* executeReactivateVariantWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        return 'variant' in result ? safeOutcome(input, 'accepted_change') : safeOutcome(input, 'unresolved');
      }),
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
      CatalogRemoveVariantLocalizedFacts: Effect.fn('SymmyOwnerAdapters.removeVariantText')(function* removeText({
        payload,
      }) {
        const result = yield* executeRemoveVariantLocalizedFactsWithAuthorization(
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
      CatalogRetireGtin: Effect.fn('SymmyOwnerAdapters.retireGtin')(function* retireGtin({ payload }) {
        const result = yield* executeRetireGtinWithAuthorization(payload, credential, requestCorrelation, options);
        return 'revision' in result ? safeOutcome(input, 'accepted_change') : safeOutcome(input, 'unresolved');
      }),
      CatalogRetireProduct: Effect.fn('SymmyOwnerAdapters.retireProduct')(function* retire({ payload }) {
        const result = yield* executeRetireProductWithAuthorization(payload, credential, requestCorrelation, options);
        return 'product' in result ? safeOutcome(input, 'accepted_change') : safeOutcome(input, 'unresolved');
      }),
      CatalogRetireVariant: Effect.fn('SymmyOwnerAdapters.retireVariant')(function* retire({ payload }) {
        const result = yield* executeRetireVariantWithAuthorization(payload, credential, requestCorrelation, options);
        return 'variant' in result ? safeOutcome(input, 'accepted_change') : safeOutcome(input, 'unresolved');
      }),
      CatalogSetProductCategories: Effect.fn('SymmyOwnerAdapters.setCategories')(function* setCategories({ payload }) {
        const result = yield* executeSetProductCategoryAssignmentsWithAuthorization(
          payload,
          credential,
          requestCorrelation,
          options,
        );
        if (!('changed' in result)) {
          return safeOutcome(input, 'unresolved');
        }
        if (!sameRef(result.productRef, payload.productRef)) {
          return yield* symmyJobWorkerUnavailable();
        }
        return safeOutcome(input, result.changed ? 'accepted_change' : 'accepted_no_change');
      }),
      CatalogSetProductSupplementaryFacts: Effect.fn('SymmyOwnerAdapters.setSupplementaryFacts')(
        function* setSupplementaryFacts({ payload }) {
          const result = yield* executeSetProductSupplementaryFactsWithAuthorization(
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
            Effect.fn('SymmyOwnerAdapters.resolveCanonicalPriceReceipt')(function* resolveCanonicalPriceReceipt() {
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
        const recoveryWire = yield* freshRecoveryGateway(input, intent, contract, crypto, currentInvocationId);
        return yield* recoveryOutcome(input, intent, recoveryWire, currentInvocationId, contract, crypto);
      }),
      PriceGroupCreateAtCatalogHead: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupKeep: () => Effect.fail(symmyJobWorkerInvalid()),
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
      PriceKeep: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceRevise: Effect.fn('SymmyOwnerAdapters.PriceRevise')(function* PriceRevise(intent) {
        return yield* executeRevisePriceWithAuthorization(intent.payload, credential, requestCorrelation, options).pipe(
          Effect.map((result) =>
            'outcome' in result ? priceOutcome(input, result.outcome) : safeOutcome(input, 'unresolved'),
          ),
          Effect.catchIf(Schema.is(acknowledgementRequired), ({ acknowledgement }) =>
            reviseAcknowledged(input, intent, acknowledgement, contract, crypto),
          ),
        );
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
      CatalogCreateProductUnit: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.create-product-unit', CreateProductUnitPayloadSchema, payload),
      CatalogCreateVariant: ({ payload }) =>
        createVariantRequestIdentity(payload).pipe(
          Effect.map((identity) => computeActionRequestHash({ ...identity, principal: tenantPrincipal })),
        ),
      CatalogCreateVariantFromProductEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogProductDependentEffect: () => Effect.fail(symmyJobWorkerInvalid()),
      CatalogReactivateProduct: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.reactivate-product', ReactivateProductPayloadSchema, payload),
      CatalogReactivateVariant: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.reactivate-variant', ReactivateVariantPayloadSchema, payload),
      CatalogReadinessAxes: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.govern-variant-axes', GovernVariantAxesPayloadSchema, payload),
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
      CatalogRemoveVariantLocalizedFacts: ({ payload }) =>
        catalogReadinessHash(
          'commerce.catalog.remove-variant-localized-facts',
          RemoveVariantLocalizedFactsPayloadSchema,
          payload,
        ),
      CatalogRetireGtin: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.retire-gtin', RetireGtinPayloadSchema, payload),
      CatalogRetireProduct: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.retire-product', RetireProductPayloadSchema, payload),
      CatalogRetireVariant: ({ payload }) =>
        catalogReadinessHash('commerce.catalog.retire-variant', RetireVariantPayloadSchema, payload),
      CatalogSetProductCategories: ({ payload }) =>
        catalogReadinessHash(
          'commerce.catalog.set-product-category-assignments',
          SetProductCategoryAssignmentsPayloadSchema,
          payload,
        ),
      CatalogSetProductSupplementaryFacts: ({ payload }) =>
        catalogReadinessHash(
          'commerce.catalog.set-product-supplementary-facts',
          SetProductSupplementaryFactsPayloadSchema,
          payload,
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
      PriceGroupKeep: () => Effect.fail(symmyJobWorkerInvalid()),
      PriceGroupRevise: ({ payload }) =>
        prepareCreatePriceGroupDefinitionRevisionOriginalRequestIdentity(payload, tenantPrincipal).pipe(
          Effect.map((identity) => identity.requestHash),
        ),
      PriceKeep: () => Effect.fail(symmyJobWorkerInvalid()),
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

const listPriceWriteTag = Schema.Literals(['PriceDefine', 'PriceRevise']);

/** The price list a price is written to directly. The plan names it from the list the body names. */
const requestedPriceGroup = (requestIntent: SymmyCatalogPricingInventoryIntent) =>
  Match.value(requestIntent).pipe(
    Match.tag('PriceDefine', ({ payload }) => {
      const selector = payload.identityKey.priceGroupSelector;
      return selector.kind === 'PRICE_GROUP' ? Option.some(selector.priceGroupRef) : Option.none();
    }),
    Match.tag('PriceRevise', ({ identity }) => heldPriceGroup(identity)),
    Match.orElse(() => Option.none()),
  );

/**
 * What Pricing holds now under the identity of a planned price, or none when it holds no such price. An answer Pricing
 * declares retryable is a failed read, not an absent price.
 */
const readHeldPrice = Effect.fn('SymmyOwnerAdapters.readHeldPrice')(function* readHeld(
  input: SymmyEffectAdapterInput,
  identityKey: PriceIdentityKey,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const wire = yield* freshGateway(
    input,
    {
      ...contract,
      recoveryDeclarationKey: 'commerce.pricing.current-prices-by-identity.read',
      recoveryEntrypointKey: 'commerce.pricing.api.current-prices-by-identity',
    },
    true,
    crypto,
  );
  const { results } = yield* executeCurrentPricesByIdentityWithAuthorization(
    { keys: [identityKey] },
    wire.credential,
    wire.requestCorrelation,
    wire.options,
  ).pipe(Effect.mapError(symmyJobWorkerUnavailable));
  const [result] = results;
  if (result === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  return result.outcome === 'ABSENT' ? Option.none<SymmyHeldPrice>() : Option.some(result);
});

const sourceAssociationPageSize = 100;
/**
 * Whether Price Group Catalog holds the group as a list this route's source created: an association with the
 * issuer, namespace and source route of the price. The pages are read in order until the group is found.
 */
const sourceCreatedPriceGroup = Effect.fn('SymmyOwnerAdapters.sourceCreatedPriceGroup')(function* sourceCreatedGroup(
  input: SymmyEffectAdapterInput,
  priceGroupRef: Parameters<typeof sameRef>[0],
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { record } = input.effect.ref.occurrence;
  const groupContract = {
    ...contract,
    ...sourceAssociationsRead,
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
    return [
      [page],
      page.associations.length === 0 || next >= page.count ? Option.none<number>() : Option.some(next),
    ] as const;
  });
  const found = yield* Stream.paginate(0, readPage).pipe(
    Stream.filter(({ associations }) =>
      associations.some((association) => sameRef(association.priceGroupRef, priceGroupRef)),
    ),
    Stream.runHead,
  );
  return Option.isSome(found);
});

const priceGroupDependency = (intent: SymmyPinnedEffect['intent']) =>
  Match.value(intent).pipe(
    Match.tag('PriceDefineFromGroupEffect', (selected) => Option.some(selected)),
    Match.orElse(() => Option.none()),
  );

/** The admitted command of the effect, before the adapter resolved what it could not know at admission. */
const admittedIntent = (input: SymmyEffectAdapterInput) =>
  input.acceptedPlan?.items
    .find((item) => item.itemId === input.effect.itemId)
    ?.effects.find((effect) => effect.ref.effectId === input.effect.ref.effectId)?.intent;

/**
 * A price written straight to a list that exists, on either price route, goes only to a list this route's own
 * source created. A REVISE additionally needs Pricing to hold that price under that same list.
 */
const verifyBatchPriceGroup = Effect.fn('SymmyOwnerAdapters.verifyBatchPriceGroup')(function* batchPriceGroup(
  input: SymmyEffectAdapterInput,
  requestIntent: SymmyCatalogPricingInventoryIntent,
  originalEffect: SymmyPinnedEffect,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  if (
    (input.routeKey !== 'priceListPricesBatch' && input.routeKey !== 'priceListsBatchUpsert') ||
    !Schema.is(listPriceWriteTag)(requestIntent._tag) ||
    // A price under a list its own job creates is proven against that create instead.
    Option.isSome(priceGroupDependency(originalEffect.intent)) ||
    Option.isSome(priceGroupDependency(admittedIntent(input)))
  ) {
    return true;
  }
  const requested = requestedPriceGroup(requestIntent);
  if (Option.isNone(requested) || requested.value.tenantId !== input.effect.ref.occurrence.record.route.tenantId) {
    return false;
  }
  const revised = Match.value(requestIntent).pipe(
    Match.tag('PriceRevise', (intent) => Option.some(intent)),
    Match.orElse(() => Option.none<PriceReviseIntent>()),
  );
  if (Option.isSome(revised)) {
    const { identity, payload } = revised.value;
    const held = yield* readHeldPrice(input, identity, contract, crypto);
    if (Option.isNone(held) || !sameRef(held.value.priceRef, payload.priceRef)) {
      return false;
    }
  }
  return yield* sourceCreatedPriceGroup(input, requested.value, contract, crypto);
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

const readCreatedPriceGroup = Effect.fn('SymmyOwnerAdapters.readCreatedPriceGroup')(function* readCreatedGroup(
  input: SymmyEffectAdapterInput,
  intent: PriceFromGroupIntent,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { receipt, source } = yield* requireCreatedGroupDependency(input, intent);
  const wire = yield* freshGateway(input, { ...contract, ...sourceAssociationsRead }, true, crypto);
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
  if (
    bound.count !== 1 ||
    bound.associations.length !== 1 ||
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
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const requestIntent = yield* Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryIntentSchema)(
    input.effect.intent,
  ).pipe(Effect.mapError(symmyJobWorkerInvalid));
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
          expectedCatalogRevision: yield* readCatalogHead(input, contract, crypto),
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
        const priceGroupRef = yield* readCreatedPriceGroup(input, intent, contract, crypto);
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

const verifyPriceListDependency = Effect.fn('SymmyOwnerAdapters.verifyPriceListDependency')(function* verifyDependency(
  input: SymmyEffectAdapterInput,
  originalEffect: SymmyPinnedEffect,
  intent: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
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
  // A resumed materialized command must still prove that its original admitted intent named that parent. One
  // that named none writes to a list that existed, which `verifyBatchPriceGroup` proved.
  const dependency = priceGroupDependency(admittedIntent(input));
  if (Option.isNone(dependency)) {
    return true;
  }
  const priceGroupRef = yield* readCreatedPriceGroup(input, dependency.value, contract, crypto);
  return sameRef(priceGroupRef, requestedGroup.value);
});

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
const priceReviseRefusalStatus = (error: typeof problemStatus.Type): 'invalid' | 'unresolved' =>
  Schema.is(Schema.Struct({ code: heldPriceReviseCode }))(error) ? 'unresolved' : 'invalid';

const gtinRefusalStatus = (error: typeof problemStatus.Type): 'invalid' | 'unresolved' | null => {
  if (error.status === 400) {
    return 'invalid';
  }
  if (error.status === 422) {
    return 'unresolved';
  }
  return null;
};

const nativeAbsentOrHeldStatus = (intent: SymmyCatalogPricingInventoryIntent, error: typeof problemStatus.Type) =>
  Match.value(intent).pipe(
    Match.tag('CatalogConfirmGtin', 'CatalogRetireGtin', () => gtinRefusalStatus(error)),
    Match.tag('CatalogAddProductCategoryAssignment', 'CatalogSetProductCategories', () =>
      error.status === 404 ? ('unresolved' as const) : null,
    ),
    Match.tag('PriceRevise', () =>
      error.status === 404 || error.status === 422 ? priceReviseRefusalStatus(error) : null,
    ),
    Match.orElse(() => null),
  );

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
  if (Schema.is(problemStatus)(error) && (error.status === 401 || error.status === 403)) {
    return safeOutcome(input, 'denied');
  }
  if (
    Schema.is(problemStatus)(error) &&
    (error.status === 400 || error.status === 422) &&
    (Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[15])(intent) ||
      (input.effect.effectKey === readinessActivateKey &&
        Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[2])(intent)) ||
      Schema.is(refusablePayloadSchema)(intent))
  ) {
    return safeOutcome(input, 'invalid');
  }
  if (Schema.is(problemStatus)(error) && error.status === 409) {
    if (
      Schema.is(SymmyCatalogPricingInventoryIntentSchema.members[16])(intent) &&
      Schema.is(GovernVariantAxesActionConflictProblemSchema)(error)
    ) {
      yield* Effect.logInfo('Symmy native owner refusal', {
        code: error.code,
        effectId: input.effect.ref.effectId,
        operation: contract.tag,
      }).pipe(Effect.ignoreCause);
    }
    return safeOutcome(input, 'conflict');
  }
  if (Schema.is(problemStatus)(error)) {
    const status = nativeAbsentOrHeldStatus(intent, error);
    if (status !== null) {
      return safeOutcome(input, status);
    }
  }
  return yield* symmyJobWorkerUnavailable(error);
});

const preDispatchStage = Schema.Literals([
  'product-dependency',
  'group-dependency',
  'provisioning-validation',
  'intent-validation',
  'kept-validation',
  'batch-price-group',
  'price-list-dependency',
  'target-validation',
  'fresh-gateway',
  'machine-context',
  'request-hash',
  'request-identity',
  'record-owner-request',
]);

/**
 * Whether the list a keep verdict was reached on still has the same definition in force and the same latest stated
 * one. An unanswered read is a failed read, not a moved list.
 */
const keptListOutcome = Effect.fn('SymmyOwnerAdapters.keptList')(function* keptList(
  input: SymmyEffectAdapterInput,
  intent: Extract<SymmyCatalogPricingInventoryIntent, { readonly _tag: 'PriceGroupKeep' }>,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  if (intent.verdict === 'CONFLICT') {
    return safeOutcome(input, 'conflict');
  }
  const source = intent.sourceCorrelation;
  if (source === undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const wire = yield* freshGateway(input, { ...contract, ...sourceAssociationsRead }, true, crypto);
  const page = yield* executePriceGroupSourceAssociationsWithAuthorization(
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
  const [association] = page.associations;
  const group = association?.group;
  if (association === undefined || group === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  return safeOutcome(
    input,
    sameRef(association.priceGroupRef, intent.priceGroupRef) &&
      group.definition.definitionRevisionId === intent.definitionRevisionId &&
      (group.upcoming ?? group.definition).definitionRevisionId === intent.latestDefinitionRevisionId
      ? 'accepted_no_change'
      : 'conflict',
  );
});

/**
 * A list or a price nothing is written to is answered here, on the revision adapter it is planned for. Both were
 * compared with what the owners held when the request arrived, so each is unchanged only while the owner still holds
 * that revision; one another request moved meanwhile is a conflict, as a write fenced on the outdated one would be.
 */
const keptOutcome = Effect.fn('SymmyOwnerAdapters.keptOutcome')(function* kept(
  input: SymmyEffectAdapterInput,
  intent: SymmyCatalogPricingInventoryIntent,
  contract: AdapterContract,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const none = Effect.succeed(Option.none<SymmyExecutionOutcome>());
  if (!input.canExecuteNewEffects) {
    return yield* none;
  }
  return yield* Match.value(intent).pipe(
    Match.tag('PriceGroupKeep', (list) =>
      contract.tag === 'PriceGroupRevise'
        ? keptListOutcome(input, list, contract, crypto).pipe(Effect.map(Option.some))
        : none,
    ),
    Match.tag('PriceKeep', ({ identity, priceRef, revisionId }) =>
      contract.tag === 'PriceRevise'
        ? readHeldPrice(input, identity, contract, crypto).pipe(
            Effect.map((held) => {
              const revisions = Option.match(held, {
                onNone: () => [],
                onSome: (price) => [...(price.outcome === 'CURRENT' ? [price.current] : []), ...price.future],
              });
              return Option.some(
                safeOutcome(
                  input,
                  Option.isSome(held) &&
                    sameRef(held.value.priceRef, priceRef) &&
                    revisions.some(({ definition }) => definition.revision.revisionId === revisionId)
                    ? 'accepted_no_change'
                    : 'conflict',
                ),
              );
            }),
          )
        : none,
    ),
    Match.orElse(() => none),
  );
});

const makeAdapter = (contract: AdapterContract, crypto: SecureRandom.SecureRandom['Service']): SymmyEffectAdapter => ({
  execute: Effect.fn('SymmyOwnerAdapters.execute')(function* execute(originalInput) {
    const invalidCandidate = yield* preflightDependentGtin(originalInput);
    if (Option.isSome(invalidCandidate)) {
      return invalidCandidate.value;
    }
    const observe = <A, E, R>(stage: typeof preDispatchStage.Type, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.onExit((exit) =>
          Effect.logInfo('Symmy owner pre-dispatch stage', {
            effectId: originalInput.effect.ref.effectId,
            operation: contract.tag,
            stage,
            status: Exit.isSuccess(exit) ? 'succeeded' : 'failed',
          }).pipe(Effect.ignoreCause),
        ),
      );
    const productInput = yield* observe(
      'product-dependency',
      resolveProductDependency(originalInput, contract, crypto),
    );
    const input = yield* observe('group-dependency', resolveGroupDependency(productInput, contract, crypto));
    yield* observe('provisioning-validation', validateProvisioningResolution(input));
    const intent = yield* observe('intent-validation', checkedIntent(input));
    const kept = yield* observe('kept-validation', keptOutcome(input, intent, contract, crypto));
    if (Option.isSome(kept)) {
      return kept.value;
    }
    if (!Schema.is(Schema.Literal(contract.tag))(intent._tag)) {
      return yield* symmyJobWorkerInvalid();
    }
    if (!input.canExecuteNewEffects) {
      return yield* symmyJobWorkerInvalid();
    }
    if (Schema.is(Schema.TaggedStruct('CatalogConfirmGtin', {}))(intent)) {
      if (!Schema.is(ValidGtinCodeSchema)(intent.payload.code)) {
        return safeOutcome(input, 'invalid');
      }
      if (input.legalEntityId === undefined) {
        return { owner: catalogModuleId, reason: 'missing_context', status: 'unsupported' } as const;
      }
    }
    const batchGroupMatches = yield* observe(
      'batch-price-group',
      verifyBatchPriceGroup(input, intent, originalInput.effect, contract, crypto),
    );
    if (
      !batchGroupMatches ||
      !(yield* observe(
        'price-list-dependency',
        verifyPriceListDependency(input, originalInput.effect, intent, contract, crypto),
      ))
    ) {
      return safeOutcome(input, 'unresolved');
    }
    const boundTarget = yield* observe(
      'target-validation',
      verifyExistingCatalogTarget(input, intent, contract, crypto),
    );
    if (!boundTarget) {
      return safeOutcome(input, 'unresolved');
    }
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
        Schema.is(
          Schema.Literals([
            'CatalogConfirmGtin',
            'CatalogCreateProduct',
            'CatalogCreateVariant',
            'PriceDefine',
            'PriceGroupCreate',
            'PriceGroupRevise',
          ]),
        )(intent._tag)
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
    yield* validateProvisioningResolution(originalInput);
    const original = yield* readOriginalOwnerAttempt(originalInput);
    if (original.status !== 'committed') {
      return original;
    }
    const productInput = yield* resolveProductDependency(originalInput, contract, crypto);
    const input = yield* resolveGroupDependency(productInput, contract, crypto);
    yield* validateProvisioningResolution(input);
    const intent = yield* checkedIntent(input);
    if (!Schema.is(Schema.Literal(contract.tag))(intent._tag)) {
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
});

export const makeSymmyCatalogPricingInventoryAdapters = Effect.gen(function* makeOwnerAdapters() {
  const crypto = yield* SecureRandom.SecureRandom;
  return symmyCatalogPricingInventoryContracts.map((contract) => makeAdapter(contract, crypto));
});

export class SymmyCatalogPricingInventoryAdapters extends Context.Service<
  SymmyCatalogPricingInventoryAdapters,
  { readonly adapters: readonly SymmyEffectAdapter[] }
>()('@app/symmy-integration/services/symmy-catalog-pricing-inventory-adapters/SymmyCatalogPricingInventoryAdapters') {}

export const SymmyCatalogPricingInventoryAdaptersLive = Layer.effect(
  SymmyCatalogPricingInventoryAdapters,
  makeSymmyCatalogPricingInventoryAdapters.pipe(Effect.map((adapters) => ({ adapters }))),
);
