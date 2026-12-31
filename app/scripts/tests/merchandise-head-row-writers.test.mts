/// <reference types="node" />
// A product import is planned before the company lock and confirms under it only the version of the company's head row.
// That holds while every write of the rows a plan reads also writes the head row. This proves it over the source, by
// the function each reference resolves to. It cannot see a migration: none may write these rows while imports run.
import { readFileSync, readdirSync } from 'node:fs';
import nodePath from 'node:path';

import { Predicate } from 'effect';
import { expect, it } from 'effect-rstest';
import type { Node } from 'oxc-parser';

import { forEachNode, isInType, moduleGraph, referenceOrigins, takenMembers } from '../module-bindings.mts';
import type { ModuleBindings } from '../module-bindings.mts';

const ROOT = nodePath.resolve(import.meta.dirname, '../../verticals/merchandise/src');
const SCHEMA = 'database/schema.ts';
const STORE = 'services/merchandise-store.ts';
const PERSISTENCE = 'services/persistence.service.ts';
const BOOTSTRAP = 'services/playground-catalog-bootstrap.ts';
/** What a plan reads, apart from the head itself. */
const PLANNED_TABLES = new Set(['products', 'productVariants', 'priceTiers', 'categories', 'stockMovements', 'orders']);
/** The functions that always give the head row another version, by the file that declares them. */
const HEAD_WRITERS = [
  `${STORE}#persistChange`,
  `${STORE}#writeSnapshotHead`,
  `${STORE}#advanceHeadRevision`,
  `${BOOTSTRAP}#save`,
];
/** Ends every command: it writes a change with its head, or advances the head for the gross prices filled before it. */
const COMMAND_END = `${PERSISTENCE}#persist`;

const WRITES = new Set(['delete', 'insert', 'update']);

interface FunctionFacts {
  /** The functions it calls. */
  readonly calls: Set<Node>;
  /** The identifier that declares it; the program for what a module does outside every named function. */
  readonly declaration: Node;
  readonly name: string;
  /** The functions it calls or hands on in any other way. */
  readonly uses: Set<Node>;
  readonly writes: Set<string>;
}

/** The identifier a declaration gives its function: `const name = (…) => …` or `const name = Effect.fn(…)(…)`. */
const functionIdentifier = (node: Node): Node | undefined => {
  if (node.type === 'FunctionDeclaration') {
    return node.id ?? undefined;
  }
  if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier' || node.init === null) {
    return undefined;
  }
  const { init } = node;
  const declares =
    init.type === 'ArrowFunctionExpression' ||
    init.type === 'FunctionExpression' ||
    (init.type === 'CallExpression' &&
      init.callee.type === 'CallExpression' &&
      init.callee.callee.type === 'MemberExpression' &&
      init.callee.callee.property.type === 'Identifier' &&
      init.callee.callee.property.name.startsWith('fn'));
  return declares ? node.id : undefined;
};

/** Every named function of the sources, by path, with the functions it uses and the tables it writes itself. */
const functionsOf = (sources: ReadonlyMap<string, string>): readonly FunctionFacts[] => {
  const graph = moduleGraph(
    (importer, specifier) =>
      specifier.startsWith('.') ? nodePath.posix.join(nodePath.posix.dirname(importer), specifier) : specifier,
    (file) => sources.get(file),
    () => false,
  );
  const files = [...sources.keys()].map((file) => {
    const bindings = graph.parsed(file);
    if (bindings === undefined || bindings === 'unparsable') {
      throw new Error(`${file} does not parse`);
    }
    return { bindings, file };
  });
  /** The declaration an identifier names, wherever it stands. */
  const declarationOf = (file: string, bindings: ModuleBindings, identifier: Node): Node | undefined => {
    const local = bindings.local.get(identifier);
    if (local !== undefined) {
      return local;
    }
    const origin = referenceOrigins(graph, file, identifier, takenMembers(bindings, identifier)).find(
      ({ kind }) => kind === 'declared',
    );
    return origin?.kind === 'declared' ? origin.node : undefined;
  };
  /** The type a node is annotated with, `name: Type`, or the type whose member it is, `name: Type['member']`. */
  const annotatedType = (file: string, node: Node | undefined): Node | undefined => {
    const annotation = node?.type === 'Identifier' ? node.typeAnnotation?.typeAnnotation : undefined;
    const named = annotation?.type === 'TSIndexedAccessType' ? annotation.objectType : annotation;
    return named?.type === 'TSTypeReference' && named.typeName.type === 'Identifier'
      ? referenceOrigins(graph, file, named.typeName).flatMap((origin) =>
          origin.kind === 'declared' ? [origin.node] : [],
        )[0]
      : undefined;
  };

  const found = new Map<Node, FunctionFacts>();
  const owners = new Map<Node, FunctionFacts>();
  /** The functions declared as a member of a type (`const save: Transaction['save'] = …`), by type and member. */
  const members = new Map<Node, Map<string, Node>>();
  for (const { bindings, file } of files) {
    const { program } = bindings;
    const facts = (declaration: Node, name: string): FunctionFacts => {
      const entry = { calls: new Set<Node>(), declaration, name, uses: new Set<Node>(), writes: new Set<string>() };
      found.set(declaration, entry);
      return entry;
    };
    const module = facts(program, `${file}#(module)`);
    owners.set(program, module);
    forEachNode(program, (node, parent) => {
      const identifier = functionIdentifier(node);
      owners.set(
        node,
        identifier?.type === 'Identifier'
          ? facts(identifier, `${file}#${identifier.name}`)
          : (owners.get(parent) ?? module),
      );
      const annotation = identifier?.type === 'Identifier' ? identifier.typeAnnotation?.typeAnnotation : undefined;
      const type = annotatedType(file, identifier);
      if (
        identifier !== undefined &&
        type !== undefined &&
        annotation?.type === 'TSIndexedAccessType' &&
        annotation.indexType.type === 'TSLiteralType' &&
        annotation.indexType.literal.type === 'Literal' &&
        Predicate.isString(annotation.indexType.literal.value)
      ) {
        const typed = members.get(type) ?? new Map<string, Node>();
        members.set(type, typed.set(annotation.indexType.literal.value, identifier));
      }
    });
  }
  const isMember = (declaration: Node) =>
    [...members.values()].some((typed) => [...typed.values()].includes(declaration));

  /** The function an identifier calls or hands on. */
  const noteUse = (file: string, bindings: ModuleBindings, node: Node, parent: Node, owner: FunctionFacts) => {
    const names = bindings.local.has(node) || bindings.referenceOf.has(node);
    const declaration = names && !isInType(bindings, node) ? declarationOf(file, bindings, node) : undefined;
    if (declaration === undefined || !found.has(declaration) || declaration === owner.declaration) {
      return;
    }
    const called = parent.type === 'CallExpression' && parent.callee === node;
    if (called) {
      owner.calls.add(declaration);
    }
    // Handed out as the member of its type: whoever takes that member of the type uses it.
    if (called || !isMember(declaration)) {
      owner.uses.add(declaration);
    }
  };
  /** The function a call takes as a member of a value whose type names it: `transaction.save(…)`. */
  const noteMemberCall = (
    file: string,
    bindings: ModuleBindings,
    { object, property }: Node & { readonly type: 'MemberExpression' },
    owner: FunctionFacts,
  ) => {
    const type = object.type === 'Identifier' ? annotatedType(file, bindings.local.get(object)) : undefined;
    const member =
      type === undefined || property.type !== 'Identifier' ? undefined : members.get(type)?.get(property.name);
    if (member !== undefined) {
      owner.calls.add(member);
      owner.uses.add(member);
    }
  };
  /** The table of the schema a call writes: `db.insert(products)`. */
  const noteWrite = (file: string, bindings: ModuleBindings, argument: Node, owner: FunctionFacts) => {
    const table = argument.type === 'MemberExpression' ? argument.object : argument;
    const origins = bindings.referenceOf.has(table)
      ? referenceOrigins(graph, file, table, takenMembers(bindings, table))
      : [];
    for (const origin of origins) {
      if (origin.kind === 'declared' && origin.file === SCHEMA && origin.node.type === 'Identifier') {
        owner.writes.add(origin.node.name);
      }
    }
  };
  for (const { bindings, file } of files) {
    forEachNode(bindings.program, (node, parent) => {
      const owner = owners.get(node);
      if (owner !== undefined && node.type === 'Identifier') {
        noteUse(file, bindings, node, parent, owner);
      }
      if (owner === undefined || node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') {
        return;
      }
      noteMemberCall(file, bindings, node.callee, owner);
      const { property } = node.callee;
      const [argument] = node.arguments;
      if (property.type === 'Identifier' && WRITES.has(property.name) && argument !== undefined) {
        noteWrite(file, bindings, argument, owner);
      }
    });
  }
  return [...found.values()];
};

const writesPlannedRows = ({ writes }: FunctionFacts) => [...writes].some((table) => PLANNED_TABLES.has(table));

/** Functions that write planned rows, themselves or through what they use, where nobody above them writes the head. */
const writersWithoutHead = (functions: readonly FunctionFacts[]): readonly string[] => {
  const heads = functions.filter(({ name }) => name === COMMAND_END || HEAD_WRITERS.includes(name));
  const writesHead = (entry: FunctionFacts) =>
    heads.includes(entry) || heads.some(({ declaration }) => entry.calls.has(declaration));
  const open = functions.filter((entry) => writesPlannedRows(entry) && !writesHead(entry));
  const seen = new Set(open);
  const missing: string[] = [];
  for (const entry of open) {
    const users = functions.filter(({ uses }) => uses.has(entry.declaration));
    if (users.length === 0) {
      missing.push(entry.name);
    }
    for (const user of users) {
      if (!writesHead(user) && !seen.has(user)) {
        seen.add(user);
        open.push(user);
      }
    }
  }
  return missing;
};

const productionSources = new Map(
  readdirSync(ROOT, { encoding: 'utf-8', recursive: true })
    .filter((file) => file.endsWith('.ts') && !file.startsWith('routes'))
    .map((file) => [file, readFileSync(nodePath.join(ROOT, file), 'utf-8')] as const),
);

it('every write of the rows an import plan reads also writes the head row the plan relies on', () => {
  const functions = functionsOf(productionSources);
  const named = (name: string) => functions.filter((entry) => entry.name === name);
  // The scan sees the writers it is about, so an empty answer is not an empty scan.
  expect(functions.filter(writesPlannedRows).map(({ name }) => name)).toEqual(
    expect.arrayContaining(
      ['deleteScope', 'insertSnapshotPart', 'persistChange', 'storeMissingGrossPrices'].map(
        (name) => `${STORE}#${name}`,
      ),
    ),
  );
  for (const writer of HEAD_WRITERS) {
    expect(
      named(writer).map(({ writes }) => writes.has('catalogHeads')),
      writer,
    ).toEqual([true]);
  }
  const [end] = named(COMMAND_END);
  const ends = [`${STORE}#advanceHeadRevision`, `${STORE}#persistChange`].flatMap(named);
  expect(ends.map(({ declaration }) => end?.calls.has(declaration))).toEqual([true, true]);
  expect(writersWithoutHead(functions)).toEqual([]);
});

const NEW_WRITER = 'services/new-writer.ts';
/** The writers without a head once `source` joins the production sources. */
const withNewWriter = (source: string) =>
  writersWithoutHead(functionsOf(new Map([...productionSources, [NEW_WRITER, source]])));
const RENAME = `import { products as rows } from '../database/schema.ts';
  const renameProduct = (db) => db.update(rows).set({ name });`;

it('names a writer nobody pairs with a head write, however deep it is', () => {
  const nested = `${RENAME} export const rename = Effect.fn('rename')(function* rename(db) { yield* renameProduct(db); });`;
  expect(withNewWriter(RENAME)).toEqual([`${NEW_WRITER}#renameProduct`]);
  expect(withNewWriter(nested)).toEqual([`${NEW_WRITER}#rename`]);
  expect(
    withNewWriter(
      `import { advanceHeadRevision as advance } from './merchandise-store.ts'; ${nested.replace('renameProduct(db); }', 'renameProduct(db); yield* advance(db); }')}`,
    ),
  ).toEqual([]);
});

it('takes no function for a head writer because it bears the name of one', () => {
  const rename = (end: string) =>
    `${RENAME} export const rename = (db, draft) => renameProduct(db).pipe(Effect.andThen(${end}));`;
  // Any object's member of that name, and a function of that name declared somewhere else.
  for (const end of ['draft.save()', 'draft.persist()', 'advanceHeadRevision(db)']) {
    expect(withNewWriter(`const advanceHeadRevision = (db) => db.select(); ${rename(end)}`), end).toEqual([
      `${NEW_WRITER}#rename`,
    ]);
  }
  // A writer handed on without a call is used by whoever hands it on.
  expect(withNewWriter(`${RENAME} export const rename = (db) => Effect.flatMap(db, renameProduct);`)).toEqual([
    `${NEW_WRITER}#rename`,
  ]);
});
