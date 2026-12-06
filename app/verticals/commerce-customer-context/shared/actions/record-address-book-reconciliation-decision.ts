import { Schema } from 'effect';
import {
  CommerceCustomerProfileStateSchema,
  ProfileInstantSchema,
  ProfileRevisionSchema,
} from '../domain/profile-contracts.ts';
import { CommerceCustomerProfileRefSchema } from '../domain/profile-decisions.ts';
import { ProfileReconciliationCaseRefSchema } from '../resources/profile-reconciliation-case.ts';

export const RecordAddressBookReconciliationDecisionPayloadSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  /** The only supported decision: removed and ended facts stay, unmoved, on the profiles being retired. */
  decision: Schema.Literal('LEAVE_RETIRED_ADDRESS_FACTS_ON_LOSING_PROFILES'),
  effectiveAt: ProfileInstantSchema,
  expectedEventVersion: Schema.BigIntFromString.check(Schema.isGreaterThanOrEqualToBigInt(0n)),
  expectedRevision: ProfileRevisionSchema,
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  resultingState: CommerceCustomerProfileStateSchema,
  survivorProfileRef: CommerceCustomerProfileRefSchema,
});
export type RecordAddressBookReconciliationDecisionPayload =
  typeof RecordAddressBookReconciliationDecisionPayloadSchema.Type;

export const RecordAddressBookReconciliationDecisionResultSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  evidenceRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  outcome: Schema.Literal('ADDRESS_BOOK_DECISION_RECORDED'),
});
export type RecordAddressBookReconciliationDecisionResult =
  typeof RecordAddressBookReconciliationDecisionResultSchema.Type;
