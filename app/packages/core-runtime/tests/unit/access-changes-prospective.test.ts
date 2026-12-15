import { expect, it } from 'effect-rstest';

import { projectionIssueOf, releaseProjectionIssueOf } from '../../src/access/changes/prospective-projection.ts';
import {
  CAP_MARGINS,
  CAP_NOTE,
  CAP_PAY,
  DELEGATION,
  NEXT_REVISION,
  OTHER_ROLE,
  REVISION,
  ROLE,
  SNAPSHOT,
  UNTIL,
  assignment,
  catalog,
  catalogEntries,
  catalogSnapshotId,
  ceiling,
  cell,
  delegation,
  revision,
  roleRevisionId,
  scopeIntent,
  tenantIntent,
} from './access-compiler-fixtures.ts';

/*
 * Adopting a capability grows a role for every holder it has. A holder bounded by a delegation may not
 * grow, and the decision must learn that before it writes the revision.
 */
const edit = {
  addedCells: [cell({ capabilityKey: CAP_NOTE, mode: 'run' })],
  cells: [cell({ capabilityKey: CAP_PAY, mode: 'run' }), cell({ capabilityKey: CAP_NOTE, mode: 'run' })],
  removedCells: [],
  roleId: ROLE,
  sourceRevisionId: REVISION,
  targetRevisionId: NEXT_REVISION,
};

const intentHeldBy = (assignments: Parameters<typeof scopeIntent>[0]) =>
  tenantIntent({
    scopes: [
      scopeIntent({
        roleRevisions: [revision({ cells: [cell({ capabilityKey: CAP_PAY, mode: 'run' })] })],
        ...assignments,
      }),
    ],
  });

it('passes a growth every holder of the role may receive', () => {
  expect(projectionIssueOf({ catalog: catalog(catalogEntries()), edits: [edit], intent: intentHeldBy({}) })).toBe(
    undefined,
  );
});

it('refuses a growth a delegated holder would exceed its frozen limits with', () => {
  const intent = intentHeldBy({
    assignments: [
      assignment({
        delegated: { capabilityKeys: [CAP_PAY], delegationId: DELEGATION, until: UNTIL },
        validUntil: UNTIL,
      }),
    ],
    delegations: [delegation({ capabilityKeys: [CAP_PAY] })],
  });
  expect(projectionIssueOf({ catalog: catalog(catalogEntries()), edits: [edit], intent })).toContain(
    'access_projection_delegation_containment',
  );
});

/*
 * T3-2: a tenant an operator accepted as frozen already fails the compiler under the newest release (a
 * delegated role whose money cell has no ceiling once the capability gained an amount input). A save
 * that only takes authority away must not be refused for that, so an administrator can revoke; a save
 * that adds or changes a cell is still refused.
 */
const frozenTenant = () => {
  const withoutAmountInput = catalogEntries().map((entry) => {
    const { amountInput: _amountInput, ...rest } = entry;
    return entry.key === CAP_PAY ? rest : entry;
  });
  return tenantIntent({
    catalogEntries: withoutAmountInput,
    scopes: [
      scopeIntent({
        assignments: [
          assignment({
            delegated: {
              amountCeiling: ceiling(100),
              capabilityKeys: [CAP_PAY, CAP_NOTE],
              delegationId: DELEGATION,
              until: UNTIL,
            },
            validUntil: UNTIL,
          }),
        ],
        delegations: [delegation({ amountCeiling: ceiling(100), capabilityKeys: [CAP_PAY, CAP_NOTE] })],
        roleRevisions: [
          revision({
            cells: [cell({ capabilityKey: CAP_PAY, mode: 'run' }), cell({ capabilityKey: CAP_NOTE, mode: 'run' })],
          }),
        ],
      }),
    ],
  });
};

const removal = {
  addedCells: [],
  cells: [cell({ capabilityKey: CAP_PAY, mode: 'run' })],
  removedCells: [cell({ capabilityKey: CAP_NOTE, mode: 'run' })],
  roleId: ROLE,
  sourceRevisionId: REVISION,
  targetRevisionId: NEXT_REVISION,
};

it('lets a save that only removes authority through a tenant the newest release already freezes (T3-2)', () => {
  const newest = catalog(catalogEntries());
  expect(projectionIssueOf({ catalog: newest, edits: [removal], intent: frozenTenant() })).toBe(undefined);
  // The control: a save that adds a cell is judged against the intent as it stands and is still refused.
  const growth = {
    addedCells: [cell({ capabilityKey: CAP_MARGINS, mode: 'run' })],
    cells: [
      cell({ capabilityKey: CAP_PAY, mode: 'run' }),
      cell({ capabilityKey: CAP_NOTE, mode: 'run' }),
      cell({ capabilityKey: CAP_MARGINS, mode: 'run' }),
    ],
    removedCells: [],
    roleId: ROLE,
    sourceRevisionId: REVISION,
    targetRevisionId: NEXT_REVISION,
  };
  expect(projectionIssueOf({ catalog: newest, edits: [growth], intent: frozenTenant() })).toContain(
    'access_projection_delegation_containment',
  );
});

it('reports an existing freeze on a release retry even when there are no outstanding role edits', () => {
  const newest = catalog(catalogEntries());
  const intent = { ...frozenTenant(), catalogEntries: newest.entries };
  expect(releaseProjectionIssueOf({ catalog: newest, edits: [], intent, publishing: false })).toContain(
    'access_projection_delegation_containment',
  );
});

const retirement = { ...removal, catalogSnapshotId: SNAPSHOT };

it('checks an unpinned amount declaration on publication but not on a no-op or retirement-only retry', () => {
  const previous = frozenTenant();
  const intent = {
    ...previous,
    releaseCatalogEntries: [{ catalogSnapshotId: SNAPSHOT, entries: previous.catalogEntries }],
  };
  const newest = catalog(
    catalogEntries().filter(({ key }) => key !== CAP_NOTE),
    catalogSnapshotId(71),
  );
  for (const edits of [[], [retirement]]) {
    expect(releaseProjectionIssueOf({ catalog: newest, edits, intent, publishing: true })).toContain(
      'access_projection_delegation_containment',
    );
    expect(releaseProjectionIssueOf({ catalog: newest, edits, intent, publishing: false })).toBe(undefined);
  }

  // Even an unassigned template pins the release for the whole tenant when it follows.
  const follow = {
    addedCells: [cell({ capabilityKey: CAP_MARGINS, mode: 'run' })],
    catalogSnapshotId: newest.id,
    cells: [cell({ capabilityKey: CAP_MARGINS, mode: 'run' })],
    removedCells: [],
    roleId: OTHER_ROLE,
    sourceRevisionId: roleRevisionId(34),
    targetRevisionId: roleRevisionId(35),
  };
  expect(
    releaseProjectionIssueOf({ catalog: newest, edits: [retirement, follow], intent, publishing: false }),
  ).toContain('access_projection_delegation_containment');
});

it('checks the actual historical pins even when the new declaration would clear a freeze', () => {
  const previous = frozenTenant();
  const intent = {
    ...previous,
    catalogEntries: catalogEntries(),
    releaseCatalogEntries: [{ catalogSnapshotId: SNAPSHOT, entries: catalogEntries() }],
  };
  const withoutAmount = catalog(previous.catalogEntries, catalogSnapshotId(72));
  for (const publishing of [true, false]) {
    expect(releaseProjectionIssueOf({ catalog: withoutAmount, edits: [], intent, publishing })).toContain(
      'access_projection_delegation_containment',
    );
  }
});

it('applies the retirement before checking the pinned projection on retry', () => {
  const intent = { ...frozenTenant(), catalogEntries: catalogEntries() };
  const newest = catalog(
    catalogEntries().filter(({ key }) => key !== CAP_PAY),
    catalogSnapshotId(71),
  );
  const retirePay = { ...retirement, cells: retirement.removedCells, removedCells: retirement.cells };
  expect(releaseProjectionIssueOf({ catalog: newest, edits: [retirePay], intent, publishing: false })).toBe(undefined);
});
