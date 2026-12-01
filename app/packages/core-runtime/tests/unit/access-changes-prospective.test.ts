import { expect, it } from 'effect-rstest';

import { projectionIssueOf } from '../../src/access/changes/prospective-projection.ts';
import {
  CAP_NOTE,
  CAP_PAY,
  DELEGATION,
  NEXT_REVISION,
  REVISION,
  ROLE,
  UNTIL,
  assignment,
  catalog,
  catalogEntries,
  cell,
  delegation,
  revision,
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
