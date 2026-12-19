import { describe, expect, it } from 'effect-rstest';
import { readFileSync } from 'node:fs';

// D26 / A4 (#1624): the owner input matrix and every owner handoff stay complete and pinned.

const document = readFileSync(
  new URL('../../../../docs/architecture/search/COMMERCE_OWNER_INPUTS.md', import.meta.url),
  'utf-8',
);

const section = (heading: string) => {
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

const table = (text: string, firstHeader: string) => {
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
const e2eOrAbsence = /Journey|journeys|Unit|Absent|absent/u;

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
  it('pins the main SHA and gives every approved type and supporting owner every required field', () => {
    expect(document).toContain('ontos/main@acff46538dc15e94defa74ad1ab10437ebf24ee8');
    expect(document).not.toContain('c1fdde9c11');

    const matrix = section('Approved types and supporting owners');
    const { header: typeHeader, rows: typeRows } = table(matrix, 'Type');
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

    const { header: ownerHeader, rows: ownerRows } = table(matrix, 'Owner');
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
    const gaps = section('Gaps');
    expect(gaps, 'no duplicate issue').toContain('no duplicate issue is opened');
    expect(gaps, 'owner write ownership').toContain('write ownership stays with the owner');
    const { rows } = table(gaps, 'Gap');
    expect(rows.length).toBeGreaterThanOrEqual(8);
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
