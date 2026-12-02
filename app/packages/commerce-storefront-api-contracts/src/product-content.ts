/**
 * CONTRACT DRAFT for D23 (#1460 Content read, #1462 handoff); not published. The edge calls no Content owner and
 * publishes no content on a Product detail, and it emits no `OPTIONAL_CONTENT_UNAVAILABLE` notice: the code exists
 * only in the catalogue, and row RD-07 stays BLOCKED. This states what the edge will take from Content once the owner
 * reads exist; field names are aligned to the owner's DTO when #1460 is on `main`.
 *
 * Rules the owner must keep:
 * - Only a published revision, in the real language the Product detail was asked for or its stated fallback, is
 *   published; a draft, a withdrawn revision or a revision of another Tenant is never answered, also not by replay.
 * - A revision names itself (`revisionId`); publishing it freezes no price, availability, visibility or file right.
 * - A media reference is no download right: `entitlement` states whether the file is public or needs a Current right
 *   the edge proves through the media owner (D20 #1443/#1446).
 * - Content that cannot be answered degrades the Product, never fails it (RD-03).
 */
import { Schema } from 'effect';

import { StorefrontSelectorSchema } from './retail-address.ts';

const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);
const language = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(64), Schema.isTrimmed());
const text = Schema.String.check(Schema.isMaxLength(20_000));

export const StorefrontContentMediaSchema = Schema.Struct({
  entitlement: Schema.Literals(['PUBLIC', 'ENTITLED']),
  kind: Schema.Literals(['IMAGE', 'DOCUMENT', 'VIDEO']),
  mediaId: StorefrontSelectorSchema,
});

export const StorefrontContentBlockSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('TEXT'), text }),
  Schema.Struct({ kind: Schema.Literal('MEDIA'), media: StorefrontContentMediaSchema }),
]);

/** The published content of one Product in one language. */
export const StorefrontProductContentSchema = Schema.Struct({
  blocks: Schema.Array(StorefrontContentBlockSchema).check(Schema.isMaxLength(200)),
  /** The language of the revision, which differs from the asked one only when the translation notice says so. */
  language,
  publishedAt: instant,
  revisionId: StorefrontSelectorSchema,
  title: Schema.String.check(Schema.isMaxLength(500)),
});
export type StorefrontProductContent = typeof StorefrontProductContentSchema.Type;
