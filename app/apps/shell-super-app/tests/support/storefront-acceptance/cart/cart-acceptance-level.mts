import { VERDICT_ORDER } from './cart-acceptance-model.mts';
import type { PartResult, PartRole, PartSpec, Verdict } from './cart-acceptance-model.mts';

/*
 * The level model of the E29 Cart acceptance (#1915; product-owner decision H9a). The verdict of a step is taken from
 * the composed run at the level of the step: the browser or composed part that drives the real services. A part with a
 * scripted neighbour (the Cart owner on PostgreSQL with scripted owners, the D24 edge with every owner scripted) is
 * lower-level supporting evidence: it is listed, and a failure of it still fails the step, but it never gives a PASS
 * and it never takes one away.
 */

export const worstOf = (verdicts: readonly Verdict[]): Verdict =>
  VERDICT_ORDER.find((one) => verdicts.includes(one)) ?? 'NOT_RUN';

/** The role of a part of the plan: only a tests part can be supporting, and it is when a neighbour is scripted. */
export const roleOf = (part: PartSpec): PartRole => {
  if (part.kind !== 'tests') {
    return 'DECISIVE';
  }
  return part.role ?? (part.substitutes.length > 0 ? 'SUPPORTING' : 'DECISIVE');
};

/**
 * The verdict of a step from its judged parts. A supporting FAIL fails the step; otherwise the decisive parts decide,
 * with the usual order FAIL, BLOCKED_UPSTREAM, NOT_RUN, SUBSTITUTED, PASS. A step with no decisive part has no verdict
 * at its own level: NOT_RUN. Any substitute listed by a decisive part makes the step SUBSTITUTED, never a PASS.
 */
export const stepVerdictOf = (parts: readonly PartResult[]): Verdict => {
  if (parts.some(({ role, verdict }) => role === 'SUPPORTING' && verdict === 'FAIL')) {
    return 'FAIL';
  }
  const decisive = parts.filter(({ role }) => role === 'DECISIVE');
  return decisive.length === 0 ? 'NOT_RUN' : worstOf(decisive.map(({ verdict }) => verdict));
};
