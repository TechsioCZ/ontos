import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Option, Schema } from 'effect';

import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../portal-auth-contracts.ts';

/**
 * The one delivery binding an invitation MESSAGE can be sent to (#1405): `VERIFIED_CONTACT_POINT` naming one e-mail
 * Contact Point revision as `<contact point id>:<revision>`. `APPROVED_RECIPIENT_DISCOVERY` has no owner that answers
 * with an address. Create and Resend still accept every binding #326 publishes (AD-2); only the message of an invitation
 * without such a contact stops. Whether the revision is Current is Party Registry's to say: Create and Resend ask it as
 * the inviter, and it is asked again when the message is prepared.
 */
const CONTACT_POINT_REVISION =
  /^(?<contactPointId>[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}):(?<revision>[1-9]\d{0,8})$/iu;

export interface InvitationContactPoint {
  readonly contactPointId: string;
  readonly revision: number;
}

export const invitationContactPointOf = (delivery: {
  readonly deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY';
  readonly deliveryReference: string;
}): Option.Option<InvitationContactPoint> => {
  const named =
    delivery.deliveryMethod === 'VERIFIED_CONTACT_POINT'
      ? CONTACT_POINT_REVISION.exec(delivery.deliveryReference)?.groups
      : undefined;
  const contactPointId = named?.['contactPointId'];
  return contactPointId === undefined
    ? Option.none()
    : Option.some({ contactPointId, revision: Number(named?.['revision']) });
};

/**
 * Which rule admitted the invitation's contact (#1405, owner decision 2026-12-02 "Invitation inviters"): a portal (customer)
 * administrator may use only a contact Party Registry ties to the Counterparty's company (`COMPANY_TIE`); staff keep the
 * Party-read rule (`PARTY_READ`). The rule is recorded with the proof, so the release asks the tie only of a tie-admitted one.

 * `B2B_APPROVAL` (#2493): staff approved a B2B registration. The contact must be tied to the company, as for a portal
 * administrator, and the approval itself is the authority of the invitation: its approver holds no right on the company.
 */
export const InvitationContactRuleSchema = Schema.Literals(['COMPANY_TIE', 'PARTY_READ', 'B2B_APPROVAL']);
export type InvitationContactRule = typeof InvitationContactRuleSchema.Type;

/**
 * The rule of an inviter, by the namespace the principal signed in through, never by the grants they hold: the Commerce
 * portal namespace is held to the company tie, the Shell's staff namespace keeps the Party-read rule. Any other
 * principal, including one that names no namespace, has no rule, and its invitation contact is refused.
 */
export const invitationContactRuleOf = (scope: {
  readonly authenticationNamespaceId?: string | undefined;
}): Option.Option<InvitationContactRule> => {
  if (scope.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID) {
    return Option.some('COMPANY_TIE');
  }
  return scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID
    ? Option.some('PARTY_READ')
    : Option.none();
};
