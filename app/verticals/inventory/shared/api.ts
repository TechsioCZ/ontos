import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { identity } from 'effect';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';

// <generated-governed-http-api-imports>
import { CatalogToStockBindingResolutionApi } from './apis/catalog-to-stock-binding-resolution.ts';
import { CatalogVariantOnHandPageApi } from './apis/catalog-variant-on-hand-page.ts';
import { ChangeStockSharingEligibilityActionApi } from './apis/change-stock-sharing-eligibility-action.ts';
import { CommitmentProtectionVerificationApi } from './apis/commitment-protection-verification.ts';
import { CompensateInventoryPreCommitActionApi } from './apis/compensate-inventory-pre-commit-action.ts';
import { CorrectCatalogToStockBindingActionApi } from './apis/correct-catalog-to-stock-binding-action.ts';
import { CorrectExternalStockCorrelationActionApi } from './apis/correct-external-stock-correlation-action.ts';
import { CorrectStockPositionActionApi } from './apis/correct-stock-position-action.ts';
import { CreateInventoryReservationActionApi } from './apis/create-inventory-reservation-action.ts';
import { CreateStockLocationActionApi } from './apis/create-stock-location-action.ts';
import { CurrentRelevantStockPositionSetApi } from './apis/current-relevant-stock-position-set.ts';
import { CurrentStockEvidenceForAvailabilityApi } from './apis/current-stock-evidence-for-availability.ts';
import { DefineSourceProvisioningPolicyActionApi } from './apis/define-source-provisioning-policy-action.ts';
import { EndCatalogToStockBindingActionApi } from './apis/end-catalog-to-stock-binding-action.ts';
import { EndExternalStockCorrelationActionApi } from './apis/end-external-stock-correlation-action.ts';
import { EndStockSharingEligibilityActionApi } from './apis/end-stock-sharing-eligibility-action.ts';
import { EstablishCatalogToStockBindingActionApi } from './apis/establish-catalog-to-stock-binding-action.ts';
import { EstablishCommitmentProtectionActionApi } from './apis/establish-commitment-protection-action.ts';
import { EstablishExternalStockCorrelationActionApi } from './apis/establish-external-stock-correlation-action.ts';
import { EstablishStockPositionActionApi } from './apis/establish-stock-position-action.ts';
import { EstablishStockSharingEligibilityActionApi } from './apis/establish-stock-sharing-eligibility-action.ts';
import { GrantStaffStockSourceAuthorityActionApi } from './apis/grant-staff-stock-source-authority-action.ts';
import { ImportSourceAssertionActionApi } from './apis/import-source-assertion-action.ts';
import { InventoryBackendConfigurationCurrentApi } from '@app/inventory-contracts/inventory-backend-configuration-current';
import { InventoryEffectOutcomeApi } from './apis/inventory-effect-outcome.ts';
import { InventoryReconciliationEvidenceApi } from './apis/inventory-reconciliation-evidence.ts';
import { InventoryReservationDetailApi } from './apis/inventory-reservation-detail.ts';
import { InventorySourceConflictDetailApi } from './apis/inventory-source-conflict-detail.ts';
import { InventorySourceImportReceiptApi } from './apis/inventory-source-import-receipt.ts';
import { ProvisionSourceStockItemActionApi } from './apis/provision-source-stock-item-action.ts';
import { ProvisionSourceStockItemsBulkActionApi } from './apis/provision-source-stock-items-bulk-action.ts';
import { RecordOpeningCountActionApi } from './apis/record-opening-count-action.ts';
import { RecoverInventoryEffectActionApi } from './apis/recover-inventory-effect-action.ts';
import { RegisterStockItemActionApi } from './apis/register-stock-item-action.ts';
import { ReleaseInventoryReservationActionApi } from './apis/release-inventory-reservation-action.ts';
import { ReservationConfirmationVerificationApi } from './apis/reservation-confirmation-verification.ts';
import { ResolveInventorySourceConflictActionApi } from './apis/resolve-inventory-source-conflict-action.ts';
import { SelectInventoryBackendActionApi } from './apis/select-inventory-backend-action.ts';
import { SourceStockItemProvisioningReceiptApi } from './apis/source-stock-item-provisioning-receipt.ts';
import { SourceStockPositionResolutionApi } from './apis/source-stock-position-resolution.ts';
import { StockIssueActionApi } from './apis/stock-issue-action.ts';
import { StockLocationDetailApi } from './apis/stock-location-detail.ts';
import { StockReceiptActionApi } from './apis/stock-receipt-action.ts';
import { StockSharingEligibilityResolutionApi } from './apis/stock-sharing-eligibility-resolution.ts';
import { StockSharingPositionPageApi } from './apis/stock-sharing-position-page.ts';
// </generated-governed-http-api-imports>

export const inventoryMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type InventoryMarker = typeof inventoryMarkerSchema.Type;

export const inventoryReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: inventoryMarkerSchema,
});
export type InventoryReadiness = typeof inventoryReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const inventoryFoundationApi = HttpApi.make('InventoryApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/inventory/readiness', { success: inventoryReadinessSchema }),
  ),
);
type GroupsOf<Api> = Api extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;

type InventoryApiGroups = GroupsOf<
  | typeof inventoryFoundationApi
  | typeof CatalogToStockBindingResolutionApi
  | typeof CatalogVariantOnHandPageApi
  | typeof ChangeStockSharingEligibilityActionApi
  | typeof CommitmentProtectionVerificationApi
  | typeof CompensateInventoryPreCommitActionApi
  | typeof CorrectCatalogToStockBindingActionApi
  | typeof CorrectExternalStockCorrelationActionApi
  | typeof CorrectStockPositionActionApi
  | typeof CreateInventoryReservationActionApi
  | typeof CreateStockLocationActionApi
  | typeof CurrentRelevantStockPositionSetApi
  | typeof CurrentStockEvidenceForAvailabilityApi
  | typeof DefineSourceProvisioningPolicyActionApi
  | typeof EndCatalogToStockBindingActionApi
  | typeof EndExternalStockCorrelationActionApi
  | typeof EndStockSharingEligibilityActionApi
  | typeof EstablishCatalogToStockBindingActionApi
  | typeof EstablishCommitmentProtectionActionApi
  | typeof EstablishExternalStockCorrelationActionApi
  | typeof EstablishStockPositionActionApi
  | typeof EstablishStockSharingEligibilityActionApi
  | typeof GrantStaffStockSourceAuthorityActionApi
  | typeof ImportSourceAssertionActionApi
  | typeof InventoryBackendConfigurationCurrentApi
  | typeof InventoryEffectOutcomeApi
  | typeof InventoryReconciliationEvidenceApi
  | typeof InventoryReservationDetailApi
  | typeof InventorySourceConflictDetailApi
  | typeof InventorySourceImportReceiptApi
  | typeof ProvisionSourceStockItemActionApi
  | typeof ProvisionSourceStockItemsBulkActionApi
  | typeof RecordOpeningCountActionApi
  | typeof RecoverInventoryEffectActionApi
  | typeof RegisterStockItemActionApi
  | typeof ReleaseInventoryReservationActionApi
  | typeof ReservationConfirmationVerificationApi
  | typeof ResolveInventorySourceConflictActionApi
  | typeof SelectInventoryBackendActionApi
  | typeof SourceStockItemProvisioningReceiptApi
  | typeof SourceStockPositionResolutionApi
  | typeof StockIssueActionApi
  | typeof StockLocationDetailApi
  | typeof StockReceiptActionApi
  | typeof StockSharingEligibilityResolutionApi
  | typeof StockSharingPositionPageApi
  | typeof OwnerActionApprovalApi
>;

type InventoryApi = HttpApi.HttpApi<'InventoryApi', InventoryApiGroups>;

export const inventoryApi: InventoryApi = HttpApi.make('InventoryApi')
  .addHttpApi(inventoryFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(CatalogToStockBindingResolutionApi)
  .addHttpApi(CatalogVariantOnHandPageApi)
  .addHttpApi(ChangeStockSharingEligibilityActionApi)
  .addHttpApi(CommitmentProtectionVerificationApi)
  .addHttpApi(CompensateInventoryPreCommitActionApi)
  .addHttpApi(CorrectCatalogToStockBindingActionApi)
  .addHttpApi(CorrectExternalStockCorrelationActionApi)
  .addHttpApi(CorrectStockPositionActionApi)
  .addHttpApi(CreateInventoryReservationActionApi)
  .addHttpApi(CreateStockLocationActionApi)
  .addHttpApi(CurrentRelevantStockPositionSetApi)
  .addHttpApi(CurrentStockEvidenceForAvailabilityApi)
  .addHttpApi(DefineSourceProvisioningPolicyActionApi)
  .addHttpApi(EndCatalogToStockBindingActionApi)
  .addHttpApi(EndExternalStockCorrelationActionApi)
  .addHttpApi(EndStockSharingEligibilityActionApi)
  .addHttpApi(EstablishCatalogToStockBindingActionApi)
  .addHttpApi(EstablishCommitmentProtectionActionApi)
  .addHttpApi(EstablishExternalStockCorrelationActionApi)
  .addHttpApi(EstablishStockPositionActionApi)
  .addHttpApi(EstablishStockSharingEligibilityActionApi)
  .addHttpApi(GrantStaffStockSourceAuthorityActionApi)
  .addHttpApi(ImportSourceAssertionActionApi)
  .addHttpApi(InventoryBackendConfigurationCurrentApi)
  .addHttpApi(InventoryEffectOutcomeApi)
  .addHttpApi(InventoryReconciliationEvidenceApi)
  .addHttpApi(InventoryReservationDetailApi)
  .addHttpApi(InventorySourceConflictDetailApi)
  .addHttpApi(InventorySourceImportReceiptApi)
  .addHttpApi(ProvisionSourceStockItemActionApi)
  .addHttpApi(ProvisionSourceStockItemsBulkActionApi)
  .addHttpApi(RecordOpeningCountActionApi)
  .addHttpApi(RecoverInventoryEffectActionApi)
  .addHttpApi(RegisterStockItemActionApi)
  .addHttpApi(ReleaseInventoryReservationActionApi)
  .addHttpApi(ReservationConfirmationVerificationApi)
  .addHttpApi(ResolveInventorySourceConflictActionApi)
  .addHttpApi(SelectInventoryBackendActionApi)
  .addHttpApi(SourceStockItemProvisioningReceiptApi)
  .addHttpApi(SourceStockPositionResolutionApi)
  .addHttpApi(StockIssueActionApi)
  .addHttpApi(StockLocationDetailApi)
  .addHttpApi(StockReceiptActionApi)
  .addHttpApi(StockSharingEligibilityResolutionApi)
  .addHttpApi(StockSharingPositionPageApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const inventoryOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'InventoryApi:inventory:readiness',
    routePath: '/inventory/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const inventoryApiContract = {
  apiPrefix: '/inventory-api',
  basePath: '/inventory-api/inventory',
  ownerId: 'inventory',
  readinessPath: '/inventory-api/inventory/readiness',
} as const;
