import { MediaAssetRefSchema } from '@app/core-runtime/resources/media-asset';
import { Schema } from 'effect';

import { isCanonicalReference } from '../../domain/identity.ts';
import { boundedText } from '../../domain/text.ts';
import { BlockIdSchema } from '../block-base.ts';

/** A Core Media asset by identity only: no file, URL, version or access is part of Content. */
export const ContentAssetRefSchema = MediaAssetRefSchema.check(isCanonicalReference);

export const mediaPlacementFields = <Spans extends Schema.Constraint>(spans: Spans) =>
  ({
    alt: Schema.optionalKey(boundedText(1000)),
    assetRef: ContentAssetRefSchema,
    caption: Schema.optionalKey(spans),
    /** The block of this revision that carries the data an image shows. */
    dataBlockId: Schema.optionalKey(BlockIdSchema),
    decorative: Schema.optionalKey(Schema.Literal(true)),
    purpose: Schema.optionalKey(boundedText(1000)),
    summary: Schema.optionalKey(spans),
    transcript: Schema.optionalKey(spans),
    type: Schema.Literal('mediaPlacement'),
  }) as const;

/** A decorative image has empty alternative text, so it cannot also state one. */
export const isAltOrDecorative = Schema.makeFilter(
  ({ alt, decorative }: { readonly alt?: string; readonly decorative?: true }) =>
    alt === undefined || decorative === undefined || 'A decorative placement has no alternative text',
);
