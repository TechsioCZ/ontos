import { DECISION_REASON_CODES } from '../../../../packages/core-runtime/src/access/decision/contract.ts';
import { UndoSkipReasonSchema } from '../../../../packages/core-runtime/src/access/changes/undo.ts';
import {
  AccessChangeItemStatusSchema,
  AccessChangeKindSchema,
  AccessKindSchema,
  AccessModeSchema,
  AccessRiskSchema,
  ProposalStatusSchema,
} from '../../../../packages/core-runtime/src/access/model.ts';
import { readFileSync } from 'node:fs';
import nodePath from 'node:path';

import { expect, test } from 'effect-rstest';
import { Predicate, Schema } from 'effect';

type JsonValue = Schema.Schema.Type<typeof Schema.Json>;

/** One flattened locale entry: the dotted key and the label rendered for it. */
interface LocaleEntry {
  readonly key: string;
  readonly value: string;
}

/** The package root: rstest runs through `pnpm --filter`, which sets the package directory. */
const packageRoot = process.cwd();

const readJson = (relativePath: string): JsonValue =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(
    readFileSync(nodePath.resolve(packageRoot, relativePath), 'utf-8'),
  );

const isJsonObject = Schema.is(Schema.JsonObject);

const flatten = (node: JsonValue, prefix: string): readonly LocaleEntry[] => {
  if (Predicate.isString(node)) {
    return [{ key: prefix, value: node }];
  }
  if (!isJsonObject(node)) {
    return [];
  }
  return Object.entries(node).flatMap(([key, child]) => flatten(child, prefix.length > 0 ? `${prefix}.${key}` : key));
};

const adminEntries = (document: JsonValue): readonly LocaleEntry[] => {
  if (!isJsonObject(document)) {
    return [];
  }
  const { shell } = document;
  if (!isJsonObject(shell)) {
    return [];
  }
  const admin = shell['accessAdmin'];
  return admin === undefined ? [] : flatten(admin, '');
};

const keysOf = (entries: readonly LocaleEntry[]): readonly string[] => entries.map((entry) => entry.key).toSorted();

const labelOf = (entries: readonly LocaleEntry[], key: string): string | undefined =>
  entries.find((entry) => entry.key === key)?.value;

const csAdmin = adminEntries(readJson('locales/cs/shell.json'));
const enAdmin = adminEntries(readJson('locales/en/shell.json'));
const csDocument = readJson('locales/cs/shell.json');
const enDocument = readJson('locales/en/shell.json');
const csTranslation = readJson('locales/cs/translation.json');
const enTranslation = readJson('locales/en/translation.json');

/**
 * i18next plural suffixes. Czech has one/few/many/other, English only one/other, so a translated
 * count label is one key here and four keys there — the two locales must still agree on the base key.
 */
const PLURAL_SUFFIX = /_(?<form>one|few|many|other)$/u;
const PLURAL_FORMS = {
  cs: ['one', 'few', 'many', 'other'],
  en: ['one', 'other'],
} as const;
const pluralSuffixOf = (key: string): string | undefined => PLURAL_SUFFIX.exec(key)?.groups?.['form'];
const baseKeyOf = (key: string): string => key.replace(PLURAL_SUFFIX, '');

const placeholders = (text: string): readonly string[] =>
  [...text.matchAll(/\{\{\p{L}+\}\}/gu)].map((match) => match[0].replaceAll(/[{}]/gu, '')).toSorted();

test('locates the locale namespaces on disk', () => {
  // Negative control for the loader: a wrong working directory would make every namespace
  // assertion below vacuously pass.
  expect(csAdmin.length).toBeGreaterThan(100);
  expect(enAdmin.length).toBeGreaterThan(100);
  expect(flatten(csTranslation, '').length).toBeGreaterThan(10);
  expect(flatten(enTranslation, '').length).toBeGreaterThan(10);
});

/** The logical key set: the plural forms of one label collapse into its base key. */
const baseKeysOf = (entries: readonly LocaleEntry[]): readonly string[] => [...new Set(keysOf(entries).map(baseKeyOf))];

test('aligns every Czech and English access-administration key', () => {
  expect(baseKeysOf(enAdmin)).toEqual(baseKeysOf(csAdmin));
});

test('pluralises every label that interpolates a count', () => {
  const pluralBases = [
    ...new Set(
      keysOf(csAdmin)
        .filter((key) => pluralSuffixOf(key) !== undefined)
        .map(baseKeyOf),
    ),
  ];
  // Negative control: the locale really does carry count labels.
  expect(pluralBases.length).toBeGreaterThan(2);
  for (const base of pluralBases) {
    for (const [locale, entries, forms] of [
      ['cs', csAdmin, PLURAL_FORMS.cs],
      ['en', enAdmin, PLURAL_FORMS.en],
    ] as const) {
      const present = keysOf(entries)
        .filter((key) => pluralSuffixOf(key) !== undefined && baseKeyOf(key) === base)
        .map((key) => key.slice(base.length + 1))
        .toSorted();
      expect({ base, locale, present }).toEqual({ base, locale, present: [...forms].toSorted() });
      for (const form of forms) {
        // Every plural form must keep the count placeholder, otherwise i18next renders a literal.
        expect({ base, form, locale, placeholders: placeholders(labelOf(entries, `${base}_${form}`) ?? '') }).toEqual({
          base,
          form,
          locale,
          placeholders: ['count'],
        });
      }
    }
    // A plural label must not survive as an un-suffixed base key, which i18n:boundaries rejects.
    expect({ base, suffixed: labelOf(csAdmin, base) === undefined }).toEqual({ base, suffixed: true });
    expect({ base, suffixed: labelOf(enAdmin, base) === undefined }).toEqual({ base, suffixed: true });
  }
});

test('never ships an empty or padded access-administration label', () => {
  for (const entry of [...csAdmin, ...enAdmin]) {
    expect({
      empty: entry.value.trim().length === 0,
      key: entry.key,
      padded: entry.value !== entry.value.trim(),
    }).toEqual({
      empty: false,
      key: entry.key,
      padded: false,
    });
  }
});

/**
 * O88 codes that Core publishes to the engine before `DECISION_REASON_CODES` lists them. Copy ships
 * as soon as the code is decided, so the guard compares against Core plus this list; once Core
 * carries a code the union is unchanged and the entry can simply be deleted.
 */
const REASON_CODES_AHEAD_OF_CONTRACT = ['structural.access_admin_any'];

test('maps every decision reason code to a Czech and English label', () => {
  const codes = DECISION_REASON_CODES;
  // Negative control: an empty read would make the coverage assertion vacuous.
  expect(codes.length).toBeGreaterThan(20);
  const expected = [...new Set([...codes, ...REASON_CODES_AHEAD_OF_CONTRACT])].toSorted();
  const reasonKeys = keysOf(csAdmin)
    .filter((key) => key.startsWith('reason.'))
    .map((key) => key.slice('reason.'.length));
  // Exact both ways: a code without copy fails, and so does stale copy for a retired code.
  expect(reasonKeys).toEqual(expected);
  const missing = expected.filter(
    (code) => labelOf(csAdmin, `reason.${code}`) === undefined || labelOf(enAdmin, `reason.${code}`) === undefined,
  );
  expect(missing).toEqual([]);
});

test('covers every Core risk, mode, kind, change state and proposal state', () => {
  const vocabularies = [
    { codes: AccessRiskSchema.literals, prefix: 'risk.' },
    { codes: AccessModeSchema.literals, prefix: 'mode.' },
    { codes: AccessKindSchema.literals, prefix: 'kind.' },
    { codes: AccessChangeKindSchema.literals, prefix: 'changes.kind.' },
    { codes: AccessChangeItemStatusSchema.literals, prefix: 'changes.status.' },
    { codes: ProposalStatusSchema.literals, prefix: 'approvals.status.' },
  ];
  for (const { codes, prefix } of vocabularies) {
    // Negative control: an unread vocabulary must not pass as "no missing labels".
    expect({ found: codes.length > 0, prefix }).toEqual({ found: true, prefix });
    const missing = codes.filter(
      (code) =>
        labelOf(csAdmin, `${prefix}${code}`) === undefined || labelOf(enAdmin, `${prefix}${code}`) === undefined,
    );
    expect({ missing, prefix }).toEqual({ missing: [], prefix });
  }
});

test('maps every undo skip reason to a Czech and English label', () => {
  const reasons = UndoSkipReasonSchema.literals;
  // Negative control: the vocabulary must be found, not read as empty.
  expect(reasons.length).toBeGreaterThan(4);
  const expected = reasons.map((reason) => `changes.skipReason.${reason}`).toSorted();
  expect(keysOf(csAdmin).filter((key) => key.startsWith('changes.skipReason.'))).toEqual(expected);
  expect(keysOf(enAdmin).filter((key) => key.startsWith('changes.skipReason.'))).toEqual(expected);
  // The UI renders a named reason, never the Core code.
  for (const reason of reasons) {
    expect(labelOf(csAdmin, `changes.skipReason.${reason}`)).not.toBe(reason);
  }
});

test('provides route metadata copy for every administration route', () => {
  // Each UI lane declares a private `defineRouteMeta` title/description; the description must not
  // fall back to a missing key.
  for (const section of ['role', 'people', 'changes', 'approvals', 'why', 'agents']) {
    expect({ czech: labelOf(csAdmin, `${section}.seo.description`), key: `${section}.seo.description` }).toEqual({
      czech: expect.any(String),
      key: `${section}.seo.description`,
    });
    expect(labelOf(enAdmin, `${section}.seo.description`)).toEqual(expect.any(String));
    expect(labelOf(csAdmin, `${section}.seo.title`)).toEqual(expect.any(String));
    expect(labelOf(enAdmin, `${section}.seo.title`)).toEqual(expect.any(String));
  }
});

test('keeps allowed, denied, needs-approval and unavailable visibly distinct', () => {
  const czech = [
    labelOf(csAdmin, 'outcome.allowed'),
    labelOf(csAdmin, 'outcome.denied'),
    labelOf(csAdmin, 'outcome.needsApproval'),
    labelOf(csAdmin, 'outcome.unavailable'),
  ];
  // Denial is not unavailability, and neither may collapse into the other.
  expect(new Set(czech).size).toBe(czech.length);
  expect(czech[1]).not.toBe(czech[3]);
});

test('keeps the same interpolation placeholders in both locales', () => {
  const withPlaceholders = csAdmin.filter(
    (entry) => entry.value.includes('{{') && pluralSuffixOf(entry.key) === undefined,
  );
  // Negative control: the placeholder contract must be exercised, not silently skipped.
  expect(withPlaceholders.length).toBeGreaterThan(5);
  for (const entry of withPlaceholders) {
    expect({ key: entry.key, placeholders: placeholders(entry.value) }).toEqual({
      key: entry.key,
      placeholders: placeholders(labelOf(enAdmin, entry.key) ?? ''),
    });
  }
});

test('does not repeat the access-administration copy in the legacy translation namespace', () => {
  // shell.json and translation.json overlap today; a second copy of these keys would be shadowed
  // depending on the load order (the documented duplicate-namespace risk).
  for (const document of [csTranslation, enTranslation]) {
    expect(keysOf(flatten(document, '')).filter((key) => key.includes('accessAdmin'))).toEqual([]);
  }
});

test('keeps keys shared by shell.json and translation.json identical in both locales', () => {
  const documents = [
    { legacy: csTranslation, locale: 'cs', shell: csDocument },
    { legacy: enTranslation, locale: 'en', shell: enDocument },
  ];
  for (const { legacy, locale, shell } of documents) {
    const shellEntries = flatten(shell, '');
    const legacyEntries = flatten(legacy, '');
    const divergent = shellEntries
      .filter((entry) => legacyEntries.some((legacyEntry) => legacyEntry.key === entry.key))
      .filter((entry) => labelOf(legacyEntries, entry.key) !== entry.value)
      .map((entry) => `${locale}:${entry.key}`);
    expect(divergent).toEqual([]);
  }
});
