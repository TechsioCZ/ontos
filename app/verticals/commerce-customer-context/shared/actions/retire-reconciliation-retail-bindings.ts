import { Schema } from 'effect';
import { ProfileInstantSchema, ProfileRevisionSchema } from '../domain/profile-contracts.ts';
import { CommerceCustomerProfileRefSchema } from '../domain/profile-decisions.ts';
import { ProfileReconciliationCaseRefSchema } from '../resources/profile-reconciliation-case.ts';
import { RetailPortalProfileBindingRefSchema } from '../resources/retail-portal-profile-binding.ts';

/** The explicit decision for one Active binding of a retiring profile: it is revoked, never moved. */
const RetiringBindingDispositionSchema = Schema.Struct({
  bindingRef: RetailPortalProfileBindingRefSchema,
  expectedRevision: ProfileRevisionSchema,
});

export const RetireReconciliationRetailBindingsPayloadSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  dispositions: Schema.Array(RetiringBindingDispositionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  effectiveAt: ProfileInstantSchema,
  expectedEventVersion: Schema.BigIntFromString.check(Schema.isGreaterThanOrEqualToBigInt(0n)),
  expectedRevision: ProfileRevisionSchema,
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  survivorProfileRef: CommerceCustomerProfileRefSchema,
});
export type RetireReconciliationRetailBindingsPayload = typeof RetireReconciliationRetailBindingsPayloadSchema.Type;

export const RetireReconciliationRetailBindingsResultSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  outcome: Schema.Literal('RECONCILIATION_RETAIL_BINDINGS_RETIRED'),
  retiredBindings: Schema.Array(
    Schema.Struct({ bindingRef: RetailPortalProfileBindingRefSchema, revision: ProfileRevisionSchema }),
  ),
});
