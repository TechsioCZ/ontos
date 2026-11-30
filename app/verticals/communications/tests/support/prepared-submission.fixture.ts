import { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '@app/communications-contracts/communication-intake';
import {
  CommunicationPurposeKeySchema,
  CommunicationResourceRefSchema,
  OriginalRecipientBindingSchema,
} from '@app/communications-contracts/communication-request';
import { ObservationTenantIdSchema } from '@app/communications-contracts/message-handoff';
import type { PreparedSubmission } from '@app/communications-contracts/prepared-submission';
import { Redacted, Schema } from 'effect';

/** One FICTIONAL prepared submission, for a test of the adapter composition that needs no database. */
export const preparedSubmissionOf = (): PreparedSubmission => ({
  attemptId: DeliveryAttemptIdSchema.make('2c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a12'),
  channel: 'email',
  documents: [],
  intentId: MessageIntentIdSchema.make('1c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a11'),
  purpose: CommunicationPurposeKeySchema.make('fixture.source.notice'),
  recipientRef: Schema.decodeUnknownSync(CommunicationResourceRefSchema)({
    moduleId: 'fixture.source',
    resourceId: 'contact-1',
    resourceType: 'fixture.source.contact',
  }),
  recipientRole: Schema.decodeUnknownSync(OriginalRecipientBindingSchema.fields.role)('primary'),
  subject: Redacted.make('[FICTIONAL TEST COPY] subject'),
  template: {
    contentDigest: 'a'.repeat(64),
    language: 'cs',
    revisionId: '3c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a13',
    revisionNumber: 1,
  },
  tenantId: ObservationTenantIdSchema.make('0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a01'),
  text: Redacted.make('[FICTIONAL TEST COPY] text'),
  to: Redacted.make('person@example.test'),
  typeId: 'fixture.source.notice',
});
