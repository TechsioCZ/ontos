import type { PreparedSubmission } from '@app/communications-contracts/prepared-submission';
import { Context, DateTime, Effect, Redacted, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import { ProtectedRelease, ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { SelectedLanguageDecisionSchema } from '../../src/domain/language/vocabulary.ts';
import type { GenericValue } from '../../src/domain/language/values.ts';
import { askRelease, bindPreparedSubmission } from '../../src/handoff/prepare-submission.ts';
import type { AttemptContent } from '../../src/handoff/prepare-submission.ts';
import { openLinkOf } from '../support/document-owner-double.ts';
import { communicationRequest, originalRecipient } from '../support/intake-fixtures.ts';
import { FIXTURE_TENANT_ID, fixtureRequest, fixtureType } from './support/catalog-fixtures.ts';
import { ORIGINAL_ADDRESS } from './support/recipient-fixtures.ts';

/**
 * [#1666] [#1669] A message that carries a document leaves only WITH the document's link. The released values decide which
 * paragraphs of the pinned text are left out, so the finished message is checked, not the pinned text. Fictional copy.
 */

const LINK_SLOT = 'document_link';
const MASK = 'p***@e***';
const LINK = openLinkOf('asset-1', 'fixture-attempt-1');
const type = fixtureType({
  documents: {
    attachment: { kind: 'NOT_ALLOWED' },
    classification: 'fixture.classification.customer',
    documentOwner: 'fixture.documents',
    link: 'ALLOWED',
    linkSlot: LINK_SLOT,
    recipientScope: 'ORIGINAL_RECIPIENT',
  },
  placeholderContract: {
    placeholders: [
      { kind: 'text', name: 'note', omission: 'omit-paragraph', ownerSupplied: true, required: false },
      { kind: 'owner-rendered', name: LINK_SLOT, required: false },
    ],
  },
});
const binding = originalRecipient('customer-1');
const language = Schema.decodeUnknownSync(SelectedLanguageDecisionSchema)({
  basis: 'trusted-context',
  language: 'cs',
  mode: 'B',
  outcome: 'selected',
  pin: {
    channel: 'email',
    decisionTime: '2026-11-18T09:30:00.000Z',
    language: 'cs',
    messageType: type.typeId,
    revisionId: '33333333-3333-4333-8333-333333333333',
    revisionNumber: 1,
    scope: { kind: 'tenant' },
    templateTypeId: '44444444-4444-4444-8444-444444444444',
  },
  policy: { platformDefaultVersion: 1, source: 'platform-default' },
});
const contentOf = (body: string): AttemptContent => ({
  attemptId: DeliveryAttemptIdSchema.make('55555555-5555-4555-8555-555555555555'),
  binding,
  decisionRequest: fixtureRequest({ occurrenceId: 'fixture-occurrence-1', purpose: type.purpose }),
  intentId: MessageIntentIdSchema.make('66666666-6666-4666-8666-666666666666'),
  language,
  request: communicationRequest({ bindings: [binding], tenantId: FIXTURE_TENANT_ID }),
  revision: {
    body,
    contentDigest: 'a'.repeat(64),
    createdAt: DateTime.makeUnsafe('2026-11-18T09:30:00.000Z'),
    createdByPrincipalId: 'fixture-principal',
    optionalPlaceholders: ['note', LINK_SLOT],
    placeholdersUsed: ['note', LINK_SLOT],
    reason: 'fixture',
    requiredPlaceholders: [],
    revisionId: language.pin.revisionId,
    revisionNumber: 1,
    subject: '[FICTIONAL] subject',
    templateTypeId: language.pin.templateTypeId,
  },
  storedMask: MASK,
  tenantId: FIXTURE_TENANT_ID,
  type,
});

const boundEndpoint = {
  channel: 'email' as const,
  contactRef: binding.originalContact?.contactRef ?? binding.recipientRef,
  contactRevision: 1,
  mask: MASK,
};

/** The preparation of one attempt: the release answers with `note`, the transport records what it was handed. */
const prepare = Effect.fnUntraced(function* run(body: string, note: string | null) {
  const handed: PreparedSubmission[] = [];
  const values: Record<string, Redacted.Redacted<GenericValue>> = note === null
    ? {}
    : { note: Redacted.make({ kind: 'text', value: note }) };
  const owners = Context.merge(
    Context.make(ProtectedRelease, {
      release: ({ binding: echoed, recipientRef }) =>
        Effect.succeed(
          ProtectedReleaseAnswer.Released({
            binding: echoed,
            endpoint: { ...boundEndpoint, address: Redacted.make(ORIGINAL_ADDRESS) },
            ownerSlots: new Map(),
            ownerValues: values,
            recipientRef,
          }),
        ),
    }),
    Context.make(MessageHandoff, {
      bind: (submission) => {
        handed.push(submission);
        const { attemptId, intentId, tenantId } = submission;
        return Effect.succeed({
          kind: 'NOT_SUBMITTED' as const,
          result: {
            attemptId,
            intentId,
            outcome: { kind: 'NOT_ATTEMPTED' as const, reason: 'NO_ADAPTER_CONFIGURED' as const },
            tenantId,
          },
        });
      },
    }),
  );
  const content = contentOf(body);
  const result = yield* Effect.gen(function* attempt() {
    const release = yield* askRelease(content, boundEndpoint);
    return yield* bindPreparedSubmission({
      boundEndpoint,
      content,
      documents: [],
      pins: [],
      release,
      slotValues: [{ slot: LINK_SLOT, value: Redacted.make(LINK) }],
    });
  }).pipe(Effect.provideContext(owners));
  return { handed, result };
});

const SHARED = '[FICTIONAL] Hello.\n\n[FICTIONAL] {{note}} Open it here: {{document_link}}';

describe('a document link is never left out of the message that was to carry it', () => {
  it.effect.each([
    { named: 'left out', note: null },
    { named: 'blank', note: '   ' },
  ])('stops and hands nothing over when an optional value $named drops the paragraph of the link', ({ note }) =>
    Effect.gen(function* dropped() {
      const { handed, result } = yield* prepare(SHARED, note);
      expect(Result.isFailure(result) ? result.failure : 'bound').toEqual({
        category: 'DOCUMENT_LINK_SLOT_OMITTED',
        cause: 'DOCUMENT_LINK_SLOT_OMITTED',
        proven: false,
      });
      expect(handed).toEqual([]);
    }),
  );

  it.effect.each([
    { body: SHARED, named: 'the value of its paragraph was released', note: 'Ready.' },
    {
      body: '[FICTIONAL] {{note}}\n\n[FICTIONAL] Open it here: {{document_link}}',
      named: 'only another paragraph is left out',
      note: null,
    },
  ])('hands the link over in text and HTML when $named', ({ body, note }) =>
    Effect.gen(function* carried() {
      const { handed, result } = yield* prepare(body, note);
      expect(Result.isSuccess(result)).toBe(true);
      const parts = handed.flatMap(({ html, text }) => [text, html].filter((part) => part !== undefined));
      expect(parts.map((part) => Redacted.value(part))).toEqual([
        expect.stringContaining(LINK),
        expect.stringContaining('https://'),
      ]);
    }),
  );
});
