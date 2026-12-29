import { PublicMediaIdSchema } from '@app/core-runtime/media/public-use-contract';
import { Schema } from 'effect';

import { attributionFields } from '../document/attribution.ts';
import { blockBaseFields } from '../document/block-base.ts';
import { bannerFields } from '../document/blocks/banner.ts';
import { blockReferenceFields } from '../document/blocks/block-reference.ts';
import { bulletListFields } from '../document/blocks/bullet-list.ts';
import { collectionItemFields } from '../document/blocks/collection-item.ts';
import {
  comparisonColumnFields,
  comparisonRowFields,
  comparisonTableFields,
} from '../document/blocks/comparison-table.ts';
import { headingFields } from '../document/blocks/heading.ts';
import { marketingFields } from '../document/blocks/marketing.ts';
import { ContentAssetRefSchema, mediaPlacementFields } from '../document/blocks/media-placement.ts';
import { paragraphFields } from '../document/blocks/paragraph.ts';
import { procedureFields } from '../document/blocks/procedure.ts';
import { questionAnswerFields } from '../document/blocks/question-answer.ts';
import { testResultFields } from '../document/blocks/test-result.ts';
import { LinkTextSchema, sourceFields, spansOf } from '../document/inline.ts';
import { LegalContextSchema } from '../document/legal.ts';
import { publisherFields, seoEntryFields, seoFields } from '../document/seo.ts';
import { ChangePositionSchema, ContentKindSchema } from '../domain/content.ts';
import { ExternalUrlSchema } from '../domain/external-url.ts';
import { ContentIdSchema } from '../domain/identity.ts';
import { ContentLanguageSchema } from '../domain/language.ts';
import { UnresolvedReasonSchema } from '../domain/resolution.ts';
import { ContentScopeSchema } from '../domain/scope.ts';
import {
  CatalogProductRefSchema,
  CatalogVariantRefSchema,
  ProductCategoryRefSchema,
  ProductSubjectSchema,
  SubjectKeySchema,
} from '../domain/subject.ts';
import { boundedText } from '../domain/text.ts';
import { ContentUseSchema, UseKeySchema } from '../domain/use.ts';
import { ContentRevisionRefSchema } from '../resources/content-revision.ts';
import { ContentVariantRefSchema } from '../resources/content-variant.ts';
import { ContentRefSchema } from '../resources/content.ts';

/*
 * What a public reader receives. It is declared field by field and holds no editorial note, author principal or draft,
 * so the response encoder cannot let one through.
 */

/** Content stores a Catalog reference without asking Catalog, and says so. */
const unverified = Schema.Literal('NOT_VERIFIED_BY_CONTENT');
const subjects = Schema.Array(ProductSubjectSchema);

/**
 * A link as judged at this read. An unusable one carries, in its place in the text, neither the address nor the target
 * it was refused for; `dependencies` still lists what a consumer has to watch for it.
 */
export const PublishedLinkTargetSchema = Schema.Union([
  Schema.Struct({
    contentRef: ContentRefSchema,
    type: Schema.Literal('content'),
    usable: Schema.Literal(true),
    useKey: UseKeySchema,
  }),
  Schema.Struct({ reason: UnresolvedReasonSchema, type: Schema.Literal('content'), usable: Schema.Literal(false) }),
  Schema.Struct({ productRef: CatalogProductRefSchema, type: Schema.Literal('product'), verification: unverified }),
  Schema.Struct({
    type: Schema.Literal('variant'),
    variantRef: CatalogVariantRefSchema,
    verification: unverified,
  }),
  Schema.Struct({
    productCategoryRef: ProductCategoryRefSchema,
    type: Schema.Literal('productCategory'),
    verification: unverified,
  }),
  Schema.Struct({ type: Schema.Literal('external'), url: ExternalUrlSchema, usable: Schema.Literal(true) }),
  Schema.Struct({ type: Schema.Literal('external'), usable: Schema.Literal(false) }),
]);
export type PublishedLinkTarget = typeof PublishedLinkTargetSchema.Type;

const linkSchema = Schema.Struct({ target: PublishedLinkTargetSchema, text: LinkTextSchema });
const spans = spansOf(linkSchema);
const source = linkSchema.pipe(sourceFields, Schema.Struct);
const column = Schema.Struct({ ...comparisonColumnFields, subjects });
const row = Schema.Struct({ ...comparisonRowFields(spans), subjects });

/** A published block always states the products of its unit, also when there are none. */
const block = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ ...blockBaseFields, ...fields, subjects });

const articleImage = Schema.optionalKey(
  Schema.Struct({
    alt: Schema.String,
    height: Schema.Int,
    path: Schema.String.check(Schema.isPattern(/^\/obrazky\/clanky\//u)),
    width: Schema.Int,
  }),
);

/** The blocks a named block can hold. */
const generalBlocks = [
  block(headingFields),
  spans.pipe(paragraphFields, block),
  spans.pipe(bulletListFields, block),
  spans.pipe(procedureFields, block),
  block(comparisonTableFields(spans, column, row)),
  spans.pipe(questionAnswerFields, block),
  block(testResultFields(spans, source)),
  spans.pipe(mediaPlacementFields, (fields) =>
    block({ ...fields, image: articleImage, publicId: Schema.optionalKey(PublicMediaIdSchema) }),
  ),
] as const;

const publishedAttribution = Schema.Struct({ ...attributionFields(source), subjects });

/** A placed named block: its own Current revision, or why the slot is empty while the page stays. */
const referencedBlock = Schema.Union([
  Schema.Struct({
    attribution: Schema.optionalKey(publishedAttribution),
    blocks: Schema.Array(Schema.Union(generalBlocks)),
    revisionRef: ContentRevisionRefSchema,
    status: Schema.Literal('PUBLISHED'),
    title: boundedText(300),
    titleSubjects: subjects,
  }),
  Schema.Struct({
    reason: Schema.Literals(['NOT_PUBLISHED', 'WITHDRAWN']),
    status: Schema.Literal('UNAVAILABLE'),
  }),
]);

export const PublishedBlockSchema = Schema.Union([
  ...generalBlocks,
  /** The slot names the placed block's Content and variant, so its history can be read also while it is empty. */
  block({ ...blockReferenceFields, content: referencedBlock, contentRef: ContentRefSchema }),
  spans.pipe(marketingFields, block),
  block(bannerFields(spans, linkSchema)),
  block(collectionItemFields(spans, PublishedLinkTargetSchema)),
]);
export type PublishedBlock = typeof PublishedBlockSchema.Type;

/** SHA-256 of a referenced host, so a consumer can match a change without being told a refused host. */
export const HostKeySchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).pipe(
  Schema.brand('ContentHostKey'),
);

/**
 * What a published text depends on; a change naming any of it makes a held copy stale. Links that are unusable now are
 * listed too, a Content link by its ids and use and an external one by its host key, so that a consumer reads again
 * once they may have become usable.
 */
export const PublishedDependenciesSchema = Schema.Struct({
  assetRefs: Schema.Array(ContentAssetRefSchema),
  blockVariantIds: Schema.Array(ContentIdSchema),
  hostKeys: Schema.Array(HostKeySchema),
  linkedTargets: Schema.Array(
    Schema.Struct({ contentId: ContentIdSchema, subjectKey: SubjectKeySchema, useKey: UseKeySchema }),
  ),
});
export type PublishedDependencies = typeof PublishedDependenciesSchema.Type;

/**
 * `subject` binds the whole text to one Product, Variant or Product Category, beside what each unit states. It and every
 * other Catalog reference here is the stored identity only: `catalogVerification` says Content never asked Catalog, so
 * none of them is a statement that the thing exists, is current, visible or offered.
 *
 * Linked article images carry their governed rendition path. An asset reference alone never grants delivery.
 * A media placement names a Core Media asset and carries the words written for it; the words stay readable whatever
 * becomes of the file. A published read asks Core Media nothing unless its request states `mediaPublicUse`: then
 * `publicId` is on a placement exactly while Core Media answered that the asset has a current public-use grant, and
 * `mediaPublicUse` says whether it answered. No other member says that the asset exists or is usable, grants a download
 * or is an address of one. A placement naming a data block is about that block's products too.
 */
export const PublishedContentSchema = Schema.Struct({
  attribution: Schema.optionalKey(publishedAttribution),
  blocks: Schema.Array(PublishedBlockSchema),
  catalogVerification: unverified,
  changePosition: ChangePositionSchema,
  contentRef: ContentRefSchema,
  coverImage: articleImage,
  dependencies: PublishedDependenciesSchema,
  kind: ContentKindSchema,
  language: ContentLanguageSchema,
  legal: Schema.optionalKey(LegalContextSchema),
  matchedTarget: ContentScopeSchema,
  ogImage: articleImage,
  /** `UNAVAILABLE`: Core Media gave no answer, so no placement carries a `publicId`; the text is complete. */
  mediaPublicUse: Schema.optionalKey(Schema.Literals(['ANSWERED', 'UNAVAILABLE'])),
  revisionRef: ContentRevisionRefSchema,
  scope: ContentScopeSchema,
  seo: Schema.optionalKey(
    Schema.Struct(
      seoFields(Schema.Struct({ ...seoEntryFields, subjects }), Schema.Struct({ ...publisherFields, subjects })),
    ),
  ),
  subject: Schema.optionalKey(ProductSubjectSchema),
  title: boundedText(300),
  titleSubjects: subjects,
  use: ContentUseSchema,
  variantRef: ContentVariantRefSchema,
});
export type PublishedContent = typeof PublishedContentSchema.Type;

export { namedCatalog, type ContentValue } from '../catalog-references.ts';
