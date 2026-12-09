import { COUNTERPARTY_INVITATION_COMMUNICATION as INVITATION } from '@app/counterparty-invitation-contracts/counterparty-invitation-communication';

import { TemplateLanguageSchema } from '../../../shared/template-revision.ts';
import type { SeedCopyApproval } from '../../../shared/template-revision.ts';
import { INVITATION_PLACEHOLDERS } from './approved-registry.ts';

/**
 * Czech and English SEED copy of the Counterparty invitation e-mail (#1405). Like the Portal Auth seed copy it is content
 * an authorised administrator MAY prepare and activate as an own Template Revision, and nothing else: template
 * resolution never uses it, so an untouched Tenant has no text for this type and nothing is sent.
 *
 * Version 1 of the wording was approved on 9 December 2026 by the product owner, who is also the invitation owner (chat
 * approval in the implementing session: "Czech/English I approve", then "yes, I'm both, I approve"), exactly as worded
 * below and as pinned by the two content digests. The approval is about the wording only: it never puts the text in
 * force, a Tenant administrator still has to prepare and activate a revision, and the inviting company's display name is
 * operator configuration that no one approved here. A change of any word is a new version that needs a new approval; the
 * unit test pins the approved digests, so it fails until then.
 *
 * It says what PO 1B allows before the recipient is verified: that this is an invitation to OntOS Commerce, the
 * owner-approved name of the inviting company, the link to continue, that the invitation is limited and can be used once,
 * and what to do if it was not expected. No Permission, no target Counterparty, no further data.
 */
export const INVITATION_COPY_APPROVAL = {
  approvedBy: 'product owner and invitation owner',
  approvedOn: '2026-12-09',
  state: 'APPROVED',
} as const satisfies SeedCopyApproval;
export const INVITATION_COPY_VERSION = 1;

type InvitationCopyLanguage = typeof TemplateLanguageSchema.Type;

export interface InvitationCopyEntry {
  readonly body: string;
  /** The Template Revision content digest of exactly this subject, body and placeholders; the catalog test proves it. */
  readonly contentDigest: string;
  readonly language: InvitationCopyLanguage;
  readonly messageType: string;
  readonly requiredPlaceholders: readonly string[];
  readonly subject: string;
}

const companyName = `{{${INVITATION_PLACEHOLDERS.companyName}}}`;
const link = `{{${INVITATION_PLACEHOLDERS.link}}}`;

const TEXTS = {
  cs: {
    body: [
      'Dobrý den,',
      `společnost ${companyName} vás zve do OntOS Commerce. Pokračujte prosím na tomto odkazu:`,
      link,
      'Pozvánka platí jen omezenou dobu a lze ji použít jen jednou. Pokud jste ji neočekávali, tento e-mail ignorujte.',
    ],
    contentDigest: 'e40dce673d6178046bf01e4ce2851484d839e28fec61790e797e7793d2d81e4e',
    subject: 'Pozvánka do OntOS Commerce',
  },
  en: {
    body: [
      'Hello,',
      `${companyName} invites you to OntOS Commerce. Please continue using this link:`,
      link,
      'The invitation is valid for a limited time and can be used only once. If you did not expect it, ignore this email.',
    ],
    contentDigest: '63bdfd5cd2a32f89fc248c1d5788e71554a693e195c24084f61eaf4262d1aa30',
    subject: 'Your invitation to OntOS Commerce',
  },
} satisfies Record<
  InvitationCopyLanguage,
  { readonly body: readonly string[]; readonly contentDigest: string; readonly subject: string }
>;

/** Czech first: Czech is the default language while no trusted recipient locale exists. */
export const invitationDefaultCopy: readonly InvitationCopyEntry[] = TemplateLanguageSchema.literals.map(
  (language) => ({
    body: TEXTS[language].body.join('\n\n'),
    contentDigest: TEXTS[language].contentDigest,
    language,
    messageType: INVITATION.messageType,
    requiredPlaceholders: [INVITATION_PLACEHOLDERS.link, INVITATION_PLACEHOLDERS.companyName],
    subject: TEXTS[language].subject,
  }),
);

/** Obviously invented values, for a preview only: no company, link or proof of any real invitation. */
export const INVITATION_PREVIEW_VALUES = {
  companyName: 'FICTIONAL Example Company',
  link: 'https://example.invalid/invitation#FICTIONAL',
} as const;

/**
 * The read-only review of the seed copy: per language the exact subject and body, the content digest, and a preview with
 * the invented values above.
 */
export const invitationCopyReview = () =>
  [
    `# Counterparty invitation e-mail seed copy, version ${INVITATION_COPY_VERSION}: ${INVITATION_COPY_APPROVAL.state}`,
    'Approved wording, but not in use by itself: only a revision an authorised administrator prepared and activated is ever sent.',
    ...invitationDefaultCopy.map((copy) =>
      [
        `## ${copy.language}`,
        `Approval: ${INVITATION_COPY_APPROVAL.state} by ${INVITATION_COPY_APPROVAL.approvedBy} on ${INVITATION_COPY_APPROVAL.approvedOn}`,
        `Message type: ${copy.messageType}`,
        `Content digest: ${copy.contentDigest}`,
        `Subject: ${copy.subject}`,
        'Body:',
        copy.body,
        'Preview with invented values:',
        copy.body
          .replaceAll(companyName, INVITATION_PREVIEW_VALUES.companyName)
          .replaceAll(link, INVITATION_PREVIEW_VALUES.link),
      ].join('\n'),
    ),
  ].join('\n\n');
