import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'effect-rstest';

const appDirectory = new URL('../../', import.meta.url);

const readAppFile = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, appDirectory)), 'utf-8');

const ownerInputs = readAppFile('docs/architecture/search/COMMERCE_OWNER_INPUTS.md');

const markdownSection = (markdown: string, title: string): string => {
  const marker = `\n## ${title}\n`;
  const start = markdown.indexOf(marker);
  if (start === -1) {
    return '';
  }
  const rest = markdown.slice(start + marker.length);
  const end = rest.search(/\n## /u);
  return end === -1 ? rest : rest.slice(0, end);
};

const markdownRows = (block: string): readonly (readonly string[])[] =>
  block
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim()),
    )
    .filter((cells) => !cells.every((cell) => /^:?-+:?$/u.test(cell)))
    .slice(1);

const expandBraces = (path: string): readonly string[] => {
  const open = path.indexOf('{');
  const close = path.indexOf('}', open + 1);
  if (open === -1 || close === -1) {
    return [path];
  }
  const choices = path.slice(open + 1, close);
  return choices
    .split(',')
    .flatMap((choice) => expandBraces(`${path.slice(0, open)}${choice}${path.slice(close + 1)}`));
};

const codeSpans = (text: string): readonly string[] => {
  const spans: string[] = [];
  for (const match of text.matchAll(/`(?<span>[^`]+)`/gu)) {
    const span = match.groups?.['span'];
    if (span !== undefined) {
      spans.push(span);
    }
  }
  return spans;
};

const contractPathsOf = (cell: string): readonly string[] => codeSpans(cell).flatMap((path) => expandBraces(path));

const ownerPartsOf = (owner: string): readonly string[] =>
  owner
    .split(/ and |; /u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

it('maps every Commerce Search fact to one owner without a second canonical writer', () => {
  const contracts = markdownRows(markdownSection(ownerInputs, 'Contracts'));
  expect(contracts.length).toBeGreaterThanOrEqual(20);
  const claimedContracts: string[] = [];
  for (const row of contracts) {
    expect(row).toHaveLength(5);
    const [contract = '', owner = '', kind = '', when = '', file = ''] = row;
    expect(contract.length).toBeGreaterThan(0);
    expect(owner.length).toBeGreaterThan(0);
    expect(ownerPartsOf(owner)).not.toContain('Commerce Search');
    expect(kind.length).toBeGreaterThan(0);
    expect(when.length).toBeGreaterThan(0);
    expect(file.length).toBeGreaterThan(0);
    claimedContracts.push(...codeSpans(contract));
    for (const relativePath of contractPathsOf(file)) {
      expect(existsSync(fileURLToPath(new URL(relativePath, appDirectory))), relativePath).toBe(true);
    }
  }
  expect(new Set(claimedContracts).size).toBe(claimedContracts.length);
  expect(claimedContracts).toContain('catalog-search-source');

  const facts = markdownRows(markdownSection(ownerInputs, 'Where each fact comes from'));
  expect(facts.length).toBeGreaterThanOrEqual(18);
  const factNames = facts.map(([fact]) => fact ?? '');
  expect(new Set(factNames).size).toBe(factNames.length);
  for (const row of facts) {
    expect(row).toHaveLength(5);
    const [fact = '', owner = ''] = row;
    expect(fact.length).toBeGreaterThan(0);
    expect(ownerPartsOf(owner).length).toBeGreaterThan(0);
  }
  const twoOwnerFacts = facts.filter(([, owner]) => ownerPartsOf(owner ?? '').length > 1).map(([fact]) => fact);
  expect(twoOwnerFacts).toEqual(['Price', 'Availability', 'Lexicon and morphology']);
  const commerceOwnedFacts = facts
    .filter(([, owner]) => (owner ?? '').includes('Commerce Search'))
    .map(([fact]) => fact);
  expect(commerceOwnedFacts).toEqual(['Configuration', 'Lexicon and morphology']);
});
