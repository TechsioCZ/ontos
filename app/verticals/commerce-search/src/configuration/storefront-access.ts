import type {
  ListAccessClause,
  ListAccessClauseGroup,
  ListAccessCondition,
  ListAccessPredicate,
} from '@app/core-runtime/access/decision/list-access';
import { Match, Option } from 'effect';

import type { ConfigurationTarget } from '../../shared/configuration/policy.ts';

/**
 * The record target of a per-shop Search grant: one Storefront is the record that record-scoped Search
 * capabilities name (O9, #1771).
 */
export const storefrontAccessTarget = (storefrontAppId: string) => ({
  moduleKey: 'commerce.search',
  recordKey: storefrontAppId,
});

/** The rows a list read may answer, derived from the owner's list predicate nothing else. */
export type StorefrontRowAccess =
  | { readonly kind: 'EVERY_ROW' }
  | { readonly kind: 'STOREFRONTS'; readonly storefrontAppIds: readonly string[] };

const isAllInScope = (condition: ListAccessCondition): boolean =>
  Match.value(condition).pipe(
    Match.tag('AllInScope', () => true),
    Match.orElse(() => false),
  );

/** The keys one condition admits; a condition of another tag names no record target. */
const conditionKeys = (condition: ListAccessCondition): Option.Option<ReadonlySet<string>> =>
  Match.value(condition).pipe(
    Match.tag('RecordKeyIn', ({ recordKeys }) => Option.some(new Set<string>(recordKeys))),
    Match.orElse(() => Option.none<ReadonlySet<string>>()),
  );

/** The set of keys one AND clause admits: its RecordKeyIn lists' intersection, or nothing usable. */
const clauseStorefronts = (clause: ListAccessClause): readonly string[] | undefined => {
  let intersection: readonly string[] | undefined;
  for (const condition of clause.conditions) {
    const keys = conditionKeys(condition);
    if (Option.isNone(keys)) {
      return undefined;
    }
    intersection = intersection === undefined ? [...keys.value] : intersection.filter((key) => keys.value.has(key));
  }
  return intersection;
};

type ResolvedGroup =
  | { readonly constrained: false }
  | { readonly constrained: true; readonly storefrontAppIds: readonly string[] };

const resolveGroup = (group: ListAccessClauseGroup): ResolvedGroup => {
  if (group.clauses.some((clause) => clause.conditions.every(isAllInScope))) {
    return { constrained: false };
  }
  const keys = new Set<string>();
  for (const clause of group.clauses) {
    for (const key of clauseStorefronts(clause) ?? []) {
      keys.add(key);
    }
  }
  return { constrained: true, storefrontAppIds: [...keys] };
};

/**
 * The rows a list read may answer. A missing predicate fails closed to no rows; a predicate with no
 * groups reaches every row of the scope; otherwise each group constrains the rows to the union of its
 * clauses' RecordKeyIn intersections and the groups intersect.
 */
export const storefrontRowAccess = (listAccess: ListAccessPredicate | undefined): StorefrontRowAccess => {
  if (listAccess === undefined) {
    return { kind: 'STOREFRONTS', storefrontAppIds: [] };
  }
  if (listAccess.groups.length === 0) {
    return { kind: 'EVERY_ROW' };
  }
  const resolved: ResolvedGroup[] = [];
  for (const group of listAccess.groups) {
    resolved.push(resolveGroup(group));
  }
  const sets: Set<string>[] = [];
  for (const group of resolved) {
    if (group.constrained) {
      sets.push(new Set(group.storefrontAppIds));
    }
  }
  const [first, ...rest] = sets;
  if (first === undefined) {
    return { kind: 'EVERY_ROW' };
  }
  for (const keys of rest) {
    for (const key of first) {
      if (!keys.has(key)) {
        first.delete(key);
      }
    }
  }
  return { kind: 'STOREFRONTS', storefrontAppIds: [...first] };
};

/** Whether one stored configuration target belongs to the rows this read may answer. */
export const configurationTargetVisible = (target: ConfigurationTarget, access: StorefrontRowAccess): boolean => {
  if (access.kind === 'EVERY_ROW') {
    return true;
  }
  return target.kind === 'STOREFRONT' && access.storefrontAppIds.includes(target.storefrontAppId);
};
