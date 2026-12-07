import { cs } from "./cs";
import { en } from "./en";
import { sk } from "./sk";

/** Same keys as the Czech dictionary, with any (translated) string value. */
type Widen<T> = T extends string
  ? string
  : T extends (...args: infer A) => infer R
    ? (...args: A) => Widen<R>
    : T extends readonly (infer U)[]
      ? readonly Widen<U>[]
      : { readonly [K in keyof T]: Widen<T[K]> };
export type Dictionary = Widen<typeof cs>;

const dictionaries = { cs, en, sk } satisfies Record<string, Dictionary>;

const hasDictionary = (locale: string): locale is keyof typeof dictionaries =>
  Object.hasOwn(dictionaries, locale);

/** The language the chrome of `locale` is shown in (`<html lang>` of pages without a market). */
export const dictionaryLanguage = (locale: string | undefined): keyof typeof dictionaries =>
  locale !== undefined && hasDictionary(locale) ? locale : "en";

/**
 * UI chrome strings of a market locale (`cs`, `sk`, `en`); any other locale (e.g. `de` before a German
 * dictionary exists) falls back to English. Product content stays as stored in OntOS.
 */
export const dictionaryFor = (locale: string | undefined): Dictionary =>
  dictionaries[dictionaryLanguage(locale)];
