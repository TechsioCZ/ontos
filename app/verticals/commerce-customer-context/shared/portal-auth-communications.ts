import { PortalAuthEmailFlowSchema, portalAuthOwnerSlotOf } from '@app/portal-auth-contracts/portal-auth-issuance';
import type { PortalAuthEmailFlow, PortalAuthIssuanceRef } from '@app/portal-auth-contracts/portal-auth-issuance';

/**
 * Published, schema-only vocabulary of the Portal Auth side of the Communications contract (#1406). Portal Auth is the
 * SOLE source owner of three security e-mails: the verification link, the password reset link and the second-factor
 * one-time code. This file names what Auth tells Communications about an issuance; it carries references and closed
 * keys only. No token, link, one-time code, password or address can be represented in it, so nothing here can leak by
 * construction.
 *
 * The strings below must equal the approved catalog entries of Communications (`approved-registry.ts`); the end-to-end
 * suites assert it. The message type, purpose and state names are PROPOSED names that Auth owner review confirms.
 */

export const PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE = 'commerce.customer-context';

/** Auth's own role vocabulary for the one recipient of each message: the holder of the account the issuance was made for. */
export const PORTAL_AUTH_RECIPIENT_ROLE = 'account-holder';

/**
 * The secret-bearing placeholder each approved Template Revision declares as `owner-rendered`. The generic Communications
 * renderer leaves it untouched and refuses any value for it; only Auth's protected release gives its value (ADR-0022).
 */
export const portalAuthOwnerRenderedSlotOf = (flow: PortalAuthEmailFlow): string => portalAuthOwnerSlotOf(flow);

/** The one safe reference an Auth request names: the issuance the message belongs to. */
export const PORTAL_AUTH_ISSUANCE_REFERENCE_KEY = 'portal-auth.issuance';

// The published issuance vocabulary lives with the schema-only Portal Auth contracts, so Communications reaches it without
// taking an edge to this module's package.
export {
  PORTAL_AUTH_ISSUANCE_REVISION,
  PORTAL_AUTH_RESOURCE_TYPE,
  portalAuthCommunicationPurposeOf,
  PortalAuthEmailFlowSchema,
  PortalAuthIssuanceRefSchema,
} from '@app/portal-auth-contracts/portal-auth-issuance';
export type { PortalAuthEmailFlow, PortalAuthIssuanceRef } from '@app/portal-auth-contracts/portal-auth-issuance';
export const PORTAL_AUTH_EMAIL_FLOWS = PortalAuthEmailFlowSchema.literals;

/** Source-owned replay identity: one issuance always carries the same key; a token, link, code or address never does. */
export const portalAuthIdempotencyKey = (flow: PortalAuthEmailFlow, issuanceRef: PortalAuthIssuanceRef): string =>
  `portal-auth.${flow}.${issuanceRef}`;
