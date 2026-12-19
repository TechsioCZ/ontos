import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'effect-rstest';

const appRoot = path.resolve(import.meta.dirname, '../..');
const HANDOFF_PAGE = path.join(appRoot, 'docs/architecture/search/AUTOCOMPLETE_HANDOFF.md');
const REVIEW_PAGE = path.join(appRoot, 'docs/evidence/1648/implementation-review.md');
const read = (file: string) => readFileSync(file, 'utf-8');

/** The body rows of the first markdown table after a heading, cells trimmed. */
const tableRows = (markdown: string, heading: string): readonly (readonly string[])[] => {
  const lines = markdown.split('\n');
  const start = lines.indexOf(heading);
  expect(start).toBeGreaterThanOrEqual(0);
  const afterHeading = lines.slice(start + 1);
  const tableStart = afterHeading.findIndex((line) => line.startsWith('|'));
  expect(tableStart).toBeGreaterThanOrEqual(0);
  const afterTableStart = afterHeading.slice(tableStart);
  const tableEnd = afterTableStart.findIndex((line) => !line.startsWith('|'));
  const tableLines = tableEnd === -1 ? afterTableStart : afterTableStart.slice(0, tableEnd);
  // The first two rows are the header and its separator.
  return tableLines.slice(2).map((line) =>
    line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );
};

const localLinkTargets = (markdown: string): readonly string[] =>
  [...markdown.matchAll(/\]\((?<target>[^)\s]+)\)/gu)].flatMap((match) => {
    const target = match.groups?.['target'];
    if (target === undefined || /^(?:https?:|mailto:|#)/u.test(target)) {
      return [];
    }
    return [target.split('#')[0] ?? target];
  });

it('keeps the single autocomplete feature root, ownership map and D-SUGGEST/B in one handoff', () => {
  const handoff = read(HANDOFF_PAGE);
  for (const phrase of [
    '#1309',
    'Implement our own typeahead in search.',
    'Change how suggestions are shown while a search query is typed.',
    'Route to the found Products and Variants correctly.',
    '5/2/2',
    'Full Search 1C',
    'D26/A',
    'D26/B',
    'D26/C',
  ]) {
    expect(handoff).toContain(phrase);
  }
  const ownership = tableRows(handoff, '## Ownership');
  expect(ownership.map(([issue]) => issue)).toEqual(['#1309', '#1644', '#1645', '#1646', '#1647', '#1648']);
  for (const row of ownership) {
    // Issue, child, single owner and reuse/guard are all stated.
    expect(row).toHaveLength(4);
    expect(row[2]).not.toBe('');
    expect(row[3]).not.toBe('');
  }
});

it('hands off data, safe read, D25 UI, URL, race, errors, rebuild and E2E', () => {
  const rows = tableRows(read(HANDOFF_PAGE), '## Handoff map');
  expect(rows.map(([area]) => area)).toEqual([
    'Data',
    'Public safe read',
    'D25 UI',
    'Current URL',
    'Reload and race',
    'Errors',
    'Rebuild',
    'E2E',
  ]);
  for (const row of rows) {
    // Area, what is handed over, owner, and contract/code/test reference are all present.
    expect(row).toHaveLength(4);
    expect(row[1]).not.toBe('');
    expect(row[2]).not.toBe('');
    expect(row[3]).not.toBe('');
  }
  const text = read(HANDOFF_PAGE);
  // The two parts that were open in the audit now have an explicit owner and requirement.
  expect(text).toContain('storefront-local BFF');
  expect(text).toContain('never painted');
  expect(text).toContain('D26/H');
});

it('separates business GOLD from code, runtime and E2E proof in the implementation review', () => {
  const review = read(REVIEW_PAGE);
  for (const phrase of [
    'Business GOLD is not implementation proof',
    'Business GOLD',
    'Code and unit reference',
    'PostgreSQL',
    'Native composition and runtime',
    'Browser E2E',
    'Capacity and performance',
    'Demo preview',
    'not production PASS',
    'sign-off',
  ]) {
    expect(review).toContain(phrase);
  }
  expect(review).toContain('GOLD is not code, runtime or E2E proof and is never a production PASS.');
  expect(review).toContain('A passing test at one level never stands in for another level');
});

it('links only existing documents and code from the handoff and review pages', () => {
  for (const page of [HANDOFF_PAGE, REVIEW_PAGE]) {
    const targets = localLinkTargets(read(page));
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      expect(existsSync(path.resolve(path.dirname(page), target)), `${page} -> ${target}`).toBe(true);
    }
  }
  const readme = read(path.join(appRoot, 'README.md'));
  expect(readme).toContain('docs/architecture/search/AUTOCOMPLETE_HANDOFF.md');
});
