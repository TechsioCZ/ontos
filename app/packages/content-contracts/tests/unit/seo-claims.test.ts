import { Option, Predicate, Record, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ContentChangesRequestSchema, ContentChangesResponseSchema } from '../../src/apis/content-changes.ts';
import {
  PublishedContentSetRequestSchema,
  PublishedContentSetResponseSchema,
} from '../../src/apis/published-content-set.ts';
import { PublishedContentRequestSchema, PublishedContentResponseSchema } from '../../src/apis/published-content.ts';
import { ContentDocumentSchema } from '../../src/document/document.ts';
import { PublishedContentSchema } from '../../src/public/published-projection.ts';
import { fullDocument } from '../support/document.fixture.ts';

/*
 * What #1457 keeps out of Content: an address, markup, structured data, another owner's fact, a score or promise about
 * search and AI answers, and the person who asked. Neither the authoring schema nor the public one has a place for any.
 */

const decode = Schema.decodeUnknownOption(ContentDocumentSchema, { onExcessProperty: 'error' });
const JsonObjectSchema = Schema.Record(Schema.String, Schema.Json);

const FOREIGN_MEMBERS = [
  'aiCitation',
  'askedBy',
  'availability',
  'canonical',
  'canonicalUrl',
  'indexed',
  'jsonLd',
  'metaDescription',
  'price',
  'score',
  'slug',
  'structuredData',
] as const;

/** Every position of the fixture that could take a claim about a page, a question or its provenance. */
const withClaim = <Claim extends object>(claim: Claim) => {
  const stored = fullDocument();
  const { attribution, blocks, seo } = stored;
  const [firstEntry] = seo.entries;
  const changing = (type: string) =>
    blocks.map((block) => (block.type === type ? { ...block, ...claim } : { ...block }));
  return [
    { ...stored, ...claim },
    { ...stored, seo: { ...seo, ...claim } },
    { ...stored, seo: { ...seo, entries: [{ ...firstEntry, ...claim }] } },
    { ...stored, seo: { ...seo, publisher: { ...seo.publisher, ...claim } } },
    { ...stored, attribution: { ...attribution, ...claim } },
    { ...stored, blocks: changing('questionAnswer') },
    { ...stored, blocks: changing('testResult') },
    { ...stored, blocks: changing('marketing') },
  ];
};

/** Every member name anywhere in a JSON Schema, as a reader's tool would see it. */
const memberNames = (node: Schema.Json): readonly string[] => {
  if (Array.isArray(node)) {
    return node.flatMap(memberNames);
  }
  if (!Predicate.isObject(node)) {
    return [];
  }
  const members = Record.toEntries(Schema.decodeUnknownSync(JsonObjectSchema)(node));
  return members.flatMap(([key, value]) => [
    ...(key === 'properties' ? Object.keys(Schema.decodeUnknownSync(JsonObjectSchema)(value)) : []),
    ...memberNames(value),
  ]);
};

const declaredMembers = <Contract extends Schema.Constraint>(contract: Contract) => {
  const document = Schema.toJsonSchemaDocument(contract);
  return new Set(
    memberNames(Schema.decodeUnknownSync(Schema.Json)({ definitions: document.definitions, root: document.schema })),
  );
};

/** Everything a request may name, sorted. */
const askable = <Contract extends Schema.Constraint>(contract: Contract) => [...declaredMembers(contract)].toSorted();

const REFERENCE_MEMBERS = ['moduleId', 'resourceId', 'resourceType', 'tenantId'];
/** `changePosition`, `predicateRef` and `subjectKey` are the cursor of the page before. */
const PAGE_OF_SET = [
  'changePosition',
  'channel',
  'context',
  'cursor',
  'language',
  'limit',
  'predicateRef',
  'publication',
  'storefrontAppId',
  'storefrontApplicationId',
  'subjectKey',
  'useKey',
];

const takesSearchText = (field: string) =>
  Option.isSome(decode({ blocks: [], seo: { entries: [{ field, text: 'x' }] }, title: 'T' }));

describe('what the Content contracts never hold', () => {
  it('1457-R3/R4 refuses an address, markup, price, score or questioner at every position of a document', () => {
    expect(withClaim({}).filter((input) => Option.isNone(decode(input)))).toEqual([]);
    for (const member of FOREIGN_MEMBERS) {
      expect(
        withClaim({ [member]: 'x' }).filter((input) => Option.isSome(decode(input))),
        member,
      ).toEqual([]);
    }
  });

  it('1457-R4 takes search texts of five named purposes only, so none can name an address, price or markup', () => {
    const purposes = ['title', 'description', 'summary', 'shareTitle', 'shareDescription'];
    expect(purposes.filter(takesSearchText)).toEqual(purposes);
    expect([...FOREIGN_MEMBERS, 'keywords', 'robots'].filter(takesSearchText)).toEqual([]);
  });

  it('1457-S03/S09/S11/R4 declares no price, availability, address, markup, score or indexing member for readers', () => {
    const names = declaredMembers(PublishedContentSchema);
    // The walk sees the real members, nested ones too, so an empty result below means something.
    expect(['seo', 'entries', 'testedOn', 'sources', 'usable'].filter((name) => !names.has(name))).toEqual([]);
    const claims =
      /price|availab|stock|canonical|slug|permalink|meta|structured|jsonld|schemaorg|score|rank|index|cit|askedby|note/iu;
    expect([...names].filter((name) => claims.test(name))).toEqual([]);
  });

  it('1455-R8 lets a published read ask only for a context, a use, a language or a position, nothing of a visitor', () => {
    const oneUse = [
      'channel',
      'context',
      'expectedContentRef',
      'language',
      // Asks for the public ids of the placed media (#2293); it names an application, never a visitor.
      'mediaPublicUse',
      // The publication Channel Publication's builder reads for (D27); it names an application, never a visitor.
      'publication',
      'storefrontAppId',
      'storefrontApplicationId',
      'subject',
      'use',
      'useKey',
    ];

    expect(askable(PublishedContentRequestSchema)).toEqual([...oneUse, ...REFERENCE_MEMBERS].toSorted());
    // `changePosition`, `predicateRef` and `subjectKey` are the cursor of the page before.
    expect(askable(PublishedContentSetRequestSchema)).toEqual(PAGE_OF_SET.toSorted());
    expect(askable(ContentChangesRequestSchema)).toEqual([
      'after',
      'channel',
      'context',
      'limit',
      'publication',
      'storefrontAppId',
      'storefrontApplicationId',
    ]);
  });

  it('1455-R8 declares no recommendation, targeting, experiment or discount member in any published answer', () => {
    const names = [
      PublishedContentResponseSchema,
      PublishedContentSetResponseSchema,
      ContentChangesResponseSchema,
    ].flatMap((contract) => [...declaredMembers(contract)]);
    expect(['blocks', 'entries', 'changes'].filter((name) => !names.includes(name))).toEqual([]);
    const targeting =
      /recommend|related|personal|visitor|customer|audience|segment|experiment|abtest|bucket|discount|promo|coupon|voucher|offer/iu;
    expect(names.filter((name) => targeting.test(name))).toEqual([]);
  });
});
