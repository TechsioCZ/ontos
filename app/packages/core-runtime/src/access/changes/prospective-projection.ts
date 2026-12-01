import { Result } from 'effect';

import type { TenantProjectionIntent } from '../compiler/intent.ts';
import { planAccessProjection } from '../compiler/plan.ts';
import type { CatalogSnapshot } from '../model.ts';
import type { RoleCellEdit } from './role-edits.ts';

/*
 * A decision commits the tenant's intent before the projection is reconciled, so a revision the
 * compiler refuses would leave the tenant's graph behind its intent until somebody repaired the role.
 * The compiler is therefore asked first about the intent the decision would leave: a delegated holder
 * whose frozen limits the role would outgrow, an agent that would run a sensitive capability, or any
 * other writer rule refuses the decision before anything is written. Only a violation the decision
 * brings refuses it: one the tenant already has is not this decision's to answer for.
 */
const violationsOf = (intent: TenantProjectionIntent): readonly string[] => {
  const planned = planAccessProjection({ tenants: [intent] });
  return Result.isFailure(planned) ? planned.failure.map(({ code, reason }) => `${code}: ${reason}`) : [];
};

export const projectionIssueOf = (input: {
  /** The release the successor revisions are pinned to. */
  readonly catalog: CatalogSnapshot;
  readonly edits: readonly RoleCellEdit[];
  readonly intent: TenantProjectionIntent;
}): string | undefined => {
  const { catalog, intent } = input;
  const edits = new Map(input.edits.map((edit) => [edit.roleId, edit]));
  const released = new Set(catalog.entries.map(({ key }) => key));
  const prospective: TenantProjectionIntent = {
    ...intent,
    catalogEntries: [...catalog.entries, ...intent.catalogEntries.filter(({ key }) => !released.has(key))],
    retainedCatalogEntries: [
      ...(intent.retainedCatalogEntries ?? []),
      ...intent.catalogEntries.filter(({ key }) => released.has(key)),
    ],
    scopes: intent.scopes.map((scope) => ({
      ...scope,
      assignments: scope.assignments.map((assignment) => {
        const edit = edits.get(assignment.roleId);
        return edit === undefined ? assignment : { ...assignment, roleRevisionId: edit.targetRevisionId };
      }),
      roleRevisions: scope.roleRevisions.map((revision) => {
        const edit = edits.get(revision.roleId);
        return edit === undefined
          ? revision
          : { ...revision, catalogSnapshotId: catalog.id, cells: edit.cells, id: edit.targetRevisionId };
      }),
    })),
  };
  const existing = new Set(violationsOf(intent));
  const introduced = violationsOf(prospective).filter((violation) => !existing.has(violation));
  return introduced.length === 0 ? undefined : introduced.join('; ');
};
