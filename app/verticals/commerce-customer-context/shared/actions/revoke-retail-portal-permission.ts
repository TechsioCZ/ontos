import {
  RetailPortalPermissionMutationPayloadSchema,
  RetailPortalPermissionMutationResultSchema,
} from './retail-portal-permission-mutation.ts';

export const RevokeRetailPortalPermissionPayloadSchema = RetailPortalPermissionMutationPayloadSchema;
export type RevokeRetailPortalPermissionPayload = typeof RevokeRetailPortalPermissionPayloadSchema.Type;

export const RevokeRetailPortalPermissionResultSchema = RetailPortalPermissionMutationResultSchema;
export type RevokeRetailPortalPermissionResult = typeof RevokeRetailPortalPermissionResultSchema.Type;
