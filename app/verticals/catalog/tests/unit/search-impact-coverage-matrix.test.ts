import { readFileSync } from 'node:fs';
import { expect, it } from 'effect-rstest';

import { CATALOG_DISCOVERY_FENCE_DEPENDENCIES } from '../../src/persistence/discovery-fence-dependencies.ts';

// D26/E #1686 criterion 0: the impact coverage matrix over Product, Variant/inheritance,
// Definition/Unit, Category hierarchy and Assortment invalidation exists, matches the Catalog
// fence dependency map and cites tests that really assert each row.

const document = readFileSync(
  new URL('../../../../docs/architecture/search/COMMERCE_OWNER_INPUTS.md', import.meta.url),
  'utf-8',
);

const section = (heading: string) => {
  const start = document.indexOf(`\n${heading}\n`);
  expect(start).toBeGreaterThan(-1);
  const body = document.slice(start + heading.length + 2);
  const end = body.search(/\n#{2,3} /u);
  return end === -1 ? body : body.slice(0, end);
};

const table = (text: string) => {
  const lines = text.split('\n').filter((line) => line.startsWith('|'));
  const separator = lines.findIndex((line) => /^\|(?:\s*-+\s*\|)+$/u.test(line));
  const headers = (lines[separator - 1] ?? '')
    .slice(1, -1)
    .split('|')
    .map((cell) => cell.trim());
  return lines
    .slice(separator + 1)
    .filter((line) => !/^\|(?:\s*-+\s*\|)+$/u.test(line))
    .map((line) =>
      Object.fromEntries(
        line
          .slice(1, -1)
          .split('|')
          .map((cell) => cell.trim())
          .map((cell, index) => [headers[index] ?? '', cell]),
      ),
    );
};

const matrixRows = table(section('## Impact coverage matrix'));
const detailed = table(section('### Detailed change rows'));
const changeRow = (prefix: string) => {
  const row = detailed.find(({ Change }) => (Change ?? '').startsWith(prefix));
  if (row === undefined) {
    expect.unreachable(`Missing detailed change row: ${prefix}`);
  }
  return row;
};
const dependency = (tableName: string) => {
  const found = CATALOG_DISCOVERY_FENCE_DEPENDENCIES.find(({ table: name }) => name === tableName);
  if (found === undefined) {
    expect.unreachable(`Missing Catalog fence dependency: ${tableName}`);
  }
  return found;
};
const sharedKeyed = (tableName: string, kind: string) => {
  const found = dependency(tableName);
  expect(found.parent.kind, tableName).toBe('SHARED_FAMILY');
  if (found.parent.kind === 'SHARED_FAMILY') {
    expect(found.parent.key, tableName).toMatchObject({ kind });
  }
};

it('declares an impact coverage matrix for every required domain of D26/E #1686', () => {
  expect(matrixRows.map(({ 'Required domain': domain }) => domain)).toEqual([
    'Product',
    'Variant/inheritance',
    'Definition/Unit',
    'Category hierarchy',
    'Assortment invalidation',
  ]);
  for (const row of matrixRows) {
    expect(row['Change rows'], row['Required domain']).toBeTruthy();
    expect(row['Ledger impact'], row['Required domain']).toBeTruthy();
    expect(row['Handoff test'], row['Required domain']).toContain('.test.ts: ');
  }
  expect(changeRow('Product created, updated, retired or reactivated')['Ledger impact']).toContain('`PRODUCT`');
  expect(changeRow('Product-level attribute value set or removed')['Ledger impact']).toContain('`PRODUCT`');
  expect(changeRow('Variant override set or removed')['Ledger impact']).toContain('`PRODUCT`');
  expect(changeRow('Brand renamed, retired or reactivated')['Ledger impact']).toContain('keyed `BRAND`');
  expect(changeRow('Category created, renamed, moved (reparent) or retired')['Ledger impact']).toContain(
    'keyed `CATEGORY`',
  );
  expect(
    changeRow('Attribute Definition revised or renamed; Controlled Value renamed, retired')['Ledger impact'],
  ).toContain('keyed `ATTRIBUTE`');
  expect(
    changeRow('Measurement Unit (configuration unit) revised or retired; unit binding; Product Type')['Ledger impact'],
  ).toContain('unkeyed `SHARED_FAMILY`');
  expect(changeRow('Assortment rule, Binding or Boundary')['Ledger impact']).toContain(
    'Assortment decision-set generation',
  );
});

it('matches every Catalog change row of the matrix to its fence dependency and keyedness', () => {
  expect(dependency('products').parent.kind).toBe('PRODUCT_COLUMN');
  for (const tableName of ['attribute_value_sets', 'attribute_value_items', 'attribute_value_revisions']) {
    expect(dependency(tableName).parent.kind, tableName).not.toBe('SHARED_FAMILY');
  }
  for (const tableName of ['brands', 'brand_revisions']) {
    sharedKeyed(tableName, 'BRAND');
  }
  sharedKeyed('product_categories', 'CATEGORY');
  sharedKeyed('product_category_hierarchy_revisions', 'CLASSIFICATION');
  for (const tableName of [
    'attribute_definitions',
    'attribute_definition_revisions',
    'controlled_attribute_values',
    'controlled_attribute_value_revisions',
  ]) {
    sharedKeyed(tableName, 'ATTRIBUTE');
  }
  for (const tableName of [
    'configuration_unit_revisions',
    'discovery_unit_bindings',
    'product_types',
    'product_type_revisions',
    'product_type_revision_attributes',
  ]) {
    const found = dependency(tableName);
    expect(found.parent.kind, tableName).toBe('SHARED_FAMILY');
    if (found.parent.kind === 'SHARED_FAMILY') {
      expect(found.parent.key, tableName).toBeUndefined();
    }
  }
  expect(CATALOG_DISCOVERY_FENCE_DEPENDENCIES.some(({ table: name }) => name.includes('assortment'))).toBe(false);
});

it('cites only real tests whose titles assert the cited matrix rows', () => {
  const citations = [...document.matchAll(/`(?<file>[^`]+\.test\.ts): (?<title>[^`]+)`/gu)].map((match) => ({
    file: match.groups?.['file'] ?? expect.unreachable('Missing test file'),
    title: match.groups?.['title'] ?? expect.unreachable('Missing test title'),
  }));
  expect(citations.length).toBeGreaterThan(0);
  const resolved = citations.map(({ file, title }) => {
    const url = file.includes('/')
      ? new URL(`../../../../verticals/${file}`, import.meta.url)
      : new URL(`../../../../verticals/commerce-search/tests/unit/${file}`, import.meta.url);
    const source = readFileSync(url, 'utf-8');
    expect(source, `${file}: ${title}`).toContain(title);
    return file;
  });
  for (const row of matrixRows) {
    const rowCitations = [...(row['Handoff test'] ?? '').matchAll(/`(?<file>[^`]+\.test\.ts): (?<title>[^`]+)`/gu)];
    expect(rowCitations.length, row['Required domain']).toBeGreaterThan(0);
    for (const match of rowCitations) {
      expect(resolved, row['Required domain']).toContain(match.groups?.['file']);
    }
  }
});
