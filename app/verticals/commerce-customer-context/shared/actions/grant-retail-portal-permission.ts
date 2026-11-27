import {
  RetailPortalPermissionMutationPayloadSchema,
  RetailPortalPermissionMutationResultSchema,
} from './retail-portal-permission-mutation.ts';

export const GrantRetailPortalPermissionPayloadSchema = RetailPortalPermissionMutationPayloadSchema;
export type GrantRetailPortalPermissionPayload = typeof GrantRetailPortalPermissionPayloadSchema.Type;

export const GrantRetailPortalPermissionResultSchema = RetailPortalPermissionMutationResultSchema;
export type GrantRetailPortalPermissionResult = typeof GrantRetailPortalPermissionResultSchema.Type;
