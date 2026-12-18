import { sameOperation, widensSurface } from '../changes/catalog-diff.ts';
import { declarationHolds } from '../changes/targets.ts';
import type { CapabilityKey } from '../ids.ts';
import type { CatalogSnapshotEntry, Cell } from '../model.ts';
import { cellSlotKey } from '../model.ts';

/**
 * Private history on the immutable revision, never accepted on a Cell input. The gateway may
 * read revisions but has no authority to read a tenant's admin decision log.
 */
export interface StoredRoleCell extends Cell {
  readonly acceptedDecision?: string;
  readonly undoneDecision?: string;
}

export const configuredCell = ({ acceptedDecision: _a, undoneDecision: _u, ...cell }: StoredRoleCell): Cell => cell;

interface Revision {
  readonly catalogSnapshotId: string;
  readonly cellsJson: readonly StoredRoleCell[];
  readonly revision: number;
  readonly roleId: string;
}

/** Walk backwards only as far as the continuous grant. A missing slot ends its lineage. */
export const releaseForCell = (history: readonly Revision[], head: Revision, cell: Cell): string | undefined => {
  const slot = cellSlotKey(cell);
  const undone = new Set<string>();
  let pin: string | undefined;
  let next = head.revision;
  for (const revision of history) {
    if (revision.roleId !== head.roleId || revision.revision > head.revision) {
      continue;
    }
    if (revision.revision !== next) {
      return undefined;
    }
    next -= 1;
    const held = revision.cellsJson.find((candidate) => cellSlotKey(candidate) === slot);
    if (held === undefined) {
      return pin;
    }
    if (held.undoneDecision !== undefined) {
      undone.add(held.undoneDecision);
    }
    pin = revision.catalogSnapshotId;
    if (held.acceptedDecision !== undefined && !undone.has(held.acceptedDecision)) {
      return pin;
    }
  }
  return next === 0 ? pin : undefined;
};

export interface CellMeaning {
  readonly continuousFields?: readonly string[];
  readonly current: CatalogSnapshotEntry;
  readonly pinned: CatalogSnapshotEntry;
}

interface Release {
  readonly catalogSnapshotId: string;
  readonly entryJson: CatalogSnapshotEntry | null;
}

/**
 * Walk backwards from a requested key. A rename edge exists only at the boundary where
 * its predecessor disappears and the successor first appears. Later declarations need
 * not repeat the lineage. A gap without proof ends the walk.
 */
export const releaseLineages = (
  releases: ReadonlyMap<string, ReadonlyMap<string, CatalogSnapshotEntry>>,
  requested: CapabilityKey,
): ReadonlyMap<CapabilityKey, readonly Release[]> => {
  const paths = new Map<CapabilityKey, readonly Release[]>();
  let active = new Map<CapabilityKey, Release[]>([[requested, []]]);
  const newestFirst = [...releases].toReversed();
  for (const [index, [catalogSnapshotId, entries]] of newestFirst.entries()) {
    const previous = newestFirst[index + 1]?.[1];
    const next = new Map<CapabilityKey, Release[]>();
    for (const [key, history] of active) {
      const current = entries.get(key);
      if (current === undefined) {
        continue;
      }
      history.push({ catalogSnapshotId, entryJson: current });
      if (previous?.has(key) === true) {
        next.set(key, history);
      } else {
        paths.set(key, history.toReversed());
        for (const predecessor of current.lineage?.renamedFrom ?? []) {
          if (!entries.has(predecessor) && previous?.has(predecessor) === true && !paths.has(predecessor)) {
            next.set(predecessor, [...history]);
          }
        }
      }
    }
    active = next;
  }
  return paths;
};

/**
 * Inspect the complete publication interval. An absent key (including remove then reintroduce)
 * breaks continuity. A mode or selector change can preserve this exact cell, but an opaque owner
 * change, another parent or another amount input cannot. Field paths are intersected per request.
 */
export const effectiveDeclaration = (
  releases: readonly Release[],
  pin: string | undefined,
  cell: Cell,
): CellMeaning | undefined => {
  const start = releases.findIndex((release) => release.catalogSnapshotId === pin);
  const pinned = releases[start]?.entryJson;
  if (pinned === null || pinned === undefined || pinned.key !== cell.capabilityKey || !declarationHolds(pinned, cell)) {
    return undefined;
  }
  let current = pinned;
  let continuousFields: readonly string[] = pinned.fields ?? [];
  for (const { entryJson: successor } of releases.slice(start + 1)) {
    if (successor === null || !sameOperation(pinned, successor) || !declarationHolds(successor, cell)) {
      return undefined;
    }
    if (
      successor.key !== current.key &&
      (successor.lineage?.renamedFrom?.includes(current.key) !== true ||
        successor.lineage.splitFrom !== undefined ||
        widensSurface(successor, [current]))
    ) {
      return undefined;
    }
    const declared = new Set(successor.fields);
    continuousFields = continuousFields.filter((path) => declared.has(path));
    current = successor;
  }
  return { continuousFields, current, pinned };
};
