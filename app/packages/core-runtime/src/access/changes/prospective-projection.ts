import { Effect, Result } from 'effect';

import type { TenantProjectionIntent } from '../compiler/intent.ts';
import { planAccessProjection } from '../compiler/plan.ts';
import type { CatalogSnapshot } from '../model.ts';
import type { AccessChangesError } from './errors.ts';
import { accessChangesError } from './errors.ts';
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

type ProspectiveEdit = RoleCellEdit & { readonly catalogSnapshotId?: CatalogSnapshot['id'] };

/** The tenant's intent as it would stand with these edits written against `catalog` (the newest release). */
const rebasedOnto = (
  catalog: CatalogSnapshot,
  intent: TenantProjectionIntent,
  applied: ReadonlyMap<string, ProspectiveEdit>,
): TenantProjectionIntent => {
  const released = new Set(catalog.entries.map(({ key }) => key));
  return {
    ...intent,
    catalogEntries: [...catalog.entries, ...intent.catalogEntries.filter(({ key }) => !released.has(key))],
    releaseCatalogEntries: [
      ...(intent.releaseCatalogEntries ?? []).filter(({ catalogSnapshotId }) => catalogSnapshotId !== catalog.id),
      { catalogSnapshotId: catalog.id, entries: catalog.entries },
    ],
    retainedCatalogEntries: [
      ...(intent.retainedCatalogEntries ?? []),
      ...intent.catalogEntries.filter(({ key }) => released.has(key)),
    ],
    scopes: intent.scopes.map((scope) => ({
      ...scope,
      assignments: scope.assignments.map((assignment) => {
        const edit = applied.get(assignment.roleId);
        return edit === undefined ? assignment : { ...assignment, roleRevisionId: edit.targetRevisionId };
      }),
      roleRevisions: scope.roleRevisions.map((revision) => {
        const edit = applied.get(revision.roleId);
        return edit === undefined
          ? revision
          : {
              ...revision,
              catalogSnapshotId: edit.catalogSnapshotId ?? catalog.id,
              cells: edit.cells,
              id: edit.targetRevisionId,
            };
      }),
    })),
  };
};

/**
 * Whether the compiler already refuses this tenant once one role pins `catalog`: an operator accepted
 * the release as freezing it (T3-2). A role saved against that release would bring the refusal into the
 * tenant's projection, so a save that only removes authority keeps the release its role already pins.
 */
export const tenantFrozenUnder = (catalog: CatalogSnapshot, intent: TenantProjectionIntent): boolean =>
  violationsOf(rebasedOnto(catalog, intent, new Map())).length > 0;

/** A follow reconciles the whole tenant. Even a retry with no new edits must surface an existing freeze. */
export const releaseProjectionIssueOf = (input: {
  readonly catalog: CatalogSnapshot;
  readonly edits: readonly ProspectiveEdit[];
  readonly intent: TenantProjectionIntent;
}): string | undefined => {
  const applied = new Map(input.edits.map((edit) => [edit.roleId, edit]));
  const issues = violationsOf(rebasedOnto(input.catalog, input.intent, applied));
  return issues.length === 0 ? undefined : issues.join('; ');
};

export const projectionIssueOf = (input: {
  /** The release the successor revisions are pinned to. */
  readonly catalog: CatalogSnapshot;
  readonly edits: readonly RoleCellEdit[];
  readonly intent: TenantProjectionIntent;
}): string | undefined => {
  const { catalog, intent } = input;
  const prospective = rebasedOnto(catalog, intent, new Map(input.edits.map((edit) => [edit.roleId, edit])));
  // A save that only takes authority away cannot grow what anybody holds, so it answers only for what it
  // brings itself: the tenant is compared with the same tenant read under this release without the save.
  // A save that adds or changes a cell is compared with the intent as it stands (T3-2).
  const removesOnly = input.edits.length > 0 && input.edits.every((edit) => edit.addedCells.length === 0);
  const existing = new Set(violationsOf(removesOnly ? rebasedOnto(catalog, intent, new Map()) : intent));
  const introduced = violationsOf(prospective).filter((violation) => !existing.has(violation));
  return introduced.length === 0 ? undefined : introduced.join('; ');
};

/** Refuses a decision whose revisions the compiler would refuse, before any of them is written. */
export const requireProjectable = (
  catalog: CatalogSnapshot,
  edits: readonly RoleCellEdit[],
  intent: TenantProjectionIntent,
): Effect.Effect<void, AccessChangesError> => {
  const issue = edits.length === 0 ? undefined : projectionIssueOf({ catalog, edits, intent });
  return issue === undefined
    ? Effect.void
    : Effect.fail(accessChangesError('access_changes_projection_refused', issue));
};
