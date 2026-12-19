import { AccessKeySchema } from '../../authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../authorization/access-declaration.ts';
import { AccessDecisionUnavailable } from '../decision/errors.ts';
import { decisionReason } from '../decision/contract.ts';
import type { AccessDecision } from '../decision/contract.ts';
import type { CatalogSnapshotEntry } from '../model.ts';

/*
 * What field redaction governs follows the PUBLISHED release, never the deploy alone (T1-2).
 *
 * A field group grants nothing by itself: a caller holding its capability reads the paths, a caller
 * without it has them projected out. So the paths a group names decide who sees a field, and the code
 * descriptor changes them on deploy. A path REMOVED from a group, or MOVED to another one, would then
 * widen access for people who never reviewed it, before the release that tells the tenant exists.
 *
 * Govern the intersection of deployed and published paths with the actor's reviewed
 * pin. A path absent from both today's descriptor and the current release must remain
 * dark if a historical release protected it and no current group has taken it over.
 */

/** What this seam reads of one entry of the newest release. */
export type ReleasedFieldEntry = Pick<
  CatalogSnapshotEntry,
  | 'fieldClass'
  | 'fields'
  | 'key'
  | 'kind'
  | 'lineage'
  | 'modes'
  | 'parentKey'
  | 'placement'
  | 'risk'
  | 'searchAliasesRecorded'
>;

// Internal metadata survives the per-path and per-class object spreads. No owner key
// is reserved, extended, or interpreted as evidence that a path is pending.
const pendingRelease = Symbol('pendingRelease');
export const isPendingFieldGroup = (group: AccessFieldGroup): boolean => pendingRelease in group;

// A release published before alias bindings were recorded names paths only (#2251 C1): a staff Search
// field could have been gated by this group in a registration alone, so its absence proves nothing.
const unrecordedSearchAliases = Symbol('unrecordedSearchAliases');
export const hasUnrecordedSearchAliases = (group: AccessFieldGroup): boolean => unrecordedSearchAliases in group;

export const lacksAliasRecord = (entry: ReleasedFieldEntry): boolean =>
  entry.kind === 'field_read' && entry.searchAliasesRecorded !== true;

export const markUnrecorded = (
  groups: readonly AccessFieldGroup[],
  unrecorded: ReadonlySet<string>,
): readonly AccessFieldGroup[] =>
  groups.map((group) =>
    unrecorded.has(group.key) ? Object.freeze({ ...group, [unrecordedSearchAliases]: true }) : group,
  );

export const pendingFieldDecision: AccessDecision = {
  evidence: [],
  outcome: 'DENIED',
  reasons: [decisionReason('deny.insufficient_grant')],
  selectors: [],
};

/** This parent's legacy publication cannot be interpreted. Other parents remain usable. */
export const unknownReleasedFieldPaths = (): AccessDecisionUnavailable =>
  new AccessDecisionUnavailable({
    reason: 'Historical field paths are unknown for this parent',
    unknownFieldMapping: true,
  });

/** A group the release still names under this parent and the deploy no longer declares: its paths stay dark. */
export const deletedGroup = (
  entry: ReleasedFieldEntry,
  fields: readonly string[] | undefined = entry.fields,
): readonly AccessFieldGroup[] => {
  const { fieldClass, kind, modes, placement, risk } = entry;
  if (fields === undefined || (kind !== 'field_read' && kind !== 'field_write')) {
    return [];
  }
  return [
    Object.freeze({
      fieldClass: fieldClass ?? 'unclassified',
      fields,
      key: AccessKeySchema.make(entry.key),
      kind,
      modes,
      [pendingRelease]: true,
      placement,
      risk,
      selectors: [],
    }),
  ];
};

/** One declared group beside what the release names for its key. */
const governedGroup = (group: AccessFieldGroup, named: readonly string[]): readonly AccessFieldGroup[] => {
  const declared = new Set(group.fields);
  const releasedPaths = new Set(named);
  const extra = named.filter((path) => !declared.has(path));
  const pending = group.fields.filter((path) => !releasedPaths.has(path));
  if (extra.length === 0 && pending.length === 0) {
    return [group];
  }
  const governed = Object.freeze({
    ...group,
    fields: Object.freeze([...group.fields.filter((path) => releasedPaths.has(path)), ...extra]),
  });
  return pending.length === 0
    ? [governed]
    : [
        ...(governed.fields.length === 0 ? [] : [governed]),
        Object.freeze({
          ...group,
          fields: Object.freeze(pending),
          [pendingRelease]: true,
        }),
      ];
};

/**
 * The groups to govern: each declared group with the paths the published release also governs, and each
 * group of this parent the release names and the code deleted. A group the release knows keeps back, for
 * every caller, a path the code added and the release does not name. Pending paths are denied
 * independently of any grant the caller might have on the same key.
 */
export const governedFieldGroups = (
  parentKey: string,
  groups: readonly AccessFieldGroup[],
  released: readonly ReleasedFieldEntry[],
): readonly AccessFieldGroup[] => {
  const byKey = new Map<string, ReleasedFieldEntry>(released.map((entry) => [entry.key, entry]));
  const declaredKeys = new Set<string>(groups.map(({ key }) => key));
  return markUnrecorded(
    [
      ...groups.flatMap((group) => {
        const named = byKey.get(group.key);
        return governedGroup(group, named?.parentKey === parentKey ? (named.fields ?? []) : []);
      }),
      ...released.flatMap((entry) =>
        entry.parentKey === parentKey && !declaredKeys.has(entry.key) ? deletedGroup(entry) : [],
      ),
    ],
    new Set(released.flatMap((entry) => (entry.parentKey === parentKey && lacksAliasRecord(entry) ? [entry.key] : []))),
  );
};

// Read redaction and write refusal operate on paths. A newly added path in a held
// group must not withhold the other paths its holder already reviewed.
export const individualFieldPaths = (groups: readonly AccessFieldGroup[]): readonly AccessFieldGroup[] =>
  groups.flatMap((group) => group.fields.map((path) => ({ ...group, fields: [path] })));
