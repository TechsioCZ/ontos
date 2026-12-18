import type { PublicMinimumQuantityRequest } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import { DateTime, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { resolvePublicMinimumQuantity } from '../../shared/domain/commerce-quantity-public-minimum.ts';
import { CurrentCommerceQuantityPolicySetSchema } from '../../shared/domain/customer-commerce-policy-administration.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellingLegalEntityId = '22222222-2222-4222-8222-222222222222';
const productId = '50000000-0000-4000-8000-000000000001';
const variantId = '50000000-0000-4000-8000-000000000002';
const unitId = '50000000-0000-4000-8000-000000000003';
const packageDefinitionId = '50000000-0000-4000-8000-000000000004';
const commerceMarketId = '50000000-0000-4000-8000-000000000005';
const at = '2026-12-13T10:00:00.000Z';

const request: PublicMinimumQuantityRequest = {
  channelId: 'B2C',
  commerceMarketId,
  productId,
  storefrontId: 'shop',
  unit: { divisible: true, ruleRevision: 3, step: '0.5', unitId },
  variantId,
};

const ref = <ResourceType extends string>(resourceType: ResourceType, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});

interface Rule {
  readonly audience?: 'ASSIGNMENT_ONLY' | 'SHARED';
  readonly constraint?: boolean;
  readonly maximum?: string;
  readonly minimum?: string;
  readonly multiple?: string;
  readonly selector?: 'ALL' | 'PACKAGE_OPTION' | 'PRODUCT';
  readonly unitRuleRevision?: number;
}

const selectorOf = (kind: Rule['selector']) => {
  if (kind === 'PACKAGE_OPTION') {
    return { kind, packageOptionRef: ref('commerce.catalog.package-definition', packageDefinitionId) };
  }
  return kind === 'PRODUCT' ? { kind, productRef: ref('commerce.catalog.product', productId) } : { kind: 'ALL' };
};

const envelopeOf = ({ maximum, minimum, multiple }: Rule) =>
  maximum === undefined && minimum === undefined && multiple === undefined
    ? { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' }
    : { kind: 'BOUNDED', maximum: maximum ?? null, minimum: minimum ?? null, multiple: multiple ?? null };

const completeness = (ownerRevision: string, nextApplicabilityBoundary: string) => ({
  nextApplicabilityBoundary,
  observedAt: at,
  ownerRevision,
  scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: `${ownerRevision}:current` },
});

const rulesOf = (rules: readonly Rule[], boundary = '2027-01-01T00:00:00.000Z') =>
  Schema.decodeUnknownSync(CurrentCommerceQuantityPolicySetSchema)({
    assignmentSet: { assignments: [], completeness: completeness('assignments:1', boundary) },
    ruleSet: {
      candidates: rules.map((rule, index) => ({
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        effectiveTo: null,
        policyRevisionId: `60000000-0000-4000-8000-00000000000${index}`,
        scope: { channelId: 'B2C', kind: 'CHANNEL_SELLER', sellingLegalEntityId },
        value: {
          audience: rule.audience ?? 'SHARED',
          basis: {
            targetDivisibilityRevision: 1,
            targetRef: ref('commerce.catalog.variant', variantId),
            unitRef: ref('commerce.catalog.product-unit', unitId),
            unitRuleRevision: rule.unitRuleRevision ?? 3,
          },
          constraintMode: rule.constraint === true ? 'NON_RELAXABLE_CONSTRAINT' : 'REPLACEABLE_ENVELOPE',
          envelope: envelopeOf(rule),
          kind: 'COMMERCE_QUANTITY_RULE',
          selector: selectorOf(rule.selector),
        },
      })),
      completeness: completeness('rules:7', boundary),
    },
  }).ruleSet;

const answer = (rules: readonly Rule[], question: PublicMinimumQuantityRequest = request) =>
  resolvePublicMinimumQuantity(rulesOf(rules), question, { sellingLegalEntityId, tenantId }, at);

const amountOf = (rules: readonly Rule[], question?: PublicMinimumQuantityRequest) => {
  const found = answer(rules, question);
  return found.outcome === 'PERMITTED' ? found.amount : found;
};

describe('public minimum quantity', () => {
  it('is the Unit step when the rule restricts nothing', () => {
    expect(answer([{}])).toStrictEqual({
      amount: '0.5',
      observedAt: DateTime.makeUnsafe(at),
      outcome: 'PERMITTED',
      ownerRevision: 'rules:7',
      validUntil: DateTime.makeUnsafe('2027-01-01T00:00:00.000Z'),
    });
  });

  it('meets the minimum, every multiple and the Unit step at once', () => {
    expect(amountOf([{ minimum: '7', multiple: '1.2' }])).toBe('12');
    expect(amountOf([{ minimum: '2.1' }])).toBe('2.5');
    expect(amountOf([{ minimum: '3' }, { constraint: true, multiple: '4' }])).toBe('4');
    expect(amountOf([{ multiple: '0.3' }])).toBe('1.5');
  });

  it('is a whole amount for a target that cannot be split', () => {
    const indivisible = { ...request, unit: { ...request.unit, divisible: false } };
    expect(amountOf([{}], indivisible)).toBe('1');
    expect(amountOf([{ minimum: '2.5' }], indivisible)).toBe('3');
  });

  it('offers no quantity that a maximum forbids', () => {
    expect(answer([{ maximum: '4', minimum: '3', multiple: '5' }])).toMatchObject({
      outcome: 'NOT_PERMITTED',
      reason: 'NO_ADMISSIBLE_QUANTITY',
    });
  });

  it('takes the most specific envelope and refuses two equally specific ones', () => {
    const inPackage = { ...request, packageDefinitionId };
    const rules: readonly Rule[] = [{ minimum: '2' }, { minimum: '4', selector: 'PRODUCT' }];
    expect(amountOf(rules)).toBe('4');
    expect(amountOf([...rules, { minimum: '6', selector: 'PACKAGE_OPTION' }], inPackage)).toBe('6');
    expect(amountOf([...rules, { minimum: '6', selector: 'PACKAGE_OPTION' }])).toBe('4');
    expect(answer([{ minimum: '2' }, { minimum: '3' }])).toMatchObject({ reason: 'INCONSISTENT_POLICY' });
  });

  it('never answers from a rule for assigned profiles', () => {
    expect(answer([{ audience: 'ASSIGNMENT_ONLY' }])).toMatchObject({ reason: 'NO_QUANTITY_POLICY' });
    expect(amountOf([{ audience: 'ASSIGNMENT_ONLY', minimum: '9', selector: 'PRODUCT' }, { minimum: '2' }])).toBe('2');
  });

  it('refuses a rule stated for another Unit revision, channel or seller', () => {
    expect(answer([{ unitRuleRevision: 2 }])).toMatchObject({ reason: 'UNIT_BASIS_MISMATCH' });
    expect(answer([{}], { ...request, channelId: 'B2B' })).toMatchObject({ reason: 'NO_QUANTITY_POLICY' });
  });

  it('cannot tell once a rule boundary has passed', () => {
    expect(
      resolvePublicMinimumQuantity(rulesOf([{}], at), request, { sellingLegalEntityId, tenantId }, at),
    ).toStrictEqual({ observedAt: DateTime.makeUnsafe(at), outcome: 'UNVERIFIABLE' });
  });
});
