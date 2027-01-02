import { Result } from 'effect';

import type { CapabilityKey } from '../ids.ts';
import type { AccessChangeKind, AccessRisk, CatalogSnapshot, CatalogSnapshotEntry, RecordSelector } from '../model.ts';
import { retiredKeysOf } from '../model.ts';
import { compareText, highestRisk } from './compare.ts';
import type { AccessChangesError } from './errors.ts';
import { accessChangesError } from './errors.ts';

/**
 * One change a release brought to the published catalog. `entry` is the operative descriptor:
 * the current one, or the previous one for a capability the release removed. Listing a draft
 * decides nothing and grants nothing; only an adoption decision does (guarantee 2).
 */
export interface CatalogChangeDraft {
  readonly capabilityKey: CapabilityKey;
  /**
   * Whether the release keeps the predecessor's cells usable across the rename without a decision
   * (§3 "renames keep access", D11). True only for a like-for-like rename: same risk and a surface
   * that is not wider. A carrying lane must read this flag and never carry on any other change.
   */
  readonly carriesCells: boolean;
  readonly entry: CatalogSnapshotEntry;
  readonly kind: AccessChangeKind;
  readonly lineageFrom: readonly CapabilityKey[];
  /** The risk the capability had before this release; null only for a first appearance. */
  readonly previousRisk: AccessRisk | null;
}

/** Every key a descriptor claims continuity from: a rename predecessor or a split parent (D11). */
export const lineageParents = <Key extends string>(entry: {
  readonly lineage?: { readonly renamedFrom?: readonly Key[]; readonly splitFrom?: Key } | undefined;
}): readonly Key[] => {
  const renamedFrom = entry.lineage?.renamedFrom ?? [];
  const { splitFrom } = entry.lineage ?? {};
  return splitFrom === undefined ? renamedFrom : [...renamedFrom, splitFrom];
};

const snapshotIndex = (snapshot: CatalogSnapshot): ReadonlyMap<CapabilityKey, CatalogSnapshotEntry> =>
  new Map(snapshot.entries.map((entry) => [entry.key, entry]));

/**
 * Lineage is the only continuity evidence a release gives Core, so its shape is checked before
 * anything is listed: a predecessor is never still declared, a rename stays one-to-one (D11c),
 * and one predecessor is never both renamed and split.
 */
const lineageIssue = (current: readonly CatalogSnapshotEntry[]): string | undefined => {
  const declared = new Set(current.map(({ key }) => key));
  const renameSuccessors = new Map<CapabilityKey, number>();
  const splitParents = new Set<CapabilityKey>();
  for (const entry of current) {
    for (const parent of entry.lineage?.renamedFrom ?? []) {
      if (declared.has(parent)) {
        return `${entry.key} is renamed from ${parent}, but ${parent} is still declared`;
      }
      renameSuccessors.set(parent, (renameSuccessors.get(parent) ?? 0) + 1);
    }
    const { splitFrom } = entry.lineage ?? {};
    if (splitFrom === undefined) {
      continue;
    }
    if (declared.has(splitFrom)) {
      return `${entry.key} is split from ${splitFrom}, but ${splitFrom} is still declared`;
    }
    splitParents.add(splitFrom);
  }
  for (const [parent, count] of renameSuccessors) {
    if (count > 1) {
      return `${parent} is renamed into ${count} successors; a rename is one-to-one`;
    }
  }
  for (const parent of splitParents) {
    if (renameSuccessors.has(parent)) {
      return `${parent} is both renamed and split`;
    }
  }
  return undefined;
};

/** A capability the previous snapshot declared and this one does not, and no successor claims. */
const isClaimedBySuccessor = (successors: ReadonlySet<CapabilityKey>, key: CapabilityKey): boolean =>
  successors.has(key);

const renamedParentsInWindow = (
  entry: CatalogSnapshotEntry,
  previous: ReadonlyMap<CapabilityKey, CatalogSnapshotEntry>,
): readonly CapabilityKey[] =>
  (entry.lineage?.renamedFrom ?? []).filter((key) => previous.has(key)).toSorted(compareText);

/**
 * A lineage parent outside both snapshots is a wider window, not a conflict: the capability is
 * simply new to the compared releases, and the release that introduced it already told its story.
 */
const splitParentInWindow = (
  entry: CatalogSnapshotEntry,
  previous: ReadonlyMap<CapabilityKey, CatalogSnapshotEntry>,
): CapabilityKey | undefined => {
  const { splitFrom } = entry.lineage ?? {};
  return splitFrom !== undefined && previous.has(splitFrom) ? splitFrom : undefined;
};

const previousRiskOf = (previous: ReadonlyMap<CapabilityKey, CatalogSnapshotEntry>, key: CapabilityKey): AccessRisk =>
  previous.get(key)?.risk ?? 'routine';

/** Every predecessor the window can see, captured before the successors are looked at. */
const predecessorEntries = (
  renames: readonly CapabilityKey[],
  previous: ReadonlyMap<CapabilityKey, CatalogSnapshotEntry>,
): readonly CatalogSnapshotEntry[] =>
  renames.flatMap((key) => {
    const entry = previous.get(key);
    return entry === undefined ? [] : [entry];
  });

/**
 * The record reach a declaration offers: a capability that names no selector is not record-scoped,
 * so its only reach is every record, exactly as the `all` selector reaches it.
 */
const predecessorSelectors = (entry: CatalogSnapshotEntry): readonly RecordSelector[] =>
  entry.selectors.length === 0 ? ['all'] : entry.selectors;

export const sameOperation = (left: CatalogSnapshotEntry, right: CatalogSnapshotEntry): boolean =>
  left.moduleKey === right.moduleKey &&
  left.kind === right.kind &&
  left.amountInput === right.amountInput &&
  left.fieldClass === right.fieldClass &&
  left.parentKey === right.parentKey &&
  left.ephemeral === right.ephemeral &&
  left.explicitGrantOnly === right.explicitGrantOnly &&
  left.meaningVersion === right.meaningVersion;

const hasAddition = (before: readonly string[], after: readonly string[]): boolean => {
  const prior = new Set(before);
  return after.some((value) => !prior.has(value));
};

/** A rename must not widen the grant of any individual predecessor. */
export const widensSurface = (entry: CatalogSnapshotEntry, predecessors: readonly CatalogSnapshotEntry[]): boolean =>
  predecessors.some(
    (before) =>
      before.risk !== entry.risk ||
      !sameOperation(before, entry) ||
      hasAddition(before.modes, entry.modes) ||
      hasAddition(predecessorSelectors(before), predecessorSelectors(entry)) ||
      hasAddition(before.fields ?? [], entry.fields ?? []),
  );

/**
 * A rename keeps its predecessor's access only when it is like-for-like (R2-M9, §3, D11): the same
 * risk and no wider surface. A successor that raises the risk or widens the surface is a change a
 * person has to decide on its own terms, so it is reported as `risk_changed` — the catalog entry
 * keeps the lineage evidence, while the item can never be mistaken for a rename that carries cells.
 * Anything that cannot carry reports the predecessor's own risk as `previousRisk`, so a raise or a
 * drop is visible instead of reading as a first appearance.
 */
const renameDraft = (
  entry: CatalogSnapshotEntry,
  renames: readonly CapabilityKey[],
  previous: ReadonlyMap<CapabilityKey, CatalogSnapshotEntry>,
): CatalogChangeDraft => {
  const predecessors = predecessorEntries(renames, previous);
  const previousRisk = highestRisk(predecessors.map((before) => before.risk)) ?? entry.risk;
  const carriesCells = previousRisk === entry.risk && !widensSurface(entry, predecessors);
  return carriesCells
    ? {
        capabilityKey: entry.key,
        carriesCells: true,
        entry,
        kind: 'renamed',
        lineageFrom: renames,
        previousRisk,
      }
    : {
        capabilityKey: entry.key,
        carriesCells: false,
        entry,
        kind: 'risk_changed',
        lineageFrom: [],
        previousRisk,
      };
};

const FIELD_SEPARATOR = '\u001F';

/**
 * What a capability means, apart from its risk and from where the editor lists it. Order of modes and
 * record scopes carries no meaning, so a reordered declaration is the same declaration.
 */
const declarationFacts = (entry: CatalogSnapshotEntry): string =>
  [
    entry.moduleKey,
    entry.meaningVersion ?? '',
    entry.kind,
    [...entry.modes].toSorted(compareText).join(','),
    [...entry.selectors].toSorted(compareText).join(','),
    entry.fieldClass ?? '',
    entry.amountInput ?? '',
    entry.parentKey ?? '',
    [...(entry.fields ?? [])].toSorted(compareText).join(','),
    entry.ephemeral === true ? 'ephemeral' : '',
    entry.explicitGrantOnly === true ? 'explicitGrantOnly' : '',
  ].join(FIELD_SEPARATOR);

/**
 * A release that did not record the administration admission says nothing about it, so only two recorded
 * answers can differ. It is compared here and not in `sameOperation`: it is structural and ends no grant.
 */
const sameDeclaration = (left: CatalogSnapshotEntry, right: CatalogSnapshotEntry): boolean =>
  declarationFacts(left) === declarationFacts(right) &&
  (left.admitsAdminSurface === undefined ||
    right.admitsAdminSurface === undefined ||
    left.admitsAdminSurface === right.admitsAdminSurface);

export const sameCatalogEffect = (left: CatalogSnapshotEntry, right: CatalogSnapshotEntry): boolean =>
  left.key === right.key && left.risk === right.risk && sameDeclaration(left, right);

/**
 * A capability both releases declare. A risk change and a change of meaning are separate items, so
 * neither one hides behind a decision taken on the other.
 */
const keptKeyDrafts = (entry: CatalogSnapshotEntry, before: CatalogSnapshotEntry): readonly CatalogChangeDraft[] => {
  const draft = (kind: 'declaration_changed' | 'risk_changed'): CatalogChangeDraft => ({
    capabilityKey: entry.key,
    carriesCells: false,
    entry,
    kind,
    lineageFrom: [],
    previousRisk: before.risk,
  });
  return [
    ...(sameDeclaration(before, entry) ? [] : [draft('declaration_changed')]),
    ...(before.risk === entry.risk ? [] : [draft('risk_changed')]),
  ];
};

const currentDrafts = (
  entry: CatalogSnapshotEntry,
  previous: ReadonlyMap<CapabilityKey, CatalogSnapshotEntry>,
): readonly CatalogChangeDraft[] => {
  const before = previous.get(entry.key);
  if (before !== undefined) {
    return keptKeyDrafts(entry, before);
  }
  const renames = renamedParentsInWindow(entry, previous);
  if (renames.length > 0) {
    return [renameDraft(entry, renames, previous)];
  }
  const splitFrom = splitParentInWindow(entry, previous);
  return [
    {
      capabilityKey: entry.key,
      carriesCells: false,
      entry,
      kind: splitFrom === undefined ? 'new' : 'split',
      lineageFrom: splitFrom === undefined ? [] : [splitFrom],
      previousRisk: splitFrom === undefined ? null : previousRiskOf(previous, splitFrom),
    },
  ];
};

const removedDraft = (
  entry: CatalogSnapshotEntry,
  successors: ReadonlySet<CapabilityKey>,
): CatalogChangeDraft | undefined =>
  isClaimedBySuccessor(successors, entry.key)
    ? undefined
    : {
        capabilityKey: entry.key,
        carriesCells: false,
        entry,
        kind: 'removed',
        lineageFrom: [],
        previousRisk: entry.risk,
      };

const draftOrder = (left: CatalogChangeDraft, right: CatalogChangeDraft): number =>
  compareText(left.capabilityKey, right.capabilityKey) || compareText(left.kind, right.kind);

/**
 * The Novinky source: what a published release brought, as new, renamed, split, removed, risk-changed
 * and declaration-changed capabilities. Both snapshots are published by definition (O1), so a descriptor a
 * module has not published can never become an item here.
 */
export const diffCatalogSnapshots = (
  previous: CatalogSnapshot,
  current: CatalogSnapshot,
): Result.Result<readonly CatalogChangeDraft[], AccessChangesError> => {
  const conflict = lineageIssue(current.entries);
  if (conflict !== undefined) {
    return Result.fail(accessChangesError('access_changes_lineage_conflict', conflict));
  }
  const previousIndex = snapshotIndex(previous);
  const currentIndex = snapshotIndex(current);
  const retired = retiredKeysOf(current);
  const successors = new Set(current.entries.flatMap((entry) => lineageParents(entry)));
  const drafts = [
    ...current.entries
      .toSorted((left, right) => compareText(left.key, right.key))
      .flatMap((entry) => currentDrafts(entry, previousIndex)),
    ...previous.entries
      .toSorted((left, right) => compareText(left.key, right.key))
      .flatMap((entry) => {
        const draft =
          currentIndex.has(entry.key) || retired.has(entry.key) ? undefined : removedDraft(entry, successors);
        return draft === undefined ? [] : [draft];
      }),
  ];
  return Result.succeed(Object.freeze(drafts.toSorted(draftOrder)));
};
