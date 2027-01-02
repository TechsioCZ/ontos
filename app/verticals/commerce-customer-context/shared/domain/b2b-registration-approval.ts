import { Schema } from 'effect';
import { CounterpartyRefSchema } from './access-contract.ts';
import type { CounterpartyPermissionCode } from './permission-catalog.ts';

/**
 * What an approved B2B applicant is invited to, and nothing else. The caller never names a permission: the approval is
 * the right to open this one access, not the company's access management.
 */
export const B2B_APPROVAL_PERMISSIONS = [
  'counterparty.profile.read',
  'counterparty.purchase.prepare',
  'counterparty.purchase.submit',
  'counterparty.history.read_own',
  'counterparty.access.read',
] as const satisfies readonly CounterpartyPermissionCode[];

export const ApproveB2bRegistrationPayloadSchema = Schema.Struct({
  counterpartyRef: CounterpartyRefSchema,
  /** The applicant's e-mail as `<contact point id>:<revision>`; it must be a contact of this company. */
  deliveryReference: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  /** The approved B2B request, kept with the invitation as its reason. */
  requestReference: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type ApproveB2bRegistrationPayload = typeof ApproveB2bRegistrationPayloadSchema.Type;

export { CreateCounterpartyAccessInvitationResultSchema as ApproveB2bRegistrationResultSchema } from '../actions/create-counterparty-access-invitation.ts';
