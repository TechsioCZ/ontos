import {
  GUEST_COVERAGE_PARSE_OPTIONS,
  GuestCoverageBuildRejectionSchema,
  GuestCoverageBuildRequestSchema,
  GuestCoverageBuildResponseSchema,
  GuestCoverageSealSchema,
  GuestCoverageVerifyRequestSchema,
  GuestCoverageVerifyResponseSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { DateTime, Effect, Option, Schema } from 'effect';
import { flow } from 'effect/Function';
import { expect, it } from 'effect-rstest';

import {
  GuestCoverageLiveContextSchema,
  GuestCoverageMemberSchema,
  GuestCoveragePageReceiptSchema,
  GuestCoveragePresentedSealSchema,
  GuestCoverageProductRefSchema,
  GuestCoverageSetIdSchema,
  GuestCoverageSetSchema,
  checkCoverageEquivalence,
  guestCoverageProofId,
  intersectCoverageIntervals,
  isCoverageIntervalCurrent,
  isCoveragePageChainComplete,
} from '../../shared/domain/guest-coverage-set.ts';
import { CatalogProductRefSchema } from '../../shared/domain/decision-contracts.ts';
import {
  GuestCoverageSealRejectionSchema,
  guestCoveragePagePositivesDigest,
  guestCoverageSetDigest,
  publishedGuestCoverageRejection,
  sealGuestCoverageSet,
} from '../../src/services/guest-coverage-basis.ts';

const tenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a11';
const otherTenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a99';
const setId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b01';
const buildId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b02';
const otherSetId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b03';
const otherBuildId = '018f8b4e-35a2-7b51-8d56-91a4f37d6b04';
const productA = '018f8b4e-35a2-7b51-8d56-91a4f37d6c01';
const productB = '018f8b4e-35a2-7b51-8d56-91a4f37d6c02';
const productC = '018f8b4e-35a2-7b51-8d56-91a4f37d6c03';
const validFrom = '2026-09-22T10:00:00.000Z';
const validUntil = '2026-09-22T11:00:00.000Z';
const lastValidInstant = '2026-09-22T10:59:59.999Z';
const digest = `v1-${'a'.repeat(64)}`;
const otherDigest = `v1-${'b'.repeat(64)}`;

const ref = (moduleId: string, resourceType: string, resourceId: string, refTenantId = tenantId) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: refTenantId,
});
const seller = (resourceId: string) => ref('commerce.legal-entity', 'commerce.legal-entity', resourceId);
const market = (resourceId: string) => ref('commerce.market-catalog', 'commerce.market-catalog.market', resourceId);
const catalog = 'commerce.catalog';
const productRef = (resourceId: string, refTenantId = tenantId) =>
  Schema.decodeUnknownSync(GuestCoverageProductRefSchema)(
    ref(catalog, 'commerce.catalog.product', resourceId, refTenantId),
  );
/** The same id under another Catalog type or another owner: a well-formed Assortment ref, never a Product. */
const notAProduct = (moduleId: string, resourceType: string, resourceId: string) =>
  Schema.decodeUnknownSync(CatalogProductRefSchema)(ref(moduleId, resourceType, resourceId));
const pageOf = new Map([
  [productA, 0],
  [productB, 1],
  [productC, 2],
]);
const instant = (value: string) => DateTime.makeUnsafe(value);
const verifiedAt = '2026-09-22T10:30:00.000Z';
const proofRef = (resourceId: string, proofBuildId = buildId, refTenantId = tenantId) =>
  ref(
    'commerce.assortment',
    'commerce.assortment.guest-coverage-proof',
    guestCoverageProofId(proofBuildId, resourceId),
    refTenantId,
  );

const applicability = {
  channelRef: ref('commerce.channel', 'commerce.channel', 'B2C'),
  commerceMarketRef: market('market-cz'),
  decisionPurpose: 'VISIBILITY' as const,
  sellingLegalEntityRef: seller('sle-1'),
  storefrontRef: ref('commerce.storefront-registry', 'commerce.storefront-registry.application', 'storefront-1'),
  subjectClass: 'GUEST' as const,
  tenantId,
};
const withMarket = (marketId: string) => ({ ...applicability, commerceMarketRef: market(marketId) });
const stamps = {
  catalogBasis: 'catalog-basis-7',
  classificationBasis: 'classification-3',
  digest,
  policyEpoch: 'policy-41',
  setId,
  sliceBasisKey: 'slice-basis-1',
  validFrom,
  validUntil,
};

const sealedSet = (overrides: Partial<typeof GuestCoverageSetSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(GuestCoverageSetSchema)({
    ...stamps,
    applicability,
    buildId,
    state: 'SEALED',
    ...overrides,
  });
const presented = (overrides: Partial<typeof GuestCoveragePresentedSealSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(GuestCoveragePresentedSealSchema)({ ...stamps, ...overrides });
const live = (overrides: Partial<typeof GuestCoverageLiveContextSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(GuestCoverageLiveContextSchema)({
    admittedAt: overrides.operationTime ?? verifiedAt,
    catalogSearchBasis: { stamp: stamps.catalogBasis, verdict: 'CURRENT' },
    channelRef: applicability.channelRef,
    classificationBasis: stamps.classificationBasis,
    commerceMarketRef: applicability.commerceMarketRef,
    decisionPurpose: 'VISIBILITY',
    operationTime: verifiedAt,
    policyEpoch: stamps.policyEpoch,
    sellingLegalEntityRef: applicability.sellingLegalEntityRef,
    sliceBasisKey: stamps.sliceBasisKey,
    storefrontRef: applicability.storefrontRef,
    subjectClass: 'GUEST',
    tenantId,
    ...overrides,
  });
const member = (resourceId: string, overrides: Partial<typeof GuestCoverageMemberSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(GuestCoverageMemberSchema)({
    buildId,
    classificationBasis: stamps.classificationBasis,
    coverageRef: proofRef(resourceId, overrides.buildId),
    pageOrdinal: pageOf.get(resourceId) ?? 0,
    policyEpoch: stamps.policyEpoch,
    productRef: productRef(resourceId),
    sliceBasisKey: stamps.sliceBasisKey,
    validFrom,
    validUntil,
    ...overrides,
  });
type ReceiptInput = Partial<typeof GuestCoveragePageReceiptSchema.Encoded>;
type Member = ReturnType<typeof member>;
const positivesOf = (pageOrdinal: number, staged: readonly Member[]) =>
  guestCoveragePagePositivesDigest({
    buildId: member(productA).buildId,
    pageOrdinal,
    positives: staged.filter((proof) => proof.pageOrdinal === pageOrdinal),
  });
const receiptInput = (input: ReceiptInput) => ({
  buildId,
  catalogBasis: stamps.catalogBasis,
  classificationBasis: stamps.classificationBasis,
  pageOrdinal: 0,
  policyEpoch: stamps.policyEpoch,
  positivesDigest: positivesOf(input.pageOrdinal ?? 0, []),
  sliceBasisKey: stamps.sliceBasisKey,
  terminal: false,
  validFrom,
  validUntil,
  ...input,
});
const receipt = (input: ReceiptInput) => Schema.decodeUnknownSync(GuestCoveragePageReceiptSchema)(receiptInput(input));
const encodeReceipt = Schema.encodeSync(GuestCoveragePageReceiptSchema);
const decodesReceipt = flow(receiptInput, Schema.decodeUnknownOption(GuestCoveragePageReceiptSchema), Option.isSome);

const decodes = flow(
  Schema.decodeUnknownOption(GuestCoverageVerifyResponseSchema, GUEST_COVERAGE_PARSE_OPTIONS),
  Option.isSome,
);
const decodesSeal = flow(
  Schema.decodeUnknownOption(GuestCoverageSealSchema, GUEST_COVERAGE_PARSE_OPTIONS),
  Option.isSome,
);
const decodesBuild = flow(
  Schema.decodeUnknownOption(GuestCoverageBuildRequestSchema, GUEST_COVERAGE_PARSE_OPTIONS),
  Option.isSome,
);
const decodesResponse = flow(
  Schema.decodeUnknownOption(GuestCoverageBuildResponseSchema, GUEST_COVERAGE_PARSE_OPTIONS),
  Option.isSome,
);
const decodesVerify = flow(
  Schema.decodeUnknownOption(GuestCoverageVerifyRequestSchema, GUEST_COVERAGE_PARSE_OPTIONS),
  Option.isSome,
);

const decodesMember = flow(Schema.decodeUnknownOption(GuestCoverageMemberSchema), Option.isSome);
const encodeMember = Schema.encodeSync(GuestCoverageMemberSchema);
/** The Product's own Catalog reference standing where the Assortment proof belongs. */
const selfProven = { ...member(productB), coverageRef: productRef(productB) };
const sharedProof = { ...member(productB), coverageRef: member(productA).coverageRef };

const members = [member(productA), member(productB)];
const check = (
  overrides: {
    readonly live?: ReturnType<typeof live>;
    readonly members?: readonly ReturnType<typeof member>[];
    readonly presented?: ReturnType<typeof presented>;
    readonly productRefs?: readonly ReturnType<typeof notAProduct>[];
    readonly set?: Option.Option<ReturnType<typeof sealedSet>>;
  } = {},
) =>
  checkCoverageEquivalence({
    live: overrides.live ?? live(),
    members: overrides.members ?? members,
    presented: overrides.presented ?? presented(),
    productRefs: overrides.productRefs ?? [productRef(productA), productRef(productB)],
    set: overrides.set ?? Option.some(sealedSet()),
  });
const statusOf = (overrides: Parameters<typeof check>[0]) => check(overrides).status;

it('treats the interval end as exclusive', () => {
  const interval = { validFrom: instant(validFrom), validUntil: instant(validUntil) };
  expect(isCoverageIntervalCurrent(interval, instant(validFrom))).toBe(true);
  expect(isCoverageIntervalCurrent(interval, instant(lastValidInstant))).toBe(true);
  expect(isCoverageIntervalCurrent(interval, instant(validUntil))).toBe(false);
  expect(isCoverageIntervalCurrent(interval, instant('2026-09-22T09:59:59.999Z'))).toBe(false);

  expect(statusOf({ live: live({ operationTime: validFrom }) })).toBe('CURRENT');
  expect(statusOf({ live: live({ operationTime: lastValidInstant }) })).toBe('CURRENT');
  expect(statusOf({ live: live({ operationTime: validUntil }) })).toBe('STALE');
});

it('answers CURRENT with the sealed interval, also for a page with no Product', () => {
  const answer = check({ live: live({ admittedAt: validFrom }) });
  expect(answer).toStrictEqual({ status: 'CURRENT', validFrom: instant(validFrom), validUntil: instant(validUntil) });
  expect(check({ live: live({ admittedAt: validFrom }), members: [], productRefs: [] })).toStrictEqual(answer);
});

it('answers only the overlap of the fresh admission and the seal, and nothing outside the admission', () => {
  const noon = '2026-09-22T12:00:00.000Z';
  const untilNoon = { presented: presented({ validUntil: noon }), set: Option.some(sealedSet({ validUntil: noon })) };
  const defaultRoute = { admittedAt: lastValidInstant, nextApplicabilityBoundary: validUntil };
  expect(check({ ...untilNoon, live: live({ ...defaultRoute, operationTime: lastValidInstant }) })).toStrictEqual({
    status: 'CURRENT',
    validFrom: instant(lastValidInstant),
    validUntil: instant(validUntil),
  });
  expect(
    check({ ...untilNoon, live: live({ admittedAt: lastValidInstant, operationTime: lastValidInstant }) }),
  ).toStrictEqual({
    status: 'CURRENT',
    validFrom: instant(lastValidInstant),
    validUntil: instant(noon),
  });
  expect(check({ live: live({ admittedAt: verifiedAt, nextApplicabilityBoundary: noon }) })).toStrictEqual({
    status: 'CURRENT',
    validFrom: instant(verifiedAt),
    validUntil: instant(validUntil),
  });
  const outside = [
    statusOf({ ...untilNoon, live: live({ ...defaultRoute, operationTime: validUntil }) }),
    statusOf({ ...untilNoon, live: live({ ...defaultRoute, operationTime: '2026-09-22T11:30:00.000Z' }) }),
    statusOf({ live: live({ admittedAt: '2026-09-22T10:30:00.001Z' }) }),
  ];
  expect(outside).toStrictEqual(outside.map(() => 'UNVERIFIABLE'));
});

it('refuses another subject class, purpose, tenant, seller, storefront, channel or market', () => {
  const foreign = [
    live({ subjectClass: 'RETAIL_CUSTOMER_PROFILE' }),
    live({ subjectClass: 'COUNTERPARTY' }),
    live({ decisionPurpose: 'PURCHASE' }),
    live({ tenantId: otherTenantId }),
    live({ sellingLegalEntityRef: seller('sle-2') }),
    live({ commerceMarketRef: market('market-sk') }),
    live({ storefrontRef: { ...applicability.storefrontRef, resourceId: 'storefront-2' } }),
    live({ channelRef: { ...applicability.channelRef, resourceId: 'B2B' } }),
  ];
  expect(foreign.map((context) => statusOf({ live: context }))).toStrictEqual(foreign.map(() => 'UNVERIFIABLE'));
});

it('admits the original market selection again, so a default that moved to another eligible market is refused', () => {
  const sealedMarket = applicability.commerceMarketRef;
  const newDefault = market('market-sk');
  expect(statusOf({ live: live() })).toBe('CURRENT');
  expect(statusOf({ live: live({ requestedCommerceMarketRef: sealedMarket }) })).toBe('CURRENT');
  const refused = [
    statusOf({ live: live({ commerceMarketRef: newDefault }) }),
    statusOf({ live: live({ commerceMarketRef: newDefault, requestedCommerceMarketRef: sealedMarket }) }),
    statusOf({ live: live({ requestedCommerceMarketRef: newDefault }) }),
  ];
  expect(refused).toStrictEqual(refused.map(() => 'UNVERIFIABLE'));
});

it('refuses a guessed, altered or unsealed set, a missing material basis and a future start', () => {
  const { sliceBasisKey: _absent, ...withoutBasis } = live();
  const refused = [
    statusOf({ set: Option.none() }),
    statusOf({ set: Option.some(sealedSet({ state: 'STAGING' })) }),
    statusOf({ presented: presented({ digest: otherDigest }) }),
    statusOf({ presented: presented({ setId: buildId }) }),
    statusOf({ presented: presented({ policyEpoch: 'policy-42' }) }),
    statusOf({ presented: presented({ validUntil: '2026-09-22T12:00:00.000Z' }) }),
    statusOf({ live: withoutBasis, members: [], productRefs: [] }),
    statusOf({ live: live({ sliceBasisKey: 'slice-basis-2' }), members: [], productRefs: [] }),
    statusOf({ live: live({ operationTime: '2026-09-22T09:59:59.999Z' }) }),
    // A Catalog verdict about another basis than the sealed one speaks for nothing, even CURRENT.
    statusOf({ live: live({ catalogSearchBasis: { stamp: 'catalog-other', verdict: 'CURRENT' } }) }),
  ];
  expect(refused).toStrictEqual(refused.map(() => 'UNVERIFIABLE'));
});

it('is STALE after an off-page change and when a served Product has no current proof of its own', () => {
  const staleCases = [
    statusOf({ live: live({ policyEpoch: 'policy-42' }), members: [], productRefs: [] }),
    statusOf({ live: live({ classificationBasis: 'classification-4' }), members: [], productRefs: [] }),
    statusOf({
      live: live({ catalogSearchBasis: { stamp: stamps.catalogBasis, verdict: 'STALE' } }),
      members: [],
      productRefs: [],
    }),
    statusOf({ live: live({ operationTime: '2026-09-22T11:00:00.001Z' }) }),
    statusOf({ productRefs: [productRef(productA), productRef(productC)] }),
    statusOf({ members: [member(productA), member(productB, { policyEpoch: 'policy-40' })] }),
    statusOf({ members: [member(productA), member(productB, { validUntil: '2026-09-22T10:30:00.000Z' })] }),
  ];
  expect(staleCases).toStrictEqual(staleCases.map(() => 'STALE'));
});

it('does not let a proof of another sealed set on the same bases cover a Product', () => {
  const onlyA = Option.some(sealedSet());
  const otherSet = sealedSet({ buildId: otherBuildId, digest: otherDigest, setId: otherSetId });
  const proofOfOtherSet = member(productB, { buildId: otherBuildId });
  expect(statusOf({ members: [member(productA)], productRefs: [productRef(productA)], set: onlyA })).toBe('CURRENT');
  expect(
    statusOf({
      members: [proofOfOtherSet],
      presented: presented({ digest: otherDigest, setId: otherSetId }),
      productRefs: [productRef(productB)],
      set: Option.some(otherSet),
    }),
  ).toBe('CURRENT');
  expect(statusOf({ members: [proofOfOtherSet], productRefs: [productRef(productB)], set: onlyA })).toBe('STALE');
  expect(
    statusOf({
      members: [member(productA), proofOfOtherSet],
      productRefs: [productRef(productA), productRef(productB)],
      set: onlyA,
    }),
  ).toBe('STALE');
});

it('covers only an exact Catalog Product: the same id under another owner or type proves nothing', () => {
  const variant = notAProduct(catalog, 'commerce.catalog.variant', productA);
  const otherOwner = notAProduct('commerce.pricing', 'commerce.catalog.product', productA);
  expect(statusOf({ productRefs: [productRef(productA)] })).toBe('CURRENT');
  expect(statusOf({ productRefs: [variant] })).toBe('STALE');
  expect(statusOf({ productRefs: [otherOwner] })).toBe('STALE');
  const encoded = encodeMember(member(productA));
  expect(decodesMember(encoded)).toBe(true);
  expect(decodesMember({ ...encoded, productRef: variant })).toBe(false);
  expect(decodesMember({ ...encoded, productRef: otherOwner })).toBe(false);
  expect(decodesMember({ ...encoded, productRef: { ...encoded.productRef, resourceId: 'not-a-uuid' } })).toBe(false);
});

it('accepts only the Assortment proof bound to the Product in the build as its proof', () => {
  const encoded = encodeMember(member(productB));
  expect(decodesMember(encoded)).toBe(true);
  expect(decodesMember({ ...encoded, coverageRef: encoded.productRef })).toBe(false);
  expect(decodesMember({ ...encoded, coverageRef: proofRef(productA) })).toBe(false);
  expect(decodesMember({ ...encoded, coverageRef: proofRef(productB, otherBuildId) })).toBe(false);
  expect(decodesMember({ ...encoded, coverageRef: proofRef(productB, buildId, otherTenantId) })).toBe(false);
  expect(
    decodesMember({ ...encoded, coverageRef: { ...encoded.coverageRef, resourceType: 'commerce.assortment.rule' } }),
  ).toBe(false);

  expect(statusOf({ members: [member(productA), selfProven] })).toBe('STALE');
  expect(statusOf({ members: [member(productA), sharedProof] })).toBe('STALE');
});

it('knows one Product by one canonical lowercase reference', () => {
  const encoded = encodeMember(member(productA));
  const upper = { ...encoded.productRef, resourceId: productA.toUpperCase() };
  const decodesProduct = flow(Schema.decodeUnknownOption(GuestCoverageProductRefSchema), Option.isSome);
  expect(decodesProduct(encoded.productRef)).toBe(true);
  expect(decodesProduct(upper)).toBe(false);
  expect(decodesProduct({ ...encoded.productRef, tenantId: tenantId.toUpperCase() })).toBe(false);
  expect(decodesMember({ ...encoded, productRef: upper })).toBe(false);
  expect(decodesReceipt({ terminal: true, throughProductId: productA.toUpperCase() })).toBe(false);
  expect(statusOf({ productRefs: [notAProduct(catalog, 'commerce.catalog.product', productA.toUpperCase())] })).toBe(
    'STALE',
  );
});

it('never answers with a count, a Product or the failed check', () => {
  const answers = [
    check(),
    check({ productRefs: [productRef(productC)] }),
    check({ set: Option.none() }),
    check({ live: live({ subjectClass: 'COUNTERPARTY' }) }),
  ];
  const keys = new Set(answers.flatMap((answer) => Object.keys(answer)));
  expect([...keys].toSorted()).toStrictEqual(['status', 'validFrom', 'validUntil']);
  expect(new Set(answers.map(({ status }) => status))).toStrictEqual(new Set(['CURRENT', 'STALE', 'UNVERIFIABLE']));

  expect(decodes({ status: 'CURRENT', validFrom, validUntil })).toBe(true);
  expect(decodes({ status: 'STALE' })).toBe(true);
  expect(decodes({ status: 'UNVERIFIABLE' })).toBe(true);
  expect(decodes({ omittedCount: 1, status: 'STALE' })).toBe(false);
  expect(decodes({ productRefs: [], status: 'UNVERIFIABLE' })).toBe(false);
  expect(decodes({ status: 'CURRENT' })).toBe(false);
  expect(decodes({ status: 'CURRENT', validFrom: validUntil, validUntil })).toBe(false);
  expect(decodes({ status: 'PARTIAL' })).toBe(false);
});

it('publishes a seal of exact stamps and pages of at most 30 unique Products', () => {
  expect(decodesSeal(stamps)).toBe(true);
  expect(decodesSeal({ ...stamps, validUntil: validFrom })).toBe(false);
  const malformedSeal = { ...stamps, digest: 'guess' };
  expect(decodesSeal(malformedSeal)).toBe(false);
  expect(Schema.decodeUnknownOption(GuestCoveragePresentedSealSchema)(malformedSeal)).toStrictEqual(Option.none());
  const uppercaseSet = { ...stamps, setId: setId.toUpperCase() };
  expect(decodesSeal(uppercaseSet)).toBe(false);
  expect(Schema.decodeUnknownOption(GuestCoveragePresentedSealSchema)(uppercaseSet)).toStrictEqual(Option.none());
  expect(decodesSeal({ ...stamps, subjectClass: 'GUEST' })).toBe(false);

  const contractProduct = (index: number) => ({
    moduleId: catalog,
    resourceId: `018f8b4e-35a2-7b51-8d56-91a4f37d${(0x70_00 + index).toString(16)}`,
    resourceType: 'commerce.catalog.product',
    tenantId,
  });
  const page = (count: number) => Array.from({ length: count }, (_unused, index) => contractProduct(index));
  const verify = (
    productRefs: readonly ReturnType<typeof contractProduct>[],
    selection: { readonly requestedMarketId?: string } = {},
  ) =>
    decodesVerify({
      channel: 'B2C',
      languageTag: 'cs-CZ',
      marketId: tenantId,
      productRefs,
      seal: stamps,
      ...selection,
    });
  expect(verify([])).toBe(true);
  expect(verify(page(30))).toBe(true);
  expect(verify(page(31))).toBe(false);
  expect(verify([contractProduct(1), contractProduct(1)])).toBe(false);
  const upperCase = { ...contractProduct(1), resourceId: contractProduct(1).resourceId.toUpperCase() };
  expect(verify([contractProduct(1), upperCase])).toBe(false);
  expect(verify([upperCase])).toBe(false);
  expect(verify([{ ...contractProduct(1), tenantId: tenantId.toUpperCase() }])).toBe(false);
  expect(verify([], { requestedMarketId: tenantId })).toBe(true);
  expect(verify([], { requestedMarketId: otherTenantId })).toBe(false);
  const { marketId: _resolved, ...withoutResolvedMarket } = {
    channel: 'B2C',
    languageTag: 'cs-CZ',
    marketId: tenantId,
    productRefs: [],
    seal: stamps,
  };
  expect(decodesVerify(withoutResolvedMarket)).toBe(false);

  const slice = { channel: 'B2C', languageTag: 'cs-CZ', marketId: tenantId, storefrontAppId: 'storefront-1' };
  const { catalogBasis } = stamps;
  const begin = { buildId, buildVersion: 1, catalogBasis, slice, step: 'BEGIN' };
  const nulText = 'a\u0000b';
  const mixedCaseId = '0B9F6C1E-7a54-4D1B-9c3e-5F2A8D6E4B10';
  expect(decodesBuild(begin)).toBe(true);
  expect(decodesBuild({ ...begin, slice: { ...slice, marketId: 'market-cz' } })).toBe(true);
  expect(decodesBuild({ ...begin, buildId: mixedCaseId })).toBe(false);
  expect(decodesBuild({ ...begin, slice: { ...slice, marketId: nulText } })).toBe(false);
  expect(
    Schema.decodeUnknownOption(GuestCoverageSetSchema)({
      ...stamps,
      applicability: { ...applicability, commerceMarketRef: market(nulText) },
      buildId,
      state: 'SEALED',
    }),
  ).toStrictEqual(Option.none());
  const first = contractProduct(0).resourceId;
  const second = contractProduct(1).resourceId;
  interface StagedInterval {
    readonly afterProductId?: string;
    readonly kind: string;
    readonly terminal: boolean;
    readonly through?: string;
    readonly throughProductId?: string;
  }
  const stages = (
    interval: StagedInterval,
    productRefs: readonly ReturnType<typeof contractProduct>[],
    pageOrdinal = interval.kind === 'root' ? 0 : 1,
  ) => decodesBuild({ buildId, catalogBasis, interval, pageOrdinal, productRefs, step: 'PAGE' });
  const emptyRoot = { kind: 'root', terminal: true };
  const emptySuffix = { afterProductId: second, kind: 'after', terminal: true };
  expect(stages(emptyRoot, [], 1)).toBe(false);
  expect(stages(emptySuffix, [], 0)).toBe(false);
  expect(stages(emptySuffix, page(1))).toBe(false);
  expect(
    decodesBuild({
      buildId,
      catalogBasis: nulText,
      interval: emptyRoot,
      pageOrdinal: 0,
      productRefs: [],
      step: 'PAGE',
    }),
  ).toBe(false);
  expect(stages({ kind: 'root', terminal: false, throughProductId: second }, page(2))).toBe(true);
  expect(stages({ afterProductId: first, kind: 'after', terminal: true, throughProductId: second }, [])).toBe(true);
  expect(stages(emptyRoot, [])).toBe(true);
  expect(stages(emptySuffix, [])).toBe(true);
  expect(stages({ kind: 'root', terminal: false }, [])).toBe(false);
  expect(stages({ kind: 'root', terminal: true }, page(1))).toBe(false);
  expect(stages({ kind: 'root', terminal: false, throughProductId: first }, page(2))).toBe(false);
  expect(stages({ afterProductId: first, kind: 'after', terminal: false, throughProductId: second }, page(2))).toBe(
    false,
  );
  expect(stages({ afterProductId: second, kind: 'after', terminal: true, throughProductId: second }, [])).toBe(false);
  expect(stages({ afterProductId: second, kind: 'after', terminal: true, throughProductId: first }, [])).toBe(false);
  expect(stages({ kind: 'root', terminal: true, through: 'position-1' }, [])).toBe(false);
  expect(stages({ kind: 'root', terminal: false, throughProductId: second }, [contractProduct(0), upperCase])).toBe(
    false,
  );
  expect(stages({ kind: 'root', terminal: false, throughProductId: second.toUpperCase() }, page(1))).toBe(false);
  expect(stages({ kind: 'root', terminal: false, throughProductId: contractProduct(40).resourceId }, page(31))).toBe(
    false,
  );
  const patchPart = { buildVersion: 2, catalogBasis, patchId: buildId, previous: { digest, setId }, slice };
  expect(decodesBuild({ ...patchPart, partOrdinal: 0, productRefs: page(30), step: 'PATCH', terminal: false })).toBe(
    true,
  );
  const terminalPatch = { ...patchPart, partOrdinal: 1, productRefs: page(15), step: 'PATCH', terminal: true };
  expect(decodesBuild(terminalPatch)).toBe(true);
  expect(decodesBuild({ ...terminalPatch, patchId: mixedCaseId })).toBe(false);
  expect(decodesBuild({ ...patchPart, productRefs: page(2), step: 'PATCH' })).toBe(false);
  expect(decodesBuild({ buildId, catalogBasis, pageCount: 1, step: 'SEAL', throughProductId: second })).toBe(true);
  expect(decodesBuild({ buildId, catalogBasis, pageCount: 1, step: 'SEAL' })).toBe(true);
  expect(decodesBuild({ buildId, catalogBasis, pageCount: 1, step: 'SEAL', through: 'position-1' })).toBe(false);
  expect(decodesBuild({ seal: { digest, setId }, slice, step: 'STATUS' })).toBe(true);
  expect(decodesBuild({ buildId, catalogBasis, slice, step: 'GRANT' })).toBe(false);
  expect(decodesBuild({ buildId, buildVersion: 1, catalogBasis, slice, step: 'BEGIN', tenantId })).toBe(false);

  expect(decodesResponse({ outcome: 'SEALED', seal: stamps, step: 'SEAL' })).toBe(true);
  expect(decodesResponse({ buildId, includedProductRefs: [], outcome: 'STAGED', pageOrdinal: 3, step: 'PAGE' })).toBe(
    true,
  );
  const staged = { includedProductRefs: page(2), outcome: 'STAGED', step: 'PATCH' };
  expect(decodesResponse({ ...staged, partOrdinal: 0, patchId: buildId })).toBe(true);
  expect(decodesResponse({ ...staged, partOrdinal: 0, patchId: buildId, seal: stamps })).toBe(false);
  expect(decodesResponse({ includedProductRefs: page(2), outcome: 'SEALED', seal: stamps, step: 'PATCH' })).toBe(true);
  expect(decodesResponse({ outcome: 'STALE', step: 'STATUS' })).toBe(true);
  expect(decodesResponse({ outcome: 'REJECTED', reason: 'NO_COMMON_INTERVAL', step: 'SEAL' })).toBe(true);
  expect(decodesResponse({ outcome: 'REJECTED', reason: 'BASIS_CHANGED', step: 'PAGE' })).toBe(true);
  expect(decodesResponse({ buildId, outcome: 'STAGED', pageOrdinal: 3, seal: stamps, step: 'PAGE' })).toBe(false);
});

it('intersects proof intervals and finds none when they share no instant', () => {
  const clipped = intersectCoverageIntervals([
    { validFrom: instant(validFrom), validUntil: instant(validUntil) },
    { validFrom: instant('2026-09-22T10:10:00.000Z'), validUntil: instant('2026-09-22T12:00:00.000Z') },
    { validFrom: instant('2026-09-22T09:00:00.000Z'), validUntil: instant('2026-09-22T10:40:00.000Z') },
  ]);
  expect(clipped).toStrictEqual(
    Option.some({
      validFrom: instant('2026-09-22T10:10:00.000Z'),
      validUntil: instant('2026-09-22T10:40:00.000Z'),
    }),
  );
  expect(
    Option.isNone(
      intersectCoverageIntervals([
        { validFrom: instant(validFrom), validUntil: instant(validUntil) },
        { validFrom: instant(validUntil), validUntil: instant('2026-09-22T12:00:00.000Z') },
      ]),
    ),
  ).toBe(true);
  expect(Option.isNone(intersectCoverageIntervals([]))).toBe(true);
});

/** The receipts the owner issues for the whole cover when exactly the given proofs were staged. */
const chainOf = (staged: readonly Member[]) => [
  receipt({ pageOrdinal: 0, positivesDigest: positivesOf(0, staged), throughProductId: productA }),
  receipt({
    afterProductId: productA,
    pageOrdinal: 1,
    positivesDigest: positivesOf(1, staged),
    throughProductId: productB,
  }),
  receipt({
    afterProductId: productB,
    pageOrdinal: 2,
    positivesDigest: positivesOf(2, staged),
    terminal: true,
    throughProductId: productC,
  }),
];
const chain = chainOf([]);
const emptyCatalog = [receipt({ terminal: true })];

it('accepts only a forward, contiguous page chain from the root to one terminal page', () => {
  const [first, second, third] = chain;
  expect(isCoveragePageChainComplete(chain)).toBe(true);
  expect(
    isCoveragePageChainComplete([third, first, second].flatMap((page) => (page === undefined ? [] : [page]))),
  ).toBe(true);
  expect(isCoveragePageChainComplete([receipt({ terminal: true, throughProductId: productA })])).toBe(true);
  expect(isCoveragePageChainComplete(emptyCatalog)).toBe(true);
  expect(
    isCoveragePageChainComplete([
      ...chain.slice(0, 2),
      receipt({ afterProductId: productB, pageOrdinal: 2, terminal: true }),
    ]),
  ).toBe(true);
  expect(isCoveragePageChainComplete([])).toBe(false);
  expect(isCoveragePageChainComplete(chain.slice(0, 2))).toBe(false);
  expect(isCoveragePageChainComplete(chain.filter(({ pageOrdinal }) => pageOrdinal !== 1))).toBe(false);
  expect(isCoveragePageChainComplete(chain.slice(1))).toBe(false);
  expect(
    isCoveragePageChainComplete([
      ...chain.slice(0, 2),
      receipt({ afterProductId: productA, pageOrdinal: 2, terminal: true, throughProductId: productC }),
    ]),
  ).toBe(false);
  expect(
    isCoveragePageChainComplete([
      receipt({ terminal: true, throughProductId: productA }),
      receipt({ afterProductId: productA, pageOrdinal: 1, terminal: true, throughProductId: productB }),
    ]),
  ).toBe(false);
});

it('refuses a chain that goes backward or repeats an endpoint, and an open page without a last Product', () => {
  const [first, second, third] = chain.flatMap((page) => [{ ...page }]);
  const withEnd = (page: (typeof chain)[number] | undefined, throughProductId: string) =>
    page === undefined ? [] : [{ ...page, throughProductId }];
  const firstPage = first === undefined ? [] : [first];
  const lastPage = third === undefined ? [] : [{ ...third, afterProductId: productA }];
  expect(isCoveragePageChainComplete([...firstPage, ...withEnd(second, productA), ...lastPage])).toBe(false);
  const backward = [
    ...withEnd(first, productB),
    ...(second === undefined ? [] : [{ ...second, afterProductId: productB, throughProductId: productA }]),
    ...lastPage,
  ];
  expect(isCoveragePageChainComplete(backward)).toBe(false);

  expect(decodesReceipt({ afterProductId: productB, pageOrdinal: 1, throughProductId: productA })).toBe(false);
  expect(decodesReceipt({ afterProductId: productB, pageOrdinal: 1, throughProductId: productB })).toBe(false);
  expect(decodesReceipt({ afterProductId: productA, pageOrdinal: 1 })).toBe(false);
  expect(decodesReceipt({})).toBe(false);
  expect(decodesReceipt({ terminal: true })).toBe(true);
  expect(decodesReceipt({ pageOrdinal: 1, terminal: true })).toBe(false);
  expect(decodesReceipt({ afterProductId: productA, terminal: true })).toBe(false);
  expect(decodesReceipt({ buildId: buildId.toUpperCase(), terminal: true })).toBe(false);
  expect(decodesReceipt({ catalogBasis: 'a\u0000b', terminal: true })).toBe(false);
  expect(decodesReceipt({ afterProductId: productA, pageOrdinal: 1, terminal: true })).toBe(true);
});

const basis = {
  applicability: sealedSet().applicability,
  buildId: sealedSet().buildId,
  catalogBasis: stamps.catalogBasis,
  classificationBasis: stamps.classificationBasis,
  policyEpoch: stamps.policyEpoch,
  sliceBasisKey: sealedSet().sliceBasisKey,
  validFrom: instant(validFrom),
  validUntil: instant(validUntil),
};
const wholeCover = { pageCount: 3, throughProductId: productC };
const sealInput = (staged: readonly Member[]) => ({
  basis,
  expected: wholeCover,
  members: staged,
  receipts: chainOf(staged),
  setId: Schema.decodeUnknownSync(GuestCoverageSetIdSchema)(setId),
});
const rejection = (
  staged: readonly Member[],
  receipts = chainOf(staged),
  expected: { readonly pageCount: number; readonly throughProductId?: string } = wholeCover,
) =>
  Effect.flip(sealGuestCoverageSet({ ...sealInput(staged), expected, receipts })).pipe(
    Effect.map(({ reason }) => reason),
  );
const wireSealOf = (set: ReturnType<typeof sealedSet>) => ({
  catalogBasis: set.catalogBasis,
  classificationBasis: set.classificationBasis,
  digest: set.digest,
  policyEpoch: set.policyEpoch,
  setId: set.setId,
  sliceBasisKey: set.sliceBasisKey,
  validFrom: DateTime.formatIso(set.validFrom),
  validUntil: DateTime.formatIso(set.validUntil),
});
const presentedOf = (set: ReturnType<typeof sealedSet>) =>
  Schema.decodeUnknownSync(GuestCoveragePresentedSealSchema)(wireSealOf(set));
const restaged = (pageOrdinal: number, overrides: ReceiptInput, staged: readonly Member[] = []) =>
  chainOf(staged).map((page) =>
    page.pageOrdinal === pageOrdinal ? receipt({ ...encodeReceipt(page), ...overrides }) : page,
  );

it.effect('seals exact Product proofs on their common interval and verifies as CURRENT', () =>
  Effect.gen(function* sealsExactProofs() {
    const staged = [member(productA), member(productC, { validUntil: '2026-09-22T10:45:00.000Z' })];
    const set = yield* sealGuestCoverageSet(sealInput(staged));
    expect(set.state).toBe('SEALED');
    expect(set.validUntil).toStrictEqual(instant('2026-09-22T10:45:00.000Z'));
    expect(Schema.is(GuestCoverageSetSchema)(set)).toBe(true);

    const seal = wireSealOf(set);
    expect(decodesSeal(seal)).toBe(true);
    const verified = {
      members: staged,
      presented: presentedOf(set),
      productRefs: [productRef(productA), productRef(productC)],
      set: Option.some(set),
    };
    expect(statusOf(verified)).toBe('CURRENT');
    const paddedSeal = { ...seal, policyEpoch: ` ${seal.policyEpoch} ` };
    expect(decodesSeal(paddedSeal)).toBe(false);
    expect(
      statusOf({ ...verified, presented: { ...verified.presented, policyEpoch: paddedSeal.policyEpoch } }),
    ).not.toBe('CURRENT');
    expect(statusOf({ ...verified, live: live({ operationTime: '2026-09-22T10:45:00.000Z' }) })).toBe('STALE');

    const empty = yield* sealGuestCoverageSet(sealInput([]));
    expect(empty.state).toBe('SEALED');
    expect(empty.digest).not.toBe(set.digest);
  }),
);

/*
 * The storefront fast path keeps a seal while Assortment's decision-set generation is the seal's policy epoch and the
 * clock is inside the seal interval, without joining the members: that is sound only because the seal writer seals the
 * intersection of every member's interval (the full build here; the incremental reseal intersects the previous seal,
 * the receipts and the members the same way, `guest-coverage-stage.ts`).
 */
it.effect('seals the intersection of the member intervals, inside every member', () =>
  Effect.gen(function* sealsMemberIntersection() {
    const staged = [
      member(productA, { validFrom: '2026-09-22T10:05:00.000Z' }),
      member(productC, { validUntil: '2026-09-22T10:45:00.000Z' }),
    ];
    const set = yield* sealGuestCoverageSet(sealInput(staged));
    expect([set.validFrom, set.validUntil]).toStrictEqual([
      instant('2026-09-22T10:05:00.000Z'),
      instant('2026-09-22T10:45:00.000Z'),
    ]);
    for (const proof of staged) {
      expect(DateTime.isLessThan(set.validFrom, proof.validFrom)).toBe(false);
      expect(DateTime.isGreaterThan(set.validUntil, proof.validUntil)).toBe(false);
    }
  }),
);

it.effect('seals only the exact positives every page receipt was issued for', () =>
  Effect.gen(function* sealsExactPositives() {
    const earlierProduct = '018f8b4e-35a2-7b51-8d56-91a4f37d6c00';
    const staged = [member(productA), member(productC), member(earlierProduct)];
    const issued = chainOf(staged);
    const changed = 'PAGE_POSITIVES_CHANGED';
    expect((yield* sealGuestCoverageSet({ ...sealInput(staged), receipts: issued })).state).toBe('SEALED');
    expect(yield* rejection([member(productA)], issued)).toBe(changed);
    expect(yield* rejection([], issued)).toBe(changed);
    expect(yield* rejection([...staged, member(productB)], issued)).toBe(changed);
    expect(
      yield* rejection(
        [member(productA), member(productC, { validUntil: '2026-09-22T10:45:00.000Z' }), member(earlierProduct)],
        issued,
      ),
    ).toBe(changed);
    expect(yield* rejection([member(productA)], chainOf([]))).toBe(changed);
    expect((yield* sealGuestCoverageSet({ ...sealInput([]), receipts: chainOf([]) })).state).toBe('SEALED');
  }),
);

it.effect('does not seal a Product proven by anything but its own Assortment proof', () =>
  Effect.gen(function* refusesUnboundProofs() {
    const unbound = 'UNBOUND_PROOF';
    expect(yield* rejection([member(productA), selfProven])).toBe(unbound);
    expect(yield* rejection([member(productA), sharedProof])).toBe(unbound);
    expect(
      yield* rejection([{ ...member(productA), coverageRef: member(productA, { buildId: otherBuildId }).coverageRef }]),
    ).toBe(unbound);
  }),
);

it.effect('seals the cover of an empty Catalog: one terminal root page with no last Product', () =>
  Effect.gen(function* sealsEmptyCatalog() {
    const input = { ...sealInput([]), expected: { pageCount: 1 }, receipts: emptyCatalog };
    const set = yield* sealGuestCoverageSet(input);
    expect(set.state).toBe('SEALED');
    expect(statusOf({ members: [], presented: presentedOf(set), productRefs: [], set: Option.some(set) })).toBe(
      'CURRENT',
    );
    expect(yield* rejection([], emptyCatalog, { pageCount: 1, throughProductId: productA })).toBe('COVER_INCOMPLETE');
  }),
);

it.effect('binds a page that proved nothing to the bases and the interval it was decided under', () =>
  Effect.gen(function* bindsEmptyPages() {
    expect(yield* rejection([], restaged(1, { policyEpoch: 'policy-40' }))).toBe('BASIS_MISMATCH');
    expect(yield* rejection([], restaged(1, { classificationBasis: 'classification-2' }))).toBe('BASIS_MISMATCH');
    expect(yield* rejection([], restaged(1, { sliceBasisKey: 'slice-basis-2' }))).toBe('BASIS_MISMATCH');
    expect(
      yield* rejection([member(productA)], restaged(2, { catalogBasis: 'catalog-basis-8' }, [member(productA)])),
    ).toBe('BASIS_MISMATCH');
    expect(yield* rejection([], restaged(1, { buildId: otherBuildId }))).toBe('FOREIGN_BUILD');
    expect(yield* rejection([], restaged(1, { validFrom: '2026-09-22T09:00:00.000Z', validUntil: validFrom }))).toBe(
      'NO_COMMON_INTERVAL',
    );

    const clipped = yield* sealGuestCoverageSet({
      ...sealInput([member(productA)]),
      receipts: restaged(1, { validUntil: '2026-09-22T10:20:00.000Z' }, [member(productA)]),
    });
    expect(clipped.validUntil).toStrictEqual(instant('2026-09-22T10:20:00.000Z'));
    const verified = { members: [], presented: presentedOf(clipped), productRefs: [], set: Option.some(clipped) };
    expect(statusOf({ ...verified, live: live({ operationTime: '2026-09-22T10:19:59.999Z' }) })).toBe('CURRENT');
    expect(statusOf({ ...verified, live: live({ operationTime: '2026-09-22T10:20:00.000Z' }) })).toBe('STALE');
  }),
);

it.effect('does not seal an incomplete cover, a mixed basis, a foreign or repeated Product or disjoint proofs', () =>
  Effect.gen(function* refusesToSeal() {
    expect(yield* rejection(members, chain.slice(0, 2))).toBe('COVER_INCOMPLETE');
    expect(yield* rejection(members, chain, { pageCount: 2, throughProductId: productC })).toBe('COVER_INCOMPLETE');
    expect(yield* rejection(members, chain, { pageCount: 3, throughProductId: productB })).toBe('COVER_INCOMPLETE');
    expect(yield* rejection(members, chain, { pageCount: 3 })).toBe('COVER_INCOMPLETE');
    expect(yield* rejection([member(productA, { pageOrdinal: 7 })])).toBe('UNSTAGED_PAGE');
    expect(yield* rejection([member(productA, { pageOrdinal: 1 })])).toBe('UNSTAGED_PAGE');
    expect(yield* rejection([member(productA, { buildId: otherBuildId })])).toBe('FOREIGN_BUILD');
    expect(yield* rejection([member(productA, { policyEpoch: 'policy-40' })])).toBe('BASIS_MISMATCH');
    expect(yield* rejection([member(productA, { classificationBasis: 'classification-2' })])).toBe('BASIS_MISMATCH');
    expect(yield* rejection([member(productA, { sliceBasisKey: 'slice-basis-2' })])).toBe('BASIS_MISMATCH');
    expect(yield* rejection([member(productA), member(productA)])).toBe('DUPLICATE_PRODUCT');
    expect(
      yield* rejection([
        member(productA, {
          coverageRef: proofRef(productA, buildId, otherTenantId),
          productRef: productRef(productA, otherTenantId),
        }),
      ]),
    ).toBe('FOREIGN_PRODUCT');
    expect(
      yield* rejection([member(productA, { validFrom: validUntil, validUntil: '2026-09-22T12:00:00.000Z' })]),
    ).toBe('NO_COMMON_INTERVAL');
  }),
);

it('publishes one build rejection for every seal rejection', () => {
  const published = GuestCoverageSealRejectionSchema.literals.map((reason) => [
    reason,
    publishedGuestCoverageRejection(reason),
  ]);
  expect(published.every(([, reason]) => Schema.is(GuestCoverageBuildRejectionSchema)(reason))).toBe(true);
  expect(Object.fromEntries(published)).toStrictEqual({
    BASIS_MISMATCH: 'BASIS_CHANGED',
    COVER_INCOMPLETE: 'COVER_INCOMPLETE',
    DUPLICATE_PRODUCT: 'BUILD_INCONSISTENT',
    FOREIGN_BUILD: 'BUILD_INCONSISTENT',
    FOREIGN_PRODUCT: 'BUILD_INCONSISTENT',
    NO_COMMON_INTERVAL: 'NO_COMMON_INTERVAL',
    PAGE_POSITIVES_CHANGED: 'BUILD_INCONSISTENT',
    UNBOUND_PROOF: 'BUILD_INCONSISTENT',
    UNSTAGED_PAGE: 'BUILD_INCONSISTENT',
  });
});

it('rejects malformed or padded opaque seal stamps without normalizing them', () => {
  const decodePresented = Schema.decodeUnknownOption(GuestCoveragePresentedSealSchema);
  expect(decodesSeal(stamps)).toBe(true);
  expect(Option.isSome(decodePresented(stamps))).toBe(true);

  const paddedPolicyEpoch = ` ${stamps.policyEpoch} `;
  for (const field of ['catalogBasis', 'classificationBasis', 'policyEpoch', 'sliceBasisKey']) {
    for (const value of [paddedPolicyEpoch, 'a\uD800b', 'a\uDC00b']) {
      const malformed = { ...stamps, [field]: value };
      expect(decodesSeal(malformed)).toBe(false);
      expect(Option.isNone(decodePresented(malformed))).toBe(true);
    }
  }
});

it('rejects unpaired surrogates in market IDs but hashes valid Unicode distinctly', () => {
  const begin = {
    buildId,
    buildVersion: 1,
    catalogBasis: stamps.catalogBasis,
    slice: { channel: 'B2C', languageTag: 'cs-CZ', storefrontAppId: 'storefront-1' },
    step: 'BEGIN',
  };
  const decodeSet = Schema.decodeUnknownOption(GuestCoverageSetSchema);
  const loneSurrogate = 'a\uD800b';
  expect(decodesBuild({ ...begin, slice: { ...begin.slice, marketId: loneSurrogate } })).toBe(false);
  expect(
    Option.isNone(decodeSet({ ...stamps, applicability: withMarket(loneSurrogate), buildId, state: 'SEALED' })),
  ).toBe(true);

  const distinctDigests = ['a�b', 'a😀b'].map((value) => {
    expect(decodesBuild({ ...begin, slice: { ...begin.slice, marketId: value } })).toBe(true);
    expect(decodesSeal({ ...stamps, policyEpoch: value })).toBe(true);
    const set = sealedSet({ applicability: withMarket(value), policyEpoch: value });
    expect(set.applicability.commerceMarketRef.resourceId).toBe(value);
    expect(set.policyEpoch).toBe(value);
    return {
      market: guestCoverageSetDigest({ basis: { ...basis, applicability: set.applicability }, members }),
      stamp: guestCoverageSetDigest({ basis: { ...basis, policyEpoch: set.policyEpoch }, members }),
    };
  });
  expect(new Set(distinctDigests.map(({ market: marketDigest }) => marketDigest)).size).toBe(2);
  expect(new Set(distinctDigests.map(({ stamp }) => stamp)).size).toBe(2);
});

it('binds the digest to the build and the set of exact Product proofs, not to staging order', () => {
  const first = guestCoverageSetDigest({ basis, members });
  expect(first).toMatch(/^v1-[0-9a-f]{64}$/u);
  expect(guestCoverageSetDigest({ basis, members: members.toReversed() })).toBe(first);
  expect(guestCoverageSetDigest({ basis, members: [member(productA)] })).not.toBe(first);
  expect(guestCoverageSetDigest({ basis: { ...basis, buildId: member(productA).buildId }, members })).toBe(first);
  expect(
    guestCoverageSetDigest({
      basis: { ...basis, buildId: member(productA, { buildId: otherBuildId }).buildId },
      members,
    }),
  ).not.toBe(first);
  expect(guestCoverageSetDigest({ basis: { ...basis, policyEpoch: 'policy-42' }, members })).not.toBe(first);
  expect(
    guestCoverageSetDigest({
      basis: {
        ...basis,
        applicability: sealedSet({ applicability: { ...applicability, sellingLegalEntityRef: seller('sle-2') } })
          .applicability,
      },
      members,
    }),
  ).not.toBe(first);
});
