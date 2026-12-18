import { ContentLanguageSchema } from '@app/content-contracts/language';
import { Schema } from 'effect';

import { CanonicalPublicUrlSchema } from './path.ts';

export const StorefrontUrlSegmentSchema = Schema.String.check(
  Schema.isMaxLength(35),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
).pipe(Schema.brand('StorefrontUrlSegment'));
export type StorefrontUrlSegment = typeof StorefrontUrlSegmentSchema.Type;

/** The locale Catalog is asked with. It is configured per language and never derived from the language tag. */
export const StorefrontCatalogLocaleSchema = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[^\s\p{Cc}]+$/u),
);
export type StorefrontCatalogLocale = typeof StorefrontCatalogLocaleSchema.Type;

/** One published alternative of a target. A language without its own current address is simply not listed. */
export const LanguageAlternateSchema = Schema.Struct({
  language: ContentLanguageSchema,
  url: CanonicalPublicUrlSchema,
});
export type LanguageAlternate = typeof LanguageAlternateSchema.Type;

export const LanguageAlternatesSchema = Schema.Struct({
  alternates: Schema.Array(LanguageAlternateSchema),
  /** Present only when the application configured a language-neutral default that is itself published. */
  xDefault: Schema.optionalKey(CanonicalPublicUrlSchema),
});
export type LanguageAlternates = typeof LanguageAlternatesSchema.Type;

export { ContentLanguageSchema as StorefrontLanguageSchema } from '@app/content-contracts/language';
export type { ContentLanguage as StorefrontLanguage } from '@app/content-contracts/language';
