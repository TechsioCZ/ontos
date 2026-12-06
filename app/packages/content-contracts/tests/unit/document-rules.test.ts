import { Predicate, Schema, SchemaAST } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ContentKindSchema } from '../../src/domain/content.ts';
import { foreignReferencePaths } from '../../src/domain/tenant-references.ts';
import type { ContentBlock } from '../../src/document/block.ts';
import { ContentDocumentSchema } from '../../src/document/document.ts';
import { contentDocumentKindIssues } from '../../src/document/kind-rules.ts';
import {
  attributionSubjects,
  blockSubjects,
  blockSubjectsIn,
  tableColumnSubjects,
  tableRowSubjects,
} from '../../src/document/subjects.ts';
import {
  assetRef,
  document,
  fullDocument,
  otherTenantId,
  paragraph,
  productRef,
  tenantId,
  toProduct,
  linkTo,
  words,
} from '../support/document.fixture.ts';

const decode = Schema.decodeUnknownSync(ContentDocumentSchema, { onExcessProperty: 'error' });

const placement = (subject: number) => ({
  assetRef: assetRef(),
  subjects: [productRef(subject)],
  type: 'mediaPlacement',
});

describe('kind rules', () => {
  const GENERAL = [
    'blockReference',
    'bulletList',
    'comparisonTable',
    'heading',
    'mediaPlacement',
    'paragraph',
    'procedure',
    'questionAnswer',
    'testResult',
  ];
  const RESTRICTED = ['bulletList', 'heading', 'mediaPlacement', 'paragraph'];
  const allowed = {
    ARTICLE: GENERAL,
    BANNER: ['banner', ...RESTRICTED],
    COLLECTION: ['collectionItem', ...RESTRICTED],
    LEGAL_PAGE: GENERAL,
    MARKETING_COPY: ['marketing', ...RESTRICTED, 'comparisonTable', 'questionAnswer', 'testResult'],
    NAMED_BLOCK: GENERAL.filter((type) => type !== 'blockReference'),
    PAGE: GENERAL,
    SERVICE_PAGE: GENERAL,
  } satisfies Record<typeof ContentKindSchema.Type, readonly string[]>;
  const { legal: _legal, ...everyBlock } = fullDocument();
  const full = decode(everyBlock);

  it.each(ContentKindSchema.literals)('allows exactly its block families for %s', (kind) => {
    const refused = new Set(
      contentDocumentKindIssues(kind, full).flatMap((issue) => (issue.rule === 'block' ? [issue.blockId] : [])),
    );
    const accepted = full.blocks.filter((block) => !refused.has(block.blockId)).map((block) => block.type);
    expect(new Set(accepted)).toEqual(new Set(allowed[kind]));
  });

  it.each(ContentKindSchema.literals)('allows legal purpose and context for %s only on legal texts', (kind) => {
    const legal = decode({ ...document(), legal: { purpose: 'Duty' } });
    expect(contentDocumentKindIssues(kind, legal)).toEqual(
      kind === 'LEGAL_PAGE' || kind === 'SERVICE_PAGE' ? [] : [{ rule: 'legal' }],
    );
  });
});

/** Every schema position holding a reference, with a link's alternative references counted as its one target. */
const schemaPositions = (ast: SchemaAST.AST, path: string): readonly string[] => {
  if (SchemaAST.isObjects(ast)) {
    return [
      ...(ast.propertySignatures.some((property) => property.name === 'tenantId') ? [path] : []),
      ...ast.propertySignatures.flatMap((property) =>
        schemaPositions(property.type, `${path}.${String(property.name)}`),
      ),
      ...ast.indexSignatures.flatMap((index) => schemaPositions(index.type, `${path}.*`)),
    ];
  }
  if (SchemaAST.isArrays(ast)) {
    return [...ast.elements, ...ast.rest].flatMap((element) => schemaPositions(element, `${path}[]`));
  }
  return SchemaAST.isUnion(ast) ? ast.types.flatMap((type) => schemaPositions(type, path)) : [];
};

const isJsonArray: (value: Schema.Json) => value is Schema.JsonArray = Schema.is(Schema.Array(Schema.Json));
const isJsonObject: (value: Schema.Json) => value is Schema.JsonObject = Schema.is(
  Schema.Record(Schema.String, Schema.Json),
);

const isContainer = (value: Schema.Json): value is Schema.JsonArray | Schema.JsonObject =>
  Predicate.isObjectOrArray(value);

const referencePaths = (value: Schema.Json, path: readonly string[]): readonly (readonly string[])[] =>
  isContainer(value)
    ? [
        ...(Object.hasOwn(value, 'tenantId') ? [path] : []),
        ...Object.entries<Schema.Json>(value).flatMap(([key, child]) => referencePaths(child, [...path, key])),
      ]
    : [];

const position = (path: readonly string[]) =>
  `.${path.join('.')}`.replaceAll(/\.\d+/gu, '[]').replace(/(?<=\.cells)\.[^.[]+/u, '.*');

const asTarget = (path: string) => path.replace(/(?<=\.target)\.[A-Za-z]+Ref$/u, '');

const withForeignTenant = (value: Schema.Json, path: readonly string[]): Schema.Json => {
  const [head, ...rest] = path;
  if (isJsonArray(value)) {
    return value.map((child, index) => (String(index) === head ? withForeignTenant(child, rest) : child));
  }
  if (!isJsonObject(value)) {
    return value;
  }
  const [key, child] =
    head === undefined ? ['tenantId', otherTenantId] : [head, withForeignTenant(value[head] ?? null, rest)];
  return Object.fromEntries<Schema.Json>([...Object.entries<Schema.Json>(value), [key, child]]);
};

describe('Tenant of every reference', () => {
  const input = fullDocument();
  const paths = referencePaths(input, []);

  it('covers every position at which the schema can hold a reference', () => {
    const covered = new Set(paths.map((path) => asTarget(position(path))));
    const declared = new Set(schemaPositions(ContentDocumentSchema.ast, '').map(asTarget));
    expect(covered).toEqual(declared);
  });

  it('accepts a document whose references are all the Tenant’s own', () => {
    expect(foreignReferencePaths(decode(input), tenantId)).toEqual([]);
  });

  it.each(paths.map((path) => [path.join('.'), path] as const))('finds a foreign Tenant at %s', (name, path) => {
    expect(foreignReferencePaths(decode(withForeignTenant(input, path)), tenantId)).toEqual([name]);
  });
});

const ids = (subjects: readonly { readonly resourceId: string }[]) =>
  subjects.map((subject) => Number(subject.resourceId.slice(-12)));

const tableOf = (candidate: ContentBlock | undefined) =>
  candidate?.type === 'comparisonTable' ? candidate : expect.unreachable('not a comparison table');

describe('subjects of each unit', () => {
  const full = decode(fullDocument());
  const block = (blockId: string) => {
    const found = full.blocks.find((candidate) => candidate.blockId === blockId);
    if (found === undefined) {
      return expect.unreachable(`no block ${blockId}`);
    }
    return found;
  };
  it.each([
    ['intro', []],
    ['lead', [12, 13, 14, 11]],
    ['list', [15]],
    ['steps', [36]],
    ['compare', [16]],
    ['faq', []],
    ['test', [37, 21]],
    ['photo', [23, 24, 25]],
    ['shared', []],
    ['copy', [27, 28]],
    ['banner', [29, 30]],
    ['item', [31, 32]],
  ])('joins the declared and linked products of %s', (blockId, expected) => {
    expect(ids(blockSubjects(block(blockId)))).toEqual(expected);
  });

  it('1455-R6/1457-R5 binds a product that only the answer of a question links', () => {
    const { blocks } = decode(
      document({
        answer: [words('See '), linkTo(toProduct(1))],
        blockId: 'faq',
        question: 'Which one?',
        type: 'questionAnswer',
      }),
    );
    expect(blocks.map((candidate) => ids(blockSubjects(candidate)))).toEqual([[1]]);
  });

  it('keeps each table row separable from the table and from the other rows', () => {
    expect(tableOf(block('compare')).rows.map((row) => ids(tableRowSubjects(row)))).toEqual([[19, 18], []]);
  });

  it('keeps each table column separable from the table and from the other columns', () => {
    const { columns, rows } = tableOf(block('compare'));
    expect(columns.map((column) => ids(tableColumnSubjects(column, rows)))).toEqual([[], [17, 18]]);
  });

  it('leaves no product of a table outside the table, its rows and its columns', () => {
    const table = tableOf(block('compare'));
    const stated = [
      ...blockSubjects(table),
      ...table.rows.flatMap(tableRowSubjects),
      ...table.columns.flatMap((column) => tableColumnSubjects(column, table.rows)),
    ];
    // The table holds four references, so these four are all it names.
    expect(foreignReferencePaths(table, otherTenantId)).toHaveLength(4);
    expect(new Set(ids(stated))).toEqual(new Set([16, 17, 18, 19]));
  });

  it('binds a product that only a column describes', () => {
    const thermos = decode(
      document({
        blockId: 'thermos',
        columns: [{ header: 'Thermos A', key: 'a', subject: productRef(1) }],
        rows: [{ cells: { a: [words('0.5')] }, label: 'Volume', rowId: 'volume', unit: 'l' }],
        type: 'comparisonTable',
      }),
    );
    const table = tableOf(thermos.blocks[0]);
    expect(table.rows.map((row) => row.unit)).toEqual(['l']);
    expect(table.columns.map((column) => ids(tableColumnSubjects(column, table.rows)))).toEqual([[1]]);
  });

  it('adds the products of attribution sources to the attribution', () => {
    expect(ids(attributionSubjects(full.attribution))).toEqual([41, 40]);
    expect(attributionSubjects(decode(document()).attribution)).toEqual([]);
  });

  it('gives an image that shows the data of a table every product of that table, its rows and its columns', () => {
    const { blocks } = decode(
      document(
        {
          blockId: 'data',
          caption: [linkTo(toProduct(1))],
          columns: [{ header: 'Thermos A', key: 'a', subject: productRef(2) }],
          rows: [
            { cells: { a: [linkTo(toProduct(3))] }, label: 'Heat', rowId: 'heat', subject: productRef(4) },
            { cells: { a: [words('0.5')] }, label: 'Volume', rowId: 'volume' },
          ],
          type: 'comparisonTable',
        },
        { ...placement(5), blockId: 'chart', dataBlockId: 'data' },
        { ...placement(6), blockId: 'photo' },
      ),
    );
    const subjectsOf = blockSubjectsIn(blocks);

    // The image cannot be shown in part, so none of the table's separable products may be left out of it.
    expect(blocks.map((candidate) => ids(subjectsOf(candidate)).toSorted((a, b) => a - b))).toEqual([
      [1],
      [1, 2, 3, 4, 5],
      [6],
    ]);
  });

  it('gives an image that shows the data of another block the products of that block', () => {
    const { blocks } = decode(
      document(
        { ...paragraph('findings', linkTo(toProduct(1))), subjects: [productRef(2)] },
        { assetRef: assetRef(), blockId: 'chart', dataBlockId: 'findings', type: 'mediaPlacement' },
      ),
    );

    expect(blocks.map((candidate) => ids(blockSubjectsIn(blocks)(candidate)))).toEqual([
      [2, 1],
      [2, 1],
    ]);
  });

  it('names a product once however often a unit mentions it', () => {
    const repeated = decode(
      document({
        ...paragraph('p', linkTo(toProduct(1)), linkTo(toProduct(1))),
        subjects: [productRef(1), productRef(1)],
      }),
    );
    expect(ids(repeated.blocks.flatMap(blockSubjects))).toEqual([1]);
  });
});
