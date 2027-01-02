import { Schema } from 'effect';

/*
 * What Content refuses or cannot do. No error carries a title, wording, note, address or SQL text. The tags and codes
 * also name the HTTP class an Action transport generator derives from them.
 */

const contextForbiddenFields = { code: Schema.Literal('content_context_forbidden') };
const contextForbiddenContract = Schema.TaggedStruct('ContentContextForbidden', contextForbiddenFields);
/** The caller may not read from, or determine for, the context it names. Answered alike for existing and missing targets. */
export const ContentContextForbidden = Schema.TaggedError<typeof contextForbiddenContract.Type>()(
  'ContentContextForbidden',
  contextForbiddenFields,
);

const recordNotFoundFields = { code: Schema.Literal('content_record_not_found') };
const recordNotFoundContract = Schema.TaggedStruct('ContentRecordNotFound', recordNotFoundFields);
/** No such record, or one that does not belong to the record the caller was authorised for. */
export const ContentRecordNotFound = Schema.TaggedError<typeof recordNotFoundContract.Type>()(
  'ContentRecordNotFound',
  recordNotFoundFields,
);

const staleRevisionFields = { code: Schema.Literal('stale_revision') };
const staleRevisionContract = Schema.TaggedStruct('StaleRevision', staleRevisionFields);
/** The draft was saved over another head than the stored one. Nothing is overwritten. */
export const StaleRevision = Schema.TaggedError<typeof staleRevisionContract.Type>()(
  'StaleRevision',
  staleRevisionFields,
);

const addressConflictFields = { code: Schema.Literals(['page_address_occupied', 'page_address_reserved']) };
const addressConflictContract = Schema.TaggedStruct('PageAddressConflict', addressConflictFields);
export const PageAddressConflict = Schema.TaggedError<typeof addressConflictContract.Type>()(
  'PageAddressConflict',
  addressConflictFields,
);

const staleVersionFields = { code: Schema.Literal('stale_version') };
const staleVersionContract = Schema.TaggedStruct('StaleVersion', staleVersionFields);
/** A name, publication, selection or host changed since the caller read its version. */
export const StaleVersion = Schema.TaggedError<typeof staleVersionContract.Type>()('StaleVersion', staleVersionFields);

const variantExistsFields = { code: Schema.Literal('variant_already_exists') };
const variantExistsContract = Schema.TaggedStruct('VariantAlreadyExists', variantExistsFields);
/** The Content already has a variant for this language and scope. */
export const VariantAlreadyExists = Schema.TaggedError<typeof variantExistsContract.Type>()(
  'VariantAlreadyExists',
  variantExistsFields,
);

const variantLimitFields = { code: Schema.Literal('variant_limit_reached') };
const variantLimitContract = Schema.TaggedStruct('VariantLimitReached', variantLimitFields);
/** The Content holds as many variants as one may. */
export const VariantLimitReached = Schema.TaggedError<typeof variantLimitContract.Type>()(
  'VariantLimitReached',
  variantLimitFields,
);

const publishedTooLargeFields = { code: Schema.Literal('published_content_too_large') };
const publishedTooLargeContract = Schema.TaggedStruct('PublishedTextTooLarge', publishedTooLargeFields);
/** The published read could not answer this revision's text, so it is not published; nothing is stored. */
export const PublishedTextTooLarge = Schema.TaggedError<typeof publishedTooLargeContract.Type>()(
  'PublishedTextTooLarge',
  publishedTooLargeFields,
);

const notPublishedFields = { code: Schema.Literals(['publication_state_conflict', 'revision_not_current_conflict']) };
const notPublishedContract = Schema.TaggedStruct('NotPublished', notPublishedFields);
/** What was asked needs a published text, or the named revision to be the Current one. */
export const NotPublished = Schema.TaggedError<typeof notPublishedContract.Type>()('NotPublished', notPublishedFields);

const wordingNotStatableFields = { code: Schema.Literals(['wording_entry_without_words', 'wording_too_large']) };
const wordingNotStatableContract = Schema.TaggedStruct('WordingNotStatable', wordingNotStatableFields);
/** The published text cannot be stated whole as plain text, so none of it is. */
export const WordingNotStatable = Schema.TaggedError<typeof wordingNotStatableContract.Type>()(
  'WordingNotStatable',
  wordingNotStatableFields,
);

const foreignTenantFields = { code: Schema.Literal('foreign_tenant_reference') };
const foreignTenantContract = Schema.TaggedStruct('ForeignTenantReference', foreignTenantFields);
/** A reference in the input names another Tenant. Refused before anything is stored. */
export const ForeignTenantReference = Schema.TaggedError<typeof foreignTenantContract.Type>()(
  'ForeignTenantReference',
  foreignTenantFields,
);

const kindNotAllowedFields = {
  code: Schema.Literals([
    'block_not_allowed_for_kind',
    'legal_not_allowed_for_kind',
    'subject_required_for_kind',
    'subject_not_allowed_for_kind',
  ]),
};
const kindNotAllowedContract = Schema.TaggedStruct('ContentKindNotAllowed', kindNotAllowedFields);
export const ContentKindNotAllowed = Schema.TaggedError<typeof kindNotAllowedContract.Type>()(
  'ContentKindNotAllowed',
  kindNotAllowedFields,
);

const referenceRejectedFields = { code: Schema.Literals(['named_block_not_usable', 'content_link_not_usable']) };
const referenceRejectedContract = Schema.TaggedStruct('ContentReferenceRejected', referenceRejectedFields);
/** A draft places a block or links a Content that cannot be placed or linked there. */
export const ContentReferenceRejected = Schema.TaggedError<typeof referenceRejectedContract.Type>()(
  'ContentReferenceRejected',
  referenceRejectedFields,
);

const selectionRejectedFields = { code: Schema.Literal('storefront_not_eligible') };
const selectionRejectedContract = Schema.TaggedStruct('ContentSelectionRejected', selectionRejectedFields);
export const ContentSelectionRejected = Schema.TaggedError<typeof selectionRejectedContract.Type>()(
  'ContentSelectionRejected',
  selectionRejectedFields,
);

const unavailableFields = {
  code: Schema.Literals([
    'content_persistence_unavailable',
    'content_read_unavailable',
    'storefront_context_unavailable',
  ]),
};
const unavailableContract = Schema.TaggedStruct('ContentUnavailable', unavailableFields);
/** Something needed cannot be answered now; retrying may succeed. */
export const ContentUnavailable = Schema.TaggedError<typeof unavailableContract.Type>()(
  'ContentUnavailable',
  unavailableFields,
);

export const ContentDomainErrorSchema = Schema.Union([
  ContentContextForbidden,
  ContentKindNotAllowed,
  ContentRecordNotFound,
  ContentReferenceRejected,
  ContentSelectionRejected,
  ContentUnavailable,
  ForeignTenantReference,
  NotPublished,
  PageAddressConflict,
  PublishedTextTooLarge,
  StaleRevision,
  StaleVersion,
  VariantAlreadyExists,
  VariantLimitReached,
  WordingNotStatable,
]);
export type ContentDomainError = typeof ContentDomainErrorSchema.Type;

export const CONTENT_ERROR_STATUS = {
  ContentContextForbidden: 403,
  ContentKindNotAllowed: 422,
  ContentRecordNotFound: 404,
  ContentReferenceRejected: 422,
  ContentSelectionRejected: 422,
  ContentUnavailable: 503,
  ForeignTenantReference: 422,
  NotPublished: 409,
  PageAddressConflict: 409,
  PublishedTextTooLarge: 422,
  StaleRevision: 409,
  StaleVersion: 409,
  VariantAlreadyExists: 409,
  VariantLimitReached: 422,
  WordingNotStatable: 422,
} as const satisfies Record<ContentDomainError['_tag'], 403 | 404 | 409 | 422 | 503>;
