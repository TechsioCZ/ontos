import { inspect } from 'node:util';

import { Redacted, Result, Schema, flow } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ProviderBindingSchema } from '../../src/prepared-submission.ts';
import type { PreparedSubmission } from '../../src/prepared-submission.ts';
import { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '../../src/communication-intake.ts';
import { CommunicationPurposeKeySchema, OriginalRecipientBindingSchema } from '../../src/communication-request.ts';
import { ObservationTenantIdSchema } from '../../src/message-handoff.ts';

const decodeBinding = Schema.decodeUnknownResult(ProviderBindingSchema, { onExcessProperty: 'error' });
const accepts = flow(decodeBinding, Result.isSuccess);

const binding = {
  accountRef: 'fixture-account',
  configurationRef: 'fixture-configuration-1',
  contentDigest: 'f'.repeat(64),
  digestKeyRef: 'fixture-digest-key-1',
  environment: 'sandbox',
  idempotencyKey: 'ontos-attempt-33333333-3333-4333-8333-333333333333',
  providerKey: 'resend:fixture-account:sandbox',
};

describe('the stored provider binding of one attempt carries safe data only (#1617)', () => {
  it('accepts exactly references, a digest and the provider identity', () => {
    expect(accepts(binding)).toBe(true);
    expect(Object.keys(ProviderBindingSchema.fields).toSorted()).toEqual(Object.keys(binding).toSorted());
  });

  it('has no room for an address, a URL, a bearer value or a further field', () => {
    for (const field of Object.keys(binding)) {
      for (const unsafe of ['person@example.test', 'https://example.test/reset?token=x', 'Bearer abc', '']) {
        expect([field, unsafe, accepts({ ...binding, [field]: unsafe })]).toEqual([field, unsafe, false]);
      }
    }
    expect(accepts({ ...binding, apiKey: 're_fixture' })).toBe(false);
    expect(accepts({ ...binding, accountRef: 'a'.repeat(65) })).toBe(false);
    expect(accepts({ ...binding, environment: 'live:eu' })).toBe(false);
  });
});

/** Every protected value of a prepared submission is a canary; every other field is a safe identity or reference. */
const prepared: PreparedSubmission = {
  attemptId: DeliveryAttemptIdSchema.make('33333333-3333-4333-8333-333333333333'),
  channel: 'email',
  documents: [],
  html: Redacted.make('<p>CANARY-HTML</p>'),
  intentId: MessageIntentIdSchema.make('22222222-2222-4222-8222-222222222222'),
  purpose: CommunicationPurposeKeySchema.make('fixture.single'),
  recipientRef: Schema.decodeUnknownSync(OriginalRecipientBindingSchema.fields.recipientRef)({
    moduleId: 'fixture.party',
    resourceId: 'recipient-1',
    resourceType: 'fixture.recipient',
  }),
  recipientRole: Schema.decodeUnknownSync(OriginalRecipientBindingSchema.fields.role)('account-holder'),
  subject: Redacted.make('CANARY-SUBJECT'),
  template: {
    contentDigest: 'a'.repeat(64),
    language: 'cs',
    revisionId: '44444444-4444-4444-8444-444444444444',
    revisionNumber: 1,
  },
  tenantId: ObservationTenantIdSchema.make('11111111-1111-4111-8111-111111111111'),
  text: Redacted.make('CANARY-TEXT'),
  to: Redacted.make('canary-address@example.test'),
  typeId: 'fixture.single-message',
};

describe('a prepared submission that reaches an ordinary serializer shows no protected value (#1617 AC5)', () => {
  it('keeps address, subject, text and html out of JSON and string forms', () => {
    const shown = `${JSON.stringify(prepared)}\n${inspect(prepared, { depth: 5 })}`;
    expect(shown).not.toMatch(/canary/iu);
    expect(JSON.stringify(prepared)).toContain(prepared.attemptId);
  });
});
