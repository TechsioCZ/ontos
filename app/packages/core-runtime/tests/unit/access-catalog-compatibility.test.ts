import { expect, it } from 'effect-rstest';

import { releaseForCell, effectiveDeclaration, releaseLineages } from '../../src/access/catalog/compatibility.ts';
import { entry, fixedId } from './access-changes-fixtures.ts';
import type { Cell } from '../../src/access/model.ts';

const description = entry({ key: 'test.product.edit' });
const price = { ...description, meaningVersion: 'can-edit-price' };
const cell: Cell = { capabilityKey: description.key, mode: 'run', selector: { _tag: 'all' } };
const catalog = [
  { catalogSnapshotId: 'old', entryJson: description },
  { catalogSnapshotId: 'new', entryJson: price },
];
const first = { catalogSnapshotId: 'old', cellsJson: [cell], revision: 1, roleId: 'A' };
const edited = { ...first, catalogSnapshotId: 'new', revision: 2 };
const decision = fixedId(12);

it('keeps an unrelated Role edit from silently granting a new owner-defined meaning', () => {
  const pin = releaseForCell([edited, first], edited, cell);
  expect(pin).toBe('old');
  expect(effectiveDeclaration(catalog, pin, cell)).toBeUndefined();
});

it('repins only the explicit same-cell Adoption and removes that effect on scoped undo', () => {
  const accepted = { ...edited, cellsJson: [{ ...cell, acceptedDecision: decision }] };
  const later = { ...edited, revision: 3 };
  const revisions = [later, accepted, first];
  const pin = releaseForCell(revisions, later, cell);
  expect(effectiveDeclaration(catalog, pin, cell)?.current).toEqual(price);
  const undo = { ...edited, cellsJson: [{ ...cell, undoneDecision: decision }], revision: 4 };
  expect(releaseForCell([undo, ...revisions], undo, cell)).toBe('old');
});

it('never revives a removed key through its reintroduction or a widened rename', () => {
  const renamed = entry({ key: 'test.product.change', lineage: { renamedFrom: [description.key] } });
  const renamedRelease = { catalogSnapshotId: 'rename', entryJson: renamed };
  const r1 = { catalogSnapshotId: 'old', entryJson: description };
  expect(effectiveDeclaration([r1, { catalogSnapshotId: 'gone', entryJson: null }, r1], 'old', cell)).toBeUndefined();
  expect(effectiveDeclaration([r1, renamedRelease], 'old', cell)?.current).toEqual(renamed);
  const widened = { ...renamed, amountInput: 'price' };
  expect(effectiveDeclaration([r1, { ...renamedRelease, entryJson: widened }], 'old', cell)).toBeUndefined();
});

const group = (fields: string[]) =>
  entry({
    fieldClass: 'salaries',
    fields,
    key: 'test.product.costs',
    kind: 'field_read',
    parentKey: 'test.product.read',
  });

it('intersects every release for field authority and restores a path only on an explicit pin', () => {
  const held = { ...cell, capabilityKey: group(['email']).key };
  const history = [
    { catalogSnapshotId: 'old', entryJson: group(['email', 'name']) },
    { catalogSnapshotId: 'moved', entryJson: group(['name']) },
    { catalogSnapshotId: 'revived', entryJson: group(['email', 'name']) },
  ];
  expect(effectiveDeclaration(history, 'old', held)?.continuousFields).toEqual(['name']);
  expect(effectiveDeclaration(history, 'revived', held)?.continuousFields).toEqual(['email', 'name']);
});

it('carries an exact grant through successive, transient rename declarations only while continuous', () => {
  const b = entry({ key: 'test.product.modify', lineage: { renamedFrom: [description.key] } });
  const c = entry({ key: 'test.product.change', lineage: { renamedFrom: [b.key] } });
  const indexed = [description, b, entry({ key: b.key }), c, entry({ key: c.key })].map(
    (declaration, index) => [String(index), new Map([[declaration.key, declaration]])] as const,
  );
  const releases = new Map(indexed);
  const history = releaseLineages(releases, c.key).get(description.key) ?? [];
  expect(effectiveDeclaration(history, '0', cell)?.current.key).toBe(c.key);
  releases.set('2', new Map());
  expect(releaseLineages(releases, c.key).has(description.key)).toBe(false);
});
