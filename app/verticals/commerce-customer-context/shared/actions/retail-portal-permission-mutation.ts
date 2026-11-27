import { Schema } from 'effect';
import {
  ProfileBoundedKeySchema,
  ProfileInstantSchema,
  RetailPortalPermissionCodeSchema,
} from '../domain/profile-contracts.ts';
import { RetailCustomerProfileRefSchema } from '../resources/retail-customer-profile.ts';
import {
  RetailPortalPrincipalRefSchema,
  RetailPortalProfileBindingRefSchema,
} from '../resources/retail-portal-profile-binding.ts';

/** A binding or grant revision. */
export const RetailPortalRevisionSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
/** A binding reference the owner routines can look up. */
export const StoredRetailPortalBindingRefSchema = RetailPortalProfileBindingRefSchema.check(
  Schema.makeFilter(({ resourceId }) => (isUuid(resourceId) ? undefined : 'Binding reference must name a binding')),
);

/** One transition of one atomic code through one exact Retail Portal Profile Binding. */
export const RetailPortalPermissionMutationPayloadSchema = Schema.Struct({
  bindingRef: StoredRetailPortalBindingRefSchema,
  /** The activation the caller decided about: a revoked and recovered binding is a new one. */
  expectedBindingRevision: RetailPortalRevisionSchema,
  /** `null` explicitly means this activation never held the code. */
  expectedGrantRevision: Schema.toEncoded(Schema.OptionFromNullOr(RetailPortalRevisionSchema)),
  permissionCode: RetailPortalPermissionCodeSchema,
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});
export type RetailPortalPermissionMutationPayload = typeof RetailPortalPermissionMutationPayloadSchema.Type;

const transitionFields = {
  bindingRef: RetailPortalProfileBindingRefSchema,
  bindingRevision: RetailPortalRevisionSchema,
  catalogRevision: ProfileBoundedKeySchema,
  effectiveAt: ProfileInstantSchema,
  grantRevision: RetailPortalRevisionSchema,
  permissionCode: RetailPortalPermissionCodeSchema,
  principalRef: RetailPortalPrincipalRefSchema,
  profileRef: RetailCustomerProfileRefSchema,
};
export const RetailPortalPermissionTransitionEventSchema = Schema.Struct(transitionFields);
export const RetailPortalPermissionMutationResultSchema = Schema.Struct({
  ...transitionFields,
  outcome: Schema.Literals(['PERMISSION_GRANTED', 'PERMISSION_REVOKED']),
});
export type RetailPortalPermissionMutationResult = typeof RetailPortalPermissionMutationResultSchema.Type;

export class RetailPortalPermissionActionRejected extends Schema.TaggedError<RetailPortalPermissionActionRejected>()(
  'RetailPortalPermissionActionRejected',
  {
    code: Schema.Literals([
      'BINDING_NOT_FOUND',
      'BINDING_NOT_ACTIVE',
      'PROFILE_NOT_ACTIVE',
      'PERMISSION_NOT_ENABLED',
      'CURRENT_STATE_CONFLICT',
      'PERSISTENCE_UNAVAILABLE',
      'OUTCOME_INDETERMINATE',
    ]),
    reason: Schema.String,
    retryable: Schema.Boolean,
  },
) {}
