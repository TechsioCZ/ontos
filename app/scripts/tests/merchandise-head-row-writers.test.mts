/// <reference types="node" />
// A product import is planned before the company lock and confirms under it only the version of the company's head row.
// That holds while every write of the rows a plan reads also writes the head row. This proves it over the source.
import { readFileSync, readdirSync } from 'node:fs';
import nodePath from 'node:path';

import { expect, it } from 'effect-rstest';
import { parseSync } from 'oxc-parser';
import type { Node } from 'oxc-parser';

import { forEachNode } from '../module-bindings.mts';

const ROOT = nodePath.resolve(import.meta.dirname, '../../verticals/merchandise/src');
/** What a plan reads, apart from the head itself. */
const PLANNED_TABLES = new Set(['products', 'productVariants', 'priceTiers', 'categories', 'stockMovements', 'orders']);
/** The writes that always give the head row another version. */
const HEAD_WRITERS = new Set(['persistChange', 'writeSnapshotHead', 'advanceHeadRevision', 'save']);
/** Ends every command: it writes a change with its head, or advances the head for the gross prices filled before it. */
const COMMAND_END = 'persist';

interface FunctionFacts {
  readonly calls: Set<string>;
  readonly name: string;
  readonly writes: Set<string>;
}

/** The name a declaration gives its function: `const name = (…) => …` or `const name = Effect.fn(…)(function* …)`. */
const functionName = (node: Node): string | undefined => {
  if (node.type === 'FunctionDeclaration') {
    return node.id?.name;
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
  return declares ? node.id.name : undefined;
};

const calledName = (node: Node): string | undefined => {
  if (node.type !== 'CallExpression') {
    return undefined;
  }
  const { callee } = node;
  if (callee.type === 'Identifier') {
    return callee.name;
  }
  return callee.type === 'MemberExpression' && callee.property.type === 'Identifier' ? callee.property.name : undefined;
};

/** Every named function of the sources with what it calls and which tables it writes itself. */
const functionsOf = (sources: readonly string[]): readonly FunctionFacts[] => {
  const found: FunctionFacts[] = [];
  for (const source of sources) {
    const { program } = parseSync('source.ts', source);
    const file: FunctionFacts = { calls: new Set(), name: '(module)', writes: new Set() };
    found.push(file);
    const owners = new Map<Node, FunctionFacts>([[program, file]]);
    forEachNode(program, (node, parent) => {
      const name = functionName(node);
      const owner: FunctionFacts =
        name === undefined ? (owners.get(parent) ?? file) : { calls: new Set(), name, writes: new Set() };
      owners.set(node, owner);
      if (name !== undefined) {
        found.push(owner);
      }
      const called = calledName(node);
      if (called !== undefined && node.type === 'CallExpression') {
        owner.calls.add(called);
        const [target] = node.arguments;
        if (['delete', 'insert', 'update'].includes(called) && target?.type === 'Identifier') {
          owner.writes.add(target.name);
        }
      }
    });
  }
  return found;
};

const writesPlannedRows = ({ writes }: FunctionFacts) => [...writes].some((table) => PLANNED_TABLES.has(table));
const writesHead = ({ calls, name }: FunctionFacts) =>
  HEAD_WRITERS.has(name) || calls.has(COMMAND_END) || [...HEAD_WRITERS].some((writer) => calls.has(writer));

/** Functions that write planned rows, themselves or through what they call, where nobody above them writes the head. */
const writersWithoutHead = (functions: readonly FunctionFacts[]): readonly string[] => {
  const open = functions.filter((entry) => writesPlannedRows(entry) && !writesHead(entry));
  const seen = new Set(open);
  const missing: string[] = [];
  for (const entry of open) {
    const callers = functions.filter((caller) => caller !== entry && caller.calls.has(entry.name));
    if (callers.length === 0) {
      missing.push(entry.name);
    }
    for (const caller of callers) {
      if (!writesHead(caller) && !seen.has(caller)) {
        seen.add(caller);
        open.push(caller);
      }
    }
  }
  return missing;
};

const productionSources = readdirSync(ROOT, { encoding: 'utf-8', recursive: true })
  .filter((file) => file.endsWith('.ts') && !file.startsWith('routes'))
  .map((file) => readFileSync(nodePath.join(ROOT, file), 'utf-8'));

it('every write of the rows an import plan reads also writes the head row the plan relies on', () => {
  const functions = functionsOf(productionSources);
  // The scan sees the writers it is about, so an empty answer is not an empty scan.
  expect(functions.filter(writesPlannedRows).map(({ name }) => name)).toEqual(
    expect.arrayContaining(['deleteScope', 'insertSnapshotPart', 'persistChange', 'storeMissingGrossPrices']),
  );
  for (const writer of HEAD_WRITERS) {
    expect(
      functions.some(({ name, writes }) => name === writer && writes.has('catalogHeads')),
      writer,
    ).toBe(true);
  }
  const { calls } = functions.find(({ name }) => name === COMMAND_END) ?? { calls: new Set<string>() };
  expect([calls.has('advanceHeadRevision'), calls.has('persistChange')]).toEqual([true, true]);
  expect(writersWithoutHead(functions)).toEqual([]);
});

it('names a writer nobody pairs with a head write, however deep it is', () => {
  const direct = 'const renameProduct = (db) => db.update(products).set({ name });';
  const nested = `${direct} export const rename = Effect.fn('rename')(function* rename(db) { yield* renameProduct(db); });`;
  expect(writersWithoutHead(functionsOf([direct]))).toEqual(['renameProduct']);
  expect(writersWithoutHead(functionsOf([nested]))).toEqual(['rename']);
  expect(
    writersWithoutHead(
      functionsOf([nested.replace('renameProduct(db); }', 'renameProduct(db); yield* advanceHeadRevision(db); }')]),
    ),
  ).toEqual([]);
});
