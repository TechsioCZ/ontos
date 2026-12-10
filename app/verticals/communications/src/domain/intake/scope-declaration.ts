import { CommunicationRecipientPrivacySchema } from '@app/communications-contracts/communication-request';
import type { CommunicationRequest } from '@app/communications-contracts/communication-request';
import { Context, Effect, Layer, Option, Schema } from 'effect';

import type { CommunicationDecisionRequest } from '../catalog/decision-request.ts';
import type { TransactionalMessageType } from '../catalog/message-type.ts';
import type { AudienceSlotKey } from '../catalog/vocabulary.ts';
import { SubjectLocatorSchema } from '../privacy/processing-scope.ts';
import type { ProcessingScope } from '../privacy/processing-scope.ts';
import type { OriginalRecipientBinding } from '../recipient/original-binding.ts';
import { ProcessingScopeUndeclared } from './scope-declaration-errors.ts';

/**
 * What ONE message to ONE original recipient declares to Privacy (#1396, #1752). The source producer names the versioned
 * Privacy intended use and the subject locator it was given; Communications adds only facts of its own message (original
 * recipient, channel, catalog purpose) and never derives a Controller, a purpose or a legal basis. The declaration is made
 * once at the decision, stored with the intent and asked again, unchanged, before the last stoppable handoff.
 */
export interface ProcessingScopeDeclarationInput {
  readonly binding: OriginalRecipientBinding;
  readonly request: CommunicationDecisionRequest;
  readonly slotKey: AudienceSlotKey;
  /** The recipients exactly as the source published them: where its Privacy references are. */
  readonly sourceRecipients: CommunicationRequest['originalRecipients'];
  readonly type: TransactionalMessageType;
}

export interface ProcessingScopeDeclarationService {
  readonly declare: (
    input: ProcessingScopeDeclarationInput,
  ) => Effect.Effect<ProcessingScope, ProcessingScopeUndeclared>;
}

export class ProcessingScopeDeclaration extends Context.Service<
  ProcessingScopeDeclaration,
  ProcessingScopeDeclarationService
>()('@app/communications/domain/intake/scope-declaration/ProcessingScopeDeclaration') {}

/** Every Communications message type is an e-mail, and a message never changes the channel it was decided for. */
const MESSAGE_CHANNEL = 'email';

const samePrivacy = Schema.toEquivalence(CommunicationRecipientPrivacySchema);

/**
 * The published locator as Communications' own: a Privacy binding, a source record or a Party target, each exactly as the
 * source named it (AD-1). One that does not fit is no locator, so nothing is declared.
 */
const locatorOf = Schema.decodeUnknownOption(SubjectLocatorSchema, { onExcessProperty: 'error' });

const sameRecipient = (
  published: CommunicationRequest['originalRecipients'][number],
  binding: OriginalRecipientBinding,
) =>
  published.role === binding.role &&
  published.recipientRef.moduleId === binding.recipientRef.moduleId &&
  published.recipientRef.resourceType === binding.recipientRef.resourceType &&
  published.recipientRef.resourceId === binding.recipientRef.resourceId;

/**
 * The production declaration: exactly what the source published about this recipient. Nothing is declared, and so Privacy
 * is never asked about a guess and the message stops as an unresolved Privacy context, when the source published no
 * Privacy references, published different ones for the same recipient and role, or when the approved type does not name
 * exactly one Privacy purpose.
 */
export const sourceDeclaredProcessingScopeLayer = Layer.succeed(ProcessingScopeDeclaration, {
  declare: ({ binding, sourceRecipients, type }) => {
    const published = sourceRecipients.filter((recipient) => sameRecipient(recipient, binding));
    const privacy = published[0]?.privacy;
    const [catalogPurposeRef, ...otherPurposes] = type.privacyPurposeRefs;
    const subject = privacy === undefined ? Option.none() : locatorOf(privacy.subject);
    if (
      privacy === undefined ||
      Option.isNone(subject) ||
      catalogPurposeRef === undefined ||
      otherPurposes.length > 0 ||
      !published.every((other) => other.privacy !== undefined && samePrivacy(other.privacy, privacy))
    ) {
      return Effect.fail(new ProcessingScopeUndeclared({ reason: 'NO_DECLARATION' }));
    }
    return Effect.succeed({
      catalogPurposeRef,
      channel: MESSAGE_CHANNEL,
      intendedUse: privacy.intendedUse,
      recipient: binding.recipientRef,
      subject: subject.value,
    });
  },
});
