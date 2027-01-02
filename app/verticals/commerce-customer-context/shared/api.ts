import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { CustomerOwnConsentReadApi, CustomerOwnConsentUpdateApi } from './portal-auth/consent-api.ts';
import { CustomerOwnPasswordChangeApi } from './portal-auth/password-change-api.ts';
import { identity } from 'effect';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { CommercePortalAuthVerificationApi } from './portal-auth-verification.ts';
import { EnrollmentCommandRecoveryApi } from './enrollment-command-recovery-api.ts';
import { CommercePortalAuthEnrollmentApi } from './portal-auth/enrollment-api.ts';
import { CommercePortalAuthMfaApi } from './portal-auth/mfa-api.ts';
import { CommercePortalAuthRecoveryApi } from './portal-auth/recovery-api.ts';
import { CommercePortalAuthSessionApi } from './portal-auth/session-api.ts';
import { CommercePortalAuthStepUpApi } from './portal-auth/step-up-api.ts';
import { CustomerOwnProfileReadApi, CustomerOwnProfileUpdateApi } from './portal-auth/profile-api.ts';

// <generated-governed-http-api-imports>
import { AcceptCounterpartyAccessInvitationApi } from './invitation-acceptance/acceptance-api.ts';
import { AddSavedAddressActionApi } from './apis/add-saved-address-action.ts';
import { AdministerCommerceQuantityRuleActionApi } from './apis/administer-commerce-quantity-rule-action.ts';
import { AdministerPurchaseCurrencyPolicyActionApi } from './apis/administer-purchase-currency-policy-action.ts';
import { AdmitCustomerGroupMembershipSnapshotActionApi } from './apis/admit-customer-group-membership-snapshot-action.ts';
import { ApplyCustomerGroupMembershipSourceActionApi } from './apis/apply-customer-group-membership-source-action.ts';
import { ApproveB2bRegistrationActionApi } from './apis/approve-b2b-registration-action.ts';
import { ArchiveCustomerGroupActionApi } from './apis/archive-customer-group-action.ts';
import { ArchiveCustomerProfileActionApi } from './apis/archive-customer-profile-action.ts';
import { AssignConsentPortalRolesActionApi } from './apis/assign-consent-portal-roles-action.ts';
import { AssignCounterpartyPriceGroupActionApi } from './apis/assign-counterparty-price-group-action.ts';
import { AssignCustomerGroupActionApi } from './apis/assign-customer-group-action.ts';
import { AssignCustomerPriceGroupActionApi } from './apis/assign-customer-price-group-action.ts';
import { AssortmentRetailProfileCurrentApi } from '@app/commerce-customer-context-contracts/assortment-retail-profile-current';
import { AttributeGuestRetailCustomerActionApi } from './apis/attribute-guest-retail-customer-action.ts';
import { B2bDiscoveryCounterpartiesApi } from '@app/commerce-customer-context-contracts/b2b-discovery-counterparties';
import { B2bDiscoverySliceBasisApi } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis';
import { BindRetailPortalProfileActionApi } from './apis/bind-retail-portal-profile-action.ts';
import { BootstrapCounterpartyAccessAdministratorActionApi } from './apis/bootstrap-counterparty-access-administrator-action.ts';
import { ChangeCounterpartyPurchaseLimitActionApi } from './apis/change-counterparty-purchase-limit-action.ts';
import { ChangeCustomerPaymentTermsActionApi } from './apis/change-customer-payment-terms-action.ts';
import { ChangeCustomerProfileIcoActionApi } from './apis/change-customer-profile-ico-action.ts';
import { ChangeOrganizationCustomerProfileIcoActionApi } from './apis/change-organization-customer-profile-ico-action.ts';
import { ChangePrincipalPurchaseLimitOverrideActionApi } from './apis/change-principal-purchase-limit-override-action.ts';
import { ChangeRetailPaymentTermPreferenceActionApi } from './apis/change-retail-payment-term-preference-action.ts';
import { ClaimCounterpartyAccessInvitationActionApi } from './apis/claim-counterparty-access-invitation-action.ts';
import { ClaimPortalEnrollmentTransitionActionApi } from './apis/claim-portal-enrollment-transition-action.ts';
import { ClearDefaultBillingAddressActionApi } from './apis/clear-default-billing-address-action.ts';
import { ClearDefaultDeliveryDestinationActionApi } from './apis/clear-default-delivery-destination-action.ts';
import { CommerceQuantityPolicyCurrentApi } from './apis/commerce-quantity-policy-current.ts';
import { CommerceQuantityResolutionApi } from './apis/commerce-quantity-resolution.ts';
import { CompletePurchaseProposalBasisActionApi } from './apis/complete-purchase-proposal-basis-action.ts';
import { ConfigureCustomerSourceRouteActionApi } from './apis/configure-customer-source-route-action.ts';
import { ConsumeOrderPurchaseApprovalActionApi } from './apis/consume-order-purchase-approval-action.ts';
import { ConsumePurchaseApprovalActionApi } from './apis/consume-purchase-approval-action.ts';
import { CounterpartyAccessInvitationReadApi } from './apis/counterparty-access-invitation-read.ts';
import { CounterpartyAllCustomerArchiveApi } from './apis/counterparty-all-customer-archive.ts';
import { CounterpartyAllOrderHistoryApi } from './apis/counterparty-all-order-history.ts';
import { CounterpartyAllOrderHistoryDetailApi } from './apis/counterparty-all-order-history-detail.ts';
import { CounterpartyCommerceAccessCheckApi } from './apis/counterparty-commerce-access-check.ts';
import { CounterpartyCommerceAccessDetailApi } from './apis/counterparty-commerce-access-detail.ts';
import { CounterpartyCommerceAccessListApi } from './apis/counterparty-commerce-access-list.ts';
import { CounterpartyCustomerGroupMembershipsApi } from './apis/counterparty-customer-group-memberships.ts';
import { CounterpartyInvitationAssessmentApi } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import { CounterpartyInvitationHistoryVisibilityApi } from '@app/counterparty-invitation-contracts/counterparty-invitation-history-visibility';
import { CounterpartyInvitationReleaseApi } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import { CounterpartyOrderHistoryApi } from './apis/counterparty-order-history.ts';
import { CounterpartyOrderHistoryDetailApi } from './apis/counterparty-order-history-detail.ts';
import { CreateApprovalHierarchyActionApi } from './apis/create-approval-hierarchy-action.ts';
import { CreateCounterpartyAccessInvitationActionApi } from './apis/create-counterparty-access-invitation-action.ts';
import { CreateCounterpartyPurchasingProfileActionApi } from './apis/create-counterparty-purchasing-profile-action.ts';
import { CreateCounterpartyPurchasingProfilesBulkActionApi } from './apis/create-counterparty-purchasing-profiles-bulk-action.ts';
import { CreateCustomerGroupActionApi } from './apis/create-customer-group-action.ts';
import { CreatePurchaseProposalRevisionActionApi } from './apis/create-purchase-proposal-revision-action.ts';
import { CustomerArchiveApi } from './apis/customer-archive.ts';
import { CustomerChangeCommitApi } from './apis/customer-change-commit.ts';
import { CustomerGroupDefinitionSourceApi } from './apis/customer-group-definition-source.ts';
import { CustomerGroupDetailApi } from './apis/customer-group-detail.ts';
import { CustomerGroupHistoryApi } from './apis/customer-group-history.ts';
import { CustomerGroupMembersApi } from './apis/customer-group-members.ts';
import { CustomerGroupMembershipSourceReceiptApi } from './apis/customer-group-membership-source-receipt.ts';
import { CustomerImpersonationSessionsApi } from './apis/customer-impersonation-sessions.ts';
import { CustomerPaymentTermEntitlementReadApi } from './apis/customer-payment-term-entitlement-read.ts';
import { CustomerPortalAccountsApi } from './apis/customer-portal-accounts.ts';
import { CustomerPriceGroupAssignmentReadApi } from './apis/customer-price-group-assignment-read.ts';
import { CustomerPriceGroupAssignmentReceiptApi } from './apis/customer-price-group-assignment-receipt.ts';
import { CustomerPriceGroupResolutionApi } from './apis/customer-price-group-resolution.ts';
import { CustomerProfileExportPageApi } from './apis/customer-profile-export-page.ts';
import { CustomerProfileIcoApi } from './apis/customer-profile-ico.ts';
import { CustomerProfileIcoMigrationApi } from './apis/customer-profile-ico-migration.ts';
import { CustomerProfileOrganizationIcoFactsApi } from './apis/customer-profile-organization-ico-facts.ts';
import { CustomerProfileReadApi } from './apis/customer-profile-read.ts';
import { CustomerProfileSourceApi } from './apis/customer-profile-source.ts';
import { CustomerProfileSourceFactsApi } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { CustomerProfileSourcePageApi } from './apis/customer-profile-source-page.ts';
import { CustomerProfileSourcePartiesApi } from './apis/customer-profile-source-parties.ts';
import { CustomerProfileTradingGateApi } from './apis/customer-profile-trading-gate.ts';
import { CustomerPurchasingContextApi } from './apis/customer-purchasing-context.ts';
import { CustomerRecordVisibilityApi } from './apis/customer-record-visibility.ts';
import { CustomerSourceRouteApi } from './apis/customer-source-route.ts';
import { DecidePurchaseApprovalRequestActionApi } from './apis/decide-purchase-approval-request-action.ts';
import { DeliveryDestinationResolutionApi } from '@app/commerce-customer-context-contracts/delivery-destination-resolution';
import { EffectiveCustomerGroupMembershipsApi } from './apis/effective-customer-group-memberships.ts';
import { EffectiveCustomerGroupMembershipSetV1Api } from './apis/effective-customer-group-membership-set-v1.ts';
import { EndReconciliationAddressFactsActionApi } from './apis/end-reconciliation-address-facts-action.ts';
import { EndReconciliationPaymentTermActionApi } from './apis/end-reconciliation-payment-term-action.ts';
import { EnsureRetailCustomerProfileActionApi } from './apis/ensure-retail-customer-profile-action.ts';
import { EnsureRetailCustomerProfilesBulkActionApi } from './apis/ensure-retail-customer-profiles-bulk-action.ts';
import { ExecutePrivacyMeasureActionApi } from './apis/execute-privacy-measure-action.ts';
import { GrantCounterpartyCommerceAccessActionApi } from './apis/grant-counterparty-commerce-access-action.ts';
import { GrantRetailPortalPermissionActionApi } from './apis/grant-retail-portal-permission-action.ts';
import { GuestAttributionStatusApi } from './apis/guest-attribution-status.ts';
import { GuestDiscoverySliceBasisApi } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { GuestPaymentTermsResolutionApi } from './apis/guest-payment-terms-resolution.ts';
import { GuestStorefrontDiscoveryContextApi } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { InventoryQualifiedContextApi } from '@app/commerce-customer-context-contracts/inventory-qualified-context';
import { InvoiceRecipientResolutionApi } from './apis/invoice-recipient-resolution.ts';
import { IssueGuestSessionActionApi } from './apis/issue-guest-session-action.ts';
import { IssuePurchasePurposeContextApi } from '@app/commerce-customer-context-contracts/issue-purchase-purpose-context';
import { IssueStorefrontDiscoveryProofApi } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import { MarketAffectedUseAssessmentApi } from '@app/customer-market-retirement-contracts/market-affected-use-assessment';
import { MarketBootstrapPolicyCurrentApi } from './apis/market-bootstrap-policy-current.ts';
import { MarketBootstrapResolutionApi } from './apis/market-bootstrap-resolution.ts';
import { MarketRetirementReservationRecoveryApi } from '@app/customer-market-retirement-contracts/market-retirement-reservation-recovery';
import { MarketSubjectRestrictionsCurrentApi } from '@app/customer-market-retirement-contracts/market-subject-restrictions-current';
import { MigrateCounterpartyPriceGroupActionApi } from './apis/migrate-counterparty-price-group-action.ts';
import { MigrateCustomerPriceGroupActionApi } from './apis/migrate-customer-price-group-action.ts';
import { MigrateCustomerProfileIcoActionApi } from './apis/migrate-customer-profile-ico-action.ts';
import { MigrateOrganizationCustomerProfileIcoActionApi } from './apis/migrate-organization-customer-profile-ico-action.ts';
import { OpenProfileReconciliationActionApi } from './apis/open-profile-reconciliation-action.ts';
import { OrderCommitmentApprovalEvidenceApi } from './apis/order-commitment-approval-evidence.ts';
import { OrderServiceApprovalEvidenceApi } from './apis/order-service-approval-evidence.ts';
import { OrganizationCustomerProfileIcoApi } from './apis/organization-customer-profile-ico.ts';
import { OrganizationCustomerProfileIcoMigrationApi } from './apis/organization-customer-profile-ico-migration.ts';
import { PaymentTermAffectedUseAssessmentApi } from '@app/customer-payment-term-contracts/payment-term-affected-use-assessment';
import { PaymentTermPolicyCurrentApi } from './apis/payment-term-policy-current.ts';
import { PaymentTermsResolutionApi } from './apis/payment-terms-resolution.ts';
import { PortalAccessSubjectsApi } from './apis/portal-access-subjects.ts';
import { PortalAuthIssuanceSourceApi } from '@app/portal-auth-contracts/portal-auth-issuance-source';
import { PortalAuthProtectedReleaseApi } from '@app/portal-auth-contracts/portal-auth-protected-release';
import { PortalCounterpartySubjectsApi } from './apis/portal-counterparty-subjects.ts';
import { PreparePurchaseProposalBasisActionApi } from './apis/prepare-purchase-proposal-basis-action.ts';
import { PricingPurchaseContextVerificationApi } from './apis/pricing-purchase-context-verification.ts';
import { PrivacyMeasureExecutionApi } from './apis/privacy-measure-execution.ts';
import { PrivacyRetentionObligationsApi } from './apis/privacy-retention-obligations.ts';
import { ProfileReconciliationReadApi } from './apis/profile-reconciliation-read.ts';
import { PublicMinimumQuantityApi } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import { PurchaseCurrencyPolicyCurrentApi } from './apis/purchase-currency-policy-current.ts';
import { PurchaseCurrencyResolutionApi } from './apis/purchase-currency-resolution.ts';
import { PurchaseCustomerGroupMembershipSetApi } from './apis/purchase-customer-group-membership-set.ts';
import { PurchaseLimitEvaluationApi } from './apis/purchase-limit-evaluation.ts';
import { PurchaseLimitPolicyReadApi } from './apis/purchase-limit-policy-read.ts';
import { PurchasePriceGroupResolutionApi } from './apis/purchase-price-group-resolution.ts';
import { PurchaseProposalBasisApi } from './apis/purchase-proposal-basis.ts';
import { PurchasePurposePurchasingContextApi } from './apis/purchase-purpose-purchasing-context.ts';
import { PurchasingContextResolutionApi } from '@app/commerce-customer-context-contracts/purchasing-context-resolution';
import { ReactivateCustomerGroupActionApi } from './apis/reactivate-customer-group-action.ts';
import { ReactivateCustomerProfileActionApi } from './apis/reactivate-customer-profile-action.ts';
import { RecordAddressBookReconciliationDecisionActionApi } from './apis/record-address-book-reconciliation-decision-action.ts';
import { RecordPortalEnrollmentOutcomeActionApi } from './apis/record-portal-enrollment-outcome-action.ts';
import { RecoverRetailPortalProfileBindingActionApi } from './apis/recover-retail-portal-profile-binding-action.ts';
import { RelayCounterpartyInvitationCommunicationActionApi } from './apis/relay-counterparty-invitation-communication-action.ts';
import { RelayPortalAuthCommunicationRequestActionApi } from './apis/relay-portal-auth-communication-request-action.ts';
import { RemoveCounterpartyPriceGroupActionApi } from './apis/remove-counterparty-price-group-action.ts';
import { RemoveCustomerGroupActionApi } from './apis/remove-customer-group-action.ts';
import { RemoveCustomerPaymentTermActionApi } from './apis/remove-customer-payment-term-action.ts';
import { RemoveCustomerPriceGroupActionApi } from './apis/remove-customer-price-group-action.ts';
import { RemoveSavedAddressActionApi } from './apis/remove-saved-address-action.ts';
import { RepeatCounterpartyOrderActionApi } from './apis/repeat-counterparty-order-action.ts';
import { RepeatOrderPreparationApi } from './apis/repeat-order-preparation.ts';
import { RepeatRetailOrderActionApi } from './apis/repeat-retail-order-action.ts';
import { ReroutePurchaseApprovalRequestActionApi } from './apis/reroute-purchase-approval-request-action.ts';
import { ResendCounterpartyAccessInvitationActionApi } from './apis/resend-counterparty-access-invitation-action.ts';
import { ReserveMarketRetirementActionApi } from './apis/reserve-market-retirement-action.ts';
import { ReservePaymentTermRetirementActionApi } from './apis/reserve-payment-term-retirement-action.ts';
import { ResolveProfileReconciliationActionApi } from './apis/resolve-profile-reconciliation-action.ts';
import { RetailAccessDecisionApi } from './apis/retail-access-decision.ts';
import { RetailConsentBindingApi } from './apis/retail-consent-binding.ts';
import { RetailOrderHistoryApi } from './apis/retail-order-history.ts';
import { RetailOrderHistoryDetailApi } from './apis/retail-order-history-detail.ts';
import { RetailPortalPermissionStatesApi } from './apis/retail-portal-permission-states.ts';
import { RetailPortalProfileBindingReadApi } from './apis/retail-portal-profile-binding-read.ts';
import { RetailPrincipalResolutionApi } from './apis/retail-principal-resolution.ts';
import { RetailPurchasingSubjectCurrentV1Api } from './apis/retail-purchasing-subject-current-v1.ts';
import { RetireReconciliationRetailBindingsActionApi } from './apis/retire-reconciliation-retail-bindings-action.ts';
import { RevalidateOrderPurchaseApprovalActionApi } from './apis/revalidate-order-purchase-approval-action.ts';
import { RevalidatePurchaseApprovalActionApi } from './apis/revalidate-purchase-approval-action.ts';
import { RevokeCounterpartyAccessInvitationActionApi } from './apis/revoke-counterparty-access-invitation-action.ts';
import { RevokeCounterpartyCommerceAccessActionApi } from './apis/revoke-counterparty-commerce-access-action.ts';
import { RevokeGuestSessionActionApi } from './apis/revoke-guest-session-action.ts';
import { RevokeRetailPortalPermissionActionApi } from './apis/revoke-retail-portal-permission-action.ts';
import { RevokeRetailPortalProfileBindingActionApi } from './apis/revoke-retail-portal-profile-binding-action.ts';
import { SavedAddressDefaultsApi } from './apis/saved-address-defaults.ts';
import { SavedAddressDetailApi } from './apis/saved-address-detail.ts';
import { SavedAddressListApi } from './apis/saved-address-list.ts';
import { SavedAddressSourceBindingsApi } from '@app/commerce-customer-context-contracts/saved-address-source-bindings';
import { SavedAddressSourceReceiptApi } from './apis/saved-address-source-receipt.ts';
import { SetCustomerProfileNoteActionApi } from './apis/set-customer-profile-note-action.ts';
import { SetDefaultBillingAddressActionApi } from './apis/set-default-billing-address-action.ts';
import { SetDefaultDeliveryDestinationActionApi } from './apis/set-default-delivery-destination-action.ts';
import { SignedInStorefrontDiscoveryContextApi } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { SourceProfileSubjectApi } from './apis/source-profile-subject.ts';
import { StartCustomerImpersonationActionApi } from './apis/start-customer-impersonation-action.ts';
import { StartPortalEnrollmentActionApi } from './apis/start-portal-enrollment-action.ts';
import { StorefrontPurchasingContextApi } from './apis/storefront-purchasing-context.ts';
import { SubmitPurchaseApprovalRequestActionApi } from './apis/submit-purchase-approval-request-action.ts';
import { SuspendCustomerProfileActionApi } from './apis/suspend-customer-profile-action.ts';
import { TerminatePortalEnrollmentActionApi } from './apis/terminate-portal-enrollment-action.ts';
import { TriggerPurchaseApprovalActionApi } from './apis/trigger-purchase-approval-action.ts';
import { UpdateCustomerGroupActionApi } from './apis/update-customer-group-action.ts';
import { UpdateSavedAddressActionApi } from './apis/update-saved-address-action.ts';
import { VerifyCurrencyEvidenceApi } from '@app/commerce-customer-context-contracts/verify-currency-evidence';
import { VerifyEffectiveCustomerGroupMembershipSetV1Api } from './apis/verify-effective-customer-group-membership-set-v1.ts';
import { VerifyPaymentTermsEvidenceApi } from '@app/commerce-customer-context-contracts/verify-payment-terms-evidence';
import { VerifyPurchasePurposeContextApi } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { VerifyQuantityEvidenceApi } from '@app/commerce-customer-context-contracts/verify-quantity-evidence';
import { VerifyRetailPurchasingSubjectCurrentV1Api } from './apis/verify-retail-purchasing-subject-current-v1.ts';
// </generated-governed-http-api-imports>

export const commerceCustomerContextMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type CommerceCustomerContextMarker = typeof commerceCustomerContextMarkerSchema.Type;

export const commerceCustomerContextReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: commerceCustomerContextMarkerSchema,
});
export type CommerceCustomerContextReadiness = typeof commerceCustomerContextReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const commerceCustomerContextFoundationApi = HttpApi.make('CommerceCustomerContextApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/commerce-customer-context/readiness', {
      success: commerceCustomerContextReadinessSchema,
    }),
  ),
);
export {
  CommerceQuantityPolicyCurrentRequestSchema,
  CommerceQuantityPolicyCurrentResponseSchema,
  CommerceQuantityPolicyCurrentAuthenticationProblemSchema,
  CommerceQuantityPolicyCurrentInvalidProblemSchema,
  CommerceQuantityPolicyCurrentUnavailableProblemSchema,
  CommerceQuantityPolicyCurrentForbiddenProblemSchema,
  CommerceQuantityPolicyCurrentNotFoundProblemSchema,
  CommerceQuantityPolicyCurrentPolicyProblemSchema,
  CommerceQuantityPolicyCurrentPolicyConflictProblemSchema,
  CommerceQuantityPolicyCurrentInternalProblemSchema,
  CommerceQuantityPolicyCurrentApi,
} from './apis/commerce-quantity-policy-current.ts';
export type { CommerceQuantityPolicyCurrentRequest } from './apis/commerce-quantity-policy-current.ts';
export {
  CommerceQuantityResolutionRequestSchema,
  CommerceQuantityResolutionResponseSchema,
  CommerceQuantityResolutionAuthenticationProblemSchema,
  CommerceQuantityResolutionInvalidProblemSchema,
  CommerceQuantityResolutionUnavailableProblemSchema,
  CommerceQuantityResolutionForbiddenProblemSchema,
  CommerceQuantityResolutionNotFoundProblemSchema,
  CommerceQuantityResolutionPolicyProblemSchema,
  CommerceQuantityResolutionPolicyConflictProblemSchema,
  CommerceQuantityResolutionInternalProblemSchema,
  CommerceQuantityResolutionApi,
} from './apis/commerce-quantity-resolution.ts';
export type {
  CommerceQuantityResolutionRequest,
  CommerceQuantityResolutionResponse,
} from './apis/commerce-quantity-resolution.ts';
export {
  MarketBootstrapPolicyCurrentRequestSchema,
  MarketBootstrapPolicyCurrentResponseSchema,
  MarketBootstrapPolicyCurrentAuthenticationProblemSchema,
  MarketBootstrapPolicyCurrentInvalidProblemSchema,
  MarketBootstrapPolicyCurrentUnavailableProblemSchema,
  MarketBootstrapPolicyCurrentForbiddenProblemSchema,
  MarketBootstrapPolicyCurrentNotFoundProblemSchema,
  MarketBootstrapPolicyCurrentPolicyProblemSchema,
  MarketBootstrapPolicyCurrentPolicyConflictProblemSchema,
  MarketBootstrapPolicyCurrentInternalProblemSchema,
  MarketBootstrapPolicyCurrentApi,
} from './apis/market-bootstrap-policy-current.ts';
export type {
  MarketBootstrapPolicyCurrentRequest,
  MarketBootstrapPolicyCurrentResponse,
} from './apis/market-bootstrap-policy-current.ts';
export {
  MarketBootstrapResolutionRequestSchema,
  MarketBootstrapResolutionResponseSchema,
  MarketBootstrapResolutionAuthenticationProblemSchema,
  MarketBootstrapResolutionInvalidProblemSchema,
  MarketBootstrapResolutionUnavailableProblemSchema,
  MarketBootstrapResolutionForbiddenProblemSchema,
  MarketBootstrapResolutionNotFoundProblemSchema,
  MarketBootstrapResolutionPolicyProblemSchema,
  MarketBootstrapResolutionPolicyConflictProblemSchema,
  MarketBootstrapResolutionInternalProblemSchema,
  MarketBootstrapResolutionApi,
} from './apis/market-bootstrap-resolution.ts';
export type {
  MarketBootstrapResolutionRequest,
  MarketBootstrapResolutionResponse,
} from './apis/market-bootstrap-resolution.ts';
export {
  PaymentTermsResolutionRequestSchema,
  PaymentTermsResolutionResponseSchema,
  PaymentTermsResolutionAuthenticationProblemSchema,
  PaymentTermsResolutionInvalidProblemSchema,
  PaymentTermsResolutionUnavailableProblemSchema,
  PaymentTermsResolutionForbiddenProblemSchema,
  PaymentTermsResolutionNotFoundProblemSchema,
  PaymentTermsResolutionPolicyProblemSchema,
  PaymentTermsResolutionPolicyConflictProblemSchema,
  PaymentTermsResolutionInternalProblemSchema,
  PaymentTermsResolutionApi,
} from './apis/payment-terms-resolution.ts';
export type { PaymentTermsResolutionRequest, PaymentTermsResolutionResponse } from './apis/payment-terms-resolution.ts';
export {
  PurchaseCurrencyResolutionRequestSchema,
  PurchaseCurrencyResolutionResponseSchema,
  PurchaseCurrencyResolutionAuthenticationProblemSchema,
  PurchaseCurrencyResolutionInvalidProblemSchema,
  PurchaseCurrencyResolutionUnavailableProblemSchema,
  PurchaseCurrencyResolutionForbiddenProblemSchema,
  PurchaseCurrencyResolutionNotFoundProblemSchema,
  PurchaseCurrencyResolutionPolicyProblemSchema,
  PurchaseCurrencyResolutionPolicyConflictProblemSchema,
  PurchaseCurrencyResolutionInternalProblemSchema,
  PurchaseCurrencyResolutionApi,
  PurchaseCurrencyResolutionDomainConflictProblemSchema,
  PurchaseCurrencyResolutionDomainPolicyProblemSchema,
  PurchaseCurrencyResolutionDomainUnavailableProblemSchema,
} from './apis/purchase-currency-resolution.ts';
export type {
  PurchaseCurrencyResolutionRequest,
  PurchaseCurrencyResolutionResponse,
  PurchaseCurrencyResolutionDomainConflictProblem,
  PurchaseCurrencyResolutionDomainPolicyProblem,
  PurchaseCurrencyResolutionDomainUnavailableProblem,
} from './apis/purchase-currency-resolution.ts';

type GroupsOf<Api> = Api extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;

type CommerceCustomerContextApiGroups = GroupsOf<
  | typeof IssuePurchasePurposeContextApi
  | typeof OrganizationCustomerProfileIcoApi
  | typeof OrganizationCustomerProfileIcoMigrationApi
  | typeof CustomerProfileOrganizationIcoFactsApi
  | typeof commerceCustomerContextFoundationApi
  | typeof CommercePortalAuthSessionApi
  | typeof CommercePortalAuthMfaApi
  | typeof CommercePortalAuthRecoveryApi
  | typeof CommercePortalAuthStepUpApi
  | typeof CommercePortalAuthEnrollmentApi
  | typeof AddSavedAddressActionApi
  | typeof AdministerCommerceQuantityRuleActionApi
  | typeof AdministerPurchaseCurrencyPolicyActionApi
  | typeof AdmitCustomerGroupMembershipSnapshotActionApi
  | typeof ApplyCustomerGroupMembershipSourceActionApi
  | typeof ApproveB2bRegistrationActionApi
  | typeof ArchiveCustomerGroupActionApi
  | typeof ArchiveCustomerProfileActionApi
  | typeof AssignConsentPortalRolesActionApi
  | typeof AssignCounterpartyPriceGroupActionApi
  | typeof AssignCustomerGroupActionApi
  | typeof AssignCustomerPriceGroupActionApi
  | typeof AttributeGuestRetailCustomerActionApi
  | typeof BindRetailPortalProfileActionApi
  | typeof BootstrapCounterpartyAccessAdministratorActionApi
  | typeof ChangeCounterpartyPurchaseLimitActionApi
  | typeof ChangeCustomerPaymentTermsActionApi
  | typeof ChangeOrganizationCustomerProfileIcoActionApi
  | typeof ChangeCustomerProfileIcoActionApi
  | typeof ChangePrincipalPurchaseLimitOverrideActionApi
  | typeof ChangeRetailPaymentTermPreferenceActionApi
  | typeof AcceptCounterpartyAccessInvitationApi
  | typeof ClaimCounterpartyAccessInvitationActionApi
  | typeof ClaimPortalEnrollmentTransitionActionApi
  | typeof ClearDefaultBillingAddressActionApi
  | typeof ClearDefaultDeliveryDestinationActionApi
  | typeof CommerceQuantityPolicyCurrentApi
  | typeof CommerceQuantityResolutionApi
  | typeof CompletePurchaseProposalBasisActionApi
  | typeof ConfigureCustomerSourceRouteActionApi
  | typeof ConsumeOrderPurchaseApprovalActionApi
  | typeof ConsumePurchaseApprovalActionApi
  | typeof CounterpartyAccessInvitationReadApi
  | typeof CounterpartyAllCustomerArchiveApi
  | typeof CounterpartyAllOrderHistoryApi
  | typeof CounterpartyAllOrderHistoryDetailApi
  | typeof CounterpartyCommerceAccessCheckApi
  | typeof CounterpartyCommerceAccessDetailApi
  | typeof CounterpartyCommerceAccessListApi
  | typeof CounterpartyInvitationAssessmentApi
  | typeof CounterpartyInvitationHistoryVisibilityApi
  | typeof CounterpartyInvitationReleaseApi
  | typeof CounterpartyOrderHistoryApi
  | typeof CounterpartyOrderHistoryDetailApi
  | typeof CreateApprovalHierarchyActionApi
  | typeof CreateCounterpartyAccessInvitationActionApi
  | typeof CreateCounterpartyPurchasingProfileActionApi
  | typeof CreateCounterpartyPurchasingProfilesBulkActionApi
  | typeof CreateCustomerGroupActionApi
  | typeof CreatePurchaseProposalRevisionActionApi
  | typeof CustomerArchiveApi
  | typeof CustomerChangeCommitApi
  | typeof CustomerGroupDefinitionSourceApi
  | typeof CustomerGroupDetailApi
  | typeof CustomerGroupHistoryApi
  | typeof CustomerGroupMembersApi
  | typeof CustomerGroupMembershipSourceReceiptApi
  | typeof CustomerPaymentTermEntitlementReadApi
  | typeof CustomerPriceGroupAssignmentReadApi
  | typeof CustomerPriceGroupAssignmentReceiptApi
  | typeof CustomerPriceGroupResolutionApi
  | typeof CustomerProfileExportPageApi
  | typeof CustomerPurchasingContextApi
  | typeof CustomerProfileIcoApi
  | typeof CustomerProfileIcoMigrationApi
  | typeof CustomerImpersonationSessionsApi
  | typeof CustomerPortalAccountsApi
  | typeof CustomerProfileReadApi
  | typeof CustomerProfileSourceApi
  | typeof CustomerProfileSourceFactsApi
  | typeof SourceProfileSubjectApi
  | typeof CustomerProfileSourcePageApi
  | typeof CustomerProfileSourcePartiesApi
  | typeof CustomerProfileTradingGateApi
  | typeof CustomerRecordVisibilityApi
  | typeof CustomerSourceRouteApi
  | typeof DecidePurchaseApprovalRequestActionApi
  | typeof DeliveryDestinationResolutionApi
  | typeof EffectiveCustomerGroupMembershipsApi
  | typeof EffectiveCustomerGroupMembershipSetV1Api
  | typeof EndReconciliationAddressFactsActionApi
  | typeof EndReconciliationPaymentTermActionApi
  | typeof EnsureRetailCustomerProfileActionApi
  | typeof EnsureRetailCustomerProfilesBulkActionApi
  | typeof ExecutePrivacyMeasureActionApi
  | typeof GrantCounterpartyCommerceAccessActionApi
  | typeof GrantRetailPortalPermissionActionApi
  | typeof GuestAttributionStatusApi
  | typeof AssortmentRetailProfileCurrentApi
  | typeof B2bDiscoveryCounterpartiesApi
  | typeof B2bDiscoverySliceBasisApi
  | typeof GuestDiscoverySliceBasisApi
  | typeof GuestPaymentTermsResolutionApi
  | typeof GuestStorefrontDiscoveryContextApi
  | typeof IssueStorefrontDiscoveryProofApi
  | typeof SignedInStorefrontDiscoveryContextApi
  | typeof InventoryQualifiedContextApi
  | typeof InvoiceRecipientResolutionApi
  | typeof IssueGuestSessionActionApi
  | typeof MarketAffectedUseAssessmentApi
  | typeof MarketBootstrapPolicyCurrentApi
  | typeof MarketBootstrapResolutionApi
  | typeof MarketRetirementReservationRecoveryApi
  | typeof MarketSubjectRestrictionsCurrentApi
  | typeof MigrateCounterpartyPriceGroupActionApi
  | typeof MigrateCustomerPriceGroupActionApi
  | typeof MigrateOrganizationCustomerProfileIcoActionApi
  | typeof MigrateCustomerProfileIcoActionApi
  | typeof OpenProfileReconciliationActionApi
  | typeof OrderCommitmentApprovalEvidenceApi
  | typeof OrderServiceApprovalEvidenceApi
  | typeof PaymentTermAffectedUseAssessmentApi
  | typeof PaymentTermPolicyCurrentApi
  | typeof PaymentTermsResolutionApi
  | typeof PortalAccessSubjectsApi
  | typeof PortalAuthIssuanceSourceApi
  | typeof PortalAuthProtectedReleaseApi
  | typeof PortalCounterpartySubjectsApi
  | typeof PreparePurchaseProposalBasisActionApi
  | typeof PricingPurchaseContextVerificationApi
  | typeof PrivacyMeasureExecutionApi
  | typeof PrivacyRetentionObligationsApi
  | typeof ProfileReconciliationReadApi
  | typeof PublicMinimumQuantityApi
  | typeof PurchaseCurrencyPolicyCurrentApi
  | typeof PurchasingContextResolutionApi
  | typeof PurchaseCurrencyResolutionApi
  | typeof PurchasePriceGroupResolutionApi
  | typeof PurchaseCustomerGroupMembershipSetApi
  | typeof PurchasePurposePurchasingContextApi
  | typeof PurchaseLimitEvaluationApi
  | typeof PurchaseLimitPolicyReadApi
  | typeof PurchaseProposalBasisApi
  | typeof ReactivateCustomerGroupActionApi
  | typeof ReactivateCustomerProfileActionApi
  | typeof RecordAddressBookReconciliationDecisionActionApi
  | typeof RecordPortalEnrollmentOutcomeActionApi
  | typeof RecoverRetailPortalProfileBindingActionApi
  | typeof RelayCounterpartyInvitationCommunicationActionApi
  | typeof RelayPortalAuthCommunicationRequestActionApi
  | typeof RemoveCounterpartyPriceGroupActionApi
  | typeof RemoveCustomerGroupActionApi
  | typeof RemoveCustomerPaymentTermActionApi
  | typeof RemoveCustomerPriceGroupActionApi
  | typeof RemoveSavedAddressActionApi
  | typeof RepeatCounterpartyOrderActionApi
  | typeof RepeatOrderPreparationApi
  | typeof RepeatRetailOrderActionApi
  | typeof ReroutePurchaseApprovalRequestActionApi
  | typeof ResendCounterpartyAccessInvitationActionApi
  | typeof ReserveMarketRetirementActionApi
  | typeof ReservePaymentTermRetirementActionApi
  | typeof ResolveProfileReconciliationActionApi
  | typeof RetailAccessDecisionApi
  | typeof RetailConsentBindingApi
  | typeof RetailOrderHistoryApi
  | typeof RetailOrderHistoryDetailApi
  | typeof RetailPortalPermissionStatesApi
  | typeof RetailPortalProfileBindingReadApi
  | typeof RetailPrincipalResolutionApi
  | typeof RetailPurchasingSubjectCurrentV1Api
  | typeof RetireReconciliationRetailBindingsActionApi
  | typeof RevalidateOrderPurchaseApprovalActionApi
  | typeof RevalidatePurchaseApprovalActionApi
  | typeof RevokeCounterpartyAccessInvitationActionApi
  | typeof RevokeCounterpartyCommerceAccessActionApi
  | typeof RevokeGuestSessionActionApi
  | typeof RevokeRetailPortalPermissionActionApi
  | typeof RevokeRetailPortalProfileBindingActionApi
  | typeof SavedAddressDefaultsApi
  | typeof SavedAddressDetailApi
  | typeof SavedAddressListApi
  | typeof SavedAddressSourceBindingsApi
  | typeof SavedAddressSourceReceiptApi
  | typeof SetCustomerProfileNoteActionApi
  | typeof StartCustomerImpersonationActionApi
  | typeof SetDefaultBillingAddressActionApi
  | typeof SetDefaultDeliveryDestinationActionApi
  | typeof StartPortalEnrollmentActionApi
  | typeof StorefrontPurchasingContextApi
  | typeof SubmitPurchaseApprovalRequestActionApi
  | typeof SuspendCustomerProfileActionApi
  | typeof TerminatePortalEnrollmentActionApi
  | typeof TriggerPurchaseApprovalActionApi
  | typeof UpdateCustomerGroupActionApi
  | typeof UpdateSavedAddressActionApi
  | typeof VerifyEffectiveCustomerGroupMembershipSetV1Api
  | typeof VerifyCurrencyEvidenceApi
  | typeof VerifyPaymentTermsEvidenceApi
  | typeof VerifyPurchasePurposeContextApi
  | typeof VerifyQuantityEvidenceApi
  | typeof VerifyRetailPurchasingSubjectCurrentV1Api
  | typeof EnrollmentCommandRecoveryApi
  | typeof CommercePortalAuthVerificationApi
  | typeof CustomerOwnConsentReadApi
  | typeof CustomerOwnConsentUpdateApi
  | typeof CustomerOwnPasswordChangeApi
  | typeof CustomerOwnProfileReadApi
  | typeof CustomerOwnProfileUpdateApi
  | typeof OwnerActionApprovalApi
  | typeof CounterpartyCustomerGroupMembershipsApi
>;
type CommerceCustomerContextHttpApi = HttpApi.HttpApi<'CommerceCustomerContextApi', CommerceCustomerContextApiGroups>;

export const commerceCustomerContextApi: CommerceCustomerContextHttpApi = HttpApi.make('CommerceCustomerContextApi')
  .addHttpApi(commerceCustomerContextFoundationApi)
  .addHttpApi(CommercePortalAuthSessionApi)
  .addHttpApi(CommercePortalAuthMfaApi)
  .addHttpApi(CommercePortalAuthRecoveryApi)
  .addHttpApi(CommercePortalAuthStepUpApi)
  .addHttpApi(CommercePortalAuthEnrollmentApi)
  .addHttpApi(EnrollmentCommandRecoveryApi)
  .addHttpApi(CommercePortalAuthVerificationApi)
  .addHttpApi(CustomerOwnConsentReadApi)
  .addHttpApi(CustomerOwnConsentUpdateApi)
  .addHttpApi(CustomerOwnPasswordChangeApi)
  .addHttpApi(CustomerOwnProfileReadApi)
  .addHttpApi(CustomerOwnProfileUpdateApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(AcceptCounterpartyAccessInvitationApi)
  .addHttpApi(AddSavedAddressActionApi)
  .addHttpApi(AdministerCommerceQuantityRuleActionApi)
  .addHttpApi(AdministerPurchaseCurrencyPolicyActionApi)
  .addHttpApi(AdmitCustomerGroupMembershipSnapshotActionApi)
  .addHttpApi(ApplyCustomerGroupMembershipSourceActionApi)
  .addHttpApi(ApproveB2bRegistrationActionApi)
  .addHttpApi(ArchiveCustomerGroupActionApi)
  .addHttpApi(ArchiveCustomerProfileActionApi)
  .addHttpApi(AssignConsentPortalRolesActionApi)
  .addHttpApi(AssignCounterpartyPriceGroupActionApi)
  .addHttpApi(AssignCustomerGroupActionApi)
  .addHttpApi(AssignCustomerPriceGroupActionApi)
  .addHttpApi(AssortmentRetailProfileCurrentApi)
  .addHttpApi(AttributeGuestRetailCustomerActionApi)
  .addHttpApi(B2bDiscoveryCounterpartiesApi)
  .addHttpApi(B2bDiscoverySliceBasisApi)
  .addHttpApi(BindRetailPortalProfileActionApi)
  .addHttpApi(BootstrapCounterpartyAccessAdministratorActionApi)
  .addHttpApi(ChangeCounterpartyPurchaseLimitActionApi)
  .addHttpApi(ChangeCustomerPaymentTermsActionApi)
  .addHttpApi(ChangeCustomerProfileIcoActionApi)
  .addHttpApi(ChangeOrganizationCustomerProfileIcoActionApi)
  .addHttpApi(ChangePrincipalPurchaseLimitOverrideActionApi)
  .addHttpApi(ChangeRetailPaymentTermPreferenceActionApi)
  .addHttpApi(ClaimCounterpartyAccessInvitationActionApi)
  .addHttpApi(ClaimPortalEnrollmentTransitionActionApi)
  .addHttpApi(ClearDefaultBillingAddressActionApi)
  .addHttpApi(ClearDefaultDeliveryDestinationActionApi)
  .addHttpApi(CommerceQuantityPolicyCurrentApi)
  .addHttpApi(CommerceQuantityResolutionApi)
  .addHttpApi(CompletePurchaseProposalBasisActionApi)
  .addHttpApi(ConfigureCustomerSourceRouteActionApi)
  .addHttpApi(ConsumeOrderPurchaseApprovalActionApi)
  .addHttpApi(ConsumePurchaseApprovalActionApi)
  .addHttpApi(CounterpartyAccessInvitationReadApi)
  .addHttpApi(CounterpartyAllCustomerArchiveApi)
  .addHttpApi(CounterpartyAllOrderHistoryApi)
  .addHttpApi(CounterpartyAllOrderHistoryDetailApi)
  .addHttpApi(CounterpartyCommerceAccessCheckApi)
  .addHttpApi(CounterpartyCommerceAccessDetailApi)
  .addHttpApi(CounterpartyCommerceAccessListApi)
  .addHttpApi(CounterpartyCustomerGroupMembershipsApi)
  .addHttpApi(CounterpartyInvitationAssessmentApi)
  .addHttpApi(CounterpartyInvitationHistoryVisibilityApi)
  .addHttpApi(CounterpartyInvitationReleaseApi)
  .addHttpApi(CounterpartyOrderHistoryApi)
  .addHttpApi(CounterpartyOrderHistoryDetailApi)
  .addHttpApi(CreateApprovalHierarchyActionApi)
  .addHttpApi(CreateCounterpartyAccessInvitationActionApi)
  .addHttpApi(CreateCounterpartyPurchasingProfileActionApi)
  .addHttpApi(CreateCounterpartyPurchasingProfilesBulkActionApi)
  .addHttpApi(CreateCustomerGroupActionApi)
  .addHttpApi(CreatePurchaseProposalRevisionActionApi)
  .addHttpApi(CustomerArchiveApi)
  .addHttpApi(CustomerChangeCommitApi)
  .addHttpApi(CustomerGroupDefinitionSourceApi)
  .addHttpApi(CustomerGroupDetailApi)
  .addHttpApi(CustomerGroupHistoryApi)
  .addHttpApi(CustomerGroupMembersApi)
  .addHttpApi(CustomerGroupMembershipSourceReceiptApi)
  .addHttpApi(CustomerImpersonationSessionsApi)
  .addHttpApi(CustomerPaymentTermEntitlementReadApi)
  .addHttpApi(CustomerPortalAccountsApi)
  .addHttpApi(CustomerPriceGroupAssignmentReadApi)
  .addHttpApi(CustomerPriceGroupAssignmentReceiptApi)
  .addHttpApi(CustomerPriceGroupResolutionApi)
  .addHttpApi(CustomerProfileExportPageApi)
  .addHttpApi(CustomerProfileIcoApi)
  .addHttpApi(CustomerProfileIcoMigrationApi)
  .addHttpApi(CustomerProfileOrganizationIcoFactsApi)
  .addHttpApi(CustomerProfileReadApi)
  .addHttpApi(CustomerProfileSourceApi)
  .addHttpApi(CustomerProfileSourceFactsApi)
  .addHttpApi(CustomerProfileSourcePageApi)
  .addHttpApi(CustomerProfileSourcePartiesApi)
  .addHttpApi(CustomerProfileTradingGateApi)
  .addHttpApi(CustomerPurchasingContextApi)
  .addHttpApi(CustomerRecordVisibilityApi)
  .addHttpApi(CustomerSourceRouteApi)
  .addHttpApi(DecidePurchaseApprovalRequestActionApi)
  .addHttpApi(DeliveryDestinationResolutionApi)
  .addHttpApi(EffectiveCustomerGroupMembershipsApi)
  .addHttpApi(EffectiveCustomerGroupMembershipSetV1Api)
  .addHttpApi(EndReconciliationAddressFactsActionApi)
  .addHttpApi(EndReconciliationPaymentTermActionApi)
  .addHttpApi(EnsureRetailCustomerProfileActionApi)
  .addHttpApi(EnsureRetailCustomerProfilesBulkActionApi)
  .addHttpApi(ExecutePrivacyMeasureActionApi)
  .addHttpApi(GrantCounterpartyCommerceAccessActionApi)
  .addHttpApi(GrantRetailPortalPermissionActionApi)
  .addHttpApi(GuestAttributionStatusApi)
  .addHttpApi(GuestDiscoverySliceBasisApi)
  .addHttpApi(GuestPaymentTermsResolutionApi)
  .addHttpApi(GuestStorefrontDiscoveryContextApi)
  .addHttpApi(InventoryQualifiedContextApi)
  .addHttpApi(InvoiceRecipientResolutionApi)
  .addHttpApi(IssueGuestSessionActionApi)
  .addHttpApi(IssuePurchasePurposeContextApi)
  .addHttpApi(IssueStorefrontDiscoveryProofApi)
  .addHttpApi(MarketAffectedUseAssessmentApi)
  .addHttpApi(MarketBootstrapPolicyCurrentApi)
  .addHttpApi(MarketBootstrapResolutionApi)
  .addHttpApi(MarketRetirementReservationRecoveryApi)
  .addHttpApi(MarketSubjectRestrictionsCurrentApi)
  .addHttpApi(MigrateCounterpartyPriceGroupActionApi)
  .addHttpApi(MigrateCustomerPriceGroupActionApi)
  .addHttpApi(MigrateCustomerProfileIcoActionApi)
  .addHttpApi(MigrateOrganizationCustomerProfileIcoActionApi)
  .addHttpApi(OpenProfileReconciliationActionApi)
  .addHttpApi(OrderCommitmentApprovalEvidenceApi)
  .addHttpApi(OrderServiceApprovalEvidenceApi)
  .addHttpApi(OrganizationCustomerProfileIcoApi)
  .addHttpApi(OrganizationCustomerProfileIcoMigrationApi)
  .addHttpApi(PaymentTermAffectedUseAssessmentApi)
  .addHttpApi(PaymentTermPolicyCurrentApi)
  .addHttpApi(PaymentTermsResolutionApi)
  .addHttpApi(PortalAccessSubjectsApi)
  .addHttpApi(PortalAuthIssuanceSourceApi)
  .addHttpApi(PortalAuthProtectedReleaseApi)
  .addHttpApi(PortalCounterpartySubjectsApi)
  .addHttpApi(PreparePurchaseProposalBasisActionApi)
  .addHttpApi(PricingPurchaseContextVerificationApi)
  .addHttpApi(PrivacyMeasureExecutionApi)
  .addHttpApi(PrivacyRetentionObligationsApi)
  .addHttpApi(ProfileReconciliationReadApi)
  .addHttpApi(PublicMinimumQuantityApi)
  .addHttpApi(PurchaseCurrencyPolicyCurrentApi)
  .addHttpApi(PurchaseCurrencyResolutionApi)
  .addHttpApi(PurchaseCustomerGroupMembershipSetApi)
  .addHttpApi(PurchaseLimitEvaluationApi)
  .addHttpApi(PurchaseLimitPolicyReadApi)
  .addHttpApi(PurchasePriceGroupResolutionApi)
  .addHttpApi(PurchaseProposalBasisApi)
  .addHttpApi(PurchasePurposePurchasingContextApi)
  .addHttpApi(PurchasingContextResolutionApi)
  .addHttpApi(ReactivateCustomerGroupActionApi)
  .addHttpApi(ReactivateCustomerProfileActionApi)
  .addHttpApi(RecordAddressBookReconciliationDecisionActionApi)
  .addHttpApi(RecordPortalEnrollmentOutcomeActionApi)
  .addHttpApi(RecoverRetailPortalProfileBindingActionApi)
  .addHttpApi(RelayCounterpartyInvitationCommunicationActionApi)
  .addHttpApi(RelayPortalAuthCommunicationRequestActionApi)
  .addHttpApi(RemoveCounterpartyPriceGroupActionApi)
  .addHttpApi(RemoveCustomerGroupActionApi)
  .addHttpApi(RemoveCustomerPaymentTermActionApi)
  .addHttpApi(RemoveCustomerPriceGroupActionApi)
  .addHttpApi(RemoveSavedAddressActionApi)
  .addHttpApi(RepeatCounterpartyOrderActionApi)
  .addHttpApi(RepeatOrderPreparationApi)
  .addHttpApi(RepeatRetailOrderActionApi)
  .addHttpApi(ReroutePurchaseApprovalRequestActionApi)
  .addHttpApi(ResendCounterpartyAccessInvitationActionApi)
  .addHttpApi(ReserveMarketRetirementActionApi)
  .addHttpApi(ReservePaymentTermRetirementActionApi)
  .addHttpApi(ResolveProfileReconciliationActionApi)
  .addHttpApi(RetailAccessDecisionApi)
  .addHttpApi(RetailConsentBindingApi)
  .addHttpApi(RetailOrderHistoryApi)
  .addHttpApi(RetailOrderHistoryDetailApi)
  .addHttpApi(RetailPortalPermissionStatesApi)
  .addHttpApi(RetailPortalProfileBindingReadApi)
  .addHttpApi(RetailPrincipalResolutionApi)
  .addHttpApi(RetailPurchasingSubjectCurrentV1Api)
  .addHttpApi(RetireReconciliationRetailBindingsActionApi)
  .addHttpApi(RevalidateOrderPurchaseApprovalActionApi)
  .addHttpApi(RevalidatePurchaseApprovalActionApi)
  .addHttpApi(RevokeCounterpartyAccessInvitationActionApi)
  .addHttpApi(RevokeCounterpartyCommerceAccessActionApi)
  .addHttpApi(RevokeGuestSessionActionApi)
  .addHttpApi(RevokeRetailPortalPermissionActionApi)
  .addHttpApi(RevokeRetailPortalProfileBindingActionApi)
  .addHttpApi(SavedAddressDefaultsApi)
  .addHttpApi(SavedAddressDetailApi)
  .addHttpApi(SavedAddressListApi)
  .addHttpApi(SavedAddressSourceBindingsApi)
  .addHttpApi(SavedAddressSourceReceiptApi)
  .addHttpApi(SetCustomerProfileNoteActionApi)
  .addHttpApi(SetDefaultBillingAddressActionApi)
  .addHttpApi(SetDefaultDeliveryDestinationActionApi)
  .addHttpApi(SignedInStorefrontDiscoveryContextApi)
  .addHttpApi(SourceProfileSubjectApi)
  .addHttpApi(StartCustomerImpersonationActionApi)
  .addHttpApi(StartPortalEnrollmentActionApi)
  .addHttpApi(StorefrontPurchasingContextApi)
  .addHttpApi(SubmitPurchaseApprovalRequestActionApi)
  .addHttpApi(SuspendCustomerProfileActionApi)
  .addHttpApi(TerminatePortalEnrollmentActionApi)
  .addHttpApi(TriggerPurchaseApprovalActionApi)
  .addHttpApi(UpdateCustomerGroupActionApi)
  .addHttpApi(UpdateSavedAddressActionApi)
  .addHttpApi(VerifyCurrencyEvidenceApi)
  .addHttpApi(VerifyEffectiveCustomerGroupMembershipSetV1Api)
  .addHttpApi(VerifyPaymentTermsEvidenceApi)
  .addHttpApi(VerifyPurchasePurposeContextApi)
  .addHttpApi(VerifyQuantityEvidenceApi)
  .addHttpApi(VerifyRetailPurchasingSubjectCurrentV1Api)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);
export const commerceCustomerContextOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'CommerceCustomerContextApi:commerceCustomerContext:readiness',
    routePath: '/commerce-customer-context/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const commerceCustomerContextApiContract = {
  apiPrefix: '/commerce-customer-context-api',
  basePath: '/commerce-customer-context-api/commerce-customer-context',
  ownerId: 'commerce-customer-context',
  readinessPath: '/commerce-customer-context-api/commerce-customer-context/readiness',
} as const;

export { CustomerOwnAddressBookSchema } from './portal-auth/session-api.ts';
export type { CustomerOwnAddressBook } from './portal-auth/session-api.ts';
