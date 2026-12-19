import { ContentBlockSchema } from '@app/content-contracts/document/block';
import type { ContentBlock } from '@app/content-contracts/document/block';
import { spanText } from '@app/content-contracts/document/inline';
import type { JSONContent } from '@tiptap/core';
import { flow, Option, Record, Schema } from 'effect';

export type Placement = Extract<ContentBlock, { readonly type: 'mediaPlacement' }>;
export const placementNode = (original: Placement): JSONContent => ({
  attrs: { blockId: original.blockId, original },
  type: 'mediaPlacement',
});
export const placementOf = flow(
  Schema.decodeUnknownOption(ContentBlockSchema),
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
