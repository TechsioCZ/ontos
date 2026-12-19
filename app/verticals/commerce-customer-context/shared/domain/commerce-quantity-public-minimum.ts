import type {
  PublicMinimumQuantityRequest,
  PublicMinimumQuantityResponse,
} from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import { Array as EffectArray, DateTime, Option } from 'effect';

import {
  applicableCandidates,
  completenessCurrentAt,
  decimal,
  formatDecimal,
  governingQuantityRules,
  policyBasisCompatible,
} from './commerce-quantity-resolution.ts';
import type { CurrentCommerceQuantityRuleSet } from './customer-commerce-policy-administration.ts';
import type { QuantityEnvelope } from './customer-commerce-policy.ts';

/*
 * The smallest quantity anyone may buy of one offer (#1731): the Current SHARED rules that would govern a guest's line,
 * the step of the Catalog Unit and, for a target that cannot be split, whole units. It is never assumed to be one.
 */

interface Seller {
  readonly sellingLegalEntityId: string;
  readonly tenantId: string;
}

const greatestCommonDivisor = (left: bigint, right: bigint): bigint =>
  right === 0n ? left : greatestCommonDivisor(right, left % right);

/**
 * The smallest amount that is a whole number of every step and multiple, is not below any minimum and not above any
 * maximum.
 */
const smallestPermitted = (steps: readonly string[], envelopes: readonly QuantityEnvelope[]): Option.Option<string> => {
  const bounded = envelopes.flatMap((envelope) => (envelope.kind === 'BOUNDED' ? [envelope] : []));
  const multiples = [...steps, ...bounded.flatMap(({ multiple }) => (multiple === null ? [] : [multiple]))];
  const minimums = bounded.flatMap(({ minimum }) => (minimum === null ? [] : [minimum]));
  const maximums = bounded.flatMap(({ maximum }) => (maximum === null ? [] : [maximum]));
  const scale = Math.max(...[...multiples, ...minimums, ...maximums].map((value) => decimal(value).scale));
  const scaled = (value: string): bigint => {
    const parsed = decimal(value);
    return parsed.coefficient * 10n ** BigInt(scale - parsed.scale);
  };
  const unit = EffectArray.reduce(multiples.map(scaled), 1n, (common, multiple) => {
    const divisor = greatestCommonDivisor(common, multiple);
    return (common / divisor) * multiple;
  });
  const lowest = EffectArray.reduce(minimums.map(scaled), unit, (highest, minimum) =>
    minimum > highest ? minimum : highest,
  );
  const amount = ((lowest + unit - 1n) / unit) * unit;
  return maximums.some((maximum) => amount > scaled(maximum))
    ? Option.none()
    : Option.some(formatDecimal(amount, scale));
};

const catalogRef = <ResourceType extends string>(tenantId: string, resourceType: ResourceType, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});

export const resolvePublicMinimumQuantity = (
  rules: CurrentCommerceQuantityRuleSet,
  {
    channelId,
    commerceMarketId,
    packageDefinitionId,
    productId,
    storefrontId,
    unit,
    variantId,
  }: PublicMinimumQuantityRequest,
  { sellingLegalEntityId, tenantId }: Seller,
  at: string,
): PublicMinimumQuantityResponse => {
  const { completeness } = rules;
  const observedAt = DateTime.makeUnsafe(at);
  if (!completenessCurrentAt(completeness, at)) {
    return { observedAt, outcome: 'UNVERIFIABLE' };
  }
  const observed = { observedAt, ownerRevision: completeness.ownerRevision };
  const observation =
    completeness.nextApplicabilityBoundary === undefined
      ? observed
      : { ...observed, validUntil: DateTime.makeUnsafe(completeness.nextApplicabilityBoundary) };
  const refused = (
    reason: Extract<PublicMinimumQuantityResponse, { readonly outcome: 'NOT_PERMITTED' }>['reason'],
  ): PublicMinimumQuantityResponse => ({ ...observation, outcome: 'NOT_PERMITTED', reason });
  const guest = { kind: 'GUEST' as const };
  const refs = {
    productRef: catalogRef(tenantId, 'commerce.catalog.product', productId),
    variantRef: catalogRef(tenantId, 'commerce.catalog.variant', variantId),
  };
  const { constraints, winners } = governingQuantityRules(
    applicableCandidates(
      rules,
      [],
      guest,
      { channelId, commerceMarketId, sellingLegalEntityId, storefrontId, tenantId },
      packageDefinitionId === undefined
        ? refs
        : {
            ...refs,
            packageOption: {
              optionRef: catalogRef(tenantId, 'commerce.catalog.package-definition', packageDefinitionId),
            },
          },
    ),
    [],
    guest,
  );
  const [winner] = winners;
  if (winner === undefined) {
    return refused('NO_QUANTITY_POLICY');
  }
  if (winners.length > 1) {
    return refused('INCONSISTENT_POLICY');
  }
  const governing = [winner, ...constraints];
  const basis = {
    unitRef: catalogRef(tenantId, 'commerce.catalog.product-unit', unit.unitId),
    unitRuleRevision: unit.ruleRevision,
  };
  if (governing.some(({ value }) => !policyBasisCompatible(value.basis, basis))) {
    return refused('UNIT_BASIS_MISMATCH');
  }
  return Option.match(
    smallestPermitted(
      unit.divisible ? [unit.step] : [unit.step, '1'],
      governing.map(({ value }) => value.envelope),
    ),
    {
      onNone: () => refused('NO_ADMISSIBLE_QUANTITY'),
      onSome: (amount): PublicMinimumQuantityResponse => ({ ...observation, amount, outcome: 'PERMITTED' }),
    },
  );
};
