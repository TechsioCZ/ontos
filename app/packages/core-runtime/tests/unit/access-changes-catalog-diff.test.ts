import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  diffCatalogSnapshots,
  sameCatalogEffect,
  sameOperation,
  widensSurface,
} from '../../src/access/changes/catalog-diff.ts';
import { CatalogRetirementSchema, CatalogSnapshotSchema, StoredCatalogSnapshotSchema } from '../../src/access/model.ts';
import { entry, failureOf, snapshot, succeeded } from './access-changes-fixtures.ts';

const previous = snapshot(
  [
    entry({ key: 'test.party.keep' }),
    entry({ key: 'test.party.old-name' }),
    entry({ key: 'test.party.split-source' }),
    entry({ key: 'test.party.gone' }),
    entry({ key: 'test.party.risk', risk: 'routine' }),
    entry({ key: 'test.party.stable' }),
  ],
  1,
);

const current = snapshot(
  [
    entry({ key: 'test.party.keep' }),
    entry({ key: 'test.party.new-name', lineage: { renamedFrom: ['test.party.old-name'] } }),
    entry({ key: 'test.party.half-left', lineage: { splitFrom: 'test.party.split-source' } }),
    entry({ key: 'test.party.half-right', lineage: { splitFrom: 'test.party.split-source' } }),
    entry({ key: 'test.party.risk', risk: 'sensitive' }),
    entry({ key: 'test.party.stable' }),
    entry({ key: 'test.party.brand-new' }),
  ],
  2,
);

it('classifies one release as new, renamed, split, removed and risk-changed', () => {
  const drafts = succeeded(diffCatalogSnapshots(previous, current));
  expect(drafts.map(({ capabilityKey, kind }) => `${capabilityKey} ${kind}`)).toEqual([
    'test.party.brand-new new',
    'test.party.gone removed',
    'test.party.half-left split',
    'test.party.half-right split',
    'test.party.new-name renamed',
    'test.party.risk risk_changed',
  ]);
});

it('keeps unchanged capabilities out of Novinky and records the previous risk', () => {
  const drafts = succeeded(diffCatalogSnapshots(previous, current));
  expect(drafts.some(({ capabilityKey }) => capabilityKey === 'test.party.keep')).toBe(false);
  const riskChanged = drafts.find(({ kind }) => kind === 'risk_changed');
  expect(riskChanged?.previousRisk).toBe('routine');
  expect(riskChanged?.entry.risk).toBe('sensitive');
  const brandNew = drafts.find(({ kind }) => kind === 'new');
  expect(brandNew?.lineageFrom).toEqual([]);
  expect(brandNew?.previousRisk).toBeNull();
});

it('names the predecessor of a rename and the parent of a split', () => {
  const drafts = succeeded(diffCatalogSnapshots(previous, current));
  expect(drafts.find(({ kind }) => kind === 'renamed')?.lineageFrom).toEqual(['test.party.old-name']);
  const splits = drafts.filter(({ kind }) => kind === 'split');
  expect(splits.map(({ lineageFrom }) => lineageFrom.join(','))).toEqual([
    'test.party.split-source',
    'test.party.split-source',
  ]);
});

it('reports nothing when a release republishes the identical catalog', () => {
  expect(succeeded(diffCatalogSnapshots(current, current))).toEqual([]);
});

it('treats a lineage parent outside the compared window as a new capability', () => {
  const narrower = snapshot([entry({ key: 'test.party.earlier' })], 3);
  const wider = snapshot([entry({ key: 'test.party.later', lineage: { renamedFrom: ['test.party.earlier'] } })], 4);
  const drafts = succeeded(diffCatalogSnapshots(snapshot([], 5), wider));
  expect(drafts.map(({ kind }) => kind)).toEqual(['new']);
  // The same release compared from the release that declared the predecessor is a rename.
  expect(succeeded(diffCatalogSnapshots(narrower, wider)).map(({ kind }) => kind)).toEqual(['renamed']);
});

it('refuses a rename whose predecessor is still declared', () => {
  const conflicting = snapshot(
    [
      entry({ key: 'test.party.old-name' }),
      entry({ key: 'test.party.new-name', lineage: { renamedFrom: ['test.party.old-name'] } }),
    ],
    6,
  );
  expect(failureOf(diffCatalogSnapshots(snapshot([entry({ key: 'test.party.old-name' })], 7), conflicting)).code).toBe(
    'access_changes_lineage_conflict',
  );
});

it('refuses a rename that reaches two successors and a predecessor that is renamed and split', () => {
  const twoSuccessors = snapshot(
    [
      entry({ key: 'test.party.first', lineage: { renamedFrom: ['test.party.old-name'] } }),
      entry({ key: 'test.party.second', lineage: { renamedFrom: ['test.party.old-name'] } }),
    ],
    8,
  );
  expect(
    failureOf(diffCatalogSnapshots(snapshot([entry({ key: 'test.party.old-name' })], 9), twoSuccessors)).code,
  ).toBe('access_changes_lineage_conflict');
  const renamedAndSplit = snapshot(
    [
      entry({ key: 'test.party.renamed', lineage: { renamedFrom: ['test.party.old-name'] } }),
      entry({ key: 'test.party.half', lineage: { splitFrom: 'test.party.old-name' } }),
    ],
    10,
  );
  expect(
    failureOf(diffCatalogSnapshots(snapshot([entry({ key: 'test.party.old-name' })], 11), renamedAndSplit)).code,
  ).toBe('access_changes_lineage_conflict');
});

it('records the risk a like-for-like rename carried over instead of a first appearance', () => {
  const before = snapshot([entry({ key: 'test.party.old' })], 20);
  const after = snapshot([entry({ key: 'test.party.new', lineage: { renamedFrom: ['test.party.old'] } })], 21);
  const [draft] = succeeded(diffCatalogSnapshots(before, after));
  expect(draft?.kind).toBe('renamed');
  expect(draft?.previousRisk).toBe('routine');
  expect(draft?.carriesCells).toBe(true);
});

it('never carries cells across a rename that raises the risk, and says what changed', () => {
  const before = snapshot([entry({ key: 'test.party.old' })], 22);
  const after = snapshot(
    [
      entry({
        key: 'test.party.new',
        lineage: { renamedFrom: ['test.party.old'] },
        modes: ['run', 'propose', 'approve'],
        risk: 'critical',
      }),
    ],
    23,
  );
  const [draft] = succeeded(diffCatalogSnapshots(before, after));
  // A rename that escalates is not a rename that keeps access: it is a change of its own.
  expect(draft?.kind).toBe('risk_changed');
  expect(draft?.carriesCells).toBe(false);
  expect(draft?.previousRisk).toBe('routine');
  expect(draft?.entry.risk).toBe('critical');
  // The catalog keeps the continuity evidence even though the item names no lineage.
  expect(draft?.entry.lineage?.renamedFrom).toEqual(['test.party.old']);
});

it('never carries cells across a rename that widens the surface and keeps a narrowed one', () => {
  // The predecessor reached assigned records only; the successor may reach every record.
  const [wide] = succeeded(
    diffCatalogSnapshots(
      snapshot([entry({ key: 'test.party.old', selectors: ['assigned'] })], 24),
      snapshot(
        [entry({ key: 'test.party.new', lineage: { renamedFrom: ['test.party.old'] }, selectors: ['all'] })],
        25,
      ),
    ),
  );
  expect(wide?.kind).toBe('risk_changed');
  expect(wide?.carriesCells).toBe(false);
  expect(wide?.previousRisk).toBe('routine');

  const [widerModes] = succeeded(
    diffCatalogSnapshots(
      snapshot([entry({ key: 'test.party.old' })], 26),
      snapshot(
        [entry({ key: 'test.party.new', lineage: { renamedFrom: ['test.party.old'] }, modes: ['run', 'propose'] })],
        27,
      ),
    ),
  );
  expect(widerModes?.carriesCells).toBe(false);

  const [narrower] = succeeded(
    diffCatalogSnapshots(
      snapshot([entry({ key: 'test.party.old', selectors: ['all', 'assigned'] })], 28),
      snapshot(
        [entry({ key: 'test.party.new', lineage: { renamedFrom: ['test.party.old'] }, selectors: ['assigned'] })],
        29,
      ),
    ),
  );
  expect(narrower?.kind).toBe('renamed');
  expect(narrower?.carriesCells).toBe(true);

  // A capability that named no selector reached every record, so record-scoping it to `all` is no wider.
  const [scoped] = succeeded(
    diffCatalogSnapshots(
      snapshot([entry({ key: 'test.party.old' })], 32),
      snapshot(
        [entry({ key: 'test.party.new', lineage: { renamedFrom: ['test.party.old'] }, selectors: ['all'] })],
        33,
      ),
    ),
  );
  expect(scoped?.carriesCells).toBe(true);
});

it('reports the risk of a split parent and of a removed capability', () => {
  const drafts = succeeded(
    diffCatalogSnapshots(
      snapshot(
        [
          entry({ key: 'test.party.split-source', risk: 'sensitive' }),
          entry({ key: 'test.party.gone', risk: 'critical' }),
        ],
        30,
      ),
      snapshot(
        [entry({ key: 'test.party.half', lineage: { splitFrom: 'test.party.split-source' }, risk: 'sensitive' })],
        31,
      ),
    ),
  );
  expect(drafts.find(({ kind }) => kind === 'split')?.previousRisk).toBe('sensitive');
  expect(drafts.find(({ kind }) => kind === 'removed')?.previousRisk).toBe('critical');
  // A split waits for review: it never carries the parent's cells.
  expect(drafts.find(({ kind }) => kind === 'split')?.carriesCells).toBe(false);
});

it('never carries a retired grant through a rename, split or merge', () => {
  const gone = entry({ key: 'test.party.gone' });
  const retired = [{ key: gone.key, moduleKey: gone.moduleKey, reason: 'Obsolete', retiredIn: 'v2' }];
  for (const schema of [CatalogSnapshotSchema, StoredCatalogSnapshotSchema]) {
    const valid = Schema.is(schema);
    expect(valid(current)).toBe(true);
    expect(valid({ ...current, retired })).toBe(true);
    for (const lineage of [
      { renamedFrom: [gone.key] },
      { splitFrom: gone.key },
      { renamedFrom: ['test.party.other', gone.key] },
    ]) {
      const release = snapshot([entry({ key: 'test.party.successor', lineage })], 50);
      expect(valid(release)).toBe(true);
      expect(valid({ ...release, retired })).toBe(false);
    }
  }
});

it('excludes release line and field separators from both retirement text fields', () => {
  const gone = entry({ key: 'test.party.gone' });
  const retirement = { key: gone.key, moduleKey: gone.moduleKey, reason: 'Obsolete, replaced', retiredIn: 'v2' };
  const valid = Schema.is(CatalogRetirementSchema);
  expect(valid(retirement)).toBe(true);
  for (const separator of ['\n', '\u001F']) {
    expect(valid({ ...retirement, reason: `Obsolete${separator}` })).toBe(false);
    expect(valid({ ...retirement, retiredIn: `v2${separator}` })).toBe(false);
  }
});

it('omits only explicit retirements from removal review and still reviews broader access', () => {
  const gone = entry({ key: 'test.party.gone' });
  const silent = entry({ key: 'test.party.silent' });
  const before = snapshot([gone, silent, entry({ key: 'test.party.risk', risk: 'routine' })], 1);
  const after = {
    ...snapshot([entry({ key: 'test.party.risk', risk: 'sensitive' })], 2),
    retired: [{ key: gone.key, moduleKey: gone.moduleKey, reason: 'Obsolete', retiredIn: 'v2' }],
  };
  expect(
    succeeded(diffCatalogSnapshots(before, after)).map(({ capabilityKey, kind }) => [capabilityKey, kind]),
  ).toEqual([
    ['test.party.risk', 'risk_changed'],
    ['test.party.silent', 'removed'],
  ]);
});

it('requires individual review when an owner changes meaning without changing the key or risk', () => {
  const prior = entry({ key: 'test.party.update' });
  const changed = { ...prior, meaningVersion: 'price-edit' };
  const drafts = succeeded(diffCatalogSnapshots(snapshot([prior], 40), snapshot([changed], 41)));
  expect(drafts.map(({ kind }) => kind)).toEqual(['declaration_changed']);
});

it('refuses to carry a rename that drops record scope or changes the governed amount', () => {
  const before = snapshot([entry({ amountInput: 'price', key: 'test.party.old', selectors: ['assigned'] })], 42);
  for (const change of [
    { amountInput: 'price', selectors: [] },
    { amountInput: 'total', selectors: ['assigned'] },
  ]) {
    const successor = entry({ ...change, key: 'test.party.new', lineage: { renamedFrom: ['test.party.old'] } });
    expect(succeeded(diffCatalogSnapshots(before, snapshot([successor], 43)))[0]?.carriesCells).toBe(false);
  }
});

it('lists a changed administration page admission and keeps the grant, but not one an old release never recorded', () => {
  const unrecorded = entry({ key: 'test.party.admin', kind: 'admin', risk: 'sensitive' });
  const admitted = { ...unrecorded, admitsAdminSurface: true };
  const withdrawn = { ...unrecorded, admitsAdminSurface: false };
  const drafts = succeeded(diffCatalogSnapshots(snapshot([admitted], 44), snapshot([withdrawn], 45)));
  expect(drafts.map(({ carriesCells, kind }) => [kind, carriesCells])).toEqual([['declaration_changed', false]]);
  // Structural, not a grant (O88): the same operation, so a held cell stays effective.
  expect(sameOperation(admitted, withdrawn)).toBe(true);
  expect(widensSurface(admitted, [withdrawn])).toBe(false);
  // A release from before the fact was recorded says nothing about it, so the upgrade lists no change.
  expect(succeeded(diffCatalogSnapshots(snapshot([unrecorded], 46), snapshot([admitted], 47)))).toEqual([]);
  expect(sameCatalogEffect(unrecorded, withdrawn)).toBe(true);
});

it('lists no change when a release first records that a field group keeps its Search aliases', () => {
  const unrecorded = entry({
    fields: ['notes'],
    key: 'test.party.notes',
    kind: 'field_read',
    parentKey: 'test.party.read',
  });
  const parent = entry({ key: 'test.party.read', kind: 'read' });
  const recorded = { ...unrecorded, searchAliasesRecorded: true as const };
  expect(succeeded(diffCatalogSnapshots(snapshot([parent, unrecorded], 48), snapshot([parent, recorded], 49)))).toEqual(
    [],
  );
});
