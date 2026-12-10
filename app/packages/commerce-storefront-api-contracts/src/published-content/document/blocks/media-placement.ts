import { Schema } from 'effect';

import { isCanonicalReference } from '../../domain/identity.ts';
import { MediaAssetRefSchema } from '../../domain/references.ts';
import { boundedText } from '../../domain/text.ts';
import { BlockIdSchema } from '../block-base.ts';

/**
 * A Core Media asset by identity only: no file, URL, version or access is part of Content. The stored reference says
 * nothing of whether the asset exists, can be used or can be downloaded; only the `content-media-current` read asks
 * Core Media. New bytes are another asset, placed by a new revision.
 */
export const ContentAssetRefSchema = MediaAssetRefSchema.check(isCanonicalReference);

export const mediaPlacementFields = <Spans extends Schema.Constraint>(spans: Spans) =>
  ({
    alt: Schema.optionalKey(boundedText(1000)),
    assetRef: ContentAssetRefSchema,
    caption: Schema.optionalKey(spans),
    /** The block of this revision that carries the data an image shows; the placement is about its products too. */
    dataBlockId: Schema.optionalKey(BlockIdSchema),
    decorative: Schema.optionalKey(Schema.Literal(true)),
    purpose: Schema.optionalKey(boundedText(1000)),
    summary: Schema.optionalKey(spans),
    transcript: Schema.optionalKey(spans),
    type: Schema.Literal('mediaPlacement'),
  }) as const;
