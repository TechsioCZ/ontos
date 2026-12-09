import type { SeedCopyApproval, TemplateIdentity } from '../../../shared/template-revision.ts';
import { INVITATION_COPY_APPROVAL, INVITATION_COPY_VERSION, invitationDefaultCopy } from './invitation-copy-draft.ts';
import {
  PORTAL_AUTH_DEFAULT_COPY_APPROVAL,
  PORTAL_AUTH_DEFAULT_COPY_VERSION,
  portalAuthDefaultCopy,
} from './portal-auth-copy-draft.ts';

/**
 * The seed texts an administrator MAY prepare and activate as an own Template Revision (#1398, #1406, R-D1). A seed text
 * is NEVER used by itself: template resolution knows only revisions an authorised administrator prepared AND activated,
 * so an untouched Tenant has no text for the Portal Auth and invitation types (tenant mode B and TPL-05 then apply) and
 * nothing here is a shared or global registry. The set is fixed in code and only feeds the review Read and the review
 * script.
 */
export interface BuiltInTemplateDefault {
  /** Who still has to confirm this wording, or who confirmed it and when. An approval never puts the text in force. */
  readonly approval: SeedCopyApproval;
  readonly body: string;
  readonly contentDigest: string;
  readonly language: TemplateIdentity['language'];
  readonly messageType: string;
  readonly optionalPlaceholders: readonly string[];
  readonly requiredPlaceholders: readonly string[];
  readonly subject: string;
  /** The catalog version of the wording. */
  readonly version: number;
}

const seedTexts: readonly BuiltInTemplateDefault[] = [
  ...portalAuthDefaultCopy.map((copy): BuiltInTemplateDefault => ({
    approval: PORTAL_AUTH_DEFAULT_COPY_APPROVAL,
    body: copy.body,
    contentDigest: copy.contentDigest,
    language: copy.language,
    messageType: copy.messageType,
    optionalPlaceholders: [],
    requiredPlaceholders: [copy.ownerRenderedSlot],
    subject: copy.subject,
    version: PORTAL_AUTH_DEFAULT_COPY_VERSION,
  })),
  ...invitationDefaultCopy.map((copy): BuiltInTemplateDefault => ({
    approval: INVITATION_COPY_APPROVAL,
    body: copy.body,
    contentDigest: copy.contentDigest,
    language: copy.language,
    messageType: copy.messageType,
    optionalPlaceholders: [],
    requiredPlaceholders: copy.requiredPlaceholders,
    subject: copy.subject,
    version: INVITATION_COPY_VERSION,
  })),
];

/** Every seed text, Czech first per message type. */
export const allBuiltInTemplateDefaults = (): readonly BuiltInTemplateDefault[] => seedTexts;
