/**
 * The fixed names of the Communication Request the invitation owner commits for ONE proof of ONE Counterparty Access
 * Invitation (#1405), and by which Communications reads it back. They are references only: the request names no address,
 * proof, claim link or Permission, and a Resend of the invitation is a new proof and therefore a new request.
 *
 * - the source occurrence is the proof (`proofReference`, revision 1), valid until the invitation's own expiry;
 * - the one recipient is the invitation itself (`recipient`, role `invitee`);
 * - the original contact is the delivery binding of that proof (`endpoint`, again the proof reference), evidenced by the
 *   operation that issued the proof (`issue`);
 * - the scope names the company, the Counterparty and, for a Storefront invitation, the Storefront.
 */
export const COUNTERPARTY_INVITATION_COMMUNICATION = {
  contactResourceType: 'commerce.customer-context.counterparty-invitation-endpoint',
  issueResourceType: 'commerce.customer-context.counterparty-invitation-issue',
  messageType: 'commerce.customer-context.counterparty-access-invitation',
  purpose: 'commerce.customer-context.counterparty-access-invitation',
  recipientResourceType: 'commerce.customer-context.counterparty-invitation-recipient',
  recipientRole: 'invitee',
  sourceModule: 'commerce.customer-context',
  storefrontResourceType: 'commerce.customer-context.counterparty-invitation-storefront',
} as const;
