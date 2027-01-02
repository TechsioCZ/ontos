// Canonical schema-only contract for the start-customer-impersonation Action.
import { Schema } from 'effect';
import {
  ActingStorefrontAppIdSchema,
  ImpersonatedCustomerPrincipalIdSchema,
  StaffImpersonationHandoffDigestSchema,
  StaffImpersonationIdSchema,
  StaffImpersonationReasonSchema,
} from '../domain/customer-impersonation.ts';

export const StartCustomerImpersonationPayloadSchema = Schema.Struct({
  customerPrincipalId: ImpersonatedCustomerPrincipalIdSchema,
  handoffDigest: StaffImpersonationHandoffDigestSchema,
  reason: StaffImpersonationReasonSchema,
  /** The shop the session opens, which the right to act is asked for. */
  storefrontAppId: ActingStorefrontAppIdSchema,
  /** Orders placed in this session are test orders: their note starts with TESTOVACÍ OBJEDNÁVKA. */
  testOrders: Schema.Boolean,
});
export type StartCustomerImpersonationPayload = typeof StartCustomerImpersonationPayloadSchema.Type;

export const StartCustomerImpersonationResultSchema = Schema.Struct({
  customerName: Schema.String,
  expiresAt: Schema.Date,
  impersonationId: StaffImpersonationIdSchema,
  /** The public origin of the shop the session may be opened on. */
  shopOrigin: Schema.String,
});
export type StartCustomerImpersonationResult = typeof StartCustomerImpersonationResultSchema.Type;

export class CustomerImpersonationRejected extends Schema.TaggedError<CustomerImpersonationRejected>()(
  'CustomerImpersonationRejected',
  {
    code: Schema.Literals([
      'customer_impersonation_account_ineligible',
      'customer_impersonation_disabled',
      'customer_impersonation_shop_unavailable',
      'customer_impersonation_staff_session_required',
      'customer_impersonation_unavailable',
    ]),
    reason: Schema.String,
  },
) {}
