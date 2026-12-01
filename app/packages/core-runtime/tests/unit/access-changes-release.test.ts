import { expect, it } from 'effect-rstest';

import { diffCatalogSnapshots } from '../../src/access/changes/catalog-diff.ts';
import { itemDecisionFactsOf } from '../../src/access/changes/commands.ts';
import { suggestRoleIds } from '../../src/access/changes/items.ts';
import { RoleTemplateKeySchema } from '../../src/access/ids.ts';
import type { RoleWithRevision } from '../../src/access/changes/role-edits.ts';
import type { CatalogSnapshotEntry } from '../../src/access/model.ts';

import {
  CATALOG,
  OTHER_ROLE,
  ROLE,
  cell,
  changeItem,
  decodeWith,
  entry,
  fixedId,
  roleRevision,
  roleState,
  snapshot,
  succeeded,
} from './access-changes-fixtures.ts';

/*
 * What a later release may tell a tenant, and what adopting it may write (#1553, #1777): a same-key
 * declaration change is never silent, and an adoption never widens or restores a grant a person
 * configured.
 */
const KEY = 'test.party.note';
const OTHER_KEY = 'test.party.archive';

const changed = (before: Partial<Parameters<typeof entry>[0]>, after: Partial<Parameters<typeof entry>[0]>) =>
  succeeded(
    diffCatalogSnapshots(
      snapshot([entry({ key: KEY, modes: ['run', 'propose'], ...before })], 1),
      snapshot([entry({ key: KEY, modes: ['run', 'propose'], ...after })], 2),
    ),
  ).map(({ kind }) => kind);

it('reports a same-key declaration change at an unchanged risk', () => {
  expect(changed({}, { modes: ['run', 'propose', 'approve'] })).toEqual(['declaration_changed']);
  expect(changed({}, { modes: ['run'] })).toEqual(['declaration_changed']);
  expect(changed({ selectors: ['assigned'] }, { selectors: ['all'] })).toEqual(['declaration_changed']);
  expect(changed({}, { kind: 'admin' })).toEqual(['declaration_changed']);
  expect(changed({}, { amountInput: 'payload.amountMinor' })).toEqual(['declaration_changed']);
  expect(changed({ fieldClass: 'personal_data' }, { fieldClass: 'salaries' })).toEqual(['declaration_changed']);
});

it('stays silent for a reordering and for a placement move', () => {
  expect(changed({}, { modes: ['propose', 'run'] })).toEqual([]);
  expect(changed({}, { group: 'elsewhere' })).toEqual([]);
});

it('never folds a declaration change into the risk change beside it', () => {
  expect(changed({}, { modes: ['run'], risk: 'sensitive' })).toEqual(['declaration_changed', 'risk_changed']);
});

const facts = (input: {
  readonly entry: CatalogSnapshotEntry;
  readonly item: Parameters<typeof changeItem>[0];
  readonly roles: readonly RoleWithRevision[];
}) =>
  itemDecisionFactsOf({
    entries: new Map([[input.entry.key, input.entry]]),
    item: changeItem(input.item),
    releaseId: CATALOG,
    roles: input.roles,
  });

it('never adds a mode a person removed when the capability only changed its risk or declaration', () => {
  const declared = entry({ key: KEY, modes: ['run', 'propose'], risk: 'sensitive' });
  for (const kind of ['risk_changed', 'declaration_changed']) {
    // The role holds `run` only: `propose` was removed by a person.
    const narrowed = facts({
      entry: declared,
      item: { capabilityKey: KEY, kind, risk: 'sensitive' },
      roles: [roleState({ cells: [cell(KEY)] })],
    });
    expect(narrowed.addedCells).toEqual([]);
    expect(narrowed.removedCells).toEqual([]);
    // The whole capability was removed after the item was recorded: acknowledging gives nothing back.
    const revoked = facts({
      entry: declared,
      item: { capabilityKey: KEY, kind, risk: 'sensitive' },
      roles: [roleState({ cells: [] })],
    });
    expect(revoked.addedCells).toEqual([]);
  }
});

it('carries a rename with exactly the grant the role still holds', () => {
  const renamed = entry({ key: KEY, lineage: { renamedFrom: [OTHER_KEY] }, modes: ['run', 'propose'] });
  const carried = facts({
    entry: renamed,
    item: { capabilityKey: KEY, kind: 'renamed', lineageFrom: [OTHER_KEY] },
    roles: [roleState({ cells: [cell(OTHER_KEY)] })],
  });
  expect(carried.addedCells.map(({ cell: added }) => [added.capabilityKey, added.mode])).toEqual([[KEY, 'run']]);
});

const fullAccess = (): RoleWithRevision => {
  const held = roleState({ cells: [], revisionId: fixedId(41), roleId: OTHER_ROLE });
  return {
    ...held,
    revision: {
      ...roleRevision({ id: fixedId(41), roleId: OTHER_ROLE }),
      provenance: 'template',
      templateKey: decodeWith('template key', RoleTemplateKeySchema, 'full_access'),
    },
  };
};

it('suggests Full access for every new capability and keeps row suggestions inside the module', () => {
  const added = entry({ group: 'parties', key: KEY });
  const foreign = entry({ group: 'parties', key: 'other.party.view', moduleKey: 'other' });
  const [draft] = succeeded(diffCatalogSnapshots(snapshot([foreign], 1), snapshot([foreign, added], 2)));
  const entries = new Map([added, foreign].map((value) => [value.key, value]));
  const roles = [roleState({ cells: [cell(foreign.key)], roleId: ROLE }), fullAccess()];
  expect(draft && suggestRoleIds(draft, roles, entries)).toEqual([OTHER_ROLE]);
});
