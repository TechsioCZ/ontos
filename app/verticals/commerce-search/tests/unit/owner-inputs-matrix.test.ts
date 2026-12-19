import { describe, expect, it } from 'effect-rstest';
import { readFileSync } from 'node:fs';

// D26 / A4 (#1624): the owner input matrix and every owner handoff stay complete and linked.

const document = readFileSync(
  new URL('../../../../docs/architecture/search/COMMERCE_OWNER_INPUTS.md', import.meta.url),
  'utf-8',
);

const documentSection = (heading: string) => {
  const start = document.indexOf(`\n## ${heading}\n`);
  expect(start).toBeGreaterThan(-1);
  const end = document.indexOf('\n## ', start + 1);
  return document.slice(start, end === -1 ? undefined : end);
};

const cellsOf = (line: string) =>
  line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());

const documentTable = (text: string, firstHeader: string) => {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith('|') && line.split('|')[1]?.trim() === firstHeader);
  expect(start).toBeGreaterThan(-1);
  const headerLine = lines[start];
  if (headerLine === undefined) {
    throw new Error(`missing table header ${firstHeader}`);
  }
  const header = cellsOf(headerLine);
  const rows: Record<string, string>[] = [];
  for (let index = start + 2; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || !line.startsWith('|')) {
      break;
    }
    const cells = cellsOf(line);
    rows.push(Object.fromEntries(header.map((column, position) => [column, cells[position] ?? ''])));
  }
  return { header, rows };
};

const cell = (row: Record<string, string>, column: string) => row[column] ?? '';
const issueLink = /https:\/\/github\.com\/TechsioCZ\/ontos\/issues\/\d+/u;
const e2eOrAbsence = /(?:^|; )(?:Journey |B2B journey |Unit |Absent:|absent:|All journeys under Evidence)/u;

const requiredColumns = [
  'Read key',
  'Trusted input',
  'Required Current proof',
  'Failure outcome',
  'Runtime binding',
  'E2E test or absence',
  'Handoff issue',
];

describe('Commerce Search owner input matrix', () => {
  it('gives every approved type and supporting owner every required field', () => {
    const ownerMatrix = documentSection('Approved types and supporting owners');
    const { header: typeHeader, rows: typeRows } = documentTable(ownerMatrix, 'Type');
    expect(typeHeader).toEqual([
      'Type',
      'Read key',
      'Trusted input',
      'Owner',
      'Required Current proof',
      'Failure outcome',
      'Runtime binding',
      'E2E test or absence',
      'Handoff issue',
    ]);
    expect(typeRows.map((row) => cell(row, 'Type'))).toEqual(['Product', 'Product Category', 'Published Content']);
    for (const row of typeRows) {
      for (const column of ['Type', 'Owner', ...requiredColumns]) {
        expect(cell(row, column), `${cell(row, 'Type') || 'type'} column ${column}`).toBeTruthy();
      }
      expect(cell(row, 'Handoff issue'), `${cell(row, 'Type')} handoff link`).toMatch(issueLink);
      expect(cell(row, 'E2E test or absence'), `${cell(row, 'Type')} E2E test or absence`).toMatch(e2eOrAbsence);
    }

    const { header: ownerHeader, rows: ownerRows } = documentTable(ownerMatrix, 'Owner');
    expect(ownerHeader).toEqual(['Owner', ...requiredColumns]);
    expect(ownerRows.map((row) => cell(row, 'Owner'))).toEqual(
      expect.arrayContaining([
        'Catalog',
        'Assortment',
        'Customer Context',
        'Market Catalog',
        'Storefront Registry',
        'D25 Storefront URL and language',
        'Pricing',
        'Availability',
        'Content',
        'Core Search',
        'D24 storefront API',
      ]),
    );
    for (const row of ownerRows) {
      for (const column of ['Owner', ...requiredColumns]) {
        expect(cell(row, column), `${cell(row, 'Owner') || 'owner'} column ${column}`).toBeTruthy();
      }
      expect(cell(row, 'Handoff issue'), `${cell(row, 'Owner')} handoff link`).toMatch(issueLink);
      expect(cell(row, 'E2E test or absence'), `${cell(row, 'Owner')} E2E test or absence`).toMatch(e2eOrAbsence);
    }
  });

  it('hands every gap to its owner module and an existing tracking issue, without claiming no issue', () => {
    const gaps = documentSection('Gaps');
    const { rows } = documentTable(gaps, 'Gap');
    for (const row of rows) {
      const gap = cell(row, 'Gap');
      expect(gap, 'gap name').toBeTruthy();
      expect(cell(row, 'What is missing'), `${gap} missing port`).toBeTruthy();
      expect(cell(row, 'Owner and missing port'), `${gap} owner`).toBeTruthy();
      const handoff = cell(row, 'Handoff');
      expect(handoff, `${gap} handoff`).toBeTruthy();
      expect(handoff, `${gap} must name an existing issue`).toMatch(issueLink);
      expect(handoff, `${gap} must not claim no issue`).not.toMatch(/\bno issue\b/iu);
    }
  });
});

const startHeading = '## Price and Availability matrix';
const nextHeading = '## What a shopper may see of each Catalog field';
const matrix = document.slice(document.indexOf(startHeading), document.indexOf(nextHeading));

const dimensions = [
  'Optional display',
  'Price range',
  'Price ASC / DESC',
  'Filter',
  'Exact selection, quantity, unit, currency, tax and customer basis',
  'Unavailable',
  'Missing',
  'Indirect disclosure',
] as const;

const section = (heading: string) => {
  const start = matrix.indexOf(heading);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const rest = matrix.slice(start + heading.length);
  const next = rest.indexOf('\n### ');
  return next === -1 ? rest : rest.slice(0, next);
};

it('separates Price and Availability across display, range, sort, filter, exact basis, unavailable, missing and indirect disclosure', () => {
  expect(matrix).not.toBe('');
  for (const heading of ['### Price', '### Availability'] as const) {
    const table = section(heading);
    const rows = table
      .split('\n')
      .filter((line) => line.startsWith('|'))
      .map((line) => line.split('|')[1]?.trim());
    for (const dimension of dimensions) {
      expect(rows, `${heading}: ${dimension}`).toContain(dimension);
    }
  }
  for (const issue of ['#895', '#1422', '#874'] as const) {
    expect(matrix, issue).toContain(issue);
  }
});
