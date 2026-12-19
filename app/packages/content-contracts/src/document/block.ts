import { Schema } from 'effect';

import { blockBaseFields } from './block-base.ts';
import { bannerFields } from './blocks/banner.ts';
import { blockReferenceFields } from './blocks/block-reference.ts';
import { bulletListFields } from './blocks/bullet-list.ts';
import { collectionItemFields } from './blocks/collection-item.ts';
import {
  comparisonColumnFields,
  comparisonRowFields,
  comparisonTableFields,
  isCoherentTable,
} from './blocks/comparison-table.ts';
import { headingFields } from './blocks/heading.ts';
import { marketingFields } from './blocks/marketing.ts';
import { isAltOrDecorative, mediaPlacementFields } from './blocks/media-placement.ts';
import { paragraphFields } from './blocks/paragraph.ts';
import { procedureFields } from './blocks/procedure.ts';
import { questionAnswerFields } from './blocks/question-answer.ts';
import { testResultFields } from './blocks/test-result.ts';
import { ContentLinkSchema, ContentLinkTargetSchema, SpansSchema, sourceFields } from './inline.ts';

export const SourceSchema = ContentLinkSchema.pipe(sourceFields, Schema.Struct);
export type ContentSource = typeof SourceSchema.Type;

export const ComparisonColumnSchema = Schema.Struct(comparisonColumnFields);
export type ComparisonColumn = typeof ComparisonColumnSchema.Type;
export const ComparisonRowSchema = SpansSchema.pipe(comparisonRowFields, Schema.Struct);
export type ComparisonRow = typeof ComparisonRowSchema.Type;

const block = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ ...blockBaseFields, ...fields });

/** One ordered part of a revision. Which of them a Content may hold follows from its kind. */
export const ContentBlockSchema = Schema.Union([
  block(headingFields),
  SpansSchema.pipe(paragraphFields, block),
  SpansSchema.pipe(bulletListFields, block),
  SpansSchema.pipe(procedureFields, block),
  block(comparisonTableFields(SpansSchema, ComparisonColumnSchema, ComparisonRowSchema)).check(isCoherentTable),
  SpansSchema.pipe(questionAnswerFields, block),
  block(testResultFields(SpansSchema, SourceSchema)),
  SpansSchema.pipe(mediaPlacementFields, block).check(isAltOrDecorative),
  block(blockReferenceFields),
  SpansSchema.pipe(marketingFields, block),
  block(bannerFields(SpansSchema, ContentLinkSchema)),
  block(collectionItemFields(SpansSchema, ContentLinkTargetSchema)),
]);
export type ContentBlock = typeof ContentBlockSchema.Type;
export type ContentBlockType = ContentBlock['type'];
