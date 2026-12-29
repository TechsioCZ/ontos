import { Context, Effect, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CommunicationResourceRefSchema, RecipientRoleSchema } from '../../src/domain/catalog/vocabulary.ts';
import { DocumentLinkOwner } from '../../src/domain/documents/document-owner.ts';
import { DocumentPinSchema, pinStillHolds, samePin } from '../../src/domain/documents/document-pin.ts';
import type { DocumentPin } from '../../src/domain/documents/document-pin.ts';
import { DocumentPolicySchema } from '../../src/domain/documents/document-policy.ts';
import { DocumentReferenceSchema, orderedReferences } from '../../src/domain/documents/document-reference.ts';
import { decodeIntakeInput } from '../../src/domain/intake/intake-input.ts';
import { requestFingerprintOf } from '../../src/domain/intake/identity.ts';
import { discloseDocuments } from '../../src/handoff/document-disclosure-step.ts';
import type { DocumentStepInput } from '../../src/handoff/document-disclosure-step.ts';
import { diagnostics, rendered } from '../support/diagnostics.ts';
import {
  assetRef,
  documentOwnerDouble,
  documentRef,
  LINK_CANARY,
  openLinkOf,
} from '../support/document-owner-double.ts';
import { communicationRequest, originalRecipient } from '../support/intake-fixtures.ts';
import { NodeCrypto } from '@effect/platform-node';
import { FIXTURE_TENANT_ID, fixtureType } from './support/catalog-fixtures.ts';
import { recipientRef } from './support/access-fixtures.ts';

/** [#1409] The document step and the request mapping as pure decisions, with the labelled double of the document owner. */
const decodePolicy = Schema.decodeUnknownSync(DocumentPolicySchema);
const policy = decodePolicy({
  attachment: { kind: 'NOT_ALLOWED' },
  classification: 'fixture.classification.customer',
  documentOwner: 'fixture.documents',
  link: 'ALLOWED',
  recipientScope: 'ORIGINAL_RECIPIENT',
});
const decodeReference = Schema.decodeUnknownSync(DocumentReferenceSchema);
const reference = (id: string) =>
  decodeReference({
    classification: 'fixture.classification.customer',
    document: { moduleId: 'fixture.documents', resourceId: id, resourceType: 'fixture.documents.document' },
    recipientScope: 'ORIGINAL_RECIPIENT',
  });
const stepInput = (overrides: Partial<DocumentStepInput> = {}): DocumentStepInput => ({
  attemptId: 'fixture-attempt-1',
  documents: [reference('doc-1')],
  intentId: 'fixture-intent-1',
  linkSlot: 'document_link',
  pinned: [],
  policy,
  recipient: { recipientRef, role: RecipientRoleSchema.make('original-recipient') },
  tenantId: FIXTURE_TENANT_ID,
  typeId: fixtureType().typeId,
  ...overrides,
});
const withAttachment = decodePolicy({
  attachment: { approvalKey: 'fixture.rule.attachment', kind: 'APPROVED' },
  classification: 'fixture.classification.customer',
  documentOwner: 'fixture.documents',
  link: 'ALLOWED',
  recipientScope: 'ORIGINAL_RECIPIENT',
});
const attachmentReference = (id: string) =>
  decodeReference({
    classification: 'fixture.classification.customer',
    document: { moduleId: 'fixture.documents', resourceId: id, resourceType: 'fixture.documents.document' },
    form: 'ATTACHMENT',
    recipientScope: 'ORIGINAL_RECIPIENT',
  });
const pinOf = (assetId: string, position = 0): DocumentPin =>
  Schema.decodeUnknownSync(DocumentPinSchema)({
    assetRef: assetRef(assetId),
    classification: 'fixture.classification.customer',
    document: documentRef('doc-1'),
    form: 'LINK',
    position,
    revision: 1,
  });

describe('the document step asks the owner only for named documents and never repoints a pin', () => {
  it.effect(
    '[#1666] the links fill the one link slot, one per line in their order, and are no part of what is pinned',
    () =>
      Effect.gen(function* linkValues() {
        const owner = documentOwnerDouble();
        owner.assign('doc-1', assetRef('asset-1'));
        owner.assign('doc-2', assetRef('asset-2'));
        const verdict = yield* discloseDocuments(
          stepInput({ documents: [reference('doc-1'), reference('doc-2')] }),
        ).pipe(Effect.provideContext(owner.context));
        const filled = verdict.kind === 'CLEARED' ? verdict.slotValues : [];
        expect(filled?.map(({ slot, value }) => [slot, Redacted.value(value)])).toEqual([
          [
            'document_link',
            [openLinkOf('asset-1', 'fixture-attempt-1'), openLinkOf('asset-2', 'fixture-attempt-1')].join('\n'),
          ],
        ]);
        expect(JSON.stringify([verdict.toPin, verdict.existing, verdict])).not.toContain(LINK_CANARY);
        // the owner was asked about exactly this attempt of this intent for the original recipient
        expect(
          owner.queries.map(({ attemptId, intentId, recipient }) => [attemptId, intentId, recipient.recipientRef]),
        ).toEqual([
          ['fixture-attempt-1', 'fixture-intent-1', recipientRef],
          ['fixture-attempt-1', 'fixture-intent-1', recipientRef],
        ]);
        // an attachment that was approved carries no link at all
        const attachment = yield* discloseDocuments(
          stepInput({ documents: [attachmentReference('doc-1')], policy: withAttachment }),
        ).pipe(Effect.provideContext(owner.context));
        expect(attachment).toMatchObject({ kind: 'CLEARED', slotValues: [], toPin: [{ form: 'ATTACHMENT' }] });
      }),
  );

  it.effect('[#1667 AC-D2] a link prepared for another recipient or attempt is refused and never filled in', () =>
    Effect.gen(function* swapped() {
      const owner = documentOwnerDouble();
      const verdictFor = (preparedFor: NonNullable<Parameters<typeof owner.assign>[2]>['preparedFor']) => {
        owner.assign('doc-1', assetRef('asset-1'), { preparedFor });
        return discloseDocuments(stepInput()).pipe(Effect.provideContext(owner.context));
      };
      const otherRecipient = yield* verdictFor({ recipientRef: documentRef('another-recipient') });
      const otherAttempt = yield* verdictFor({ attemptId: 'fixture-attempt-2' });
      expect([otherRecipient, otherAttempt]).toEqual([
        {
          kind: 'STOPPED',
          reasons: [{ category: 'DOCUMENT_RECIPIENT_MISMATCH', cause: 'DOCUMENT_RECIPIENT_MISMATCH', proven: true }],
        },
        {
          kind: 'STOPPED',
          reasons: [{ category: 'DOCUMENT_OWNER_UNAVAILABLE', cause: 'DOCUMENT_OWNER_UNAVAILABLE', proven: false }],
        },
      ]);
      expect(rendered([otherRecipient, otherAttempt])).not.toContain(LINK_CANARY);
    }),
  );

  it.effect('a defect of the document owner holds the document and keeps its text out of logs and spans (#1636)', () =>
    Effect.gen(function* ownerDefect() {
      const seen = diagnostics();
      const dying = Context.make(DocumentLinkOwner, {
        resolve: () => Effect.die(new Error('LEAK-DOCUMENT-LINK')),
      });
      const verdict = yield* seen.capture(discloseDocuments(stepInput()).pipe(Effect.provideContext(dying)));
      expect(verdict).toEqual({
        kind: 'STOPPED',
        reasons: [{ category: 'DOCUMENT_OWNER_UNAVAILABLE', cause: 'DOCUMENT_OWNER_UNAVAILABLE', proven: false }],
      });
      expect(seen.logs.join('\n')).toContain('DOCUMENT_OWNER_DEFECT');
      expect(seen.spans.some((span) => span.startsWith('Communications.assessDocumentDisclosure'))).toBe(true);
      expect(rendered([verdict, seen.logs, seen.spans])).not.toContain('LEAK-');
    }),
  );

  it.effect('a message that names no document never asks the owner', () =>
    Effect.gen(function* none() {
      const owner = documentOwnerDouble();
      const verdict = yield* discloseDocuments(stepInput({ documents: [] })).pipe(Effect.provideContext(owner.context));
      expect(verdict).toEqual({ existing: [], kind: 'CLEARED', slotValues: [], toPin: [] });
      expect(owner.asked).toEqual([]);
    }),
  );

  it.effect(
    'the first answer of the owner becomes a pin to store; a stored pin that still holds is kept as it is',
    () =>
      Effect.gen(function* pins() {
        const owner = documentOwnerDouble();
        owner.assign('doc-1', assetRef('asset-1'));
        const first = yield* discloseDocuments(stepInput()).pipe(Effect.provideContext(owner.context));
        expect(first).toMatchObject({
          existing: [],
          kind: 'CLEARED',
          toPin: [{ assetRef: assetRef('asset-1'), position: 0 }],
        });
        const again = yield* discloseDocuments(stepInput({ pinned: [pinOf('asset-1')] })).pipe(
          Effect.provideContext(owner.context),
        );
        expect(again).toMatchObject({ existing: [pinOf('asset-1')], kind: 'CLEARED', toPin: [] });
      }),
  );

  it.effect('an owner that now names another Asset is a proven stop, never a repoint', () =>
    Effect.gen(function* repoint() {
      const owner = documentOwnerDouble();
      owner.assign('doc-1', assetRef('asset-2'));
      const verdict = yield* discloseDocuments(stepInput({ pinned: [pinOf('asset-1')] })).pipe(
        Effect.provideContext(owner.context),
      );
      expect(verdict).toEqual({
        kind: 'STOPPED',
        reasons: [{ category: 'DOCUMENT_PIN_NOT_CURRENT', cause: 'DOCUMENT_PIN_NOT_CURRENT', proven: true }],
      });
    }),
  );

  it.effect('every stop is reported, the proven ones first', () =>
    Effect.gen(function* many() {
      const owner = documentOwnerDouble();
      owner.assign('doc-1', assetRef('asset-1'), { media: 'UNAVAILABLE' });
      owner.assign('doc-2', assetRef('asset-2'), { disclosure: 'FORBIDDEN' });
      const verdict = yield* discloseDocuments(stepInput({ documents: [reference('doc-1'), reference('doc-2')] })).pipe(
        Effect.provideContext(owner.context),
      );
      expect(verdict).toMatchObject({
        kind: 'STOPPED',
        reasons: [
          { category: 'DOCUMENT_OWNER_FORBIDDEN', proven: true },
          { category: 'DOCUMENT_MEDIA_UNAVAILABLE', proven: false },
        ],
      });
    }),
  );

  it('a pin names a Core Media Asset V1 and holds only for the same Asset and form', () => {
    expect(() =>
      Schema.decodeUnknownSync(DocumentPinSchema)({ ...pinOf('a'), assetRef: documentRef('doc-1') }),
    ).toThrow();
    expect(() => Schema.decodeUnknownSync(DocumentPinSchema)({ ...pinOf('a'), revision: 2 })).toThrow();
    const link = { assetRef: assetRef('asset-1'), revision: 1 } as const;
    const document = documentRef('doc-1');
    expect(pinStillHolds(pinOf('asset-1'), { document, form: 'LINK', link })).toBe(true);
    expect(pinStillHolds(pinOf('asset-1'), { document, form: 'ATTACHMENT', link })).toBe(false);
    expect(pinStillHolds(pinOf('asset-2'), { document, form: 'LINK', link })).toBe(false);
    // the pin of a position holds only for the document the reference at that position names (#1409)
    expect(pinStillHolds(pinOf('asset-1'), { document: documentRef('doc-2'), form: 'LINK', link })).toBe(false);
  });

  it('two pins are the same pin only when every fact of the position is the same', () => {
    expect(samePin(pinOf('asset-1'), pinOf('asset-1'))).toBe(true);
    expect(samePin(pinOf('asset-1'), pinOf('asset-2'))).toBe(false);
    expect(samePin(pinOf('asset-1'), pinOf('asset-1', 1))).toBe(false);
    expect(samePin(pinOf('asset-1'), { ...pinOf('asset-1'), form: 'ATTACHMENT' })).toBe(false);
  });

  it.effect('a stored pin of another document than the one the reference names stops the message', () =>
    Effect.gen(function* repositioned() {
      const owner = documentOwnerDouble();
      owner.assign('doc-1', assetRef('asset-1'));
      const verdict = yield* discloseDocuments(
        stepInput({ pinned: [{ ...pinOf('asset-1'), document: documentRef('doc-9') }] }),
      ).pipe(Effect.provideContext(owner.context));
      expect(verdict).toMatchObject({ kind: 'STOPPED', reasons: [{ category: 'DOCUMENT_PIN_NOT_CURRENT' }] });
    }),
  );
});

it.layer(NodeCrypto.layer)(
  'the request carries documents as safe references and keeps its meaning without them',
  (suite) => {
    const bindings = [originalRecipient('customer-1')];
    const named = (documents: NonNullable<Parameters<typeof communicationRequest>[0]['documents']>) =>
      communicationRequest({ bindings, documents, tenantId: FIXTURE_TENANT_ID });

    suite.effect(
      'maps the references into the intake in a canonical order and none for a request without documents',
      () =>
        Effect.gen(function* mapping() {
          const input = yield* decodeIntakeInput(
            named([{ documentId: 'doc-b' }, { documentId: 'doc-a', form: 'ATTACHMENT' }]),
          );
          expect(input.documents.map(({ document }) => document.resourceId)).toEqual(['doc-a', 'doc-b']);
          expect(input.documents[0]).toMatchObject({
            classification: 'fixture.classification.customer',
            form: 'ATTACHMENT',
          });
          expect((yield* decodeIntakeInput(named([]))).documents).toEqual([]);
          expect(
            orderedReferences([reference('b'), reference('a')]).map(({ document }) => document.resourceId),
          ).toEqual(['a', 'b']);
          // a persisted position never depends on a locale: code-unit order, so an upper-case id sorts before a lower-case one and
          // punctuation sorts by its code (`-` < `.` < `:` < `_`), the same on every runtime, ICU version and collation
          expect(
            orderedReferences(['b', 'a_1', 'a:1', 'B', 'a', 'a.1', 'A', 'a-1'].map(reference)).map(
              ({ document }) => document.resourceId,
            ),
          ).toEqual(['A', 'B', 'a', 'a-1', 'a.1', 'a:1', 'a_1', 'b']);
          expect(Schema.is(CommunicationResourceRefSchema)(input.documents[0]?.document)).toBe(true);
        }),
    );

    suite.effect(
      'a request without documents keeps its fingerprint; named documents are part of its meaning, in any order',
      () =>
        Effect.gen(function* fingerprints() {
          const plain = yield* requestFingerprintOf(named([]));
          const one = yield* requestFingerprintOf(named([{ documentId: 'doc-a' }]));
          const two = yield* requestFingerprintOf(named([{ documentId: 'doc-a' }, { documentId: 'doc-b' }]));
          const swapped = yield* requestFingerprintOf(named([{ documentId: 'doc-b' }, { documentId: 'doc-a' }]));
          expect(new Set([plain, one, two]).size).toBe(3);
          expect(swapped).toBe(two);
        }),
    );
  },
);
