import { randomUUID } from 'node:crypto';

import { Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
  CreateRuleRevisionPayloadSchema,
  ReplaceApplicabilityBindingPayloadSchema,
} from '../../shared/actions/policy-administration.ts';

const tenantId = randomUUID();
const ref = (moduleId: string, resourceType: string, resourceId: string = randomUUID()) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});

const sellingLegalEntityRef = ref('core.identity', 'core.identity.legal-entity');
const channelRef = ref('commerce.channel', 'commerce.channel.channel', 'B2C');
const commerceMarketRef = ref('commerce.market-catalog', 'commerce.market-catalog.market');
const storefrontRef = ref('commerce.storefront-registry', 'commerce.storefront-registry.storefront-application');
const canonicalScope = { channelRef, commerceMarketRef, sellingLegalEntityRef, storefrontRef };
const ruleRevisionRef = {
  ownerModuleId: 'commerce.assortment',
  revision: '1',
  sourceRef: ref('commerce.assortment', 'commerce.assortment.rule-revision'),
};
const bindingRef = ref('commerce.assortment', 'commerce.assortment.applicability-binding');

/** Each names an identity space, or a spelling, whose ids no decision would ever compare equal. */
const foreignScopes = [
  { channelRef: { ...channelRef, resourceId: 'b2c' } },
  { channelRef: { ...channelRef, resourceId: randomUUID() } },
  { channelRef: ref('commerce.channel', 'commerce.channel.sales-channel', 'B2C') },
  { commerceMarketRef: ref('commerce.market', 'commerce.market.market') },
  { commerceMarketRef: ref('commerce.market-catalog', 'commerce.market-catalog.market-definition-revision') },
  { commerceMarketRef: { ...commerceMarketRef, resourceId: 'cz' } },
  { storefrontRef: ref('commerce.storefront', 'commerce.storefront.storefront') },
  { storefrontRef: { ...storefrontRef, resourceId: 'guest-shop' } },
] as const;

const productRef = ref('commerce.catalog', 'commerce.catalog.product');
const canonicalSelectors = [
  { kind: 'ALL' },
  { kind: 'PRODUCT', productRef },
  { categoryRef: ref('commerce.catalog', 'commerce.catalog.product-category'), kind: 'CATEGORY' },
] as const;
const foreignSelectors = [
  { kind: 'PRODUCT', productRef: ref('commerce.catalog', 'commerce.catalog.variant') },
  { kind: 'PRODUCT', productRef: ref('catalog.owner', 'commerce.catalog.product') },
  { kind: 'PRODUCT', productRef: { ...productRef, resourceId: productRef.resourceId.toUpperCase() } },
  { categoryRef: productRef, kind: 'CATEGORY' },
  { kind: 'VARIANT', variantRef: productRef },
] as const;

/** A request body as a caller states it, which need not be one the payload accepts. */
type RequestBody = Readonly<Record<string, Schema.Json>>;

const accepts = <A, I>(schema: Schema.Codec<A, I>, body: RequestBody) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema)(body));

const attribution = { provenanceRef: 'test:reference-identity', reason: 'Reference identity proof' };

const binding = (commercialScope: typeof canonicalScope) =>
  accepts(CreateApplicabilityBindingPayloadSchema, {
    ...attribution,
    audience: { kind: 'SHARED' },
    commercialScope,
    effectiveFrom: '2030-01-01T00:00:00.000Z',
    ruleRevisionRef,
  });

const replacement = (proposedCommercialScope: typeof canonicalScope) =>
  accepts(ReplaceApplicabilityBindingPayloadSchema, {
    ...attribution,
    effectiveAt: '2030-01-01T00:00:00.000Z',
    existingBindingRef: bindingRef,
    expectedExistingBasisFingerprint: 'a'.repeat(64),
    proposedAudience: { kind: 'SHARED' },
    proposedCommercialScope,
    proposedEffectiveFrom: '2030-01-01T00:00:00.000Z',
    proposedRuleRevisionRef: ruleRevisionRef,
  });

const rules = (selector: (typeof canonicalSelectors | typeof foreignSelectors)[number]) => {
  const meaning = { ...attribution, effect: 'DENY', purpose: 'VISIBILITY', selector } as const;
  return [
    accepts(CreateRulePayloadSchema, { ...meaning, stableCode: 'reference.identity' }),
    accepts(CreateRuleRevisionPayloadSchema, {
      ...meaning,
      expectedLatestRevision: 1,
      stableRuleRef: ref('commerce.assortment', 'commerce.assortment.stable-rule'),
    }),
  ];
};

it('writes a Binding only with the Channel, Market and Storefront identities decisions compare', () => {
  expect([binding(canonicalScope), replacement(canonicalScope)]).toEqual([true, true]);
  for (const foreign of foreignScopes) {
    const scope = { ...canonicalScope, ...foreign };
    expect([binding(scope), replacement(scope)], JSON.stringify(foreign)).toEqual([false, false]);
  }
});

it('writes a Rule only with the Catalog identity of its selector target', () => {
  for (const selector of canonicalSelectors) {
    expect(rules(selector)).toEqual([true, true]);
  }
  for (const selector of foreignSelectors) {
    expect(rules(selector), JSON.stringify(selector)).toEqual([false, false]);
  }
});
