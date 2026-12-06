import { CONTENT_DOCUMENT_FORMAT_VERSION } from '@app/content-contracts/document';
import { Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { storedDocument } from '../../src/domain/stored-document.ts';

const document = { blocks: [], title: 'Title' };

describe('a stored revision document', () => {
  it('is read by the format version it was written in', () => {
    expect(storedDocument(CONTENT_DOCUMENT_FORMAT_VERSION, document)).toEqual(Option.some(document));
  });

  it.each([
    ['a format this release does not know', CONTENT_DOCUMENT_FORMAT_VERSION + 1, document],
    ['a member the format does not have', CONTENT_DOCUMENT_FORMAT_VERSION, { ...document, html: '<b>x</b>' }],
    ['a value that is no document', CONTENT_DOCUMENT_FORMAT_VERSION, { title: 'Title' }],
  ])('is not answered from with %s', (_name, formatVersion, stored) => {
    expect(Option.isNone(storedDocument(formatVersion, stored))).toBe(true);
  });
});
