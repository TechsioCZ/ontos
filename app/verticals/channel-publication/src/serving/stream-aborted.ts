import { Schema } from 'effect';

const publicDocumentStreamAbortedFields = {
  reason: Schema.Literals([
    'CHUNK_MISSING',
    'DATABASE_UNAVAILABLE',
    'DEADLINE_EXCEEDED',
    'NO_LONGER_ADMISSIBLE',
    'SIZE_DOES_NOT_MATCH',
  ]),
};
const publicDocumentStreamAbortedContract = Schema.TaggedStruct(
  'PublicDocumentStreamAborted',
  publicDocumentStreamAbortedFields,
);

/** A response that began and could not honestly continue. The transfer is aborted; the reason stays in the log. */
export const PublicDocumentStreamAborted = Schema.TaggedError<typeof publicDocumentStreamAbortedContract.Type>()(
  'PublicDocumentStreamAborted',
  publicDocumentStreamAbortedFields,
);
