import { CommunicationRecipientPrivacySchema } from '@app/communications-contracts/communication-request';
import { Layer, Context, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { AudienceSlotKeySchema, RecipientRoleSchema } from '../../src/domain/catalog/vocabulary.ts';
import {
  ProcessingScopeDeclaration,
  sourceDeclaredProcessingScopeLayer,
} from '../../src/domain/intake/scope-declaration.ts';
import type { ProcessingEligibilityQuery } from '../../src/domain/privacy/eligibility-gate.ts';
import { privacyQuestionOf } from '../../src/integrations/privacy-eligibility-gate.ts';
import { communicationRequest } from '../support/intake-fixtures.ts';
import { fixtureRequest, fixtureType } from './support/catalog-fixtures.ts';
import { FIXTURE_INTENDED_USE, fixtureBindingRef } from './support/privacy-fixtures.ts';
import { binding } from './support/recipient-fixtures.ts';

/**
 * The PRODUCTION declaration of what a message states to Privacy, from what the source published about its recipient.
 * Nothing here is a fixture scope: the channel and the subject are the ones Communications really sends.
 */
const recipient = binding('original-recipient', 'customer-1');

type PublishedPrivacy = typeof CommunicationRecipientPrivacySchema.Encoded;

const declaredFrom = (privacy: PublishedPrivacy) =>
  Effect.gen(function* declare() {
    const request = communicationRequest({ bindings: [recipient] });
    const [published, ...others] = request.originalRecipients;
    const sourceRecipients: typeof request.originalRecipients = [
      { ...published, privacy: yield* Schema.decodeUnknownEffect(CommunicationRecipientPrivacySchema)(privacy) },
      ...others,
    ];
    return yield* Context.get(
      yield* Layer.build(sourceDeclaredProcessingScopeLayer),
      ProcessingScopeDeclaration,
    ).declare({
      binding: recipient,
      request: fixtureRequest(),
      slotKey: AudienceSlotKeySchema.make('primary'),
      sourceRecipients,
      type: fixtureType(),
    });
  });

const queryOf = (scope: ProcessingEligibilityQuery['scope']): ProcessingEligibilityQuery => ({
  occurrence: fixtureRequest().occurrence,
  recipient: { recipientRef: recipient.recipientRef, role: RecipientRoleSchema.make('original-recipient') },
  scope,
  sourceModule: fixtureRequest().source.moduleKey,
  tenantId: fixtureRequest().tenantId,
  typeId: fixtureType().typeId,
});

describe('the channel Communications states to Privacy (review #7)', () => {
  it.effect('is `email` in the declared scope and in the question Privacy receives', () =>
    Effect.gen(function* channel() {
      const bindingRef = fixtureBindingRef('customer-1');
      const scope = yield* declaredFrom({
        intendedUse: FIXTURE_INTENDED_USE,
        subject: { bindingRef, kind: 'PRIVACY_BINDING' },
      });
      expect(scope.channel).toBe('email');
      const question = yield* privacyQuestionOf(queryOf(scope));
      expect(question.request).toMatchObject({ channel: 'email' });
    }),
  );
});
