import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import { en } from "./i18n/en";
import { sk } from "./i18n/sk";

const dictionaries = { cs, en, sk } satisfies Record<string, Dictionary>;

const hasDictionary = (locale: string): locale is keyof typeof dictionaries =>
  Object.hasOwn(dictionaries, locale);

/** The language the chrome of `locale` is shown in (`<html lang>` of pages without a market). */
export const dictionaryLanguage = (locale: string | undefined): keyof typeof dictionaries =>
  locale !== undefined && hasDictionary(locale) ? locale : "en";

/** Chrome of a ŠroubShop market locale; any other locale (e.g. `pl`) falls back to English. */
export const dictionaryFor = (locale: string | undefined): Dictionary =>
  dictionaries[dictionaryLanguage(locale)];
