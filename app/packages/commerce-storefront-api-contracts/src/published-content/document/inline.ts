import { Schema } from 'effect';

import { boundedText, inlineText } from '../domain/text.ts';

export const LinkTextSchema = boundedText(300);

const TextSpanSchema = Schema.Struct({
  emphasis: Schema.optionalKey(Schema.Literals(['strong', 'emphasis'])),
  text: inlineText(10_000),
  type: Schema.Literal('text'),
});

/** A run of inline text and links, which together must say something. */
export const spansOf = <Link extends Schema.Constraint & { readonly Type: { readonly text: string } }>(link: Link) =>
  Schema.Array(Schema.Union([TextSpanSchema, Schema.Struct({ link, type: Schema.Literal('link') })])).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
  );

/** A stated source of a result or text, optionally with a link to it. */
export const sourceFields = <Link extends Schema.Constraint>(link: Link) =>
  ({ link: Schema.optionalKey(link), text: boundedText(1000) }) as const;
