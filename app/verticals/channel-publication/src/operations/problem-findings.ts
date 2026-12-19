import { Schema } from 'effect';

import { canonicalKey } from '../domain/identifiers.ts';
import { selectionPartOfKey } from '../domain/items.ts';
import type { BuildReport, ReportList } from '../ports/output-builder.ts';
import { fieldNoteGuidance, guidanceOf, unmatchedRuleGuidance } from './guidance.ts';

/*
 * The entries of one build report as findings of one shape (#1742): which item, under which reason, and whether that
 * reason keeps the item out of the file. A note on a field and a setting that names no offer keep nothing out.
 */

export const FindingEffectSchema = Schema.Literals(['HELD_BACK', 'NOTE', 'SETTING']);
export type FindingEffect = typeof FindingEffectSchema.Type;

export interface Finding {
  readonly detail?: string;
  readonly effect: FindingEffect;
  /** The fact of the item an owner found absent, when the reason is about one. */
  readonly fact?: string;
  readonly itemKey: string;
  readonly list: ReportList;
  readonly reason: string;
}

/** The reasons whose detail starts with the name of the fact, as `FACT: owner reason`. */
const NAMES_A_FACT: ReadonlySet<string> = new Set(['LINK_REFUSED', 'OWNER_ABSENT']);

const factOf = (reason: string, detail: string | undefined): string | undefined =>
  NAMES_A_FACT.has(reason) ? detail?.split(':', 1)[0] : undefined;

export const FINDING_LISTS = [
  ['ineligible', 'HELD_BACK'],
  ['missing', 'HELD_BACK'],
  ['withheld', 'HELD_BACK'],
  ['collisions', 'HELD_BACK'],
  ['fieldNotes', 'NOTE'],
  ['withoutLastmod', 'NOTE'],
  ['unmatchedRules', 'SETTING'],
] as const satisfies readonly (readonly [ReportList, FindingEffect])[];

export const HELD_BACK_LISTS = ['ineligible', 'missing', 'withheld', 'collisions'] as const;

const EFFECT_OF = new Map<ReportList, FindingEffect>(FINDING_LISTS);

/** One entry of a list as a finding. */
export const findingOf = ({
  detail,
  key,
  list,
  reason,
}: {
  readonly detail?: string | undefined;
  readonly key: string;
  readonly list: ReportList;
  readonly reason: string;
}): Finding => {
  const fact = factOf(reason, detail);
  const finding = { effect: EFFECT_OF.get(list) ?? 'HELD_BACK', itemKey: key, list, reason };
  const detailed = detail === undefined ? finding : { ...finding, detail };
  return fact === undefined ? detailed : { ...detailed, fact };
};

/** A held-back item whose reason says a disclosure ended or the Tenant took it out, not that an owner was unsure. */
export const isWithdrawnByOwner = ({ detail, reason }: Pick<Finding, 'detail' | 'reason'>): boolean =>
  reason === 'TENANT_EXCLUDED' ||
  reason === 'CONFIGURATION_NOT_SELECTED' ||
  (reason === 'OWNER_ABSENT' && detail?.startsWith('DISCLOSURE:') === true);

export const findingsOf = (report: BuildReport): readonly Finding[] =>
  FINDING_LISTS.flatMap(([list]) => (report[list] ?? []).map((note) => findingOf({ ...note, list })));

/**
 * A Tenant rule is read as it stands now, not as the observed attempt met it: a finding of a rule since taken back, or
 * of a selection since made, says nothing any more.
 */
export const standingFindings = (
  findings: readonly Finding[],
  activeRules: readonly { readonly kind: string; readonly subjectKey: string }[],
): readonly Finding[] => {
  const active = new Set(activeRules.map(({ kind, subjectKey }) => canonicalKey(kind, subjectKey)));
  const holds = (kind: string, itemKey: string) => active.has(canonicalKey(kind, itemKey));
  return findings.filter(({ effect, itemKey, reason }) => {
    if (effect === 'SETTING') {
      return holds(reason, itemKey);
    }
    if (reason === 'TENANT_EXCLUDED') {
      return holds('EXCLUSION', selectionPartOfKey(itemKey));
    }
    return reason !== 'CONFIGURATION_NOT_SELECTED' || !holds('PRODUCT_CONFIGURATION_SELECTION', itemKey);
  });
};

/** A setting's reason is the kind of rule and a field note's is the field, so neither is a reason code of a build. */
export const findingGuidance = ({ detail, effect, fact, list, reason }: Finding) => {
  if (effect === 'SETTING') {
    return unmatchedRuleGuidance;
  }
  return list === 'fieldNotes' ? fieldNoteGuidance(reason, detail) : guidanceOf(reason, fact);
};
