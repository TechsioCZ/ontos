import { CommunicationResourceRefSchema } from '@app/communications-contracts/communication-request';
import type { PreparedDocumentLink } from '@app/communications-contracts/prepared-submission';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { DocumentPinSchema } from '../../src/domain/documents/document-pin.ts';
import type { DocumentPin } from '../../src/domain/documents/document-pin.ts';
import { documentMismatchOf } from '../../src/handoff/prepare-submission.ts';

/**
 * [#1666 addendum AC-D2] Before submission every prepared document is held against its pin: revision 1, a Core Media Asset,
 * the original recipient, one document per slot and the very Asset that was pinned. A mismatch is refused with the closed
 * document reason and nothing reaches the transport. Fictional references.
 */

const ref = (moduleId: string, resourceType: string, resourceId: string) => ({ moduleId, resourceId, resourceType });
const asset = (id: string) => ref('core.media', 'core.media.asset', id);

const pinAt = (position: number): DocumentPin =>
  Schema.decodeUnknownSync(DocumentPinSchema)({
    assetRef: asset(`asset-${String(position)}`),
    classification: 'fixture.classification.customer',
    document: ref('fixture.documents', 'fixture.document', `document-${String(position)}`),
    form: 'LINK',
    position,
    revision: 1,
  });

const published = Schema.decodeUnknownSync(CommunicationResourceRefSchema);

/** The prepared link of a pin; an override forges a value past the published type, as a regression could. */
/** What a regression could put into a prepared link past its published type. */
interface Forgery {
  readonly assetRef?: ReturnType<typeof ref>;
  readonly documentRef?: ReturnType<typeof ref>;
  readonly form?: string;
  readonly position?: number;
  readonly recipientScope?: string;
  readonly revision?: number;
}

const linkOf = (pin: DocumentPin, overrides: Forgery = {}): PreparedDocumentLink => {
  const link: PreparedDocumentLink = {
    assetRef: published(pin.assetRef),
    classification: pin.classification,
    documentRef: published(pin.document),
    form: 'LINK',
    position: pin.position,
    recipientScope: 'ORIGINAL_RECIPIENT',
    revision: 1,
  };
  return Object.assign(link, overrides);
};

const pins = [pinAt(0), pinAt(1)];
const first = linkOf(pinAt(0));
const second = linkOf(pinAt(1));
const links = [first, second];

describe('a prepared document is held against its pin before submission (#1666 AC-D2)', () => {
  it('control: the prepared links of exactly the pins pass', () => {
    expect(documentMismatchOf(pins, links)).toBeUndefined();
    expect(documentMismatchOf([], [])).toBeUndefined();
  });

  it.each([
    ['another revision', [linkOf(pinAt(0), { revision: 2 }), second], 'DOCUMENT_REVISION_NOT_CURRENT'],
    [
      'an Asset that is no Core Media Asset',
      [linkOf(pinAt(0), { assetRef: ref('fixture.documents', 'fixture.document', 'asset-0') }), second],
      'DOCUMENT_ASSET_NOT_CORE_MEDIA',
    ],
    [
      'another recipient scope',
      [linkOf(pinAt(0), { recipientScope: 'ANY_RECIPIENT' }), second],
      'DOCUMENT_RECIPIENT_SCOPE_MISMATCH',
    ],
    ['an attachment', [linkOf(pinAt(0), { form: 'ATTACHMENT' }), second], 'DOCUMENT_ATTACHMENT_UNSUPPORTED'],
    ['two documents in one slot', [first, linkOf(pinAt(1), { position: 0 })], 'DOCUMENT_PIN_NOT_CURRENT'],
    [
      'another Asset than the pinned one',
      [linkOf(pinAt(0), { assetRef: asset('asset-9') }), second],
      'DOCUMENT_PIN_NOT_CURRENT',
    ],
    [
      'another document than the pinned one',
      [linkOf(pinAt(0), { documentRef: ref('fixture.documents', 'fixture.document', 'document-9') }), second],
      'DOCUMENT_PIN_NOT_CURRENT',
    ],
    ['a document that was never pinned', [...links, linkOf(pinAt(2))], 'DOCUMENT_PIN_NOT_CURRENT'],
    ['a pinned document left out', [first], 'DOCUMENT_PIN_NOT_CURRENT'],
  ] as const)('%s is refused', (_case, prepared, reason) => {
    expect(documentMismatchOf(pins, prepared)).toBe(reason);
  });
});
