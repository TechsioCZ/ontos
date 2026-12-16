import { Result } from 'effect';

import type { CapabilityKey } from '../ids.ts';
import type { AccessChangeItem, CatalogSnapshot, CatalogSnapshotEntry, Cell, RoleRevision } from '../model.ts';
import { cellSlotKey } from '../model.ts';
import { lineageParents } from './catalog-diff.ts';
import type { RoleWithRevision } from './role-edits.ts';
import { declarationHolds } from './targets.ts';

/*
 * What adopting one Novinky item may give one role. A role is a person's own configuration, so an
 * adoption only introduces a capability the role never held:
 *
 *   - a role that holds the capability, or held it in any earlier revision, gets nothing: its modes,
 *     record scopes, ceilings and removals stay as people left them;
 *   - a changed declaration only informs, whatever the role holds;
 *   - a rename or a split carries exactly the cells the role still holds on the predecessor, as far as
 *     the successor declares them, so nothing removed from the predecessor comes back under a new name;
 *   - only a first appearance takes the release's declared cells.
 */
export interface AdoptedCellsRequest {
  /** The published entry of the item's capability. */
  readonly entry: CatalogSnapshotEntry;
  /** Every revision of the tenant's roles; the role's own history decides what it ever held. */
  readonly history: readonly RoleRevision[];
  readonly item: AccessChangeItem;
  readonly role: RoleWithRevision;
}

const carriedFrom = (request: AdoptedCellsRequest, predecessors: ReadonlySet<string>): readonly Cell[] => {
  const carried = new Map<string, Cell>();
  for (const cell of request.role.revision.cells) {
    const successor = { ...cell, capabilityKey: request.entry.key };
    if (predecessors.has(cell.capabilityKey) && declarationHolds(request.entry, successor)) {
      carried.set(cellSlotKey(successor), successor);
    }
  }
  return [...carried.values()];
};

/** Whether the Role holds the key now or held it in any earlier revision of its own. */
export const everHeld = (role: RoleWithRevision, history: readonly RoleRevision[], capabilityKey: string): boolean =>
  [role.revision, ...history.filter(({ roleId }) => roleId === role.role.id)].some((revision) =>
    revision.cells.some((cell) => cell.capabilityKey === capabilityKey),
  );

/** Every key this capability descends from, so a split of a split still answers for its first parent. */
const ancestorsOf = (
  entry: CatalogSnapshotEntry,
  item: AccessChangeItem,
  releases: readonly CatalogSnapshot[],
): ReadonlySet<CapabilityKey> => {
  const ancestors = new Set([...item.lineageFrom, ...lineageParents(entry)]);
  // A Set also visits what is added while it is iterated.
  for (const key of ancestors) {
    for (const earlier of releases.flatMap(({ entries }) => entries.filter((one) => one.key === key))) {
      for (const parent of lineageParents(earlier)) {
        ancestors.add(parent);
      }
    }
  }
  return ancestors;
};

/**
 * Whether a person may state this Role's first grant of a split or risk-changed capability: the Role never
 * held it or anything it descends from, so there is nothing to carry and nothing a person took away (#2252 Q1).
 */
export const takesFirstGrant = ({
  entry,
  history,
  item,
  releases,
  role,
}: AdoptedCellsRequest & { readonly releases: readonly CatalogSnapshot[] }): boolean =>
  (item.kind === 'split' || item.kind === 'risk_changed') &&
  ![entry.key, ...ancestorsOf(entry, item, releases)].some((key) => everHeld(role, history, key));

/**
 * The cells of one adoption in one role. `declared` produces the release's own cells and may refuse,
 * so a capability a person has to choose a record scope for is never adopted blind.
 */
export const adoptedCellsOf = <Failure>(
  request: AdoptedCellsRequest,
  declared: () => Result.Result<readonly Cell[], Failure>,
): Result.Result<readonly Cell[], Failure> => {
  const { entry, history, item, role } = request;
  if (item.kind === 'declaration_changed' || everHeld(role, history, entry.key)) {
    return Result.succeed([]);
  }
  // A rename that raised the risk or widened the surface is listed as a risk change without a lineage
  // of its own, so the predecessor is read from the entry.
  const riskChanged = item.kind === 'risk_changed';
  const predecessors = riskChanged ? lineageParents(entry) : item.lineageFrom;
  if (predecessors.length > 0) {
    return Result.succeed(carriedFrom(request, new Set<string>(predecessors)));
  }
  return riskChanged ? Result.succeed([]) : declared();
};

/** Whether adopting a split or risk change without a choice carries this Role's own grant over. */
export const carriesPredecessor = (request: AdoptedCellsRequest): boolean =>
  (request.item.kind === 'split' || request.item.kind === 'risk_changed') &&
  Result.getOrElse(
    adoptedCellsOf(request, () => Result.succeed<readonly Cell[]>([])),
    (): readonly Cell[] => [],
  ).length > 0;
