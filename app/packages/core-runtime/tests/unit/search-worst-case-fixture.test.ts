import { PgClient } from '@effect/sql-pg';
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Result, Schema, SchemaIssue, Tracer } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { Statement } from 'effect/sql';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { evaluateListAccessPredicate } from '../../src/access/decision/list-access.ts';
import { tokenizeLexicalText } from '../../src/search/lexical/text.ts';
import {
  CoreSearchStaffEntryColumnsSchema,
  coreSearchDocumentOccurrences,
  coreSearchStaffEntryVisible,
  layoutCoreSearchFieldValues,
} from '../../src/search/foundation/contracts.ts';
import {
  CoreSearchStructuredDocumentSchema,
  CoreSearchStructuredFacetValueSchema,
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredDocumentViolation,
  isCoreSearchPostgresText,
} from '../../src/search/structured/contracts.ts';
import type { CoreSearchStructuredDocument } from '../../src/search/structured/contracts.ts';
import type { LexemePosition, TsQueryNode } from '../../src/search/structured/model.ts';
import { evaluateTsQuery } from '../../src/search/structured/tsquery.ts';
import {
  SEARCH_COST_UNTAGGED,
  SearchCostRecorder,
  recordSearchCost,
  searchCostClient,
  searchCostDispatches,
  searchCostScriptedBackend,
  searchCostStatementFamily,
} from '../support/search-cost-recorder.ts';
import type {
  SearchCostDispatches,
  SearchCostScriptedBackend,
  SearchCostSessionStream,
} from '../support/search-cost-recorder.ts';
import {
  SEARCH_WORST_CASE_ANTI_CORRELATED,
  SEARCH_WORST_CASE_CATEGORY_DEPTH,
  SEARCH_WORST_CASE_CODES,
  SEARCH_WORST_CASE_COMPATIBILITY_ROLE,
  SEARCH_WORST_CASE_DEFAULT_SIZE,
  SEARCH_WORST_CASE_GRANTS,
  SEARCH_WORST_CASE_HEAVY_KINDS,
  SEARCH_WORST_CASE_LATE_SENTINEL,
  SEARCH_WORST_CASE_LOCALES,
  SEARCH_WORST_CASE_MEMBERS,
  SEARCH_WORST_CASE_OWNER_BOUNDS,
  SEARCH_WORST_CASE_PRODUCT_ATTRIBUTE_ROLE,
  SEARCH_WORST_CASE_SEGMENT_PHRASE,
  SEARCH_WORST_CASE_SEGMENT_PHRASE_START,
  SEARCH_WORST_CASE_STAFF_PROBE,
  SEARCH_WORST_CASE_WIDE_FACET_VALUES,
  searchWorstCaseBeyondBounds,
  searchWorstCaseCorpus,
  searchWorstCaseDocument,
  searchWorstCaseFact,
  searchWorstCaseProfile,
  searchWorstCaseStaffColumns,
  searchWorstCaseStaffVisibility,
} from '../support/search-worst-case-fixture.ts';
import type { SearchWorstCaseProduct } from '../support/search-worst-case-fixture.ts';

const [ANTI_CORRELATED, ALL_NONUNIFORM] = SEARCH_WORST_CASE_HEAVY_KINDS;
const CZECH = 'cs';
const corpus = searchWorstCaseCorpus();
const heavy = corpus.products.filter(({ kind }) => kind !== 'light');
const light = corpus.products.filter(({ kind }) => kind === 'light');

const present = <Value>(value: Value | undefined): Value => value ?? expect.unreachable('Expected a fixture value');
const antiCorrelated = present(heavy.find(({ kind }) => kind === ANTI_CORRELATED));
const nonuniform = present(heavy.find(({ kind }) => kind === ALL_NONUNIFORM));
const lastLight = present(light.at(-1));
/** Pinned so that a change of any generated value, in any process, fails here first. */
const CORPUS_DIGEST = '16fbcbb8260a89a9ee7f9e413420599f79ee7839f14efda4a38ca35333c3b903';

const codesOf = (product: SearchWorstCaseProduct) => product.members.flatMap(({ codes }) => codes);
const longest = (texts: readonly string[]): number => {
  let length = 0;
  for (const text of texts) {
    length = Math.max(length, text.length);
  }
  return length;
};

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();
/** The paths at which Core's document schema refuses `document`; empty when it decodes. */
const refusedAt = (document: CoreSearchStructuredDocument): readonly string[] => {
  const decoded = Schema.decodeUnknownResult(CoreSearchStructuredDocumentSchema)(document, {
    onExcessProperty: 'error',
  });
  return Result.isSuccess(decoded)
    ? []
    : formatIssue(decoded.failure.issue).issues.map(({ path = [] }) => path.map(String).join('.'));
};

/** GS1 check digit computed from the right, independently of the fixture's generator. */
const gtinValid = (digits: string): boolean => {
  const body = Array.from(digits.slice(0, -1), Number).toReversed();
  let total = 0;
  for (const [index, digit] of body.entries()) {
    total += digit * (index % 2 === 0 ? 3 : 1);
  }
  return (
    [8, 12, 13, 14].includes(digits.length) &&
    /^\d+$/u.test(digits) &&
    (10 - (total % 10)) % 10 === Number(digits.at(-1))
  );
};
const currentSkus = (key: string, own: SearchWorstCaseProduct['members'][number]['codes']) =>
  own.filter(({ kind, state, target }) => kind === 'sku' && state === 'current' && target === key);
const valuesOf = (product: SearchWorstCaseProduct, facet: string) =>
  product.members.map(({ axes }) => present(axes.find((axis) => axis.facet === facet)).value);
const trimmedWithoutNul = (text: string): boolean =>
  text.length > 0 && text === text.trim() && !text.includes('\u0000');

/** Complete Core legality of one document: decode, the profile's cross-item rules, values and texts. */
const expectLegalCoreInput = (product: SearchWorstCaseProduct) => {
  for (const locale of SEARCH_WORST_CASE_LOCALES) {
    const document = searchWorstCaseDocument(corpus, product, locale);
    expect(refusedAt(document)).toEqual([]);
    expect(coreSearchStructuredDocumentViolation(document, searchWorstCaseProfile(locale))).toBeUndefined();
    const facets = [...document.facets, ...document.members.flatMap((member) => member.facets)];
    expect(facets.flatMap(({ values }) => values).every(Schema.is(CoreSearchStructuredFacetValueSchema))).toBe(true);
    const texts = [...document.fields, ...document.members.flatMap(({ fields }) => fields)].map(({ text }) => text);
    expect(texts.every((text) => isCoreSearchPostgresText(text) && trimmedWithoutNul(text))).toBe(true);
  }
};

it('the corpus is deterministic and has the G-PLAN shape', () => {
  expect(searchWorstCaseCorpus()).toEqual(corpus);
  expect(coreSearchStableDigest(corpus)).toBe(CORPUS_DIGEST);
  expect(corpus.products).toHaveLength(
    SEARCH_WORST_CASE_DEFAULT_SIZE.heavyProducts + SEARCH_WORST_CASE_DEFAULT_SIZE.lightProducts,
  );
  expect(heavy).toHaveLength(SEARCH_WORST_CASE_DEFAULT_SIZE.heavyProducts);
  expect(new Set(corpus.products.map(({ resourceId }) => resourceId)).size).toBe(corpus.products.length);
  const sentinels = corpus.products.filter(({ title }) => title.cs.includes(SEARCH_WORST_CASE_LATE_SENTINEL));
  expect(sentinels).toEqual([lastLight]);
});

it('heavy Products sit exactly on Core member and code bounds and exceed every singleton cap', () => {
  for (const product of heavy) {
    const document = searchWorstCaseDocument(corpus, product, CZECH);
    expect(document.members).toHaveLength(SEARCH_WORST_CASE_MEMBERS);
    expect(document.codes).toHaveLength(SEARCH_WORST_CASE_CODES);
    const member = present(document.members[0]);
    expect(member.fields.length).toBeGreaterThan(8);
    expect(Math.max(...member.facets.map(({ values }) => values.length))).toBeGreaterThan(64);
    expect(longest(member.fields.map(({ text }) => text))).toBeGreaterThan(1000);
  }
  const document = searchWorstCaseDocument(corpus, antiCorrelated, 'en');
  expect(document.fields.length).toBeGreaterThan(64);
  expect(Math.max(...document.facets.map(({ values }) => values.length))).toBeGreaterThan(64);
});

it('every item is legal Core input and the documents meet the Core cross-item rules', () => {
  expectLegalCoreInput(nonuniform);
  expectLegalCoreInput(lastLight);
});

/* One label field per closure category is the legal worst case (P-3). */
it('the anti-correlated heavy Product with its deep category closure is legal Core input', () => {
  expectLegalCoreInput(antiCorrelated);
});

it('one past either Core bound is refused at that bound while the bound itself is accepted', () => {
  const beyond = searchWorstCaseBeyondBounds(nonuniform);
  expect(beyond.members.members).toHaveLength(SEARCH_WORST_CASE_MEMBERS + 1);
  expect(codesOf(beyond.members)).toHaveLength(SEARCH_WORST_CASE_CODES);
  expect(beyond.codes.members).toHaveLength(SEARCH_WORST_CASE_MEMBERS);
  expect(codesOf(beyond.codes)).toHaveLength(SEARCH_WORST_CASE_CODES + 1);
  expect(refusedAt(searchWorstCaseDocument(corpus, nonuniform, CZECH))).toEqual([]);
  expect(refusedAt(searchWorstCaseDocument(corpus, beyond.members, CZECH))).toEqual(['members']);
  expect(refusedAt(searchWorstCaseDocument(corpus, beyond.codes, CZECH))).toEqual(['codes']);
});

it('every field and code is one sourced occurrence with the owner grants', () => {
  for (const product of heavy) {
    const document = searchWorstCaseDocument(corpus, product, CZECH);
    const occurrences = coreSearchDocumentOccurrences(document, searchWorstCaseProfile(CZECH));
    const inherited = occurrences.filter(
      ({ fact }) => fact === searchWorstCaseFact.product(product.resourceId, SEARCH_WORST_CASE_PRODUCT_ATTRIBUTE_ROLE),
    );
    expect(inherited.map(({ members }) => members)).toEqual([{ from: 0, to: SEARCH_WORST_CASE_MEMBERS - 1 }]);
  }
  const document = searchWorstCaseDocument(corpus, nonuniform, CZECH);
  const occurrences = coreSearchDocumentOccurrences(document, searchWorstCaseProfile(CZECH));
  const codes = occurrences.filter(({ target }) => target.kind === 'code');
  expect(codes).toHaveLength(SEARCH_WORST_CASE_CODES);
  const [currentSku, historicalSku, variantGtin, packageGtin] = present(nonuniform.members[0]).codes;
  const occurrenceOf = (code: SearchWorstCaseProduct['members'][number]['codes'][number] | undefined) =>
    present(codes.find(({ fact }) => fact === searchWorstCaseFact.code(present(code))));
  expect(occurrenceOf(currentSku)).toMatchObject({
    fact: searchWorstCaseFact.code(present(currentSku)),
    grants: { display: true, match: true },
    members: { from: 0, to: 0 },
    revision: '1',
  });
  /* A code's Core MATCH is the owner's exact LOOKUP, never Catalog's lexical MATCH; DISPLAY stays the owner's. */
  expect(occurrenceOf(historicalSku).grants).toEqual({ display: false, match: true });
  for (const gtin of [variantGtin, packageGtin]) {
    expect(occurrenceOf(gtin).grants).toEqual({ display: true, match: true });
  }
  expect(SEARCH_WORST_CASE_GRANTS.historicalSku).toMatchObject({ display: false, lookup: true, match: false });
  expect(SEARCH_WORST_CASE_GRANTS.gtin).toMatchObject({ display: true, lookup: true, match: false });
  const memberText = occurrences.find(
    ({ members, target }) => target.kind === 'field' && target.level === 'member' && members.from === 7,
  );
  expect(present(memberText).members).toEqual({ from: 7, to: 7 });
  const title = occurrences.find(
    ({ target }) => target.kind === 'field' && target.level === 'product' && target.role === 'title',
  );
  expect(present(title)).toMatchObject({
    fact: searchWorstCaseFact.product(nonuniform.resourceId, 'title'),
    grants: { display: true, match: true },
    locale: CZECH,
    members: { from: 0, to: SEARCH_WORST_CASE_MEMBERS - 1 },
  });
});

const compatibilityFields = (member: CoreSearchStructuredDocument['members'][number]) =>
  member.fields.filter(({ role }) => role === SEARCH_WORST_CASE_COMPATIBILITY_ROLE);

/** The logical positional vector of one level's fields, one lexeme per token at its layout position. */
const vectorOf = (fields: CoreSearchStructuredDocument['fields']) => {
  const vector = new Map<string, LexemePosition[]>();
  for (const { from, value } of layoutCoreSearchFieldValues(fields, searchWorstCaseProfile(CZECH))) {
    for (const [offset, token] of tokenizeLexicalText(present(fields[value]).text).entries()) {
      vector.set(token.normalized, [...(vector.get(token.normalized) ?? []), { position: from + offset, weight: 'D' }]);
    }
  }
  return vector;
};
const phraseOf = (first: string, second: string): TsQueryNode => ({
  items: [first, second].map((text) => ({ kind: 'lexeme', prefix: false, text })),
  kind: 'phrase',
});

it('every compatibility label is one sourced member value of its own, never a joined text', () => {
  const member = present(nonuniform.members[0]);
  expect(member.compatibility).toHaveLength(SEARCH_WORST_CASE_WIDE_FACET_VALUES);
  for (const locale of SEARCH_WORST_CASE_LOCALES) {
    const document = searchWorstCaseDocument(corpus, nonuniform, locale);
    const heavyMember = present(document.members[0]);
    const labels = compatibilityFields(heavyMember);
    expect(labels.map(({ text }) => text)).toEqual(member.compatibility);
    const compatibility = present(heavyMember.facets.find(({ facet }) => facet === 'compatibility'));
    expect(compatibility.values.map((value) => (value.kind === 'term' ? value.value : undefined))).toEqual(
      member.compatibility,
    );
    const occurrences = coreSearchDocumentOccurrences(document, searchWorstCaseProfile(locale)).filter(
      ({ members, target }) =>
        target.kind === 'field' &&
        target.level === 'member' &&
        target.role === SEARCH_WORST_CASE_COMPATIBILITY_ROLE &&
        members.from === 0,
    );
    expect(
      occurrences.map(({ fact, grants, locale: factLocale, members, revision, target }) => ({
        fact,
        grants,
        locale: factLocale,
        members,
        revision,
        slot: target.kind === 'field' ? target.value : undefined,
      })),
    ).toEqual(
      member.compatibility.map((value, slot) => ({
        fact: searchWorstCaseFact.controlled(value),
        grants: { display: true, match: true },
        locale,
        members: { from: 0, to: 0 },
        revision: '1',
        slot,
      })),
    );
    const vector = vectorOf(heavyMember.fields);
    const pairs = member.compatibility.slice(1).map((next, index) => [present(member.compatibility[index]), next]);
    expect(pairs).toHaveLength(SEARCH_WORST_CASE_WIDE_FACET_VALUES - 1);
    expect(pairs.some(([end, start]) => evaluateTsQuery(phraseOf(present(end), present(start)), vector))).toBe(false);
    /* The control: one joined text would let the end of one label and the start of the next match as a phrase. */
    const joined = vectorOf([{ role: SEARCH_WORST_CASE_COMPATIBILITY_ROLE, text: member.compatibility.join(' ') }]);
    expect(pairs.every(([end, start]) => evaluateTsQuery(phraseOf(present(end), present(start)), joined))).toBe(true);
  }
  const lightMember = present(searchWorstCaseDocument(corpus, lastLight, CZECH).members[0]);
  expect(compatibilityFields(lightMember).map(({ source, text }) => [source?.fact, text])).toEqual(
    present(lastLight.members[0]).compatibility.map((value) => [searchWorstCaseFact.controlled(value), value]),
  );
});

const termsOf = (member: CoreSearchStructuredDocument['members'][number], facet: string) =>
  member.facets.flatMap((entry) =>
    entry.facet === facet ? entry.values.map((value) => (value.kind === 'term' ? value.value : undefined)) : [],
  );
/** The phrase of every token of `text`, as a query would ask for it. */
const phraseOfText = (text: string): TsQueryNode => ({
  items: tokenizeLexicalText(text).map(({ normalized }) => ({ kind: 'lexeme', prefix: false, text: normalized })),
  kind: 'phrase',
});

it('an empty, a single and 80 compatibility values each yield exactly their own labels and facet values', () => {
  const [first, ...rest] = nonuniform.members;
  const wide = present(first);
  const bare: SearchWorstCaseProduct = { ...nonuniform, members: [{ ...wide, compatibility: [] }, ...rest] };
  const [genuine] = wide.compatibility;
  const probe = phraseOfText(present(genuine));
  expectLegalCoreInput(bare);
  for (const locale of SEARCH_WORST_CASE_LOCALES) {
    const empty = present(searchWorstCaseDocument(corpus, bare, locale).members[0]);
    expect(compatibilityFields(empty)).toEqual([]);
    expect(empty.facets.map(({ facet }) => facet)).not.toContain('compatibility');
    expect(evaluateTsQuery(probe, vectorOf(empty.fields))).toBe(false);
    /* The axes, the width and every actual label field stay. */
    const full = present(searchWorstCaseDocument(corpus, nonuniform, locale).members[0]);
    expect(empty.facets).toEqual(full.facets.filter(({ facet }) => facet !== 'compatibility'));
    expect(empty.fields).toEqual(full.fields.filter(({ role }) => role !== SEARCH_WORST_CASE_COMPATIBILITY_ROLE));
    expect(evaluateTsQuery(probe, vectorOf(full.fields))).toBe(true);
    expect(termsOf(full, 'compatibility')).toEqual(wide.compatibility);
    const single = present(lastLight.members[0]);
    const singleMember = present(searchWorstCaseDocument(corpus, lastLight, locale).members[0]);
    expect(single.compatibility).toHaveLength(1);
    expect(termsOf(singleMember, 'compatibility')).toEqual(single.compatibility);
    expect(compatibilityFields(singleMember).map(({ text }) => text)).toEqual(single.compatibility);
  }
});

it('texts and codes stay inside the owner bounds and reach them', () => {
  const { products } = corpus;
  const titles = products.flatMap(({ title }) => [title.cs, title.en]);
  expect(titles.every((title) => trimmedWithoutNul(title))).toBe(true);
  expect(longest(titles)).toBe(SEARCH_WORST_CASE_OWNER_BOUNDS.title);
  expect(longest(products.flatMap(({ description }) => [description.cs, description.en]))).toBe(
    SEARCH_WORST_CASE_OWNER_BOUNDS.factualText,
  );
  const members = products.flatMap((product) => product.members);
  const memberTexts = members.flatMap(({ attributes, description }) => [
    description.cs,
    description.en,
    ...attributes.flatMap(({ text }) => [text.cs, text.en]),
  ]);
  expect(memberTexts.every((text) => trimmedWithoutNul(text))).toBe(true);
  expect(longest(memberTexts)).toBe(SEARCH_WORST_CASE_OWNER_BOUNDS.factualText);
  const names = members.flatMap(({ name }) => [name.cs, name.en]);
  expect(names.every((text) => trimmedWithoutNul(text))).toBe(true);
  expect(longest(names)).toBeLessThanOrEqual(SEARCH_WORST_CASE_OWNER_BOUNDS.memberName);
  const codes = products.flatMap(codesOf);
  const skus = codes.filter(({ kind }) => kind === 'sku').map(({ value }) => value);
  expect(skus.every((sku) => sku === sku.trim().toUpperCase())).toBe(true);
  expect(longest(skus)).toBeLessThanOrEqual(SEARCH_WORST_CASE_OWNER_BOUNDS.skuCodePoints);
  expect(new Set(skus).size).toBe(skus.length);
  const gtins = codes.filter(({ kind }) => kind === 'gtin').map(({ value }) => value);
  expect(gtins.every(gtinValid)).toBe(true);
  expect(new Set(gtins).size).toBe(gtins.length);
  expect(members.every(({ codes: own, key }) => currentSkus(key, own).length === 1)).toBe(true);
});

it('the category tree is 128 deep and long descriptions carry a phrase across character 1,000', () => {
  const parents = new Map(corpus.categories.map(({ id, parentId }) => [id, parentId]));
  const depthOf = (id: string | undefined): number => (id === undefined ? 0 : 1 + depthOf(parents.get(id)));
  expect(Math.max(...antiCorrelated.categories.direct.map(depthOf))).toBe(SEARCH_WORST_CASE_CATEGORY_DEPTH);
  expect(antiCorrelated.categories.closure.length).toBeGreaterThan(SEARCH_WORST_CASE_CATEGORY_DEPTH);
  for (const locale of SEARCH_WORST_CASE_LOCALES) {
    const description = present(antiCorrelated.members[0]).description[locale];
    const phrase = SEARCH_WORST_CASE_SEGMENT_PHRASE[locale];
    expect(description.indexOf(phrase)).toBe(SEARCH_WORST_CASE_SEGMENT_PHRASE_START);
    expect(SEARCH_WORST_CASE_SEGMENT_PHRASE_START + phrase.length).toBeGreaterThan(1000);
  }
});

it('the axis tuples of every Product are pairwise distinct', () => {
  for (const product of corpus.products) {
    const tuples = product.members.map(({ axes }) => axes.map(({ value }) => value).join('/'));
    expect(new Set(tuples).size).toBe(product.members.length);
  }
});

it('member paths are anti-correlated or all non-uniform', () => {
  const colours = valuesOf(antiCorrelated, 'colour');
  const sizes = valuesOf(antiCorrelated, 'size');
  const { colour, size } = SEARCH_WORST_CASE_ANTI_CORRELATED;
  expect(colours).toContain(colour);
  expect(sizes).toContain(size);
  expect(colours.some((value, index) => value === colour && sizes[index] === size)).toBe(false);
  const document = searchWorstCaseDocument(corpus, nonuniform, CZECH);
  expect(document.facets).toEqual([]);
  const carriers = new Map<string, number>();
  for (const { facets } of document.members) {
    const carried = new Set(
      facets.flatMap(({ facet, values }) => values.map((value) => coreSearchStableJson([facet, value]))),
    );
    for (const value of carried) {
      carriers.set(value, (carriers.get(value) ?? 0) + 1);
    }
  }
  expect([...carriers.values()].every((count) => count > 0 && count < SEARCH_WORST_CASE_MEMBERS)).toBe(true);
  expect(new Set(nonuniform.members.map(({ price }) => price)).size).toBeGreaterThan(1);
  expect(nonuniform.members.some(({ price }) => price === undefined)).toBe(true);
});

it('staff units carry realistic record restrictions and hidden strong matches', () => {
  const { staff } = corpus;
  const { callers, units } = staff;
  const indexed = units.filter(({ adoption }) => adoption.kind === 'indexed');
  expect(indexed).toHaveLength(13);
  expect(units.filter(({ adoption }) => adoption.kind !== 'indexed').map(({ adoption }) => adoption.kind)).toEqual([
    'exact-lookup-only',
    'blocked',
  ]);
  const byKey = new Map(units.map((unit) => [unit.key, unit]));
  const [administrator, ...restricted] = callers;
  expect(present(administrator).grants.map(({ unit }) => unit)).toEqual(indexed.map(({ key }) => key));
  expect(restricted.length).toBeGreaterThan(0);
  for (const { grants } of restricted) {
    expect(grants.every(({ unit }) => byKey.get(unit)?.adoption.kind === 'indexed')).toBe(true);
    const rows = grants.map(({ predicate, unit }) =>
      present(byKey.get(unit)).entries.map((entry) => ({
        entry,
        shown: evaluateListAccessPredicate(predicate, entry.visibility),
      })),
    );
    expect(rows.some((unit) => unit.some(({ shown }) => shown) && unit.some(({ shown }) => !shown))).toBe(true);
    expect(rows.flat().some(({ entry, shown }) => !shown && entry.title.includes(SEARCH_WORST_CASE_STAFF_PROBE))).toBe(
      true,
    );
  }
  const columns = units.flatMap((unit) => unit.entries.map((entry) => searchWorstCaseStaffColumns(unit, entry)));
  expect(columns.length).toBeGreaterThan(indexed.flatMap(({ entries }) => entries).length);
  expect(columns.every(Schema.is(CoreSearchStaffEntryColumnsSchema))).toBe(true);
  const visibleTo = (caller: (typeof callers)[number]) => {
    const visibility = searchWorstCaseStaffVisibility(staff, caller);
    return (unit: (typeof units)[number], entry: (typeof units)[number]['entries'][number]) =>
      coreSearchStaffEntryVisible(searchWorstCaseStaffColumns(unit, entry), visibility);
  };
  const seenByAdministrator = visibleTo(present(administrator));
  expect(indexed.every((unit) => unit.entries.some((entry) => seenByAdministrator(unit, entry)))).toBe(true);
  for (const caller of restricted) {
    const sees = visibleTo(caller);
    const verdicts = indexed.flatMap((unit) => unit.entries.map((entry) => ({ entry, shown: sees(unit, entry) })));
    expect(verdicts.some(({ shown }) => shown)).toBe(true);
    expect(verdicts.some(({ entry, shown }) => !shown && entry.title.includes(SEARCH_WORST_CASE_STAFF_PROBE))).toBe(
      true,
    );
  }
  const north = present(callers.find(({ key }) => key === 'sales-rep-north'));
  const northSees = visibleTo(north);
  const admittedElsewhere = north.grants.flatMap(({ predicate, unit }) =>
    present(byKey.get(unit)).entries.flatMap((entry) =>
      evaluateListAccessPredicate(predicate, entry.visibility) && !north.legalEntityIds.includes(entry.legalEntityId)
        ? [{ entry, unit: present(byKey.get(unit)) }]
        : [],
    ),
  );
  expect(admittedElsewhere.length).toBeGreaterThan(0);
  expect(admittedElsewhere.some(({ entry, unit }) => northSees(unit, entry))).toBe(false);
  const [unit] = indexed;
  const [entry] = present(unit).entries;
  const stale = { ...searchWorstCaseStaffColumns(present(unit), present(entry)), unitEpoch: '2' };
  expect(seenByAdministrator(present(unit), present(entry))).toBe(true);
  expect(coreSearchStaffEntryVisible(stale, searchWorstCaseStaffVisibility(staff, present(administrator)))).toBe(false);
});

const customerQuery = 'tajný dotaz zákazníka';
const SYNC_STEPS = 5000;
const CATALOG = 'commerce.catalog';
const ASSORTMENT = 'commerce.assortment';

it('a statement family is only the leading block comment', () => {
  const family = 'search-cost-test page.read';
  expect(searchCostStatementFamily(`/* ${family} */ select 1`)).toBe(family);
  expect(searchCostStatementFamily(`\n  /* ${family} */\nselect 1`)).toBe(family);
  expect(searchCostStatementFamily("select '/* private search */'")).toBe(SEARCH_COST_UNTAGGED);
  expect(searchCostStatementFamily('select 1 /* tail note */')).toBe(SEARCH_COST_UNTAGGED);
  expect(searchCostStatementFamily('/* Not A Label! */ select 1')).toBe(SEARCH_COST_UNTAGGED);
});

/* A scripted PostgreSQL backend: the server side of the wire, observing on its own what it receives. */

const BACKEND_LOGIN = 'search_cost_test';
const SYNTAX_ERROR = '42601';
const STALE_PLAN = '0A000';

const BACKEND_OPTIONS = { database: BACKEND_LOGIN, ssl: false, username: BACKEND_LOGIN } as const;

interface ObservedClientOptions {
  /** Opens the session stream the transport runs over; the backend's own by default. */
  readonly connect?: () => SearchCostSessionStream;
  readonly dispatches?: SearchCostDispatches;
}

/** An observed client of `backend` (`searchCostClient`), inside one scope. */
const withObservedClient = <A, E>(
  backend: SearchCostScriptedBackend,
  body: (client: PgClient.PgClient) => Effect.Effect<A, E>,
  options: ObservedClientOptions = {},
) =>
  searchCostClient(
    BACKEND_OPTIONS,
    options.connect ?? backend.connect,
    options.dispatches ?? searchCostDispatches(),
  ).pipe(Effect.flatMap(body), Effect.scoped, Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

/** One transaction of three statements (and `inside`) against `backend`. */
const transactionExecution = (backend: SearchCostScriptedBackend, inside: Effect.Effect<void> = Effect.void) =>
  withObservedClient(backend, (client) =>
    client.withTransaction(
      Effect.all(
        [
          client`/* search-cost-test page.read */ select ${customerQuery}`,
          client`/* search-cost-test page.read */ select ${customerQuery}`,
          client`select ${customerQuery}`,
          inside,
        ],
        { discard: true },
      ),
    ),
  );

it.effect('the recorder counts one execution without keeping query text', () =>
  Effect.gen(function* recordOneExecution() {
    const backend = yield* searchCostScriptedBackend();
    const transaction = transactionExecution(backend);
    const execution = Effect.gen(function* recordedExecution() {
      const recorder = yield* SearchCostRecorder;
      yield* transaction;
      yield* recorder.redemption(Effect.void).pipe(recorder.ownerCall(CATALOG), recorder.ownerCall(ASSORTMENT));
      yield* Effect.all(
        [
          recorder.mint(Effect.void).pipe(recorder.ownerCall('commerce.customer-context')),
          recorder.ownerCall('commerce.market-catalog')(Effect.void),
        ],
        { concurrency: 'unbounded', discard: true },
      );
      yield* recorder.evidenceRows(3);
      yield* recorder.bytes('page', 512);
      return 'released';
    });
    const { exit, ledger } = yield* recordSearchCost(execution);
    expect(exit).toEqual(Exit.succeed('released'));
    expect(ledger).toEqual({
      bytes: [{ count: 512, key: 'page' }],
      causalDepth: 3,
      commits: 1,
      evidenceRows: 3,
      mints: 1,
      ownerCalls: 4,
      ownerCallTargets: [
        { count: 1, key: ASSORTMENT },
        { count: 1, key: CATALOG },
        { count: 1, key: 'commerce.customer-context' },
        { count: 1, key: 'commerce.market-catalog' },
      ],
      redemptions: 1,
      rollbacks: 0,
      roundTrips: 5,
      statementFamilies: [
        { count: 2, key: 'search-cost-test page.read' },
        { count: 1, key: SEARCH_COST_UNTAGGED },
      ],
      statements: 3,
      transactions: 1,
    });
    expect(backend.cycles).toHaveLength(5);
    expect([backend.cycles[0], backend.cycles[4]]).toEqual(['BEGIN', 'COMMIT']);
    const encoded = coreSearchStableJson(ledger);
    expect(encoded).not.toContain(customerQuery);
    expect(encoded).not.toContain('select');
  }),
);

it.effect('every execution has its own ledger, also when it fails', () =>
  Effect.gen(function* recordSeparateExecutions() {
    const failing = Effect.gen(function* failingExecution() {
      const recorder = yield* SearchCostRecorder;
      yield* recorder.ownerCall(CATALOG)(Effect.void);
      return yield* recorder.ownerCall(ASSORTMENT)(Effect.fail('stale' as const));
    });
    const first = yield* recordSearchCost(failing);
    const second = yield* recordSearchCost(Effect.succeed('idle'));
    expect(first.exit).toEqual(Exit.fail('stale'));
    expect([first.ledger.ownerCalls, first.ledger.causalDepth]).toEqual([2, 2]);
    expect([
      second.ledger.ownerCalls,
      second.ledger.causalDepth,
      second.ledger.statements,
      second.ledger.roundTrips,
    ]).toEqual([0, 0, 0, 0]);
  }),
);

it.effect('the recorder does not hand spans to an ambient tracer that has tracing disabled', () =>
  Effect.gen(function* recordWithoutAmbientTracing() {
    const transaction = transactionExecution(yield* searchCostScriptedBackend());
    const spans: Tracer.Span[] = [];
    const capturing = Tracer.make({
      span: (options) => {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    });
    const { ledger } = yield* recordSearchCost(transaction).pipe(
      Effect.withTracer(capturing),
      Effect.withTracerEnabled(false),
    );
    expect(spans).toHaveLength(0);
    expect(spans.flatMap((span) => [...span.attributes])).toHaveLength(0);
    expect([ledger.transactions, ledger.commits, ledger.roundTrips, ledger.statements]).toEqual([1, 1, 5, 3]);
    const encoded = coreSearchStableJson(ledger);
    expect(encoded).not.toContain(customerQuery);
    expect(encoded).not.toContain('select');
  }),
);

/** A local client span that names a database operation but runs no SQL. */
const localSpan = (name: string, operation: string) =>
  Effect.withSpan(Effect.void, name, { attributes: { 'db.operation.name': operation }, kind: 'client' });

it.effect('spans that only name a database operation count nothing', () =>
  Effect.gen(function* recordWithLocalSpans() {
    const local = Effect.all([localSpan('search-cost-test local', 'COMMIT'), localSpan('SELECT', 'SELECT')], {
      discard: true,
    });
    const transaction = transactionExecution(yield* searchCostScriptedBackend(), local);
    const { exit, ledger } = yield* transaction.pipe(
      Effect.andThen(Effect.all([localSpan('COMMIT', 'COMMIT'), localSpan('BEGIN', 'BEGIN')])),
      recordSearchCost,
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect([ledger.transactions, ledger.commits, ledger.rollbacks, ledger.roundTrips, ledger.statements]).toEqual([
      1, 1, 0, 5, 3,
    ]);
  }),
);

const syncSteps = Effect.forEach(
  Array.from({ length: SYNC_STEPS }, (_, index) => index),
  (index) => Effect.sync(() => index),
  { discard: true },
);

it.effect('an execution without owner calls settles without virtual time', () =>
  Effect.gen(function* recordCpuOnly() {
    const { exit, ledger } = yield* recordSearchCost(syncSteps);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect([ledger.ownerCalls, ledger.causalDepth]).toEqual([0, 0]);
  }),
);

it.effect('CPU work before an owner call settles', () =>
  Effect.gen(function* recordCpuThenCall() {
    const execution = Effect.gen(function* cpuThenCall() {
      const recorder = yield* SearchCostRecorder;
      yield* syncSteps;
      yield* recorder.ownerCall(CATALOG)(Effect.void);
    });
    const { exit, ledger } = yield* recordSearchCost(execution);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect([ledger.ownerCalls, ledger.causalDepth]).toEqual([1, 1]);
  }),
);

it.effect('real asynchronous work is awaited and the execution deadline does not fire', () =>
  Effect.gen(function* recordAsyncThenCalls() {
    /* A real promise, resolved from outside the recorded execution after 5 ms of live time. */
    const { promise, resolve } = Promise.withResolvers<string>();
    yield* Effect.sleep('5 millis').pipe(
      TestClock.withLive,
      Effect.andThen(Effect.sync(() => resolve('resolved'))),
      Effect.forkChild,
    );
    const execution = Effect.gen(function* asyncThenCalls() {
      const recorder = yield* SearchCostRecorder;
      const resolved = yield* Effect.promise(() => promise);
      yield* recorder.ownerCall(CATALOG)(Effect.void);
      yield* recorder.ownerCall(ASSORTMENT)(Effect.void);
      return resolved;
    }).pipe(Effect.timeout('800 millis'));
    const { exit, ledger } = yield* recordSearchCost(execution);
    expect(exit).toEqual(Exit.succeed('resolved'));
    expect([ledger.ownerCalls, ledger.causalDepth]).toEqual([2, 2]);
  }),
);

it.effect('recordings on one TestClock cannot overlap, so one cannot expire the other deadline', () =>
  Effect.gen(function* recordOverlapping() {
    const started = yield* Deferred.make<boolean>();
    const released = yield* Deferred.make<string>();
    const waiting = started.pipe(
      Deferred.succeed(true),
      Effect.andThen(Deferred.await(released)),
      Effect.timeout('2 millis'),
    );
    const first = yield* waiting.pipe(recordSearchCost, Effect.forkChild);
    yield* Deferred.await(started);
    const calls = Effect.gen(function* threeCalls() {
      const recorder = yield* SearchCostRecorder;
      yield* recorder.ownerCall(CATALOG)(Effect.void);
      yield* recorder.ownerCall(ASSORTMENT)(Effect.void);
      yield* recorder.ownerCall(CATALOG)(Effect.void);
    });
    const second = yield* calls.pipe(recordSearchCost, Effect.exit);
    expect(Exit.hasDies(second)).toBe(true);
    yield* Deferred.succeed(released, 'released');
    const { exit } = yield* Fiber.join(first);
    expect(exit).toEqual(Exit.succeed('released'));
    const after = yield* recordSearchCost(calls);
    expect([after.ledger.ownerCalls, after.ledger.causalDepth]).toEqual([3, 3]);
  }),
);

it.effect('the execution own sleeps move only when the caller adjusts the TestClock', () =>
  Effect.gen(function* recordOwnSleep() {
    const started = yield* Deferred.make<boolean>();
    const sleeping = started.pipe(
      Deferred.succeed(true),
      Effect.andThen(Effect.sleep('10 millis')),
      Effect.as('slept'),
    );
    const recording = yield* sleeping.pipe(recordSearchCost, Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust('10 millis');
    const { exit, ledger } = yield* Fiber.join(recording);
    expect(exit).toEqual(Exit.succeed('slept'));
    expect([ledger.ownerCalls, ledger.causalDepth]).toEqual([0, 0]);
  }),
);

it.effect('a dependent call after a join extends the longest branch only', () =>
  Effect.gen(function* recordJoin() {
    const execution = Effect.gen(function* joinThenCall() {
      const recorder = yield* SearchCostRecorder;
      const call = recorder.ownerCall(CATALOG)(Effect.void);
      yield* Effect.all([Effect.andThen(call, call), call], { concurrency: 'unbounded', discard: true });
      yield* call;
    });
    const { ledger } = yield* recordSearchCost(execution);
    expect([ledger.ownerCalls, ledger.causalDepth]).toEqual([4, 3]);
  }),
);

const threeCalls = Effect.gen(function* threeSequentialCalls() {
  const recorder = yield* SearchCostRecorder;
  yield* recorder.ownerCall(CATALOG)(Effect.void);
  yield* recorder.ownerCall(ASSORTMENT)(Effect.void);
  yield* recorder.ownerCall(CATALOG)(Effect.void);
  return yield* Clock.currentTimeMillis;
});

it.effect('owner calls deepen the chain on a private axis and never move the execution clock', () =>
  Effect.gen(function* recordUnderDeadline() {
    const before = yield* Clock.currentTimeMillis;
    const { exit, ledger } = yield* recordSearchCost(threeCalls.pipe(Effect.timeout('2 millis')));
    expect(exit).toEqual(Exit.succeed(before));
    expect([ledger.ownerCalls, ledger.causalDepth]).toEqual([3, 3]);
    expect(yield* Clock.currentTimeMillis).toBe(before);
  }),
);

it.effect('the execution deadline fires when the caller moves the TestClock', () =>
  Effect.gen(function* recordCallerDeadline() {
    const started = yield* Deferred.make<boolean>();
    const waiting = started.pipe(Deferred.succeed(true), Effect.andThen(Effect.never), Effect.timeout('2 millis'));
    const recording = yield* waiting.pipe(recordSearchCost, Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust('2 millis');
    const { exit } = yield* Fiber.join(recording);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(Exit.hasDies(exit)).toBe(false);
  }),
);

it.effect('a recording that fails interrupts and finalizes its execution before the next one starts', () =>
  Effect.gen(function* recordPastBound() {
    const gate = yield* Deferred.make<string>();
    const events: string[] = [];
    const stuck = Deferred.await(gate).pipe(
      Effect.andThen(Effect.sync(() => events.push('continued'))),
      Effect.ensuring(Effect.sync(() => events.push('finalized'))),
    );
    const failed = yield* Effect.exit(recordSearchCost(stuck, { liveBoundMillis: 20 }));
    expect(Exit.hasDies(failed)).toBe(true);
    expect(events).toEqual(['finalized']);
    const next = yield* recordSearchCost(threeCalls);
    expect([next.ledger.ownerCalls, next.ledger.causalDepth]).toEqual([3, 3]);
    yield* Deferred.succeed(gate, 'late');
    yield* TestClock.withLive(Effect.sleep('5 millis'));
    expect(events).toEqual(['finalized']);
  }),
);

const PROBE = 'search-cost-test probe';
const REFUSED = 'search-cost-test refused';
const STALE = 'search-cost-test stale';
const probe = (client: PgClient.PgClient) => client`/* search-cost-test probe */ select ${customerQuery}`;
const REWRITTEN = '/* search-cost-test rewritten */ select 1';
/** A caller's statement transformer that replaces every statement, family comment included. */
const rewrite: Statement.Transformer = (_statement, statements) => Effect.succeed(statements.unsafe(REWRITTEN));

it.effect('a cycle counts when the driver dispatches it, not when it is prepared', () =>
  Effect.gen(function* recordDispatchBoundary() {
    const closed = yield* searchCostScriptedBackend({ login: false });
    const checkout = yield* recordSearchCost(withObservedClient(closed, probe));
    expect(Exit.isFailure(checkout.exit)).toBe(true);
    expect([closed.cycles.length, checkout.ledger.statements, checkout.ledger.roundTrips]).toEqual([0, 0, 0]);
    const backend = yield* searchCostScriptedBackend({
      refuse: (text) => (text.includes(REFUSED) ? SYNTAX_ERROR : undefined),
    });
    /* Checked out, then refused by the driver's encoder before anything is written. */
    const nested = withObservedClient(backend, (client) =>
      Effect.scoped(
        client.reserve.pipe(
          Effect.flatMap((connection) => connection.executeRaw(`/* ${PROBE} */ select $1`, [[[customerQuery]]])),
        ),
      ),
    );
    const local = yield* recordSearchCost(nested);
    expect(Exit.isFailure(local.exit)).toBe(true);
    expect([backend.cycles.length, local.ledger.statements, local.ledger.roundTrips]).toEqual([0, 0, 0]);
    /* Written, then refused by the server. */
    const rejected = yield* recordSearchCost(
      withObservedClient(backend, (client) => client.unsafe(`/* ${REFUSED} */ selec 1`)),
    );
    expect(Exit.isFailure(rejected.exit)).toBe(true);
    expect(backend.cycles).toHaveLength(1);
    expect([rejected.ledger.statements, rejected.ledger.roundTrips, rejected.ledger.statementFamilies]).toEqual([
      1,
      1,
      [{ count: 1, key: REFUSED }],
    ]);
  }),
);

it.effect('a stale prepared statement the driver parses again is a second dispatched attempt', () =>
  Effect.gen(function* recordStaleRetry() {
    const backend = yield* searchCostScriptedBackend({
      refuse: (text, reused) => (reused && text.includes(STALE) ? STALE_PLAN : undefined),
    });
    const statement = `/* ${STALE} */ select 1`;
    /* Prepared outside the recording, which therefore counts only the reuse and its retry. */
    const { exit, ledger } = yield* withObservedClient(backend, (client) =>
      Effect.andThen(client.unsafe(statement), recordSearchCost(client.unsafe(statement))),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(backend.cycles).toEqual([statement, statement, statement]);
    expect([ledger.statements, ledger.roundTrips, ledger.statementFamilies]).toEqual([
      2,
      2,
      [{ count: 2, key: STALE }],
    ]);
  }),
);

/** The defect a recording died with; nothing when it did not die. */
const defectOf = <A, E>(exit: Exit.Exit<A, E>): string | undefined => {
  const defect = Exit.isFailure(exit) ? exit.cause.pipe(Cause.findDefect, Result.getOrUndefined) : undefined;
  return Result.getOrUndefined(Schema.decodeUnknownResult(Schema.String)(defect));
};

/** Two statements one execution issues concurrently on one client. */
const concurrentPair = (client: PgClient.PgClient) =>
  Effect.all([probe(client), client`select 1`], { concurrency: 'unbounded', discard: true });

it.effect('concurrent statements of one recording on one client each count once in their family', () =>
  Effect.gen(function* recordConcurrent() {
    const backend = yield* searchCostScriptedBackend();
    const dispatches = searchCostDispatches();
    const { exit, ledger } = yield* withObservedClient(backend, (client) => recordSearchCost(concurrentPair(client)), {
      dispatches,
    });
    expect(Exit.isSuccess(exit)).toBe(true);
    expect([dispatches.cycles, backend.cycles.length]).toEqual([2, 2]);
    expect([ledger.statements, ledger.roundTrips, ledger.statementFamilies]).toEqual([
      2,
      2,
      [
        { count: 1, key: PROBE },
        { count: 1, key: SEARCH_COST_UNTAGGED },
      ],
    ]);
  }),
);

/** Runs `effect` while an idle recording on a TestClock of its own is running; both outcomes. */
const besideIdleRecording = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* overlapIdleRecording() {
    const started = yield* Deferred.make<boolean>();
    const released = yield* Deferred.make<string>();
    const idle = started.pipe(Deferred.succeed(true), Effect.andThen(Deferred.await(released)));
    const ownClock = yield* TestClock.make();
    const recording = yield* idle.pipe(
      recordSearchCost,
      Effect.provideService(Clock.Clock, ownClock),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    const outcome = yield* Effect.exit(effect);
    yield* Deferred.succeed(released, 'released');
    const idleRecord = yield* Fiber.join(recording);
    expect(idleRecord.exit).toEqual(Exit.succeed('released'));
    expect([idleRecord.ledger.statements, idleRecord.ledger.roundTrips, idleRecord.ledger.transactions]).toEqual([
      0, 0, 0,
    ]);
    return outcome;
  }).pipe(Effect.scoped);

it.effect('an idle recording on another clock overlaps observed requests without a change to its ledger', () =>
  Effect.gen(function* recordBesideOthers() {
    const issuing = yield* searchCostScriptedBackend();
    const issuingDispatches = searchCostDispatches();
    /* An unrelated observed client outside every recording runs its own statements meanwhile. */
    const unrelated = yield* searchCostScriptedBackend();
    const unrelatedDispatches = searchCostDispatches();
    const both = Effect.all(
      [
        withObservedClient(issuing, (client) => recordSearchCost(concurrentPair(client)), {
          dispatches: issuingDispatches,
        }),
        withObservedClient(unrelated, concurrentPair, { dispatches: unrelatedDispatches }),
      ],
      { concurrency: 'unbounded' },
    );
    const outcome = yield* besideIdleRecording(both);
    const [issued] = yield* outcome;
    expect([issued.ledger.statements, issued.ledger.roundTrips]).toEqual([2, 2]);
    expect([issuingDispatches.cycles, issuing.cycles.length]).toEqual([2, 2]);
    expect([unrelatedDispatches.cycles, unrelated.cycles.length]).toEqual([2, 2]);
  }),
);

/** Runs `effect` as a recording on a TestClock of its own, so that it may overlap other recordings. */
const recordOnOwnClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  recordSearchCost(effect).pipe(Effect.provideServiceEffect(Clock.Clock, TestClock.make()), Effect.scoped);

it.effect('two recordings sharing one client each certify only the cycles they issued', () =>
  Effect.gen(function* recordSharedClient() {
    const backend = yield* searchCostScriptedBackend();
    const dispatches = searchCostDispatches();
    const [first, second] = yield* withObservedClient(
      backend,
      (client) =>
        Effect.all([recordOnOwnClock(probe(client)), recordOnOwnClock(client`select 1`)], {
          concurrency: 'unbounded',
        }),
      { dispatches },
    );
    expect([Exit.isSuccess(first.exit), Exit.isSuccess(second.exit)]).toEqual([true, true]);
    expect([dispatches.cycles, backend.cycles.length]).toEqual([2, 2]);
    expect([first.ledger.roundTrips, first.ledger.statementFamilies]).toEqual([1, [{ count: 1, key: PROBE }]]);
    expect([second.ledger.roundTrips, second.ledger.statementFamilies]).toEqual([
      1,
      [{ count: 1, key: SEARCH_COST_UNTAGGED }],
    ]);
  }),
);

/** More statements than one multiplexed session would keep in flight (128). */
const MANY_STATEMENTS = 130;

it.effect('every one of many concurrent statements is attributed to the recording that issued it', () =>
  Effect.gen(function* recordMany() {
    const backend = yield* searchCostScriptedBackend();
    const dispatches = searchCostDispatches();
    const statements = Array.from({ length: MANY_STATEMENTS }, () => probe);
    const many = yield* besideIdleRecording(
      withObservedClient(
        backend,
        (client) =>
          recordSearchCost(
            Effect.forEach(statements, (statement) => statement(client), { concurrency: 'unbounded', discard: true }),
          ),
        { dispatches },
      ),
    );
    const { exit, ledger } = yield* many;
    expect(Exit.isSuccess(exit)).toBe(true);
    expect([dispatches.cycles, backend.cycles.length]).toEqual([MANY_STATEMENTS, MANY_STATEMENTS]);
    expect([ledger.statements, ledger.roundTrips, ledger.statementFamilies]).toEqual([
      MANY_STATEMENTS,
      MANY_STATEMENTS,
      [{ count: MANY_STATEMENTS, key: PROBE }],
    ]);
  }),
);

it.effect('a client reused by later recordings charges each only its own cycles', () =>
  Effect.gen(function* recordReusedClient() {
    const backend = yield* searchCostScriptedBackend();
    const dispatches = searchCostDispatches();
    const ledgers = yield* withObservedClient(
      backend,
      (client) =>
        Effect.gen(function* repeatedRecordings() {
          const first = yield* recordSearchCost(probe(client));
          /* Outside every recording: counted as dispatched, charged to no recording. */
          yield* probe(client);
          const second = yield* recordSearchCost(probe(client));
          yield* probe(client);
          return [first.ledger, second.ledger];
        }),
      { dispatches },
    );
    expect([dispatches.cycles, backend.cycles.length]).toEqual([4, 4]);
    expect(ledgers.map(({ roundTrips, statements }) => [roundTrips, statements])).toEqual([
      [1, 1],
      [1, 1],
    ]);
  }),
);

it.effect('a statement through a derived view of an observed client counts on its session', () =>
  Effect.gen(function* recordDerivedView() {
    const backend = yield* searchCostScriptedBackend();
    const { exit, ledger } = yield* withObservedClient(backend, (client) =>
      recordSearchCost(client.withoutTransforms().unsafe(`/* ${PROBE} */ select 1`)),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(backend.cycles).toHaveLength(1);
    expect([ledger.statements, ledger.roundTrips, ledger.statementFamilies]).toEqual([
      1,
      1,
      [{ count: 1, key: PROBE }],
    ]);
  }),
);

/** The first byte of a frame that starts a query cycle: Parse, Bind or a simple Query. */
const QUERY_STARTS: ReadonlySet<number | undefined> = new Set(['P', 'B', 'Q'].map((type) => type.codePointAt(0)));
/** A chunk the session stream does not accept: its write throws before forwarding anything. */
const UNACCEPTED_CHUNK = Symbol('unaccepted chunk');

/** The backend's session stream, whose own write throws on every frame that starts a query cycle. */
const refusingQueryWrites = (connect: () => SearchCostSessionStream) => (): SearchCostSessionStream => {
  const stream = connect();
  const forward = stream.write.bind(stream);
  stream.write = (chunk: Uint8Array): boolean => forward(QUERY_STARTS.has(chunk[0]) ? UNACCEPTED_CHUNK : chunk);
  return stream;
};

/** The backend's session stream, forwarding every frame but signalling backpressure on each query cycle. */
const pressingQueryWrites = (connect: () => SearchCostSessionStream) => (): SearchCostSessionStream => {
  const stream = connect();
  const forward = stream.write.bind(stream);
  stream.write = (chunk: Uint8Array): boolean => forward(chunk) && !QUERY_STARTS.has(chunk[0]);
  return stream;
};

/** The backend's session stream, destroyed just before the first frame that starts a query cycle reaches it. */
const destroyedBeforeQueryWrites = (connect: () => SearchCostSessionStream) => (): SearchCostSessionStream => {
  const stream = connect();
  const forward = stream.write.bind(stream);
  stream.write = (chunk: Uint8Array): boolean => {
    if (QUERY_STARTS.has(chunk[0])) {
      stream.destroy();
    }
    return forward(chunk);
  };
  return stream;
};

/** One probe recorded on an observed client of a fresh backend over the stream `wrap` makes; the peer, the dispatches and the record. */
const recordOverStream = (wrap: (connect: () => SearchCostSessionStream) => () => SearchCostSessionStream) =>
  Effect.gen(function* recordProbeOverStream() {
    const backend = yield* searchCostScriptedBackend();
    const dispatches = searchCostDispatches();
    const record = yield* recordSearchCost(
      withObservedClient(backend, probe, { connect: wrap(backend.connect), dispatches }),
    );
    return { backend, dispatches, record };
  });

it.effect('a cycle counts once the session stream accepts it, also under backpressure, never when it is refused', () =>
  Effect.gen(function* recordWriteAcceptance() {
    /* The stream throws on the write. */
    const thrown = yield* recordOverStream(refusingQueryWrites);
    /* The stream is destroyed: Node returns false without throwing and reports the failure later. */
    const destroyed = yield* recordOverStream(destroyedBeforeQueryWrites);
    for (const { backend, dispatches, record } of [thrown, destroyed]) {
      expect(Exit.isFailure(record.exit)).toBe(true);
      expect([backend.cycles.length, dispatches.cycles]).toEqual([0, 0]);
      expect([record.ledger.statements, record.ledger.roundTrips, record.ledger.statementFamilies]).toEqual([0, 0, []]);
    }
    const pressed = yield* recordOverStream(pressingQueryWrites);
    expect(Exit.isSuccess(pressed.record.exit)).toBe(true);
    expect([pressed.backend.cycles.length, pressed.dispatches.cycles]).toEqual([1, 1]);
    expect([pressed.record.ledger.statements, pressed.record.ledger.roundTrips]).toEqual([1, 1]);
  }),
);

/** A client of `backend` whose sessions nothing observes, inside one scope. */
const withPlainClient = <A, E>(
  backend: SearchCostScriptedBackend,
  body: (client: PgClient.PgClient) => Effect.Effect<A, E>,
) =>
  PgClient.makeClient({ ...BACKEND_OPTIONS, stream: backend.connect }).pipe(
    Effect.flatMap(body),
    Effect.scoped,
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
  );

const UNOBSERVED_DEFECT = 'without observed dispatch';

it.effect('SQL on a client without observed dispatch makes the recording die instead of reading as idle', () =>
  Effect.gen(function* recordUnobserved() {
    const backend = yield* searchCostScriptedBackend();
    const unobserved = yield* withPlainClient(backend, probe).pipe(recordSearchCost, Effect.exit);
    expect(defectOf(unobserved)).toEqual(expect.stringContaining(UNOBSERVED_DEFECT));
    expect(backend.cycles).toHaveLength(1);
    const idle = yield* recordSearchCost(Effect.void);
    expect([idle.ledger.statements, idle.ledger.roundTrips]).toEqual([0, 0]);
  }),
);

it.effect('transaction controls and raw SQL on an unobserved client also make the recording die', () =>
  Effect.gen(function* recordUnobservedBypasses() {
    const backend = yield* searchCostScriptedBackend();
    const outcomes = yield* withPlainClient(backend, (client) =>
      Effect.gen(function* bypassStatementConstructors() {
        /* The client connected outside every recording; only BEGIN and COMMIT run inside one. */
        yield* client`select 1`;
        const transaction = yield* client.withTransaction(Effect.void).pipe(recordSearchCost, Effect.exit);
        const raw = yield* client.reserve.pipe(
          Effect.flatMap((connection) => connection.executeRaw('select 1', [])),
          Effect.scoped,
          recordSearchCost,
          Effect.exit,
        );
        return [transaction, raw];
      }),
    );
    expect(backend.cycles).toEqual(['select 1', 'BEGIN', 'COMMIT', 'select 1']);
    for (const outcome of outcomes) {
      expect(defectOf(outcome)).toEqual(expect.stringContaining(UNOBSERVED_DEFECT));
    }
  }),
);

it.effect('an unobserved session writing outside every recording makes the running recordings die', () =>
  Effect.gen(function* recordBesideUnobserved() {
    const backend = yield* searchCostScriptedBackend();
    const outcome = yield* withPlainClient(backend, (client) =>
      Effect.gen(function* unobservedBesideRecording() {
        yield* client`select 1`;
        const started = yield* Deferred.make<boolean>();
        const released = yield* Deferred.make<string>();
        const recording = yield* started.pipe(
          Deferred.succeed(true),
          Effect.andThen(Deferred.await(released)),
          recordOnOwnClock,
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        /* This statement may carry one the execution queued on a multiplexed session. */
        yield* client`select 2`;
        yield* Deferred.succeed(released, 'released');
        return yield* Fiber.await(recording);
      }),
    );
    expect(defectOf(outcome)).toEqual(expect.stringContaining(UNOBSERVED_DEFECT));
    const after = yield* recordSearchCost(Effect.void);
    expect(after.ledger.roundTrips).toBe(0);
  }),
);

it.effect('a caller transformer stays in force and the dispatched SQL decides the family', () =>
  Effect.gen(function* recordTransformed() {
    const backend = yield* searchCostScriptedBackend();
    const { exit, ledger } = yield* recordSearchCost(withObservedClient(backend, probe)).pipe(
      Effect.provideService(Statement.CurrentTransformer, rewrite),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(backend.cycles).toEqual([REWRITTEN]);
    expect([ledger.statements, ledger.roundTrips, ledger.statementFamilies]).toEqual([
      1,
      1,
      [{ count: 1, key: 'search-cost-test rewritten' }],
    ]);
    const encoded = coreSearchStableJson(ledger);
    expect(encoded).not.toContain(customerQuery);
    expect(encoded).not.toContain('select');
  }),
);

it.effect('a statement sent with tracing disabled inside the recording counts once', () =>
  Effect.gen(function* recordUntraced() {
    const backend = yield* searchCostScriptedBackend();
    const statement = withObservedClient(backend, probe);
    const { exit, ledger } = yield* recordSearchCost(statement.pipe(Effect.withTracerEnabled(false)));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(backend.cycles).toHaveLength(1);
    expect([ledger.statements, ledger.roundTrips, ledger.statementFamilies]).toEqual([
      1,
      1,
      [{ count: 1, key: PROBE }],
    ]);
  }),
);

it.effect('explicit and driver transaction controls count as controls, one round trip per cycle', () =>
  Effect.gen(function* recordControls() {
    const backend = yield* searchCostScriptedBackend();
    const savepoints = withObservedClient(backend, (client) =>
      client.withTransaction(
        Effect.gen(function* explicitSavepoints() {
          yield* client.unsafe('SAVEPOINT s1');
          yield* probe(client);
          yield* client.unsafe('rollback /* checkpoint */ to savepoint s1');
          yield* Effect.exit(client.withTransaction(Effect.fail('nested' as const)));
          yield* client.withTransaction(client`select 1`);
        }),
      ),
    );
    const { exit, ledger } = yield* recordSearchCost(savepoints);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(backend.cycles.filter((text) => text.startsWith('ROLLBACK TO SAVEPOINT effect_sql_'))).toHaveLength(1);
    expect([ledger.transactions, ledger.commits, ledger.rollbacks, ledger.statements]).toEqual([1, 1, 0, 2]);
    expect(ledger.roundTrips).toBe(backend.cycles.length);
    expect(ledger.statementFamilies).toEqual([
      { count: 1, key: PROBE },
      { count: 1, key: SEARCH_COST_UNTAGGED },
    ]);
    const fullBackend = yield* searchCostScriptedBackend();
    const full = withObservedClient(fullBackend, (client) =>
      client.withTransaction(Effect.andThen(client`select 1`, client.unsafe('/* search-cost-test tx */ ROLLBACK'))),
    );
    const rolledBack = yield* recordSearchCost(full);
    expect(fullBackend.cycles).toHaveLength(4);
    expect([
      rolledBack.ledger.transactions,
      rolledBack.ledger.commits,
      rolledBack.ledger.rollbacks,
      rolledBack.ledger.statements,
      rolledBack.ledger.roundTrips,
    ]).toEqual([1, 1, 1, 1, 4]);
    const encoded = coreSearchStableJson([ledger, rolledBack.ledger]);
    expect(encoded).not.toContain('s1');
    expect(encoded).not.toContain('checkpoint');
  }),
);
