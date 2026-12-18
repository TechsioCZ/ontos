import { ContentLanguageSchema } from '@app/content-contracts/language';
import { Schema } from 'effect';

import { NormalizedHostSchema } from './host.ts';
import { NormalizedPathSchema } from './path.ts';
import type { NormalizedHost } from './host.ts';
import type { NormalizedPath } from './path.ts';

/**
 * A part of one application's public address space: one host and the paths under a prefix on it, `/` for all of them.
 * The prefix matches whole segments, so `/cs` takes in `/cs` and `/cs/produkt` and not `/csv`.
 */
export const StorefrontSiteAreaSchema = Schema.Struct({ host: NormalizedHostSchema, pathPrefix: NormalizedPathSchema });
export type StorefrontSiteArea = typeof StorefrontSiteAreaSchema.Type;

/** Whether an address lies in the area. It checks the place only; the application is the caller's to check. */
export const isWithinSiteArea = (
  { host, pathPrefix }: StorefrontSiteArea,
  address: { readonly host: NormalizedHost; readonly path: NormalizedPath },
): boolean =>
  address.host === host &&
  (pathPrefix === '/' || address.path === pathPrefix || address.path.startsWith(`${pathPrefix}/`));

/**
 * What a caller is approved to read: an area and the languages in it. Hosts and paths of other areas, and languages
 * not listed, are not the caller's, even of the same application.
 */
export const StorefrontSiteScopeSchema = Schema.Struct({
  ...StorefrontSiteAreaSchema.fields,
  languages: Schema.NonEmptyArray(ContentLanguageSchema).check(
    Schema.makeFilter((languages) =>
      new Set(languages).size === languages.length ? undefined : 'A language is listed once',
    ),
  ),
});
export type StorefrontSiteScope = typeof StorefrontSiteScopeSchema.Type;

/** Whether an address in a language is the scope's: in its area and in one of its languages. */
export const isWithinSiteScope = (
  scope: StorefrontSiteScope,
  address: { readonly host: NormalizedHost; readonly language: string; readonly path: NormalizedPath },
): boolean => isWithinSiteArea(scope, address) && scope.languages.some((language) => language === address.language);
