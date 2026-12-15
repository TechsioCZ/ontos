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

type PinnedEdit = RoleCellEdit & { readonly catalogSnapshotId: CatalogSnapshot['id'] };

const withNewestCatalog = (catalog: CatalogSnapshot, intent: TenantProjectionIntent): TenantProjectionIntent => {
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
  };
};

const withEdits = (intent: TenantProjectionIntent, edits: readonly PinnedEdit[]): TenantProjectionIntent => {
  if (edits.length === 0) {
    return intent;
  }
  const applied = new Map(edits.map((edit) => [edit.roleId, edit]));
  return {
    ...intent,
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
              catalogSnapshotId: edit.catalogSnapshotId,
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
  violationsOf(withNewestCatalog(catalog, intent)).length > 0;

/** A follow reconciles the whole tenant. Even a retry with no new edits must surface an existing freeze. */
export const releaseProjectionIssueOf = (input: {
  readonly catalog: CatalogSnapshot;
  readonly edits: readonly PinnedEdit[];
  readonly intent: TenantProjectionIntent;
  readonly publishing: boolean;
}): string | undefined => {
  const { catalog, edits, intent, publishing } = input;
  // The loader already includes every historical pin. Only a follow can introduce the target release;
  // retirement-only edits keep their old pins, and even an unassigned role can introduce a new one.
  const followed = withEdits(intent, edits);
  const pinsTarget = edits.some(({ catalogSnapshotId }) => catalogSnapshotId === catalog.id);
  const alreadyPinned = intent.releaseCatalogEntries?.some(({ catalogSnapshotId }) => catalogSnapshotId === catalog.id);
  const issues = violationsOf(pinsTarget && alreadyPinned !== true ? withNewestCatalog(catalog, followed) : followed);
  if (issues.length > 0) {
    return issues.join('; ');
  }
  // A new publication must also be safe when a later save first pins it (T3-2). Retries only reconcile.
  const prospective = publishing && !pinsTarget ? violationsOf(withNewestCatalog(catalog, followed)) : [];
  return prospective.length === 0 ? undefined : prospective.join('; ');
};

export const projectionIssueOf = (input: {
  /** The release the successor revisions are pinned to. */
  readonly catalog: CatalogSnapshot;
  readonly edits: readonly RoleCellEdit[];
  readonly intent: TenantProjectionIntent;
}): string | undefined => {
  const { catalog, intent } = input;
  const rebased = withNewestCatalog(catalog, intent);
  const prospective = withEdits(
    rebased,
    input.edits.map((edit) => ({ ...edit, catalogSnapshotId: catalog.id })),
  );
  // A save that only takes authority away cannot grow what anybody holds, so it answers only for what it
  // brings itself: the tenant is compared with the same tenant read under this release without the save.
  // A save that adds or changes a cell is compared with the intent as it stands (T3-2).
  const removesOnly = input.edits.length > 0 && input.edits.every((edit) => edit.addedCells.length === 0);
  const existing = new Set(violationsOf(removesOnly ? rebased : intent));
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
