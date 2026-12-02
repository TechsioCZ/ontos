import { Option, Schema } from 'effect';

const canonicalTag = Option.liftThrowable((tag: string) => Intl.getCanonicalLocales(tag)[0]);

/** The actual language of a text, as a canonical BCP 47 tag. It is never inferred and never a fallback. */
export const ContentLanguageSchema = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(64),
  Schema.makeFilter((tag) => Option.contains(canonicalTag(tag), tag) || 'Expected a canonical BCP 47 language tag'),
);
export type ContentLanguage = typeof ContentLanguageSchema.Type;
