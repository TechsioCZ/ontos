import { Match, Option, Schema } from 'effect';

import type { AccessDecision } from '../decision/contract.ts';
import type { ListAccessResolution } from '../decision/engine.ts';
import type { ListAccessCondition, ListAccessPredicate } from '../decision/list-access.ts';
import type { ListGateInput } from './contract.ts';
import { ALLOW_ACTOR_IDENTITY } from './decisions.ts';

/**
 * The row dimensions Core Access evaluates in a list predicate: exactly the columns of the owner's
 * `ListRowProjection` (record key, assignee, entrustee, teams, governed amount). A predicate never
 * names anything else, so a unit whose complete visibility needs another fact cannot be listed from
 * its projection at all (F-3).
 *
 * The list is the staff visibility vocabulary of Core Search (`CORE_SEARCH_STAFF_VISIBILITY_DIMENSIONS`
 * in search/foundation/contracts.ts) without `legal-entity`: the company is carried by the gate's
 * scope and `legalEntityScope`, never by a row predicate. It is spelled out here rather than imported
 * because search depends on access, never the reverse.
 */
export const LIST_ACCESS_DIMENSIONS = ['amount', 'assigned', 'entrusted', 'record-key', 'team'] as const;
export const ListAccessDimensionSchema = Schema.Literals(LIST_ACCESS_DIMENSIONS);
export type ListAccessDimension = typeof ListAccessDimensionSchema.Type;

/**
 * One unit of a batched list question: its own carrier, scope and company scope exactly as `list`
 * takes them, and the row dimensions the unit's entries project. A dimension the unit does not
 * project is SQL NULL on every one of its rows.
 */
export interface ListManyInput extends ListGateInput {
  readonly projectedDimensions: readonly ListAccessDimension[];
}

/**
 * A dimension a unit's answer cannot be evaluated in: a row dimension the unit does not project, or
 * `subject`, the marker of an identity admission. Core Access never evaluates the subject a delegated
 * call acts for; the owner filters such a unit by that subject itself (D6).
 */
export type UnitListUnsupportedDimension = ListAccessDimension | 'subject';

/**
 * The answer for one unit. It admits exactly the rows `list` admits for that unit on its own, and
 * `decision` is the one `list` gives except for the two delegated refusals the batch seam takes
 * without evidence (`deny.actor_subject_invalid`, and `deny.scope_mismatch` for a company-required
 * unit asked without a company): where `list` cannot write their evidence it is UNAVAILABLE, while
 * this answer stays DENIED. Neither admits a row. Only the row filter is classified against what
 * the unit projects.
 *
 * - `predicate` is present exactly when the decision is ALLOWED by a grant or a bound workload AND
 *   every condition of the filter is on a projected dimension. It is the whole answer only for the
 *   dimensions Core Access evaluates (`LIST_ACCESS_DIMENSIONS`).
 * - `unsupportedDimensions` is the explicit marker of a filter the unit cannot evaluate: the decision
 *   admits rows, but the filter names dimensions the unit does not project, or the admission is an
 *   identity admission (`subject`) whose rows only the owner can narrow to the subject. The predicate
 *   is then withheld, because matching it against absent columns would silently hide rows the actor
 *   may see and dropping the condition would widen the answer. Such a unit is exact-lookup only or
 *   blocked with this reason; it is never listed as match-all.
 * - Neither: the decision admits no row (DENIED, NEEDS_APPROVAL or UNAVAILABLE) and the caller returns
 *   none.
 */
export interface UnitListAccess {
  readonly decision: AccessDecision;
  readonly predicate: Option.Option<ListAccessPredicate>;
  readonly unsupportedDimensions: readonly UnitListUnsupportedDimension[];
}

const dimensionOf = (condition: ListAccessCondition): readonly ListAccessDimension[] =>
  Match.value(condition).pipe(
    Match.tags({
      AllInScope: (): readonly ListAccessDimension[] => [],
      AmountWithinCeiling: (): readonly ListAccessDimension[] => ['amount'],
      AssignedTo: (): readonly ListAccessDimension[] => ['assigned'],
      EntrustedTo: (): readonly ListAccessDimension[] => ['entrusted'],
      RecordKeyIn: (): readonly ListAccessDimension[] => ['record-key'],
      TeamMemberOf: (): readonly ListAccessDimension[] => ['team'],
    }),
    Match.exhaustive,
  );

/** Every row dimension a predicate names, in the fixed order of `LIST_ACCESS_DIMENSIONS`. */
export const listAccessDimensionsOf = (predicate: ListAccessPredicate): readonly ListAccessDimension[] => {
  const named = new Set(
    predicate.groups.flatMap(({ clauses }) => clauses.flatMap(({ conditions }) => conditions.flatMap(dimensionOf))),
  );
  return LIST_ACCESS_DIMENSIONS.filter((dimension) => named.has(dimension));
};

/** One unit's list answer, classified against the dimensions the unit projects. */
export const unitListAccessOf = (
  listing: ListAccessResolution,
  projectedDimensions: readonly ListAccessDimension[],
): UnitListAccess => {
  const { decision, predicate } = listing;
  if (decision.outcome !== 'ALLOWED' || predicate === undefined) {
    return { decision, predicate: Option.none(), unsupportedDimensions: [] };
  }
  if (decision.reasons.some(({ code }) => code === ALLOW_ACTOR_IDENTITY)) {
    return { decision, predicate: Option.none(), unsupportedDimensions: ['subject'] };
  }
  const projected = new Set(projectedDimensions);
  const unsupportedDimensions = listAccessDimensionsOf(predicate).filter((dimension) => !projected.has(dimension));
  return {
    decision,
    predicate: unsupportedDimensions.length === 0 ? Option.some(predicate) : Option.none(),
    unsupportedDimensions,
  };
};
