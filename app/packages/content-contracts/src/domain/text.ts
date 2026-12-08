import { DateTime, Option, Schema, SchemaGetter } from 'effect';

/** Control characters other than line feed and tab, and the characters that override or isolate text direction. */
const DISALLOWED_CHARACTER = /[^\P{Cc}\n\t]|[\u202A-\u202E\u2066-\u2069]/u;

const isPlainText = Schema.makeFilter(
  (value: string) =>
    (value.isWellFormed() && !DISALLOWED_CHARACTER.test(value)) ||
    'Expected well-formed text without control or direction override characters',
);

/** Text whose leading and trailing spaces carry meaning, such as the words around an inline link. */
export const inlineText = (maximum: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum), isPlainText);

/** Plain trimmed text; HTML and Markdown have no meaning here and are never interpreted. */
export const boundedText = (maximum: number) => inlineText(maximum).check(Schema.isTrimmed());

export const slug = (maximum: number) =>
  Schema.String.check(Schema.isMaxLength(maximum), Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u));

const decodedDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
  Schema.makeFilter(
    (value) =>
      Option.exists(DateTime.make(value), (date) => DateTime.formatIsoDateUtc(date) === value) ||
      'Expected a calendar date',
  ),
).pipe(
  Schema.decodeTo(Schema.toType(Schema.DateTimeUtc), {
    decode: SchemaGetter.transform(DateTime.makeUnsafe),
    encode: SchemaGetter.transform(DateTime.formatIsoDateUtc),
  }),
);

/** A calendar date the Tenant states, without a time or zone, kept exactly as written. */
export const IsoDateSchema = Schema.toEncoded(decodedDate);
