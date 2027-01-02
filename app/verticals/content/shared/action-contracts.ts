import { boundedText } from '@app/content-contracts/text';
import {
  ChangePositionSchema,
  ContentInternalNameSchema,
  ContentKindSchema,
  EditorialNoteSchema,
  ExpectedVersionSchema,
} from '@app/content-contracts/content';
import { PageSlugSchema } from '@app/content-contracts/content-management-detail';
import { ContentDocumentSchema } from '@app/content-contracts/document';
import { ExternalHostSchema } from '@app/content-contracts/external-url';
import { ContentIdSchema } from '@app/content-contracts/identity';
import { ContentLanguageSchema } from '@app/content-contracts/language';
import { ContentScopeSchema } from '@app/content-contracts/scope';
import { ProductSubjectSchema } from '@app/content-contracts/subject';
import { ContentUseSchema } from '@app/content-contracts/use';
import { MediaImageUploadSchema } from '@app/core-runtime/media/image-contract';
import { MediaAssetRefSchema } from '@app/core-runtime/resources/media-asset';
import { Schema } from 'effect';

/*
 * The public payloads and results of the Content Actions. A result carries ids, versions, timestamps and positions only, never a
 * name, a document or a note.
 */

const version = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

export const CreateContentPayloadSchema = Schema.Struct({
  internalName: ContentInternalNameSchema,
  kind: ContentKindSchema,
  /** Required for marketing copy and refused for every other kind. It never changes afterwards. */
  subject: Schema.optionalKey(ProductSubjectSchema),
});
export const CreateContentResultSchema = Schema.Struct({ contentId: ContentIdSchema, version });

export const RenameContentPayloadSchema = Schema.Struct({
  contentId: ContentIdSchema,
  expectedVersion: ExpectedVersionSchema,
  internalName: ContentInternalNameSchema,
});
export const RenameContentResultSchema = Schema.Struct({ contentId: ContentIdSchema, version });

export const CreateVariantPayloadSchema = Schema.Struct({
  contentId: ContentIdSchema,
  language: ContentLanguageSchema,
  scope: ContentScopeSchema,
});
export const CreateVariantResultSchema = Schema.Struct({
  contentId: ContentIdSchema,
  publicationVersion: version,
  variantId: ContentIdSchema,
});

const ArticleUpload = MediaImageUploadSchema.check(
  Schema.makeFilter(({ full }) => full.width !== undefined && full.height !== undefined),
);
export const UploadArticleImagePayloadSchema = Schema.Struct({
  contentId: ContentIdSchema,
  image: ArticleUpload,
  variantId: ContentIdSchema,
});
export const UploadArticleImageResultSchema = Schema.Struct({ mediaAssetRef: MediaAssetRefSchema });

export const SaveRevisionPayloadSchema = Schema.Struct({
  contentId: ContentIdSchema,
  coverUpload: Schema.optionalKey(Schema.Struct({ alt: boundedText(1000), image: ArticleUpload })),
  document: ContentDocumentSchema,
  editorialNote: Schema.optionalKey(EditorialNoteSchema),
  pageAddress: Schema.optionalKey(
    Schema.Struct({
      addressOnly: Schema.Boolean,
      expectedDraftSlug: Schema.optionalKey(PageSlugSchema),
      slug: Schema.optionalKey(PageSlugSchema),
    }),
  ),
  /** The head the draft was written over; absent for the first revision of a variant. */
  expectedHeadRevisionId: Schema.optionalKey(ContentIdSchema),
  variantId: ContentIdSchema,
});
export const SaveRevisionResultSchema = Schema.Struct({
  contentId: ContentIdSchema,
  coverAssetRef: Schema.optionalKey(MediaAssetRefSchema),
  revisionId: ContentIdSchema,
  savedAt: Schema.DateTimeUtcFromString.pipe(Schema.toEncoded, Schema.optionalKey),
  sequence: version,
  variantId: ContentIdSchema,
});

const selectionFields = {
  /** The version the caller read; 0 for a determination that does not exist yet. */
  expectedVersion: ExpectedVersionSchema,
  language: ContentLanguageSchema,
  target: ContentScopeSchema,
  use: ContentUseSchema,
} as const;

/** One variant, none, or the removal of the determination. Only `VARIANT` names a variant. */
export const ChangeSelectionPayloadSchema = Schema.Union([
  Schema.Struct({ ...selectionFields, choice: Schema.Literal('VARIANT'), variantId: ContentIdSchema }),
  Schema.Struct({ ...selectionFields, choice: Schema.Literals(['NONE', 'UNSET']) }),
]);
export const ChangeSelectionResultSchema = Schema.Struct({
  /** Absent when the determination already was what was asked, so nothing was recorded. */
  changePosition: Schema.optionalKey(ChangePositionSchema),
  version,
});

/** The exact publication state the caller read; 0 for a variant that was never published. */
const publicationTarget = {
  contentId: ContentIdSchema,
  expectedPublicationVersion: ExpectedVersionSchema,
  variantId: ContentIdSchema,
} as const;

const addressedPage = Schema.Struct({ expectedVersion: ExpectedVersionSchema, slug: PageSlugSchema });
export const PageAddressSwitchSchema = Schema.Struct({
  destination: addressedPage,
  language: ContentLanguageSchema,
  source: Schema.optionalKey(addressedPage),
});

export const PublishRevisionPayloadSchema = Schema.Struct({
  ...publicationTarget,
  pageAddress: Schema.optionalKey(PageAddressSwitchSchema),
  revisionId: ContentIdSchema,
});
export const PublishRevisionResultSchema = Schema.Struct({
  addressVersion: Schema.optionalKey(version),
  /** Absent when the revision already was the published one, so nothing was recorded. */
  changePosition: Schema.optionalKey(ChangePositionSchema),
  contentId: ContentIdSchema,
  publicationVersion: version,
  revisionId: ContentIdSchema,
  variantId: ContentIdSchema,
});

export const WithdrawPublicationPayloadSchema = Schema.Struct(publicationTarget);
export const WithdrawPublicationResultSchema = Schema.Struct({
  changePosition: ChangePositionSchema,
  contentId: ContentIdSchema,
  publicationVersion: version,
  /** The revision that stopped being published. */
  revisionId: ContentIdSchema,
  variantId: ContentIdSchema,
});

/**
 * Allows or disallows one exact external host. Any spelling of the host is decided as its canonical name, which is also
 * the record the permission is for; a subdomain is another host.
 */
export const ChangeExternalDomainPayloadSchema = Schema.Struct({
  allowed: Schema.Boolean,
  /** The version the caller read; 0 for a host the Tenant never decided about. */
  expectedVersion: ExpectedVersionSchema,
  host: ExternalHostSchema,
});
export const ChangeExternalDomainResultSchema = Schema.Struct({
  /** Absent when the host already was decided as asked, so nothing was recorded. */
  changePosition: Schema.optionalKey(ChangePositionSchema),
  version,
});
