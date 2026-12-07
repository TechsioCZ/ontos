import { Option } from 'effect';

/**
 * The one delivery binding an invitation message can be sent to (#1405): `VERIFIED_CONTACT_POINT` naming one e-mail
 * Contact Point revision as `<contact point id>:<revision>`. `APPROVED_RECIPIENT_DISCOVERY` has no owner that answers
 * with an address. Whether the revision is Current is Party Registry's to say: Create and Resend ask it as the inviter,
 * and it is asked again when the message is prepared.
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
