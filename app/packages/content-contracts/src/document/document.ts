import { Option, Schema } from 'effect';

import { boundedText } from '../domain/text.ts';
import { attributionFields } from './attribution.ts';
import { SubjectsSchema } from './block-base.ts';
import { ContentBlockSchema, SourceSchema } from './block.ts';
import { ContentAssetRefSchema } from './blocks/media-placement.ts';
import { LegalContextSchema } from './legal.ts';
import { publisherFields, seoEntryFields, seoFields } from './seo.ts';
import { blockTargets, dataBlockIdOf, sourceTargets } from './traversal.ts';

/**
 * The shape a stored revision document was written in. Revisions are never rewritten, so a later change of the rules
 * raises this and readers can tell old documents apart.
 */
export const CONTENT_DOCUMENT_FORMAT_VERSION = 1;
export const DOCUMENT_MAX_BYTES = 512 * 1024;
const MAXIMUM_LINKS = 200;
const MAXIMUM_BLOCK_REFERENCES = 20;
const MAXIMUM_CONTENT_TARGETS = 50;
const MAXIMUM_DATA_PLACEMENTS = 20;

export const SeoSchema = Schema.Struct(
  seoFields(
    Schema.Struct({ ...seoEntryFields, subjects: Schema.optionalKey(SubjectsSchema) }),
    Schema.Struct({ ...publisherFields, subjects: Schema.optionalKey(SubjectsSchema) }),
  ),
);
export type Seo = typeof SeoSchema.Type;

export const AttributionSchema = Schema.Struct({
  ...attributionFields(SourceSchema),
  subjects: Schema.optionalKey(SubjectsSchema),
});
export type Attribution = typeof AttributionSchema.Type;

const ArticleImage = Schema.Struct({ alt: boundedText(1000), assetRef: ContentAssetRefSchema });
const DocumentStructSchema = Schema.Struct({
  attribution: Schema.optionalKey(AttributionSchema),
  blocks: Schema.Array(ContentBlockSchema).check(Schema.isMaxLength(400)),
  coverImage: Schema.optionalKey(ArticleImage),
  legal: Schema.optionalKey(LegalContextSchema),
  ogImage: Schema.optionalKey(ArticleImage),
  seo: Schema.optionalKey(SeoSchema),
  title: boundedText(300),
  titleSubjects: Schema.optionalKey(SubjectsSchema),
});
type DocumentStruct = typeof DocumentStructSchema.Type;

const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));
const utf8 = new TextEncoder();

const hasUniqueBlockIds = ({ blocks }: DocumentStruct): boolean =>
  new Set(blocks.map((block) => block.blockId)).size === blocks.length;

/**
 * The data an image shows is written in this revision and is not itself shown from data: its products are then known
 * from the revision alone, without following a placed block or a chain.
 */
const hasResolvableDataBlocks = ({ blocks }: DocumentStruct): boolean => {
  const byId = new Map(blocks.map((block) => [block.blockId, block]));
  return blocks.every((block) => {
    const dataBlockId = dataBlockIdOf(block);
    if (dataBlockId === undefined) {
      return true;
    }
    const data = byId.get(dataBlockId);
    return data !== undefined && data !== block && data.type !== 'blockReference' && dataBlockIdOf(data) === undefined;
  });
};

const hasBoundedLinks = ({ attribution, blocks }: DocumentStruct): boolean => {
  const targets = [...blocks.flatMap(blockTargets), ...(attribution?.sources ?? []).flatMap(sourceTargets)];
  const contentTargets = targets.flatMap((target) =>
    target.type === 'content' ? [`${target.contentRef.resourceId}|${target.useKey}`] : [],
  );
  return targets.length <= MAXIMUM_LINKS && new Set(contentTargets).size <= MAXIMUM_CONTENT_TARGETS;
};

const fitsStorage = (document: DocumentStruct): boolean =>
  Option.exists(encodeJson(document), (json) => utf8.encode(json).length <= DOCUMENT_MAX_BYTES);

/**
 * The whole text of one revision. It is plain data: no part of it is HTML, Markdown or script. Decode it closed
 * (`onExcessProperty: 'error'`), as Core decodes an Action payload.
 */
export const ContentDocumentSchema = DocumentStructSchema.check(
  Schema.makeFilter((document) => hasUniqueBlockIds(document) || 'Block ids must be unique'),
  Schema.makeFilter(
    (document) =>
      hasResolvableDataBlocks(document) ||
      'A data block must be another block of this revision that holds its data itself',
  ),
  Schema.makeFilter(
    ({ blocks }) =>
      blocks.filter((block) => dataBlockIdOf(block) !== undefined).length <= MAXIMUM_DATA_PLACEMENTS ||
      `A document holds at most ${MAXIMUM_DATA_PLACEMENTS} placements naming a data block`,
  ),
  Schema.makeFilter(
    (document) =>
      hasBoundedLinks(document) ||
      `A document holds at most ${MAXIMUM_LINKS} links to at most ${MAXIMUM_CONTENT_TARGETS} Content targets`,
  ),
  Schema.makeFilter(
    ({ blocks }) =>
      blocks.filter((block) => block.type === 'blockReference').length <= MAXIMUM_BLOCK_REFERENCES ||
      `A document holds at most ${MAXIMUM_BLOCK_REFERENCES} block references`,
  ),
  Schema.makeFilter((document) => fitsStorage(document) || 'The document is too large'),
);
export type ContentDocument = typeof ContentDocumentSchema.Type;
