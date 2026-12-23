import { randomUUID } from 'node:crypto';
import { expect, it } from 'effect-rstest';
import { ASSORTMENT_CANONICAL_REFERENCES as refs } from '../../verticals/assortment/shared/domain/canonical-references.ts';
import { hasDiscoveryRetailDisclosure } from '../integration/support/commerce-search-discovery-retail-evidence.mts';

const fixture = {
  authBindingId: randomUUID(),
  bindingId: randomUUID(),
  catalog: {
    hidden: randomUUID(),
    hiddenVariant: randomUUID(),
    permitted: randomUUID(),
    permittedVariant: randomUUID(),
  },
  deniedProductId: randomUUID(),
  inventoryProductId: randomUUID(),
  legalEntityId: randomUUID(),
  limitProductIds: Array.from({ length: 6 }, () => randomUUID()),
  marketId: randomUUID(),
  maximumProductIds: Array.from({ length: 14 }, () => randomUUID()),
  partyId: randomUUID(),
  principalId: randomUUID(),
  profileId: randomUUID(),
  rankingProductIds: Array.from({ length: 6 }, () => randomUUID()),
  storefrontAppId: 'shop',
  tenantId: randomUUID(),
};
const { catalog, principalId, tenantId } = fixture;
const registration = randomUUID();
const operationTime = '2026-01-01T00:00:00.000Z';
const ownerModuleId = 'commerce.customer-context';
const customerRef = (resourceType: string, resourceId: string) => ({
  moduleId: ownerModuleId,
  resourceId,
  resourceType: `${ownerModuleId}.${resourceType}`,
  tenantId,
});
const trustedContext = {
  channelRef: { ...refs.channel, resourceId: 'B2C', tenantId },
  commerceMarketRef: { ...refs.market, resourceId: fixture.marketId, tenantId },
  operationTime,
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: fixture.legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  storefrontRef: { ...refs.storefront, resourceId: registration, tenantId },
  tenantId,
};
const subject = {
  kind: 'IDENTIFIED',
  subject: { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef: customerRef('retail-customer-profile', fixture.profileId) },
};
const proof = {
  evidenceRef: customerRef('signed-in-storefront-discovery-admission', `v1:${'a'.repeat(64)}`),
  ownerModuleId,
};
const binding = { factRef: customerRef('retail-portal-profile-binding', fixture.bindingId), proof, state: 'CURRENT' };
const assortmentRef = (kind: string) => ({
  moduleId: 'commerce.assortment',
  resourceId: randomUUID(),
  resourceType: `commerce.assortment.${kind}`,
  tenantId,
});
const { channelRef, commerceMarketRef, sellingLegalEntityRef, storefrontRef } = trustedContext;
const commercialScope = { channelRef, commerceMarketRef, sellingLegalEntityRef, storefrontRef };
const candidate = (
  effect: 'ALLOW' | 'DENY',
  audience: { kind: 'SHARED' } | { kind: 'SUBJECT'; subject: typeof subject.subject },
) => ({
  audience,
  bindingRef: assortmentRef('applicability-binding'),
  commercialScope,
  decisionPurpose: 'VISIBILITY',
  effect,
  ruleRevision: { ownerModuleId: 'commerce.assortment', revision: '1', sourceRef: assortmentRef('rule-revision') },
  selector: { kind: 'PRODUCT', productRef: { ...refs.product, resourceId: fixture.limitProductIds[1], tenantId } },
});
const allow = candidate('ALLOW', { kind: 'SHARED' });
const deny = candidate('DENY', { kind: 'SUBJECT', subject: subject.subject });
// The title, exact-SKU and subject listings, Full Search and suggestions: one Customer Context issuance each.
const issuances = Array.from({ length: 5 }, () => randomUUID());
const rows = issuances.flatMap((issuance) =>
  ['match', 'release'].flatMap((observation) =>
    [
      catalog.permitted,
      catalog.hidden,
      fixture.deniedProductId,
      ...fixture.limitProductIds,
      ...fixture.rankingProductIds,
      ...fixture.maximumProductIds,
      fixture.inventoryProductId,
    ].map((resourceId) => {
      const productRef = { ...refs.product, resourceId, tenantId };
      const outcome =
        resourceId === catalog.hidden ||
        resourceId === fixture.deniedProductId ||
        resourceId === fixture.limitProductIds[1]
          ? 'INELIGIBLE'
          : 'ELIGIBLE';
      const request = {
        decisionPurpose: 'VISIBILITY',
        principalRef: { principalId, tenantId },
        productRef,
        subject,
        trustedContext,
      };
      const evidence = {
        candidates: resourceId === fixture.limitProductIds[1] ? [allow, deny] : [],
        factCurrentness: [binding],
        operationTime,
        setCompleteness: [],
        subject,
        target: { kind: 'PRODUCT', productRef },
        trustedContext,
      };
      return { decision: { evidence, outcome }, issuance, observation, outcome, registration, request };
    }),
  ),
);

it('requires all thirty products at matching and release for each of the five signed reads', () => {
  expect(rows).toHaveLength(300);
  expect(hasDiscoveryRetailDisclosure(fixture, rows)).toBe(true);
  for (const key of ['tenantId', 'principalId', 'profileId', 'bindingId', 'legalEntityId', 'marketId']) {
    expect(hasDiscoveryRetailDisclosure({ ...fixture, [key]: randomUUID() }, rows)).toBe(false);
  }
  expect(
    hasDiscoveryRetailDisclosure(
      { ...fixture, catalog: { ...catalog, hidden: catalog.permitted, permitted: catalog.hidden } },
      rows,
    ),
  ).toBe(false);
  expect(hasDiscoveryRetailDisclosure(fixture, rows.slice(1))).toBe(false);
  expect(
    hasDiscoveryRetailDisclosure(
      fixture,
      rows.map((row) => ({ ...row, registration: randomUUID() })),
    ),
  ).toBe(false);
});

it('rejects a missing signed read, a read without its release recheck and a roster counted for another read', () => {
  const { 3: full, 4: suggestions } = issuances;
  expect(
    hasDiscoveryRetailDisclosure(
      fixture,
      rows.filter(({ issuance }) => issuance !== suggestions),
    ),
  ).toBe(false);
  expect(
    hasDiscoveryRetailDisclosure(
      fixture,
      rows.filter(({ issuance }) => issuances.slice(0, 3).includes(issuance)),
    ),
  ).toBe(false);
  // Full Search released without a recheck, its matching roster repeated in place of the release one.
  expect(
    hasDiscoveryRetailDisclosure(
      fixture,
      rows.map((row) => (row.issuance === full ? { ...row, observation: 'match' } : row)),
    ),
  ).toBe(false);
  // Suggestions' release roster attributed to Full Search: right row count, wrong reads.
  expect(
    hasDiscoveryRetailDisclosure(
      fixture,
      rows.map((row) =>
        row.issuance === suggestions && row.observation === 'release'
          ? { ...row, issuance: full, observation: 'late' }
          : row,
      ),
    ),
  ).toBe(false);
});

it('rejects twenty-nine-product rosters and aliases or substitutions for either added Product', () => {
  for (const key of ['deniedProductId', 'inventoryProductId'] as const) {
    const shorter = rows.filter((row) => row.request.productRef.resourceId !== fixture[key]);
    expect(shorter).toHaveLength(290);
    expect(hasDiscoveryRetailDisclosure(fixture, shorter)).toBe(false);
    for (const alias of [
      catalog.hidden,
      catalog.permitted,
      ...fixture.limitProductIds,
      ...fixture.rankingProductIds,
      ...fixture.maximumProductIds,
      key === 'deniedProductId' ? fixture.inventoryProductId : fixture.deniedProductId,
      randomUUID(),
    ]) {
      expect(hasDiscoveryRetailDisclosure({ ...fixture, [key]: alias }, rows)).toBe(false);
    }
  }
});

it('requires six limit, six ranking and fourteen maximum products without aliases', () => {
  for (const key of ['limitProductIds', 'rankingProductIds', 'maximumProductIds'] as const) {
    const products = fixture[key];
    const shorter = products.slice(0, -1);
    for (const ids of [
      shorter,
      [...shorter, catalog.permitted],
      [...shorter, ...fixture.rankingProductIds.slice(0, 1)],
      [...shorter, ...products.slice(0, 1)],
      [...products, randomUUID()],
    ]) {
      expect(hasDiscoveryRetailDisclosure({ ...fixture, [key]: ids }, rows)).toBe(false);
    }
  }
  const { limitProductIds, rankingProductIds } = fixture;
  expect(hasDiscoveryRetailDisclosure({ ...fixture, rankingProductIds: limitProductIds }, rows)).toBe(false);
  expect(
    hasDiscoveryRetailDisclosure(
      {
        ...fixture,
        limitProductIds: limitProductIds.slice(1),
        rankingProductIds: [...rankingProductIds, ...limitProductIds.slice(0, 1)],
      },
      rows,
    ),
  ).toBe(false);
});

it('rejects missing, duplicated, substituted or incorrectly decided products in any observation', () => {
  for (const row of rows) {
    const rest = rows.filter((other) => other !== row);
    expect(hasDiscoveryRetailDisclosure(fixture, rest)).toBe(false);
    expect(hasDiscoveryRetailDisclosure(fixture, [...rows, row])).toBe(false);
    const { decision, request } = row;
    const [primary, alternate] =
      row.outcome === 'INELIGIBLE'
        ? ([catalog.hidden, fixture.deniedProductId] as const)
        : ([catalog.permitted, fixture.inventoryProductId] as const);
    const alias = request.productRef.resourceId === primary ? alternate : primary;
    for (const resourceId of [alias, randomUUID()]) {
      const productRef = { ...request.productRef, resourceId };
      const evidence = { ...decision.evidence, target: { kind: 'PRODUCT', productRef } };
      expect(
        hasDiscoveryRetailDisclosure(fixture, [
          ...rest,
          { ...row, decision: { ...decision, evidence }, request: { ...request, productRef } },
        ]),
      ).toBe(false);
    }
    const outcome = row.outcome === 'INELIGIBLE' ? 'ELIGIBLE' : 'INELIGIBLE';
    expect(
      hasDiscoveryRetailDisclosure(fixture, [...rest, { ...row, decision: { ...decision, outcome }, outcome }]),
    ).toBe(false);
  }
});

it('rejects guest rows, missing CCC evidence and decisions detached from their request', () => {
  const guest = { guestEvidence: proof, kind: 'GUEST_PURCHASE_CONTEXT' };
  const [first, ...rest] = rows;
  if (!first) {
    throw new Error('Missing fixture');
  }
  const { decision, request } = first;
  for (const change of [
    { subject: guest },
    { factCurrentness: [] },
    { factCurrentness: [binding, binding] },
    { target: { kind: 'PRODUCT', productRef: { ...request.productRef, resourceId: catalog.hidden } } },
  ]) {
    expect(
      hasDiscoveryRetailDisclosure(fixture, [
        { ...first, decision: { ...decision, evidence: { ...decision.evidence, ...change } } },
        ...rest,
      ]),
    ).toBe(false);
  }
  expect(
    hasDiscoveryRetailDisclosure(fixture, [
      {
        ...first,
        decision: { ...decision, evidence: { ...decision.evidence, subject: guest } },
        request: { ...request, subject: guest },
      },
      ...rest,
    ]),
  ).toBe(false);
});

it('requires the exact Retail DENY against the shared ALLOW in every signed observation', () => {
  const overrides = rows.filter((row) => row.request.productRef.resourceId === fixture.limitProductIds[1]);
  expect(overrides).toHaveLength(10);
  const otherProfile = { ...subject.subject, profileRef: customerRef('retail-customer-profile', randomUUID()) };
  for (const row of overrides) {
    const rest = rows.filter((other) => other !== row);
    for (const candidates of [
      [],
      [allow],
      [deny],
      [deny, deny],
      [allow, deny, allow],
      [allow, { ...deny, audience: { kind: 'SHARED' } }],
      [allow, { ...deny, audience: { kind: 'SUBJECT', subject: otherProfile } }],
      [allow, { ...deny, effect: 'ALLOW' }],
      [{ ...allow, effect: 'DENY' }, deny],
      [{ ...allow, selector: { kind: 'ALL' } }, deny],
      [allow, { ...deny, commercialScope: { channelRef, sellingLegalEntityRef } }],
      [allow, { ...deny, decisionPurpose: 'PURCHASE' }],
    ]) {
      const evidence = { ...row.decision.evidence, candidates };
      expect(
        hasDiscoveryRetailDisclosure(fixture, [...rest, { ...row, decision: { ...row.decision, evidence } }]),
      ).toBe(false);
    }
  }
});
