import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import cs from '../../locales/cs/shell.json';
import en from '../../locales/en/shell.json';

type Messages = string | { readonly [key: string]: Messages };
const leaves = (value: Messages, prefix = ''): string[] => {
  if (Schema.is(Schema.String)(value)) {
    expect(value.trim().length).toBeGreaterThan(0);
    return [prefix];
  }
  return Object.entries(value).flatMap(([key, child]) => leaves(child, prefix === '' ? key : `${prefix}.${key}`));
};

// i18next resolves `t(key, { count })` to `key_<CLDR plural category>`, and Czech has more categories than English.
const pluralCategories = (locale: string) => new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
const PLURAL_SUFFIX = /_(?:zero|one|two|few|many|other)$/u;
const messages = (keys: readonly string[]) =>
  [...new Set(keys.map((key) => key.replace(PLURAL_SUFFIX, '')))].toSorted();
const pluralForms = (keys: readonly string[]) =>
  Object.groupBy(
    keys.filter((key) => PLURAL_SUFFIX.test(key)),
    (key) => key.replace(PLURAL_SUFFIX, ''),
  );

it('has a nonempty Czech translation for every people and agent message', () => {
  expect(messages(leaves(cs.shell.agents))).toEqual(messages(leaves(en.shell.agents)));
});

it('gives every plural people and agent message exactly its locale plural forms', () => {
  for (const [locale, catalog] of [
    ['cs', cs.shell.agents],
    ['en', en.shell.agents],
  ] as const) {
    const expected = pluralCategories(locale).toSorted();
    for (const [message, forms = []] of Object.entries(pluralForms(leaves(catalog)))) {
      expect(forms.map((form) => form.slice(message.length + 1)).toSorted(), `${locale}: ${message}`).toEqual(expected);
    }
  }
});
