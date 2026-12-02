import { ContentDocumentSchema } from '@app/content-contracts/document';
import type { ContentDocument } from '@app/content-contracts/document';
import { Option, Schema } from 'effect';

const decodeFormatOne = Schema.decodeUnknownOption(ContentDocumentSchema, { onExcessProperty: 'error' });

/**
 * One reader per format a revision was ever written in. Revisions are never rewritten, so a new format adds a reader
 * here and keeps the older ones.
 */
const readers = new Map<number, typeof decodeFormatOne>([[1, decodeFormatOne]]);

/**
 * The document of a stored revision, read by its own format version. None when it cannot be read: a schema failure
 * prints the values it refused, so it is never kept.
 */
export const storedDocument = (formatVersion: number, document: Schema.Json): Option.Option<ContentDocument> =>
  Option.flatMap(Option.fromUndefinedOr(readers.get(formatVersion)), (read) => read(document));
