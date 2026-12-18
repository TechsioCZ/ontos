import type { AnyActionRegistration } from '../../actions/definition.ts';
// <generated-core-action-catalog-imports>
import { activatePrincipalBindingAction } from './activate-principal-binding.action.ts';
import { attachTenantThemeAction } from './attach-tenant-theme.action.ts';
import { bindManagedApiKeyAction } from './bind-managed-api-key.action.ts';
import { bindSelfApiKeyAction } from './bind-self-api-key.action.ts';
import { changeDocumentLinkAction } from './change-document-link.action.ts';
import { changePrincipalBindingStatusAction } from './change-principal-binding-status.action.ts';
import { changePrincipalStatusAction } from './change-principal-status.action.ts';
import { changeSystemWorkloadEnrollmentAction } from './change-system-workload-enrollment.action.ts';
import { changeTenantModuleStateAction } from './change-tenant-module-state.action.ts';
import { confirmAssetAction } from './confirm-asset.action.ts';
import { createNonHumanPrincipalAction } from './create-non-human-principal.action.ts';
import { grantPublicUseAction } from './grant-public-use.action.ts';
import { recordAssetDisposalOutcomeAction } from './record-asset-disposal-outcome.action.ts';
import { recordAssetIntegrityFailureAction } from './record-asset-integrity-failure.action.ts';
import { recordSupportImpersonationAction } from './record-support-impersonation.action.ts';
import { renameDisplayFilenameAction } from './rename-display-filename.action.ts';
import { requestAssetDisposalAction } from './request-asset-disposal.action.ts';
import { reservePrincipalBindingAction } from './reserve-principal-binding.action.ts';
import { revokePublicUseAction } from './revoke-public-use.action.ts';
import { saveTenantThemeAction } from './save-tenant-theme.action.ts';
import { setManagedApiKeyBindingStatusAction } from './set-managed-api-key-binding-status.action.ts';
import { setSelfApiKeyBindingStatusAction } from './set-self-api-key-binding-status.action.ts';
import { uploadAssetAction } from './upload-asset.action.ts';
// </generated-core-action-catalog-imports>

export type CoreActionDescriptor = AnyActionRegistration['descriptor'];

export const coreActionCatalog: readonly CoreActionDescriptor[] = Object.freeze([
  // <generated-core-action-catalog-values>
  activatePrincipalBindingAction.descriptor,
  attachTenantThemeAction.descriptor,
  bindManagedApiKeyAction.descriptor,
  bindSelfApiKeyAction.descriptor,
  changeDocumentLinkAction.descriptor,
  changePrincipalBindingStatusAction.descriptor,
  changePrincipalStatusAction.descriptor,
  changeSystemWorkloadEnrollmentAction.descriptor,
  changeTenantModuleStateAction.descriptor,
  confirmAssetAction.descriptor,
  createNonHumanPrincipalAction.descriptor,
  grantPublicUseAction.descriptor,
  recordAssetDisposalOutcomeAction.descriptor,
  recordAssetIntegrityFailureAction.descriptor,
  recordSupportImpersonationAction.descriptor,
  renameDisplayFilenameAction.descriptor,
  requestAssetDisposalAction.descriptor,
  reservePrincipalBindingAction.descriptor,
  revokePublicUseAction.descriptor,
  saveTenantThemeAction.descriptor,
  setManagedApiKeyBindingStatusAction.descriptor,
  setSelfApiKeyBindingStatusAction.descriptor,
  uploadAssetAction.descriptor,
  // </generated-core-action-catalog-values>
]);
