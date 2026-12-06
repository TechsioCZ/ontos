import { Schema } from 'effect';

import { ExternalUrlSchema } from '../domain/external-url.ts';
import { CatalogProductRefSchema, CatalogVariantRefSchema, ProductCategoryRefSchema } from '../domain/subject.ts';
import { boundedText, inlineText } from '../domain/text.ts';
import { UseKeySchema } from '../domain/use.ts';
import { ContentRefSchema } from '../resources/content.ts';

export const LinkTextSchema = boundedText(300);

/** What a link points at. Only `external` holds a URL: Content owns no URL of its own or of Catalog. */
export const ContentLinkTargetSchema = Schema.Union([
  Schema.Struct({ contentRef: ContentRefSchema, type: Schema.Literal('content'), useKey: UseKeySchema }),
  Schema.Struct({ productRef: CatalogProductRefSchema, type: Schema.Literal('product') }),
  Schema.Struct({ type: Schema.Literal('variant'), variantRef: CatalogVariantRefSchema }),
  Schema.Struct({ productCategoryRef: ProductCategoryRefSchema, type: Schema.Literal('productCategory') }),
  Schema.Struct({ type: Schema.Literal('external'), url: ExternalUrlSchema }),
]);
export type ContentLinkTarget = typeof ContentLinkTargetSchema.Type;

export const ContentLinkSchema = Schema.Struct({ target: ContentLinkTargetSchema, text: LinkTextSchema });
export type ContentLink = typeof ContentLinkSchema.Type;

export const TextSpanSchema = Schema.Struct({
  emphasis: Schema.optionalKey(Schema.Literals(['strong', 'emphasis'])),
  text: inlineText(10_000),
  type: Schema.Literal('text'),
});

type SpanLike =
  | { readonly text: string; readonly type: 'text' }
  | { readonly link: { readonly text: string }; readonly type: 'link' };

/** The wording of a run of spans: concatenated verbatim, with nothing added or removed. */
export const spanText = (spans: readonly SpanLike[]): string =>
  spans.map((span) => (span.type === 'text' ? span.text : span.link.text)).join('');

/** A run of inline text and links, which together must say something. */
export const spansOf = <Link extends Schema.Constraint & { readonly Type: { readonly text: string } }>(link: Link) =>
  Schema.Array(Schema.Union([TextSpanSchema, Schema.Struct({ link, type: Schema.Literal('link') })])).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
  );

export const SpansSchema = spansOf(ContentLinkSchema).check(
  Schema.makeFilter((spans) => spanText(spans).trim() !== '' || 'Expected some text'),
);
export type Spans = typeof SpansSchema.Type;

/** A stated source of a result or text, optionally with a link to it. */
export const sourceFields = <Link extends Schema.Constraint>(link: Link) =>
  ({ link: Schema.optionalKey(link), text: boundedText(1000) }) as const;
