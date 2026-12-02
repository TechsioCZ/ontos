import { ContentDocumentSchema } from '@app/content-contracts/document';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  blockVariantRef,
  document,
  linkTo,
  paragraph,
  tenantId,
  toUrl,
  uuid,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { answeredBytes } from '../../src/domain/answer-budget.ts';
import {
  PUBLISHED_ANSWER_ENVELOPE_BYTES,
  publishedTextFits,
  worstPublishedTextBytes,
} from '../../src/domain/answer-size.ts';
import type { PlacedBlockVariant } from '../../src/domain/public-projection.ts';

const decode = Schema.decodeUnknownSync(ContentDocumentSchema, { onExcessProperty: 'error' });

const BLOCK = uuid(5);
const placement = (blockId: string) =>
  ({ blockId, blockVariantRef: blockVariantRef(5), type: 'blockReference' }) as const;
const named = (...blocks: readonly object[]): ReadonlyMap<string, PlacedBlockVariant> =>
  new Map([
    [BLOCK, { contentId: uuid(70), document: decode(document(...blocks)), revisionId: uuid(71), state: 'PUBLISHED' }],
  ]);
const bytesOf = (...args: Parameters<typeof worstPublishedTextBytes>) =>
  Option.getOrThrow(worstPublishedTextBytes(...args));
const longText = paragraph('long', words('x'.repeat(10_000)));

describe('what a revision would answer once published, at its widest', () => {
  it('is the encoded text of the page with its dependencies, and nothing when nothing is placed', () => {
    const page = decode(document(paragraph('a')));
    const bytes = bytesOf(page, new Map(), tenantId);
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(2048);
  });

  it('counts a named block once for every place it is placed, as the read answers it', () => {
    const placed = named(longText);
    const once = bytesOf(decode(document(placement('p1'))), placed, tenantId);
    const thrice = bytesOf(decode(document(placement('p1'), placement('p2'), placement('p3'))), placed, tenantId) ?? 0;
    expect(once).toBeGreaterThan(10_000);
    expect(thrice).toBeGreaterThan(once * 2.9);
  });

  it('counts a link as usable even though the read may refuse it, so the widest answer is the one measured', () => {
    const page = decode(document(paragraph('a', linkTo(toUrl('https://example.org/page'), 'here'))));
    const widest = bytesOf(page, new Map(), tenantId);
    const withoutAddress = answeredBytes({ unusable: true });
    expect(widest).toBeGreaterThan(withoutAddress);
    expect(widest).toBeGreaterThan(bytesOf(decode(document(paragraph('a'))), new Map(), tenantId));
  });

  it('counts a named block that is not published as nothing, as the read answers it', () => {
    const missing = new Map<string, PlacedBlockVariant>([
      [BLOCK, { contentId: uuid(70), reason: 'WITHDRAWN', state: 'UNAVAILABLE' }],
    ]);
    const withLong = bytesOf(decode(document(placement('p1'))), named(longText), tenantId);
    expect(bytesOf(decode(document(placement('p1'))), missing, tenantId)).toBeLessThan(withLong);
  });
});

describe('whether a revision may be published', () => {
  const page = decode(document(placement('p1')));
  const bytes = bytesOf(page, named(longText), tenantId);

  it('fits when the answer and the answer around it are within the bound', () => {
    expect(publishedTextFits(page, named(longText), tenantId, bytes + PUBLISHED_ANSWER_ENVELOPE_BYTES)).toBe(true);
  });

  it('does not fit one byte over, the room of the answer around the text being kept', () => {
    expect(publishedTextFits(page, named(longText), tenantId, bytes + PUBLISHED_ANSWER_ENVELOPE_BYTES - 1)).toBe(false);
  });
});
