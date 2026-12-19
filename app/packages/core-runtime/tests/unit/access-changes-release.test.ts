import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { FULL_ACCESS_ROLE_TEMPLATE_KEY } from '../../src/access/bootstrap/full-access-role.ts';
import { diffCatalogSnapshots } from '../../src/access/changes/catalog-diff.ts';
import { itemDecisionFactsOf, withChosenRoles } from '../../src/access/changes/commands.ts';
import { suggestRoleIds } from '../../src/access/changes/items.ts';
import type { RoleWithRevision } from '../../src/access/changes/role-edits.ts';
import { isAccessChangeKind } from '../../src/access/model.ts';
import type { CatalogSnapshotEntry } from '../../src/access/model.ts';

import {
  CATALOG,
  OTHER_ROLE,
  ROLE,
  cell,
  changeItem,
  entry,
  fixedId,
  roleState,
  snapshot,
  succeeded,
} from './access-changes-fixtures.ts';

const followingFullAccess = (base: RoleWithRevision): RoleWithRevision => ({
  ...base,
  revision: { ...base.revision, provenance: 'template', templateKey: FULL_ACCESS_ROLE_TEMPLATE_KEY },
});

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
    // A named declaration review can renew the held slot, never the missing mode.
    const renewal = kind === 'declaration_changed' ? [{ cell: cell(KEY), roleId: ROLE }] : [];
    expect(narrowed.addedCells).toEqual(renewal);
    expect(narrowed.removedCells).toEqual(renewal);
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

it('suggests a new capability to the roles that hold the whole catalog and to its own editor row only', () => {
  const added = entry({ group: 'parties', key: KEY });
  const foreign = entry({ group: 'parties', key: 'other.party.view', moduleKey: 'other' });
  const [draft] = succeeded(diffCatalogSnapshots(snapshot([foreign], 1), snapshot([foreign, added], 2)));
  const entries = new Map([added, foreign].map((value) => [value.key, value]));
  const emptyRole = roleState({ cells: [], revisionId: fixedId(41), roleId: OTHER_ROLE });
  const roles = [roleState({ cells: [cell(foreign.key)], roleId: ROLE }), emptyRole];
  // Another module's row is no row of this module, and a role is not "full" by its name.
  expect(draft && suggestRoleIds(draft, roles, entries)).toEqual([]);
  expect(draft && suggestRoleIds(draft, roles, entries, new Set([emptyRole.role.id]))).toEqual([emptyRole.role.id]);
});

it("stores the unchanged Full access role in a new capability's suggestion and leaves it out only while it follows", () => {
  const added = entry({ group: 'parties', key: KEY });
  const foreign = entry({ group: 'parties', key: 'other.party.view', moduleKey: 'other' });
  const [draft] = succeeded(diffCatalogSnapshots(snapshot([foreign], 1), snapshot([foreign, added], 2)));
  const entries = new Map([added, foreign].map((value) => [value.key, value]));
  const fullAccess = followingFullAccess(
    roleState({ cells: [cell(foreign.key)], revisionId: fixedId(42), roleId: OTHER_ROLE }),
  );
  const manual = roleState({ cells: [cell(foreign.key)], roleId: ROLE });
  const whole = new Set([manual.role.id, fullAccess.role.id]);
  const stored = draft && suggestRoleIds(draft, [manual, fullAccess], entries, whole);
  expect(new Set(stored)).toEqual(new Set([manual.role.id, fullAccess.role.id]));
  const item = changeItem({ capabilityKey: added.key, suggestedRoleIds: stored ?? [] });
  const read = withChosenRoles([item], undefined, [manual, fullAccess]);
  expect(Result.isSuccess(read) ? read.success[0]?.suggestedRoleIds : undefined).toEqual([manual.role.id]);
  const edited: RoleWithRevision = {
    ...fullAccess,
    revision: { ...fullAccess.revision, provenance: 'customer_changed' },
  };
  const after = withChosenRoles([item], undefined, [manual, edited]);
  expect(new Set(Result.isSuccess(after) ? after.success[0]?.suggestedRoleIds : [])).toEqual(
    new Set([manual.role.id, edited.role.id]),
  );
});

it('stores the unchanged Full access role in a rename it held, so a person who changes it before the follow can still carry it over', () => {
  const renamed = entry({ key: KEY, lineage: { renamedFrom: [OTHER_KEY] } });
  const [draft] = succeeded(diffCatalogSnapshots(snapshot([entry({ key: OTHER_KEY })], 1), snapshot([renamed], 2)));
  const fullAccess = followingFullAccess(
    roleState({ cells: [cell(OTHER_KEY)], revisionId: fixedId(42), roleId: OTHER_ROLE }),
  );
  const manual = roleState({ cells: [cell(OTHER_KEY)], roleId: ROLE });
  const stored = draft && suggestRoleIds(draft, [manual, fullAccess], new Map([[renamed.key, renamed]]));
  expect(new Set(stored)).toEqual(new Set([manual.role.id, fullAccess.role.id]));
  const item = changeItem({
    capabilityKey: KEY,
    kind: 'renamed',
    lineageFrom: [OTHER_KEY],
    suggestedRoleIds: stored ?? [],
  });
  const read = withChosenRoles([item], undefined, [manual, fullAccess]);
  expect(Result.isSuccess(read) ? read.success[0]?.suggestedRoleIds : undefined).toEqual([manual.role.id]);
  const edited: RoleWithRevision = {
    ...fullAccess,
    revision: { ...fullAccess.revision, provenance: 'customer_changed' },
  };
  const after = withChosenRoles([item], [{ itemId: item.id, roleIds: [edited.role.id] }], [manual, edited]);
  expect(Result.isSuccess(after) ? after.success[0]?.suggestedRoleIds : undefined).toEqual([edited.role.id]);
});

const PREVIOUS_KINDS = ['new', 'renamed', 'split', 'removed', 'risk_changed'] as const;
const FIRST_MIGRATION = fileURLToPath(
  new URL('../../drizzle/20261103093547_authorization-v2-access-intent/migration.sql', import.meta.url),
);

it.layer(NodeServices.layer)('what the previous build could read', (suite) => {
  suite.effect('is exactly what its migration allowed, and excludes the new kind', () =>
    Effect.gen(function* previousBuildKinds() {
      // The previous build decoded every stored item through a literal of exactly these kinds, the ones the
      // migration that created the table allowed; reading that migration pins the copy below to the source.
      const migration = yield* (yield* FileSystem.FileSystem).readFileString(FIRST_MIGRATION);
      const allowed = /"access_change_items_kind_ck" CHECK \("kind" in \((?<kinds>[^)]*)\)\)/u.exec(migration)
        ?.groups?.['kinds'];
      expect(allowed?.split(',').map((kind) => kind.trim().replaceAll("'", ''))).toEqual([...PREVIOUS_KINDS]);
      const previousKinds = Schema.decodeUnknownResult(Schema.Literals(PREVIOUS_KINDS));
      expect(Result.isSuccess(previousKinds('risk_changed'))).toBe(true);
      expect(Result.isFailure(previousKinds('declaration_changed'))).toBe(true);
      // This build reads what it knows and leaves out what a later build records, instead of failing the tenant.
      expect([isAccessChangeKind('declaration_changed'), isAccessChangeKind('a_later_kind')]).toEqual([true, false]);
    }),
  );
});

const GROUP_KEY = 'test.party.note.margins';
const group = (fields: readonly string[], parentKey = KEY) =>
  entry({ fieldClass: 'margins', fields, key: GROUP_KEY, kind: 'field_read', parentKey, risk: 'sensitive' });
const groupDiff = (before: readonly string[], after: readonly string[]) =>
  succeeded(
    diffCatalogSnapshots(
      snapshot([entry({ key: KEY, kind: 'read' }), group(before)], 1),
      snapshot([entry({ key: KEY, kind: 'read' }), group(after)], 2),
    ),
  );

const groupKinds = (before: readonly string[], after: readonly string[]) =>
  groupDiff(before, after).map(({ kind }) => kind);

it('shows a path added to, removed from or moved out of a field group as a declaration change (T1-2)', () => {
  expect(groupKinds(['margins.gross'], ['margins.gross', 'margins.net'])).toEqual(['declaration_changed']);
  expect(groupKinds(['margins.gross', 'margins.net'], ['margins.gross'])).toEqual(['declaration_changed']);
  expect(groupKinds(['margins.gross'], ['costs.unit'])).toEqual(['declaration_changed']);
  // The order of the listed paths carries no meaning.
  expect(groupKinds(['margins.gross', 'margins.net'], ['margins.net', 'margins.gross'])).toEqual([]);
});

it('adopting a field group change adds no cell, so nobody gains the capability by it (T1-2)', () => {
  const [draft] = groupDiff(['margins.gross'], ['margins.gross', 'margins.net']);
  const decided = facts({
    entry: group(['margins.gross', 'margins.net']),
    item: { capabilityKey: GROUP_KEY, kind: 'declaration_changed', risk: 'sensitive' },
    roles: [roleState({ cells: [] })],
  });
  expect(draft?.kind).toBe('declaration_changed');
  expect(decided.addedCells).toEqual([]);
});
