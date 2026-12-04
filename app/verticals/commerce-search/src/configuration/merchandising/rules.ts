import { compareCoreSearchText } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';

import {
  MAX_MERCHANDISING_PINS,
  MerchandisingRulesSchema,
  normalizeMerchandisingConditionText,
} from '../../../shared/configuration/merchandising.ts';
import type { MerchandisingRule } from '../../../shared/configuration/merchandising.ts';

export { MAX_MERCHANDISING_PINS, MerchandisingRuleSchema } from '../../../shared/configuration/merchandising.ts';
export type { MerchandisingRule, MerchandisingTermSelector } from '../../../shared/configuration/merchandising.ts';

const PIN = 'PIN';
const PRODUCT = 'PRODUCT';
const BRAND = 'BRAND';
export const MAX_MERCHANDISING_ADJUSTMENTS = 64;

export class MerchandisingRejected extends Schema.TaggedError<MerchandisingRejected>()('MerchandisingRejected', {
  cause: Schema.optionalKey(Schema.Unknown),
  reason: Schema.Literals([
    'INVALID_RULES',
    'FOREIGN_SELECTOR',
    'PIN_CONFLICT',
    'ADJUSTMENT_LIMIT',
    'INVALID_ADJUSTMENT',
    'OPPOSING_SELECTORS',
    'TENANT_MISMATCH',
  ]),
}) {}

const conditionKey = (condition: NonNullable<MerchandisingRule['condition']>): string =>
  `${condition.languageTag}:${normalizeMerchandisingConditionText(condition.manuallyAuthoredText)}`;
const periodsOverlap = (left: MerchandisingRule, right: MerchandisingRule): boolean =>
  (left.startsAt ?? 0) < (right.endsAt ?? Number.POSITIVE_INFINITY) &&
  (right.startsAt ?? 0) < (left.endsAt ?? Number.POSITIVE_INFINITY);
const conditionsOverlap = (left: MerchandisingRule, right: MerchandisingRule): boolean =>
  left.condition === undefined ||
  right.condition === undefined ||
  conditionKey(left.condition) === conditionKey(right.condition);
const pinConflict = (rules: readonly MerchandisingRule[]): boolean =>
  rules.some(
    (left, index) =>
      left.kind === PIN &&
      rules
        .slice(index + 1)
        .some(
          (right) =>
            right.kind === PIN &&
            left.position === right.position &&
            left.priority === right.priority &&
            periodsOverlap(left, right) &&
            conditionsOverlap(left, right),
        ),
  );
const selectorKey = ({ kind, ref }: MerchandisingRule['selector']): string =>
  `${kind}:${ref.tenantId}:${ref.resourceId}`;

/** Highest priority wins per selector, including pins vs. score adjustments on a Product. */
export const resolveMerchandisingRules = (rules: readonly MerchandisingRule[]): readonly MerchandisingRule[] => {
  const selectors = new Set<string>();
  return rules
    .toSorted((left, right) => right.priority - left.priority || compareCoreSearchText(left.id, right.id))
    .filter((rule) => {
      const key = selectorKey(rule.selector);
      if (selectors.has(key)) {
        return false;
      }
      selectors.add(key);
      return true;
    });
};
const applicableAt = (
  rules: readonly MerchandisingRule[],
  instant: number,
  queryKey?: string,
): readonly MerchandisingRule[] =>
  rules.filter(
    (rule) =>
      (rule.startsAt ?? 0) <= instant &&
      instant < (rule.endsAt ?? Number.POSITIVE_INFINITY) &&
      (rule.condition === undefined || conditionKey(rule.condition) === queryKey),
  );

/** Only trusted operation time and the actual admitted language are supplied by the query pipeline. */
export const applicableMerchandisingRules = ({
  instant,
  languageTag,
  query,
  rules,
}: {
  readonly instant: number;
  readonly languageTag: string;
  readonly query?: string | undefined;
  readonly rules: readonly MerchandisingRule[];
}): readonly MerchandisingRule[] =>
  resolveMerchandisingRules(
    applicableAt(
      rules,
      instant,
      query === undefined ? undefined : conditionKey({ languageTag, manuallyAuthoredText: query }),
    ),
  );

// Effective winners already have distinct selector keys. Products and assigned brands are
// single-valued; categories can overlap, including through ancestor membership.
const selectorsMayOverlap = (left: MerchandisingRule['selector'], right: MerchandisingRule['selector']): boolean =>
  left.kind !== right.kind || (left.kind !== PRODUCT && left.kind !== BRAND);

const effectiveSetRejection = (rules: readonly MerchandisingRule[]): MerchandisingRejected['reason'] | undefined => {
  const winners = resolveMerchandisingRules(rules);
  if (
    winners.length > MAX_MERCHANDISING_ADJUSTMENTS ||
    winners.filter(({ kind }) => kind === PIN).length > MAX_MERCHANDISING_PINS
  ) {
    return 'ADJUSTMENT_LIMIT';
  }
  const boosts = winners.filter(({ kind }) => kind === 'BOOST');
  const buries = winners.filter(({ kind }) => kind === 'BURY');
  if (boosts.some((boost) => buries.some((bury) => selectorsMayOverlap(boost.selector, bury.selector)))) {
    return 'OPPOSING_SELECTORS';
  }
  return undefined;
};

/** Period boundaries and whole-query equivalence classes cover every possible effective rule set. */
const findEffectiveSetRejection = (
  rules: readonly MerchandisingRule[],
): MerchandisingRejected['reason'] | undefined => {
  const byCondition = new Map<string, MerchandisingRule[]>();
  const unconditional: MerchandisingRule[] = [];
  for (const rule of rules) {
    if (rule.condition === undefined) {
      unconditional.push(rule);
      continue;
    }
    const key = conditionKey(rule.condition);
    const group = byCondition.get(key);
    if (group === undefined) {
      byCondition.set(key, [rule]);
    } else {
      group.push(rule);
    }
  }
  for (const candidates of [unconditional, ...[...byCondition.values()].map((group) => [...unconditional, ...group])]) {
    const instants = new Set([
      0,
      ...candidates.flatMap(({ endsAt, startsAt }) => [startsAt, endsAt].filter((value) => value !== undefined)),
    ]);
    for (const instant of instants) {
      const active = candidates.filter(
        ({ endsAt, startsAt }) => (startsAt ?? 0) <= instant && instant < (endsAt ?? Number.POSITIVE_INFINITY),
      );
      const rejection = effectiveSetRejection(active);
      if (rejection !== undefined) {
        return rejection;
      }
    }
  }
  return undefined;
};

const validatedRuleSet = Symbol('ValidatedMerchandisingRuleSet');
export interface ValidatedMerchandisingRuleSet {
  readonly rules: readonly MerchandisingRule[];
  readonly tenantId: string;
  readonly [validatedRuleSet]: true;
}

const freezeRule = (rule: MerchandisingRule): MerchandisingRule => {
  const copy = structuredClone(rule);
  if (copy.condition !== undefined) {
    Object.freeze(copy.condition);
  }
  Object.freeze(copy.selector.ref);
  Object.freeze(copy.selector);
  return Object.freeze(copy);
};

/** Strict draft/effective validation, including future collisions and Core's per-query budget. */
export const validateMerchandising = Effect.fn('CommerceSearch.validateMerchandising')(function* validateMerchandising({
  rules,
  tenantId,
}: {
  readonly rules: unknown;
  readonly tenantId: string;
}) {
  const decoded = yield* Schema.decodeUnknownEffect(MerchandisingRulesSchema, { onExcessProperty: 'error' })(
    rules,
  ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(new MerchandisingRejected({ reason: 'INVALID_RULES' }))));
  if (decoded.some((rule) => rule.selector.ref.tenantId !== tenantId)) {
    return yield* new MerchandisingRejected({ reason: 'FOREIGN_SELECTOR' });
  }
  if (pinConflict(decoded)) {
    return yield* new MerchandisingRejected({ reason: 'PIN_CONFLICT' });
  }
  const reason = findEffectiveSetRejection(decoded);
  if (reason !== undefined) {
    return yield* new MerchandisingRejected({ reason });
  }
  return Object.freeze({
    rules: Object.freeze(decoded.map(freezeRule)),
    tenantId,
    [validatedRuleSet]: true,
  } satisfies ValidatedMerchandisingRuleSet);
});
