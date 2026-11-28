import { Schema } from 'effect';
import { ProfileRevisionSchema } from '../domain/profile-contracts.ts';
import { CommerceCustomerProfileRefSchema } from '../domain/profile-decisions.ts';
import { ProfileReconciliationCaseRefSchema } from '../resources/profile-reconciliation-case.ts';
import {
  RemoveCustomerPaymentTermPayloadSchema,
  RemoveCustomerPaymentTermResultSchema,
} from './remove-customer-payment-term.ts';

/** An ordinary removal of a retiring profile's term, bound to the case state and survivor it was decided on. */
export const EndReconciliationPaymentTermPayloadSchema = Schema.Struct({
  ...RemoveCustomerPaymentTermPayloadSchema.fields,
  caseRef: ProfileReconciliationCaseRefSchema,
  expectedCaseRevision: ProfileRevisionSchema,
  expectedEventVersion: Schema.BigIntFromString.check(Schema.isGreaterThanOrEqualToBigInt(0n)),
  survivorProfileRef: CommerceCustomerProfileRefSchema,
});
export type EndReconciliationPaymentTermPayload = typeof EndReconciliationPaymentTermPayloadSchema.Type;

export const EndReconciliationPaymentTermResultSchema = RemoveCustomerPaymentTermResultSchema;
export type EndReconciliationPaymentTermResult = typeof EndReconciliationPaymentTermResultSchema.Type;
