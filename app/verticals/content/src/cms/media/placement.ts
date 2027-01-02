import { ContentBlockSchema } from '@app/content-contracts/document/block';
import type { ContentBlock } from '@app/content-contracts/document/block';
import { boundedText, slug } from '@app/content-contracts/text';
import { PreparedImage } from './upload.ts';
import { SpansSchema, spanText } from '@app/content-contracts/document/inline';
import type { JSONContent } from '@tiptap/core';
import { flow, Option, Record, Schema } from 'effect';

// Local nodes retain their file identity across TipTap edits, moves and undo.
const PendingPlacementSchema = Schema.Struct({
  alt: Schema.optionalKey(boundedText(1000)),
  blockId: slug(120),
  caption: Schema.optionalKey(SpansSchema),
  decorative: Schema.optionalKey(Schema.Literal(true)),
  pending: Schema.instanceOf(PreparedImage),
  type: Schema.Literal('mediaPlacement'),
});
export type DraftBlock = ContentBlock | typeof PendingPlacementSchema.Type;
export type Placement = Extract<DraftBlock, { readonly type: 'mediaPlacement' }>;
export const placementNode = (original: Placement): JSONContent => ({
  attrs: { blockId: original.blockId, original },
  type: 'mediaPlacement',
});
export const placementOf = flow(
  Schema.decodeUnknownOption(Schema.Union([PendingPlacementSchema, ContentBlockSchema])),
  Option.filter((block): block is Placement => block.type === 'mediaPlacement'),
);
export const captionOf = (block: Placement) => (block.caption === undefined ? '' : spanText(block.caption));
export interface Description {
  readonly alt: string;
  readonly caption: string;
  readonly decorative: boolean;
}
export const describePlacement = (original: Placement, fields: Description) => {
  const { alt: _alt, caption, decorative: _decorative, ...rest } = original;
  const text = fields.caption.trim();
  if (!fields.decorative && fields.alt.trim() === '') {
    return Option.none<Placement>();
  }
  return placementOf({
    ...rest,
    ...(fields.decorative ? { decorative: true } : { alt: fields.alt.trim() }),
    ...Record.getSomes({
      caption:
        text === ''
          ? Option.none()
          : Option.fromNullishOr(fields.caption === captionOf(original) ? caption : [{ text, type: 'text' }]),
    }),
  });
};
