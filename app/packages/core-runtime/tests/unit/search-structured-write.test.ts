import { getTableColumns } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { Effect, Exit, Result, Schema, Struct } from 'effect';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { AccessDeclarationSchema } from '../../src/authorization/access-declaration.ts';
import {
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredMembers,
  searchStructuredOccurrences,
  searchStructuredTextSegments,
  searchStructuredValueSegments,
} from '../../src/db/schema.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import {
  coreSearchDocumentOccurrences,
  CoreSearchStaffEntryWriteColumnsSchema,
  CoreSearchStaffEntryWriteSchema,
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffUnitKey,
  evaluateCoreSearchSegmentedQuery,
  joinCoreSearchSlots,
  joinCoreSearchVectorSegments,
} from '../../src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitInput,
  CoreSearchStaffUnitRegistration,
  CoreSearchVectorSegment,
} from '../../src/search/foundation/contracts.ts';
import { ontosSearchCorpusDeployment } from '../../src/search/foundation/staff-corpus.ts';
import { CoreSearchStaffNotProvisioned } from '../../src/search/foundation/staff-not-provisioned.ts';
import type { CoreSearchStaffWriterService } from '../../src/search/foundation/staff-writer.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import {
  CoreSearchApplyChangeSchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
} from '../../src/search/projection.ts';
import type { CoreSearchStructuredBinding } from '../../src/search/projection.ts';
import {
  buildStructuredIndexDocument,
  structuredDocumentValueKeys,
  structuredProductNumbers,
} from '../../src/search/structured/build.ts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  CoreSearchStructuredDocumentSchema,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
  CoreSearchStructuredScopeIdSchema,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredPageRequestInput,
} from '../../src/search/structured/contracts.ts';
import {
  STRUCTURED_MAX_CODES,
  STRUCTURED_MAX_MEMBERS,
  STRUCTURED_SEGMENT_FACET_VALUES,
  structuredFacetUnitKey,
  structuredValueKey,
} from '../../src/search/structured/model.ts';
import type {
  LexemeVector,
  MorphologyLexicon,
  StructuredIndexDocument,
  TsQueryNode,
} from '../../src/search/structured/model.ts';
import {
  CORE_SEARCH_STAFF_NOT_PROVISIONED_SQLSTATE,
  makeCoreSearchStaffWriter,
  makeCoreSearchStaffWriters,
} from '../../src/search/structured/persistence-write.ts';
import {
  STRUCTURED_KEY_KIND_NUMBER,
  STRUCTURED_KEY_KIND_TERM,
  STRUCTURED_VECTOR_FULL,
  STRUCTURED_VECTOR_MEMBER,
  STRUCTURED_VECTOR_SHORT,
} from '../../src/search/structured/sql/candidates.ts';
import {
  STRUCTURED_RETIRE_TABLES,
  structuredRetireScopeStatement,
  structuredRetireStaffEpochsStatement,
  structuredRetireTableStatement,
} from '../../src/search/structured/sql/retire.ts';
import {
  STRUCTURED_VALUES_MEMBER,
  STRUCTURED_VALUES_PRODUCT,
  structuredAllocateEntryOrdinalsStatement,
  structuredCodesInsertStatement,
  structuredDocumentRows,
  structuredEntriesInsertStatement,
  structuredMembersInsertStatement,
  structuredOccurrencesInsertStatement,
  structuredStaffEntryJson,
  structuredTextSegmentsInsertStatement,
  structuredValueSegmentsInsertStatement,
  structuredVectorFits,
} from '../../src/search/structured/sql/write.ts';
import type {
  StructuredDocumentRows,
  StructuredTextSegmentRow,
  StructuredValueSegmentRow,
} from '../../src/search/structured/sql/write.ts';
import { makeInMemoryCoreSearchStaffCorpus } from '../../src/search/structured/in-memory.ts';
import { evaluateTsQuery } from '../../src/search/structured/tsquery.ts';
import { makeTestDatabase } from '../support/database.ts';

/*
 * The structured write path against the F0 oracle. The builder returns the uncut logical document
 * both in-memory stores (the oracle) index; the write path splits it into physical rows. Joining
 * the rows gives the logical document back exactly, and a query over the segments answers as over
 * the logical vector. The staff writer runs inside the owner's business transaction.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const otherLegalEntityId = '30000000-0000-4000-8000-000000000002';
const principalId = '40000000-0000-4000-8000-000000000008';
const TITLE = 'title';
const LABEL = 'variant-label';
const BODY = 'body';
const STOCK = 'stock';
const SIZE = 'size';
const COLOR = 'color';
const CATEGORY = 'category';
const WIDTH = 'width';
const SKU = 'sku';
const REPEATED = 'opakovani';
const CLOSING = 'konec';
const REVISION = '1';
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const BODY_VALUES = 8;
const WORDS_PER_BODY_VALUE = 1700;

const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [
    { key: TITLE, typo: true, weightClass: 'A' },
    { key: LABEL, typo: false, weightClass: 'B' },
    { key: BODY, typo: false, weightClass: 'C' },
  ],
});
const bindingOf = (lexical: typeof LexicalScopeSchema.Encoded): CoreSearchStructuredBinding => {
  const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexical);
  return {
    fingerprint: coreSearchStructuredProfileFingerprint(profile),
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
};
const publicBinding = bindingOf({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'storefront-a',
  tenantId,
});
const staffBinding = bindingOf({
  actualLanguage: 'cs',
  consumer: 'ontos-search',
  consumerScope: 'staff-corpus',
  tenantId,
});

/** A letters-only word for `n`, so every word is a distinct positional `t:` lexeme. */
const word = (index: number): string =>
  `slovo${LETTERS[Math.floor(index / 676) % 26] ?? ''}${LETTERS[Math.floor(index / 26) % 26] ?? ''}${LETTERS[index % 26] ?? ''}`;
const memberKeyOf = (index: number): string => `variant-${index.toString().padStart(4, '0')}`;
const source = (fact: string) => ({ fact, grants: { display: true, match: true }, revision: REVISION });
type FacetValue = CoreSearchStructuredDocumentInput['facets'][number]['values'][number];
/** `count` term values `<prefix>0`, `<prefix>1`, ... of one facet. */
const termValues = (prefix: string, count: number): readonly [FacetValue, ...FacetValue[]] => [
  { kind: 'term', value: `${prefix}0` },
  ...Array.from({ length: count - 1 }, (_, index): FacetValue => ({ kind: 'term', value: `${prefix}${index + 1}` })),
];
/** The lexicon a build is given; the profile declares no analyzer, so none. */
interface LexiconOption {
  readonly lexicon?: MorphologyLexicon;
}
const noLexicon: LexiconOption = {};
type MemberInput = CoreSearchStructuredDocumentInput['members'][number];

/** One more member and one more code than the bounds, when asked. */
interface Extra {
  readonly codes?: number;
  readonly members?: number;
}

/**
 * The worst case inside the bounds: 1,000 members with nine sourced text fields, a uniform own
 * value, an own size and width, 70 own colors on the first member; 4,000 member codes with sources;
 * 100 product categories; a product body of more than 13,000 positions with one word repeated 300
 * times before a closing word.
 */
const heavyStructured = (extra: Extra = {}): CoreSearchStructuredDocumentInput => {
  const memberCount = STRUCTURED_MAX_MEMBERS + (extra.members ?? 0);
  const members = Array.from({ length: memberCount }, (_, index): MemberInput => ({
    facets: [
      ...(index === 0 ? [{ facet: COLOR, values: termValues('c', 70) }] : []),
      { facet: SIZE, values: [{ kind: 'term' as const, value: `s${index}` }] },
      { facet: STOCK, values: [{ kind: 'term' as const, value: 'yes' }] },
      { facet: WIDTH, values: [{ kind: 'number' as const, unit: 'cm', value: `${index}.5` }] },
    ],
    fields: Array.from({ length: 9 }, (__, field) => ({
      role: LABEL,
      source: source(`label-${index}-${field}`),
      text: `stitek ${word(index * 9 + field)}`,
    })),
    key: memberKeyOf(index),
    metrics: [{ key: 'price', value: { kind: 'known' as const, value: `${index + 1}.00` } }],
  }));
  const codeCount = STRUCTURED_MAX_CODES + (extra.codes ?? 0);
  const codes = Array.from({ length: codeCount }, (_, index) => ({
    kind: SKU,
    member: memberKeyOf(index % STRUCTURED_MAX_MEMBERS),
    source: source(`sku-${index}`),
    state: 'current' as const,
    target: memberKeyOf(index % STRUCTURED_MAX_MEMBERS),
    value: `SKU-${index.toString().padStart(5, '0')}`,
  }));
  const bodies = Array.from({ length: BODY_VALUES }, (_, value) => ({
    role: BODY,
    source: source(`body-${value}`),
    text: Array.from({ length: WORDS_PER_BODY_VALUE }, (__, index) => word(value * WORDS_PER_BODY_VALUE + index)).join(
      ' ',
    ),
  }));
  return {
    codes,
    facets: [
      { facet: CATEGORY, values: termValues('k', 100) },
      { facet: 'weight', values: [{ kind: 'number' as const, unit: 'g', value: '250' }] },
    ],
    fields: [
      { role: TITLE, source: source('title'), text: 'Souprava' },
      {
        role: BODY,
        source: source('repeated'),
        text: [...Array.from({ length: 300 }, () => REPEATED), CLOSING].join(' '),
      },
      ...bodies,
    ],
    members,
    metrics: [],
  };
};

const projectionDocument = (structured: CoreSearchStructuredDocumentInput) =>
  Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: '1',
    ref: { moduleId: 'test.catalog', resourceId: 'bundle-1', resourceType: 'test.catalog.product', tenantId },
    searchableText: [],
    structured,
    title: 'Souprava',
  });

const heavy = projectionDocument(heavyStructured());
const structured = heavy.structured ?? expect.fail('the heavy document has structured content');
const termKeys = structuredDocumentValueKeys(structured);
const termKeyIds = new Map(termKeys.map((key, index) => [key, index + 1]));
const numberKeyIds = new Map([
  [structuredFacetUnitKey('weight', 'g'), 9001],
  [structuredFacetUnitKey(WIDTH, 'cm'), 9002],
]);
const logical: StructuredIndexDocument = Result.getOrThrow(
  buildStructuredIndexDocument({
    binding: publicBinding,
    document: heavy,
    keyIds: termKeyIds,
    lexicon: noLexicon.lexicon,
  }),
);
const entryId = '50000000-0000-4000-8000-000000000001';
const rows: StructuredDocumentRows = Result.getOrThrow(
  structuredDocumentRows({
    document: logical,
    entryId,
    entryOrdinal: 0,
    numberKeyIds,
    profile,
    structured,
    termKeyIds,
  }),
);

const segmentsOf = (kind: number, memberOrdinal = 0): readonly CoreSearchVectorSegment[] =>
  rows.textSegments
    .filter(
      (segment: StructuredTextSegmentRow) => segment.vectorKind === kind && segment.memberOrdinal === memberOrdinal,
    )
    .map(({ basePosition, segmentOrdinal, vector }) => ({ base: basePosition, ordinal: segmentOrdinal, vector }));
const slotsOf = (level: number, facet: string, memberOrdinal = 0): readonly number[] =>
  joinCoreSearchSlots(
    rows.valueSegments
      .filter(
        (segment: StructuredValueSegmentRow) =>
          segment.valueLevel === level && segment.facetKey === facet && segment.memberOrdinal === memberOrdinal,
      )
      .map(({ firstSlot, keyIds }, ordinal) => ({ firstSlot, items: keyIds, ordinal })),
  );
const lexeme = (text: string): TsQueryNode => ({ kind: 'lexeme', prefix: false, text });
const phrase = (...words: readonly string[]): TsQueryNode => ({
  items: words.map((text) => lexeme(`t:${text}`)),
  kind: 'phrase',
});
const lastPosition = (vector: LexemeVector, text: string): number => vector.get(text)?.at(-1)?.position ?? 0;
const idOf = (key: string): number => termKeyIds.get(key) ?? expect.fail(`no id for ${key}`);

describe('the builder returns the uncut logical document', () => {
  it('keeps every position, past 12,000 and past 256 per lexeme', () => {
    const lastWord = `t:${word(BODY_VALUES * WORDS_PER_BODY_VALUE - 1)}`;
    expect(lastPosition(logical.full, lastWord)).toBeGreaterThan(12_000);
    expect(logical.full.get(`t:${REPEATED}`)).toHaveLength(300);
    expect(logical.members).toHaveLength(STRUCTURED_MAX_MEMBERS);
    expect(logical.codes).toHaveLength(STRUCTURED_MAX_CODES);
    expect(structuredVectorFits(logical.full)).toBe(false);
    expect(structuredVectorFits(logical.members[1]?.lexemes ?? new Map())).toBe(true);
  });

  it('refuses 1,001 members and 4,001 codes, and accepts 1,000 and 4,000', () => {
    const decode = Schema.decodeUnknownExit(CoreSearchStructuredDocumentSchema);
    expect(Exit.isSuccess(decode(heavyStructured()))).toBe(true);
    expect(Exit.isFailure(decode(heavyStructured({ members: 1 })))).toBe(true);
    expect(Exit.isFailure(decode(heavyStructured({ codes: 1 })))).toBe(true);
  });
});

/** A distinct ten-letter word for `index`: the base-26 digits of the index after `q`. */
const wideWord = (index: number): string =>
  `q${Array.from({ length: 9 }, (_, digit) => LETTERS[Math.floor(index / 26 ** (8 - digit)) % 26] ?? '').join('')}`;
const WIDE_WORDS_PER_MEMBER = 64;
const memberWord = (member: number, index: number): string => wideWord(member * WIDE_WORDS_PER_MEMBER + index);
const wideStructured: CoreSearchStructuredDocumentInput = {
  codes: [],
  facets: [],
  fields: [{ role: TITLE, text: 'Souprava' }],
  members: Array.from({ length: STRUCTURED_MAX_MEMBERS }, (_, member): MemberInput => ({
    facets: [],
    fields: [
      {
        role: TITLE,
        text: Array.from({ length: WIDE_WORDS_PER_MEMBER }, (__, index) =>
          wideWord(member * WIDE_WORDS_PER_MEMBER + index),
        ).join(' '),
      },
    ],
    key: memberKeyOf(member),
    metrics: [],
  })),
  metrics: [],
};

describe('member weight markers beyond one vector', () => {
  const wide = projectionDocument(wideStructured);
  const wideLogical = Result.getOrThrow(
    buildStructuredIndexDocument({
      binding: publicBinding,
      document: wide,
      keyIds: new Map(),
      lexicon: noLexicon.lexicon,
    }),
  );
  const wideRows = Result.getOrThrow(
    structuredDocumentRows({
      document: wideLogical,
      entryId,
      entryOrdinal: 0,
      numberKeyIds: new Map(),
      profile,
      structured: wide.structured ?? expect.fail('the wide document has structured content'),
      termKeyIds: new Map(),
    }),
  );
  const shortSegments = wideRows.textSegments
    .filter(({ vectorKind }) => vectorKind === STRUCTURED_VECTOR_SHORT)
    .map(({ basePosition, segmentOrdinal, vector }) => ({ base: basePosition, ordinal: segmentOrdinal, vector }));

  it('splits 64,000 weighted markers at one synthetic position into byte-bounded groups apart from the windows', () => {
    expect(wideLogical.short.size).toBeGreaterThan(STRUCTURED_MAX_MEMBERS * WIDE_WORDS_PER_MEMBER);
    expect(wideRows.entry.segmented).toBe(true);
    // Every physical vector fits PostgreSQL, and the groups join back to the logical short vector.
    expect(wideRows.textSegments.every(({ vector }) => structuredVectorFits(vector))).toBe(true);
    expect(joinCoreSearchVectorSegments(shortSegments)).toEqual(wideLogical.short);
    const groups = shortSegments.filter(({ vector }) => [...vector.keys()].every((text) => text.startsWith('u:')));
    expect(groups.length).toBeGreaterThan(1);
    // A window holds only real document positions, never a member marker.
    const windows = shortSegments.filter((segment) => !groups.includes(segment));
    expect(windows.flatMap(({ vector }) => [...vector.keys()]).filter((text) => text.startsWith('u:'))).toEqual([]);
    // The staff payload carries the same segments.
    const staff = structuredStaffEntryJson({
      columns: Schema.decodeSync(CoreSearchStaffEntryWriteColumnsSchema)({
        listAccess: { recordKey: 'bundle-1', teamIds: [] },
        unit: { moduleId: 'catalog', resourceType: 'catalog.product', writerModuleKey: 'catalog' },
      }),
      fingerprint: 'c'.repeat(64),
      rows: wideRows,
      scopeId: '43',
      typoTerms: [],
    });
    expect(staff.segments).toHaveLength(wideRows.textSegments.length);
  });

  it('scores a member marker with its weight across the groups and never forms a phrase across members', () => {
    const marker = (member: number, index: number, weights?: 'A' | 'AB'): TsQueryNode =>
      weights === undefined
        ? lexeme(`u:${memberWord(member, index)}`)
        : { kind: 'lexeme', prefix: false, text: `u:${memberWord(member, index)}`, weights };
    const last = STRUCTURED_MAX_MEMBERS - 1;
    const queries: readonly TsQueryNode[] = [
      marker(0, 0, 'A'),
      marker(last, WIDE_WORDS_PER_MEMBER - 1, 'A'),
      { items: [marker(0, 0), marker(last, 1)], kind: 'and' },
      // Words of two members, and two adjacent words of one member, are no document phrase.
      phrase(memberWord(0, WIDE_WORDS_PER_MEMBER - 1), memberWord(1, 0)),
      phrase(memberWord(0, 0), memberWord(0, 1)),
      { items: [marker(0, 0), marker(1, 0)], kind: 'phrase' },
    ];
    expect(queries.map((query) => evaluateCoreSearchSegmentedQuery(query, shortSegments))).toEqual(
      queries.map((query) => evaluateTsQuery(query, wideLogical.short)),
    );
    expect(queries.map((query) => evaluateCoreSearchSegmentedQuery(query, shortSegments)).slice(0, 4)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });
});

describe('the physical rows of a 1,000-member / 4,000-code entry round-trip to the logical document', () => {
  it('stores both document vectors as segments that join back to the logical vectors', () => {
    expect(rows.entry.segmented).toBe(true);
    expect(rows.entry.lexFull).toBeNull();
    expect(rows.entry.lexShort).toBeNull();
    expect(segmentsOf(STRUCTURED_VECTOR_FULL).length).toBeGreaterThan(1);
    expect(joinCoreSearchVectorSegments(segmentsOf(STRUCTURED_VECTOR_FULL))).toEqual(logical.full);
    expect(joinCoreSearchVectorSegments(segmentsOf(STRUCTURED_VECTOR_SHORT))).toEqual(logical.short);
    expect(rows.textSegments.every(({ vector }) => structuredVectorFits(vector))).toBe(true);
  });

  it('answers phrases over the segments exactly as over the logical vector', () => {
    const full = segmentsOf(STRUCTURED_VECTOR_FULL);
    const [first] = full;
    const boundary =
      Math.max(...[...(first?.vector.values() ?? [])].flat().map(({ position }) => position)) + (first?.base ?? 0);
    const occupied = new Map(
      [...logical.full].flatMap(([text, positions]) =>
        positions.map(({ position }) => [position, text.slice('t:'.length)] as const),
      ),
    );
    const before = occupied.get(boundary) ?? expect.fail('the first segment ends on a word');
    const after = occupied.get(boundary + 1) ?? expect.fail('a word follows the end of the first segment');
    const queries = [
      phrase(REPEATED, CLOSING),
      phrase(CLOSING, REPEATED),
      phrase(REPEATED, REPEATED),
      phrase(before, after),
      phrase(after, before),
      lexeme(`t:${word(BODY_VALUES * WORDS_PER_BODY_VALUE - 1)}`),
    ];
    expect(queries.map((query) => evaluateCoreSearchSegmentedQuery(query, full))).toEqual(
      queries.map((query) => evaluateTsQuery(query, logical.full)),
    );
    expect(evaluateCoreSearchSegmentedQuery(phrase(REPEATED, CLOSING), full)).toBe(true);
    expect(evaluateCoreSearchSegmentedQuery(phrase(before, after), full)).toBe(true);
  });

  it('keeps every member with its own values and its text, inline or segmented', () => {
    expect(rows.members.map(({ ordinal }) => ordinal)).toEqual(
      Array.from({ length: STRUCTURED_MAX_MEMBERS }, (_, index) => index),
    );
    const [colorful, plain] = rows.members;
    expect(colorful?.valuesSegmented).toBe(true);
    expect(colorful?.valueIds).toEqual([]);
    expect(slotsOf(STRUCTURED_VALUES_MEMBER, COLOR, 0)).toEqual(
      logical.members[0].ownValueKeys.filter((key) => key.startsWith(COLOR)).map(idOf),
    );
    expect(slotsOf(STRUCTURED_VALUES_MEMBER, COLOR, 0)).toHaveLength(70);
    expect(plain?.valuesSegmented).toBe(false);
    expect(plain?.valueIds).toEqual(logical.members[1]?.ownValueKeys.map(idOf));
    expect(plain?.numIds).toEqual([9002]);
    expect(plain?.numValues).toEqual(['1.5']);
    expect(plain?.lexemes).toEqual(logical.members[1]?.lexemes);
    const memberTexts = rows.members.map((member) =>
      member.segmented
        ? joinCoreSearchVectorSegments(segmentsOf(STRUCTURED_VECTOR_MEMBER, member.ordinal))
        : member.lexemes,
    );
    expect(memberTexts).toEqual(logical.members.map(({ lexemes }) => lexemes));
  });

  it('stores the product values in slot segments of every facet and members their own values', () => {
    expect(rows.entry.valuesSegmented).toBe(true);
    expect(rows.entry.productValueIds).toEqual([]);
    const categories = slotsOf(STRUCTURED_VALUES_PRODUCT, CATEGORY);
    expect(categories).toEqual(logical.productValueKeys.map(idOf));
    expect(categories.length).toBeGreaterThan(STRUCTURED_SEGMENT_FACET_VALUES);
    // A value every member carries stays an own value of each member.
    expect(rows.members.map(({ valueIds }) => valueIds.includes(idOf(structuredValueKey(STOCK, 'yes'))))).toEqual(
      rows.members.map(({ valuesSegmented }) => !valuesSegmented),
    );
    const weights = rows.valueSegments.filter(
      ({ valueKind, valueLevel }) =>
        valueLevel === STRUCTURED_VALUES_PRODUCT && valueKind === STRUCTURED_KEY_KIND_NUMBER,
    );
    expect(weights.map(({ keyIds, numValues }) => [keyIds, numValues])).toEqual([[[9001], ['250']]]);
    expect(structuredProductNumbers(structured)).toEqual([
      { facetUnit: structuredFacetUnitKey('weight', 'g'), value: '250' },
    ]);
    expect(
      rows.valueSegments.every(
        ({ keyIds, valueKind }) =>
          keyIds.length <= STRUCTURED_SEGMENT_FACET_VALUES &&
          (valueKind === STRUCTURED_KEY_KIND_NUMBER || valueKind === STRUCTURED_KEY_KIND_TERM),
      ),
    ).toBe(true);
  });

  it('keeps all 4,000 codes in document order and one occurrence per declared source', () => {
    expect(rows.codes).toHaveLength(STRUCTURED_MAX_CODES);
    expect(rows.codes.map(({ codeOrdinal }) => codeOrdinal)).toEqual(
      Array.from({ length: STRUCTURED_MAX_CODES }, (_, index) => index),
    );
    expect(rows.codes[1001]).toEqual({
      codeKind: SKU,
      codeOrdinal: 1001,
      codeValue: 'SKU-01001',
      entryId,
      memberOrdinal: 1,
      state: 'current',
      target: memberKeyOf(1),
    });
    const occurrences = coreSearchDocumentOccurrences(structured, profile);
    expect(rows.occurrences).toHaveLength(occurrences.length);
    expect(rows.occurrences.length).toBeGreaterThan(STRUCTURED_MAX_CODES + STRUCTURED_MAX_MEMBERS * 9);
    const codeValues = rows.occurrences.flatMap(({ codeOrdinal }) =>
      codeOrdinal === null ? [] : [rows.codes[codeOrdinal]?.codeValue],
    );
    expect(codeValues).toEqual(
      occurrences.flatMap(({ target }) => (target.kind === 'code' ? [target.code.value] : [])),
    );
    const productBody = rows.occurrences.find(({ fact }) => fact === 'repeated');
    expect(productBody).toMatchObject({
      fieldLevel: 'product',
      fieldRole: BODY,
      memberFrom: 0,
      memberTo: STRUCTURED_MAX_MEMBERS - 1,
      positionFrom: 0,
      positionTo: 300,
    });
  });

  it('refuses a document whose keys are not allocated, and stores a small document inline', () => {
    const missing = structuredDocumentRows({
      document: logical,
      entryId,
      entryOrdinal: 0,
      numberKeyIds,
      profile,
      structured,
      termKeyIds: new Map([...termKeyIds].slice(1)),
    });
    expect(Result.isFailure(missing) ? missing.failure.reason : null).toContain('without an allocated id');
    const small = projectionDocument({
      codes: [],
      facets: [{ facet: CATEGORY, values: [{ kind: 'term', value: 'k1' }] }],
      fields: [{ role: TITLE, text: 'Triko' }],
      members: [],
      metrics: [],
    });
    const smallKeys = new Map([[structuredValueKey(CATEGORY, 'k1'), 3]]);
    const index = Result.getOrThrow(
      buildStructuredIndexDocument({
        binding: publicBinding,
        document: small,
        keyIds: smallKeys,
        lexicon: noLexicon.lexicon,
      }),
    );
    const inline = Result.getOrThrow(
      structuredDocumentRows({
        document: index,
        entryId,
        entryOrdinal: 4,
        numberKeyIds: new Map(),
        profile,
        structured: small.structured ?? expect.fail('structured'),
        termKeyIds: smallKeys,
      }),
    );
    expect(inline.entry).toMatchObject({
      entryOrdinal: 4,
      lexFull: index.full,
      lexShort: index.short,
      memberCount: 1,
      productValueIds: [3],
      segmented: false,
      valuesSegmented: false,
    });
    expect(inline.members).toMatchObject([{ memberKey: null, ordinal: 0, segmented: false, valueIds: [] }]);
    expect([inline.textSegments, inline.codes, inline.occurrences]).toEqual([[], [], []]);
    // The one virtual path carries category k1: a uniform summary whose common value is level 3.
    expect(inline.summaries).toEqual([
      { entryId, key: CATEGORY, kind: 'terms', metric: null, state: 'uniform', valueCount: 1 },
      { entryId, key: 'price', kind: 'metric', metric: null, state: 'uniform', valueCount: 0 },
    ]);
    expect(inline.valueSegments).toEqual([
      {
        entryId,
        facetKey: CATEGORY,
        firstSlot: 0,
        keyIds: [3],
        memberOrdinal: 0,
        numValues: null,
        valueKind: 2,
        valueLevel: 3,
      },
    ]);
  });
});

/* The oracle indexes the same uncut document ------------------------------------------------ */

const ORACLE_UNIT = { moduleId: 'catalog', resourceType: 'catalog.product', writerModuleKey: 'catalog' };
/**
 * An indexed registration of `unit` with company scope `legalEntityScope`: its title, label and
 * body fields, listed under the unit's own LIST read with no field gate.
 */
const registrationOf = (
  unit: CoreSearchStaffUnitInput,
  legalEntityScope: 'forbidden' | 'optional' | 'required' = 'required',
): CoreSearchStaffUnitRegistration => ({
  declaration: {
    dimensions: ['legal-entity'],
    exactLookup: false,
    fieldGrantsInexpressible: false,
    legalEntityScope,
    searchable: true,
  },
  fields: { body: [BODY], identifiers: [], secondary: [LABEL], title: TITLE },
  listRead: {
    accessDeclaration: Schema.decodeSync(AccessDeclarationSchema)({
      key: `${unit.moduleId}.staff.list`,
      kind: 'read',
      modes: ['run'],
      placement: { group: 'staff-write', level: 'basic' },
      risk: 'routine',
      selectors: [],
    }),
    accessFieldGroups: [],
    fieldGates: [TITLE, LABEL, BODY].map((field) => ({ field, gates: [] })),
    readKey: `${unit.moduleId}.staff.list`,
  },
  unit,
});
const corpusInput = {
  moduleId: 'ontos-search',
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: 'ontos-search' },
  resourceType: 'ontos-search.entry',
  tenantId,
};
const oracleCorpus = Schema.decodeSync(CoreSearchProjectionUnitSchema)(corpusInput);
const oracleScope: OperationalScope = Object.freeze({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:core-search-structured-write-oracle',
    authMethod: 'session',
    principalId,
    tenantId,
  }),
  correlationId: 'core-search-structured-write-oracle',
});
const searchOf = (query: string): CoreSearchStructuredPageRequestInput => ({
  binding: 'staff-oracle',
  counts: [],
  filters: [],
  include: { matchedMembers: 50, total: true },
  lexical: {
    query,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: { actualLanguage: 'cs', consumer: 'ontos-search', consumerScope: 'staff-corpus', tenantId },
      slots: [{ alternatives: [{ kind: 'token', text: query }], id: 'slot-0' }],
    },
  },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint: staffBinding.fingerprint,
  unit: corpusInput,
});

describe('the F0 oracle', () => {
  it.effect(
    'indexes the 1,000-member / 4,000-code entry whole: a word past position 12,000 and the last member match',
    () =>
      Effect.gen(function* oracleFindsEverything() {
        const store = yield* makeInMemoryCoreSearchStaffCorpus({
          binding: staffBinding,
          corpus: oracleCorpus,
          units: [registrationOf(ORACLE_UNIT)],
        });
        const writer = store.writer(ORACLE_UNIT.writerModuleKey);
        const begun = yield* writer.changeEpoch({ kind: 'begin', unit: ORACLE_UNIT }, oracleScope);
        yield* writer.changeEpoch(
          { expectedEpoch: '0', kind: 'flip', nextEpoch: begun.buildingEpoch ?? '1', unit: ORACLE_UNIT },
          oracleScope,
        );
        const written = yield* writer.write(
          {
            columns: { legalEntityId, listAccess: { recordKey: 'bundle-1', teamIds: [] }, unit: ORACLE_UNIT },
            kind: 'upsert',
            resourceId: 'bundle-1',
            structured: heavyStructured(),
            title: 'Souprava',
            version: '1',
          },
          oracleScope,
        );
        expect(written).toEqual({ applied: true });
        const authorization = {
          units: [
            {
              hiddenTitle: false,
              hiddenWeightClasses: [],
              legalEntityIds: [legalEntityId],
              predicate: { groups: [] },
              registrationFingerprint: coreSearchStaffRegistrationFingerprint(
                registrationOf(ORACLE_UNIT),
                staffBinding.fingerprint,
              ),
              tenantWide: false,
              unit: ORACLE_UNIT,
            },
          ],
        };
        const totals = yield* Effect.forEach(
          [word(BODY_VALUES * WORDS_PER_BODY_VALUE - 1), CLOSING, word((STRUCTURED_MAX_MEMBERS - 1) * 9 + 8), 'chybi'],
          (query) => store.queryPage(searchOf(query), authorization, oracleScope),
        );
        expect(totals.map(({ total }) => total)).toEqual([1, 1, 1, 0]);
      }),
  );
});

/* The statements -------------------------------------------------------------------------- */

const dialect = new PgDialect();
const render = (statement: SQL) => dialect.sqlToQuery(statement);
/** Scope 43 is `17` in base 36: every full-vector lexeme carries the prefix `17|`. */
const sqlScope = { scopeId: '43', tenantId };
const SCOPE_PARAMS = [tenantId, '43'];

/** The columns an insert statement names that its Drizzle table does not declare. */
const undeclaredColumns = (table: PgTable, statement: SQL): readonly string[] => {
  const declared = new Set(Object.values(getTableColumns(table)).map(({ name }) => name));
  const inserted = /^insert into \S+ (?:as \w+ )?\((?<columns>[^)]+)\)/u.exec(render(statement).sql);
  const columns = inserted?.groups?.['columns']?.split(', ') ?? expect.fail('statement names its columns');
  return columns.filter((name) => !declared.has(name));
};

describe('the write statements', () => {
  const entry = { ...rows.entry, typoTermIds: [5, 6] };

  it('write only columns the Drizzle tables declare, one array parameter per column', () => {
    expect({
      codes: undeclaredColumns(searchStructuredCodes, structuredCodesInsertStatement(sqlScope, rows.codes)),
      entries: undeclaredColumns(searchStructuredEntries, structuredEntriesInsertStatement(sqlScope, [entry])),
      members: undeclaredColumns(searchStructuredMembers, structuredMembersInsertStatement(sqlScope, rows.members)),
      occurrences: undeclaredColumns(
        searchStructuredOccurrences,
        structuredOccurrencesInsertStatement(sqlScope, rows.occurrences),
      ),
      textSegments: undeclaredColumns(
        searchStructuredTextSegments,
        structuredTextSegmentsInsertStatement(sqlScope, rows.textSegments),
      ),
      valueSegments: undeclaredColumns(
        searchStructuredValueSegments,
        structuredValueSegmentsInsertStatement(sqlScope, rows.valueSegments),
      ),
    }).toEqual({ codes: [], entries: [], members: [], occurrences: [], textSegments: [], valueSegments: [] });
    const members = render(structuredMembersInsertStatement(sqlScope, rows.members));
    const occurrences = render(structuredOccurrencesInsertStatement(sqlScope, rows.occurrences));
    expect([members.params.length, occurrences.params.length]).toEqual([2 + 13, 2 + 21]);
  });

  it('stores a segmented entry without inline vectors and prefixes only full-vector segments', () => {
    const entries = render(structuredEntriesInsertStatement(sqlScope, [entry]));
    expect(entries.params.slice(0, 7)).toEqual([
      ...SCOPE_PARAMS,
      `{${entryId}}`,
      '{"bundle-1"}',
      '{0}',
      '{1000}',
      '{"Souprava"}',
    ]);
    expect(entries.params.slice(8, 13)).toEqual(['{true}', '{""}', '{true}', '{""}', '{true}']);
    const segments = render(structuredTextSegmentsInsertStatement(sqlScope, rows.textSegments.slice(0, 1)));
    expect(String(segments.params.at(-1))).toContain("'17|t:");
    const member = rows.textSegments.find(({ vectorKind }) => vectorKind === STRUCTURED_VECTOR_MEMBER);
    const memberSegment =
      member === undefined ? undefined : render(structuredTextSegmentsInsertStatement(sqlScope, [member]));
    expect(memberSegment === undefined || !String(memberSegment.params.at(-1)).includes('17|')).toBe(true);
  });

  it('allocates dense entry ordinals from the scope counter', () => {
    const allocate = render(structuredAllocateEntryOrdinalsStatement(sqlScope, 3));
    expect(allocate.sql).toBe(
      'update "core"."search_structured_scopes" s set next_entry_ordinal = s.next_entry_ordinal + $1::integer where s.tenant_id = $2::uuid and s.scope_id = $3::bigint returning s.next_entry_ordinal - $4::integer as first_ordinal',
    );
    expect(allocate.params).toEqual([3, ...SCOPE_PARAMS, 3]);
  });

  it('retires every child table before the entries, and dead staff epochs in bounded batches', () => {
    const tables = STRUCTURED_RETIRE_TABLES.map((table) =>
      render(structuredRetireTableStatement(table, sqlScope, 10_000)),
    );
    expect(tables.map(({ sql }) => /delete from "core"\."(?<table>\w+)" t/u.exec(sql)?.groups?.['table'])).toEqual([
      'search_structured_occurrences',
      'search_structured_codes',
      'search_structured_members',
      'search_structured_text_segments',
      'search_structured_value_segments',
      'search_structured_value_summaries',
      'search_structured_keyed_set_segments',
      'search_structured_keyed_sets',
      'search_structured_member_postings',
      'search_structured_typo_terms',
      'search_structured_keys',
      'search_structured_entries',
    ]);
    expect(render(structuredRetireScopeStatement(sqlScope)).sql).toContain(
      'not exists (select 1 from "core"."search_structured_occurrences" c where c.tenant_id = t.tenant_id and c.scope_id = t.scope_id)',
    );
    const staff = render(structuredRetireStaffEpochsStatement(sqlScope, 500));
    expect(staff.sql).toBe(
      'with removed as (delete from "core"."search_structured_staff_versions" t where t.tenant_id = $1::uuid and t.scope_id = $2::bigint and t.ctid = any(array(select v.ctid from "core"."search_structured_units" u join "core"."search_structured_staff_versions" v on v.tenant_id = u.tenant_id and v.scope_id = u.scope_id and v.unit_id = u.unit_id and (v.unit_epoch < least(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch)) or (v.unit_epoch > least(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch)) and v.unit_epoch < greatest(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch))) or v.unit_epoch > greatest(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch))) where u.tenant_id = $3::uuid and u.scope_id = $4::bigint limit $5::integer)) returning 1) select count(*)::integer as deleted from removed',
    );
    expect(staff.params).toEqual([...SCOPE_PARAMS, ...SCOPE_PARAMS, 500]);
  });
});

/* The staff writer inside the owner's transaction ------------------------------------------ */

const scope: OperationalScope = Object.freeze({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:core-search-structured-write-test',
    authMethod: 'session',
    principalId,
    tenantId,
  }),
  correlationId: 'core-search-structured-write-test',
});
const companyScope: OperationalScope = Object.freeze({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:core-search-structured-write-test',
    authMethod: 'session',
    legalEntityId: otherLegalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'core-search-structured-write-test',
});
const PARTY = 'party.registry';
const partyUnit = { moduleId: PARTY, resourceType: 'party.registry.party', writerModuleKey: PARTY };
const partyRegistration = registrationOf(partyUnit);
/** The registration fingerprint the party writer is deployed with under the staff profile. */
const partyRegistrationFingerprint = coreSearchStaffRegistrationFingerprint(
  partyRegistration,
  staffBinding.fingerprint,
);
const STAFF_SCOPE_ID = '17';
const staffScopeId = Schema.decodeSync(CoreSearchStructuredScopeIdSchema)(STAFF_SCOPE_ID);
const upsert: CoreSearchStaffEntryWriteInput = {
  columns: { legalEntityId, listAccess: { recordKey: 'party-1', teamIds: [] }, unit: partyUnit },
  kind: 'upsert',
  resourceId: 'party-1',
  structured: {
    codes: [],
    facets: [],
    fields: [{ role: TITLE, source: source('party-name'), text: 'Jan Novák' }],
    members: [],
    metrics: [],
  },
  title: 'Jan Novák',
  version: '1',
};
const tombstone: CoreSearchStaffEntryWriteInput = {
  kind: 'tombstone',
  resourceId: 'party-1',
  unit: partyUnit,
  version: '2',
};

interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}
const STAFF_PREPARE = 'search_structured_staff_prepare';
const STAFF_KEYS = 'search_structured_staff_keys';
const STAFF_WRITE = 'search_structured_staff_write';
const STAFF_EPOCH = 'search_structured_staff_change_epoch';
const STAFF_SCOPE = 'search_structured_staff_scope';

/** How the scripted Core routines answer. */
interface Script {
  /** The epoch state rows `change_epoch` answers, one call after the other. */
  readonly epochs?: readonly object[][];
  /** The legal entity the installed scope reports; empty for a tenant-wide one. */
  readonly legalEntityId?: string;
  /** The SQLSTATE the preflight refuses with, if any. */
  readonly refusal?: string;
  /** The scope rows `core.search_structured_staff_scope` answers (Core provisioned the writer's units). */
  readonly scopes?: readonly object[];
  /** Whether the preflight lets a target epoch take the write. */
  readonly takesWrite?: boolean;
}

/** A scripted owner connection: the scope verifies and every routine answers as `script` says. */
const scripted = (statements: Statement[], script: Script = {}) => {
  const epochs = [...(script.epochs ?? [])];
  return (statement: string, params: readonly unknown[]): Effect.Effect<readonly object[], SqlError> => {
    statements.push({ params, sql: statement });
    if (statement.includes('current_user')) {
      return Effect.succeed([
        { legal_entity_id: script.legalEntityId ?? '', role: 'ontos_runtime', tenant_id: tenantId },
      ]);
    }
    if (statement.includes(STAFF_SCOPE)) {
      return Effect.succeed(script.scopes ?? [{ scope_id: 17n }]);
    }
    if (statement.includes(STAFF_PREPARE)) {
      return script.refusal === undefined
        ? Effect.succeed([{ takes_write: script.takesWrite ?? true }])
        : Effect.fail(new SqlError({ reason: new UnknownError({ cause: { code: script.refusal } }) }));
    }
    if (statement.includes(STAFF_EPOCH)) {
      return Effect.succeed(epochs.shift() ?? []);
    }
    return statement.includes(STAFF_WRITE) ? Effect.succeed([{ applied: true, revision: '7' }]) : Effect.succeed([]);
  };
};
const opensTransaction = (statement: string): boolean =>
  /^\s*(?:begin|savepoint|start transaction)\b/iu.test(statement);
const routineCalls = (statements: readonly Statement[], routine: string): readonly Statement[] =>
  statements.filter(({ sql }) => sql.includes(routine));
const touchesStaff = (statements: readonly Statement[]): boolean =>
  statements.some(({ sql }) => sql.includes('search_structured'));

/** The registration fingerprints a writer is deployed with, by unit key, under the profile of `binding`. */
const deployedFingerprints = (
  registrations: readonly CoreSearchStaffUnitRegistration[],
  binding: CoreSearchStructuredBinding,
): ReadonlyMap<string, string> =>
  new Map(
    registrations.map((registration) => [
      coreSearchStaffUnitKey(registration.unit),
      coreSearchStaffRegistrationFingerprint(registration, binding.fingerprint),
    ]),
  );

/** Runs `body` with a staff writer of the bound deployment on a scripted owner transaction. */
const withWriter = <A, E>(
  statements: Statement[],
  script: Script,
  body: (writer: CoreSearchStaffWriterService) => Effect.Effect<A, E>,
  options: {
    readonly binding?: CoreSearchStructuredBinding;
    readonly registrations?: readonly CoreSearchStaffUnitRegistration[];
    readonly writerModuleKey?: string;
  } = {},
) =>
  Effect.gen(function* withScriptedWriter() {
    const database = yield* makeTestDatabase(scripted(statements, script));
    return yield* database.transaction((transaction) =>
      Effect.gen(function* ownerTransaction() {
        const executor = yield* installOperationalScope(
          transaction,
          script.legalEntityId === undefined ? scope : companyScope,
        );
        const binding = options.binding ?? staffBinding;
        const writer = yield* makeCoreSearchStaffWriter({
          binding,
          executor,
          registrationFingerprints: deployedFingerprints(options.registrations ?? [partyRegistration], binding),
          scopeId: staffScopeId,
          writerModuleKey: options.writerModuleKey ?? PARTY,
        });
        return yield* body(writer);
      }),
    );
  });

/** Runs `body` with the writer the owner's staff writers give for a scripted owner transaction. */
const withWriters = <A, E>(
  statements: Statement[],
  script: Script,
  body: (writer: CoreSearchStaffWriterService) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* withScriptedWriters() {
    const database = yield* makeTestDatabase(scripted(statements, script));
    return yield* database.transaction((transaction) =>
      Effect.gen(function* ownerTransaction() {
        const executor = yield* installOperationalScope(
          transaction,
          script.legalEntityId === undefined ? scope : companyScope,
        );
        const writers = yield* makeCoreSearchStaffWriters({
          registrations: [partyRegistration, registrationOf(ORACLE_UNIT)],
          writerModuleKey: PARTY,
        });
        const writer = yield* writers.forTransaction(executor);
        return yield* body(writer);
      }),
    );
  });

const morphologyProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: {
    identity: {
      analyzerId: 'core.cs-inflection',
      analyzerVersion: '1',
      dictionaryId: 'core.cs-inflection-lexicon',
      dictionaryVersion: '2026-01-01.0a1b2c3d',
    },
    kind: 'morphology',
  },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [{ key: TITLE, typo: true, weightClass: 'A' }],
});
const morphologyBinding: CoreSearchStructuredBinding = {
  ...staffBinding,
  fingerprint: coreSearchStructuredProfileFingerprint(morphologyProfile),
  profile: morphologyProfile,
};

/** Which of the projection and staff schemas accept `version` as their version. */
const versionsAccepted = (version: string) => {
  const document = { ...projectionDocument(upsert.structured), projectionVersion: version };
  const projectionAccepts = [
    Schema.is(CoreSearchProjectionDocumentSchema)(document),
    Exit.isSuccess(
      Schema.decodeUnknownExit(CoreSearchApplyChangeSchema)({
        changeKey: 'change-1',
        expectedProjectionVersion: version,
        mutation: {
          kind: 'delete',
          projectionVersion: version,
          ref: document.ref,
        },
      }),
    ),
  ];
  const staffAccepts = [
    Exit.isSuccess(Schema.decodeUnknownExit(CoreSearchStaffEntryWriteSchema)({ ...upsert, version })),
    Exit.isSuccess(Schema.decodeUnknownExit(CoreSearchStaffEntryWriteSchema)({ ...tombstone, version })),
  ];
  return [...projectionAccepts, ...staffAccepts];
};

describe('one positive bigint domain for projection and staff versions', () => {
  it('accepts 1 and the PostgreSQL bigint maximum and refuses 0, a leading zero and max + 1', () => {
    expect(['1', '9223372036854775807'].map(versionsAccepted)).toEqual([
      [true, true, true, true],
      [true, true, true, true],
    ]);
    expect(['0', '01', '9223372036854775808'].map(versionsAccepted)).toEqual([
      [false, false, false, false],
      [false, false, false, false],
      [false, false, false, false],
    ]);
  });
});

describe('the staff writer', () => {
  it.effect('an upsert and its revocation are routine calls inside the owner transaction, committed together', () =>
    Effect.gen(function* revokeInOwnerTransaction() {
      const statements: Statement[] = [];
      const results = yield* withWriter(statements, {}, (writer) =>
        Effect.all([writer.write(upsert, scope), writer.write({ ...tombstone, legalEntityId }, scope)], {
          concurrency: 1,
        }),
      );
      expect(results).toEqual([{ applied: true }, { applied: true }]);
      // The writer reads no Core table: only the routines of the bound scope.
      expect(statements.some(({ sql }) => /\bfrom "?core"?\."?search_structured_(?:units|scopes)\b/u.test(sql))).toBe(
        false,
      );
      const prepares = routineCalls(statements, STAFF_PREPARE);
      // Every call names the deployed registration and the company the write attributes the resource to.
      expect(prepares.map(({ params }) => params.slice(1))).toEqual([
        [
          STAFF_SCOPE_ID,
          PARTY,
          partyUnit.resourceType,
          PARTY,
          partyRegistrationFingerprint,
          staffBinding.fingerprint,
          null,
          'party-1',
          '1',
          expect.stringMatching(/^[a-f0-9]{64}$/u),
          legalEntityId,
        ],
        [
          STAFF_SCOPE_ID,
          PARTY,
          partyUnit.resourceType,
          PARTY,
          partyRegistrationFingerprint,
          staffBinding.fingerprint,
          null,
          'party-1',
          '2',
          null,
          legalEntityId,
        ],
      ]);
      const writes = routineCalls(statements, STAFF_WRITE);
      expect(writes).toHaveLength(2);
      // The revocation names no entry: the routine deletes the live one in the owner's commit.
      expect(writes.map(({ params }) => params.at(-1) === null)).toEqual([false, true]);
      expect(writes.map(({ params }) => params.slice(1, 10))).toEqual([
        [
          STAFF_SCOPE_ID,
          PARTY,
          partyUnit.resourceType,
          PARTY,
          partyRegistrationFingerprint,
          null,
          'party-1',
          '1',
          legalEntityId,
        ],
        [
          STAFF_SCOPE_ID,
          PARTY,
          partyUnit.resourceType,
          PARTY,
          partyRegistrationFingerprint,
          null,
          'party-1',
          '2',
          legalEntityId,
        ],
      ]);
      // The preflight comes first: nothing is allocated or written before it judged the write.
      const first = (routine: string) => statements.findIndex(({ sql }) => sql.includes(routine));
      expect(first(STAFF_PREPARE)).toBeLessThan(first(STAFF_KEYS) === -1 ? first(STAFF_WRITE) : first(STAFF_KEYS));
      expect(statements.filter(({ sql }) => opensTransaction(sql))).toHaveLength(1);
      const commit = statements.findIndex(({ sql }) => /^\s*commit\b/iu.test(sql));
      expect(commit).toBeGreaterThan(statements.findLastIndex(({ sql }) => sql.includes(STAFF_WRITE)));
    }),
  );

  it.effect('refuses another writer, another legal entity and a malformed write before any routine is called', () =>
    Effect.gen(function* refusals() {
      const statements: Statement[] = [];
      const foreign = yield* withWriter(statements, {}, (writer) => Effect.flip(writer.write(upsert, scope)), {
        writerModuleKey: 'catalog',
      });
      const malformed = yield* withWriter(statements, {}, (writer) =>
        Effect.flip(writer.write({ ...tombstone, version: '0' }, scope)),
      );
      expect([foreign, malformed].every(Schema.is(CoreSearchProjectionInvalid))).toBe(true);
      expect(touchesStaff(statements)).toBe(false);
    }),
  );

  it.effect('refuses a scope whose legal entity is not the transaction one, in both directions, with zero calls', () =>
    Effect.gen(function* legalEntityMismatch() {
      const statements: Statement[] = [];
      const replacement: CoreSearchStaffEntryWriteInput = {
        ...upsert,
        columns: { ...upsert.columns, legalEntityId: otherLegalEntityId },
        version: '3',
      };
      // A company-scoped tombstone and replacement on a tenant-wide transaction.
      const onTenantWide = yield* withWriter(statements, {}, (writer) =>
        Effect.all([
          Effect.flip(writer.write(tombstone, companyScope)),
          Effect.flip(writer.write(replacement, companyScope)),
        ]),
      );
      // A tenant-wide tombstone and epoch change on a company-scoped transaction.
      const onCompany = yield* withWriter(statements, { legalEntityId: otherLegalEntityId }, (writer) =>
        Effect.all([
          Effect.flip(writer.write(tombstone, scope)),
          Effect.flip(writer.changeEpoch({ kind: 'begin', unit: partyUnit }, scope)),
        ]),
      );
      expect([...onTenantWide, ...onCompany].every(Schema.is(CoreSearchProjectionInvalid))).toBe(true);
      expect(touchesStaff(statements)).toBe(false);
    }),
  );

  it.effect('refuses a unit the writer is deployed without a registration of, with zero calls', () =>
    Effect.gen(function* undeployedRegistration() {
      const statements: Statement[] = [];
      const failures = yield* withWriter(
        statements,
        {},
        (writer) =>
          Effect.all([
            Effect.flip(writer.write(upsert, scope)),
            Effect.flip(writer.write(tombstone, scope)),
            Effect.flip(writer.changeEpoch({ kind: 'begin', unit: partyUnit }, scope)),
          ]),
        { registrations: [] },
      );
      expect(failures.map((failure) => Schema.is(CoreSearchStaffNotProvisioned)(failure) && failure.unit)).toEqual([
        partyUnit,
        partyUnit,
        partyUnit,
      ]);
      expect(touchesStaff(statements)).toBe(false);
    }),
  );

  it.effect('a write no epoch takes builds, allocates and resolves nothing, even without the lexicon', () =>
    Effect.gen(function* untakenWrite() {
      const statements: Statement[] = [];
      // A morphology profile and no lexicon in the environment: a registered unit with no open epoch.
      const results = yield* withWriter(
        statements,
        { takesWrite: false },
        (writer) => Effect.all([writer.write(upsert, scope), writer.write(upsert, scope)], { concurrency: 1 }),
        { binding: morphologyBinding },
      );
      expect(results).toEqual([{ applied: false }, { applied: false }]);
      expect(routineCalls(statements, STAFF_PREPARE)).toHaveLength(2);
      expect([routineCalls(statements, STAFF_KEYS), routineCalls(statements, STAFF_WRITE)]).toEqual([[], []]);
      // Once an epoch takes the write, the analyzer requirement is back.
      const taken: Statement[] = [];
      const failure = yield* withWriter(taken, {}, (writer) => Effect.flip(writer.write(upsert, scope)), {
        binding: morphologyBinding,
      });
      expect(Schema.is(CoreSearchProjectionUnavailable)(failure)).toBe(true);
      expect([routineCalls(taken, STAFF_KEYS), routineCalls(taken, STAFF_WRITE)]).toEqual([[], []]);
    }),
  );

  it.effect('begin then flip return the epochs of the bound scope as exact decimal text', () =>
    Effect.gen(function* epochs() {
      const statements: Statement[] = [];
      const states = yield* withWriter(
        statements,
        {
          // As the Core driver decodes the binary `bigint` columns; SQL null for no open epoch.
          epochs: [
            [{ building_epoch: 1n, serving_epoch: 0n }],
            [{ building_epoch: null, serving_epoch: 1n }],
            [{ building_epoch: 9_223_372_036_854_775_807n, serving_epoch: 1n }],
            [{ building_epoch: '2', serving_epoch: 1n }],
            [{ building_epoch: 0n, serving_epoch: 1n }],
          ],
        },
        (writer) =>
          Effect.all(
            [
              writer.changeEpoch({ kind: 'begin', unit: partyUnit }, scope),
              writer.changeEpoch({ expectedEpoch: '0', kind: 'flip', nextEpoch: '1', unit: partyUnit }, scope),
              writer.changeEpoch({ kind: 'begin', unit: partyUnit }, scope),
              Effect.flip(writer.changeEpoch({ kind: 'begin', unit: partyUnit }, scope)),
              Effect.flip(writer.changeEpoch({ kind: 'begin', unit: partyUnit }, scope)),
            ],
            { concurrency: 1 },
          ),
      );
      expect(states.slice(0, 3)).toEqual([
        { buildingEpoch: '1', servingEpoch: '0' },
        { servingEpoch: '1' },
        { buildingEpoch: '9223372036854775807', servingEpoch: '1' },
      ]);
      // A row that is not the routine's decoded `bigint` columns, or no positive building epoch, is no epoch state.
      expect(states.slice(3).map(Schema.is(CoreSearchProjectionUnavailable))).toEqual([true, true]);
      expect(routineCalls(statements, STAFF_EPOCH).map(({ params }) => params.slice(1, 7))).toEqual([
        [STAFF_SCOPE_ID, PARTY, partyUnit.resourceType, PARTY, partyRegistrationFingerprint, 'begin'],
        [STAFF_SCOPE_ID, PARTY, partyUnit.resourceType, PARTY, partyRegistrationFingerprint, 'flip'],
        ...Array.from({ length: 3 }, () => [
          STAFF_SCOPE_ID,
          PARTY,
          partyUnit.resourceType,
          PARTY,
          partyRegistrationFingerprint,
          'begin',
        ]),
      ]);
    }),
  );

  it.effect('the writers find their scope through a definer routine and refuse before provisioning', () =>
    Effect.gen(function* provisioning() {
      const statements: Statement[] = [];
      // No unit of the writer is provisioned: the tenant has no writer, and nothing else is called.
      const noScope = yield* withWriters(statements, { scopes: [] }, (writer) => writer.write(upsert, scope)).pipe(
        Effect.flip,
      );
      expect(noScope).toStrictEqual(
        new CoreSearchStaffNotProvisioned({
          code: 'core_search_staff_not_provisioned',
          reason: 'Core Search staff corpus has not provisioned this unit',
        }),
      );
      // The scope of the corpus generation under the profile: never another generation's scope.
      const deployment = yield* ontosSearchCorpusDeployment(tenantId);
      expect(routineCalls(statements, STAFF_SCOPE).map(({ params }) => params)).toEqual([
        [tenantId, PARTY, deployment.generationKey, deployment.binding.fingerprint],
      ]);
      expect(routineCalls(statements, STAFF_PREPARE)).toEqual([]);
      // The writer's unit is not provisioned in its scope: the routine's refusal is the typed one.
      const noUnit = yield* withWriters(statements, { refusal: CORE_SEARCH_STAFF_NOT_PROVISIONED_SQLSTATE }, (writer) =>
        Effect.flip(writer.write(upsert, scope)),
      );
      expect(Schema.is(CoreSearchStaffNotProvisioned)(noUnit) && noUnit.unit).toEqual(partyUnit);
      // Any other refusal of the routine stays an invalid write.
      const refused = yield* withWriters(statements, { refusal: '42501' }, (writer) =>
        Effect.flip(writer.write(upsert, scope)),
      );
      expect(Schema.is(CoreSearchProjectionInvalid)(refused)).toBe(true);
      // The writer reads no Core table.
      expect(statements.some(({ sql }) => /\bfrom "?core"?\."?search_structured_(?:units|scopes)\b/u.test(sql))).toBe(
        false,
      );
    }),
  );

  it.effect('an entry without a company is sent with no legal entity, also from a company-scoped transaction', () =>
    Effect.gen(function* tenantScopedEntry() {
      const statements: Statement[] = [];
      const withoutCompany: CoreSearchStaffEntryWriteInput =
        upsert.kind === 'upsert' ? { ...upsert, columns: Struct.omit(upsert.columns, ['legalEntityId']) } : upsert;
      const results = yield* withWriter(statements, { legalEntityId: otherLegalEntityId }, (writer) =>
        writer.write(withoutCompany, companyScope),
      );
      expect(results).toEqual({ applied: true });
      expect(routineCalls(statements, STAFF_PREPARE).map(({ params }) => params.at(-1))).toEqual([null]);
      const [write] = routineCalls(statements, STAFF_WRITE);
      expect(write?.params.at(-2)).toBeNull();
    }),
  );

  it('sends the physical rows, visibility columns and typo terms as the routine reads them', () => {
    const decoded = Schema.decodeSync(CoreSearchStructuredDocumentSchema)(upsert.structured);
    const staffDocument = projectionDocument(upsert.structured);
    const index = Result.getOrThrow(
      buildStructuredIndexDocument({
        binding: staffBinding,
        document: staffDocument,
        keyIds: new Map(),
        lexicon: noLexicon.lexicon,
      }),
    );
    const staffRows = Result.getOrThrow(
      structuredDocumentRows({
        document: index,
        entryId: '',
        entryOrdinal: null,
        numberKeyIds: new Map(),
        profile,
        structured: decoded,
        termKeyIds: new Map(),
      }),
    );
    const json = structuredStaffEntryJson({
      columns: Schema.decodeSync(CoreSearchStaffEntryWriteColumnsSchema)({
        legalEntityId,
        listAccess: {
          amount: { currency: 'CZK', minor: 1250 },
          assigned: { _tag: 'Principal', principalId },
          recordKey: 'party-1',
          teamIds: [],
        },
        unit: partyUnit,
      }),
      fingerprint: 'f'.repeat(64),
      rows: staffRows,
      scopeId: STAFF_SCOPE_ID,
      typoTerms: ['novak'],
    });
    expect(json).toMatchObject({
      amount: { currency: 'CZK', minor: '1250' },
      assigned: { id: principalId, kind: 'Principal' },
      entrusted: null,
      lex_full: "'h|t:jan':1A 'h|t:novak':2A",
      member_count: 1,
      occurrences: [{ field_role: TITLE, field_slot: 0, position_from: 0, position_to: 1, target_kind: 'field' }],
      record_key: 'party-1',
      segmented: false,
      source_revision: null,
      structured_fingerprint: 'f'.repeat(64),
      // Bare terms: the routine derives the delete keys of the scope on the trusted side.
      typo_terms: [{ term: 'novak' }],
      values_segmented: false,
    });
  });
});
