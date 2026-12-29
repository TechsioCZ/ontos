import { DirectBindingSchema, DirectBundleSchema } from '../../shared/domain/direct-order.ts';
import { PreparedOrderPricingBindingResponseSchema } from '@app/commerce-order-contracts/prepared-order-pricing-binding';
import { PricingAcceptedOrderHandoffWireSchema } from '@app/pricing-contracts/domain/accepted-order-handoff';
import { DateTime, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  preparedPricingOf,
  PreparedPricingSchema,
  AcceptedPricingSchema,
  isAcceptedPricingValid,
} from '../../shared/domain/accepted-pricing.ts';
import { AcceptedPurchaseSchema } from '../../shared/domain/accepted-purchase.ts';
import { AcceptedCommercialSchema } from '../../shared/domain/accepted-commercial.ts';
import { acceptedCommercial } from '../support/accepted-commercial.ts';
import { acceptedPricing, quotationHandoff } from '../support/accepted-pricing.ts';
import { acceptedPurchase } from '../support/accepted-purchase.ts';

const candidateFields = (purchase: typeof AcceptedPurchaseSchema.Type) => {
  const [{ occurrenceId, selectionId, selectionRevision }] = purchase.lines;
  return {
    candidateHash: 'b'.repeat(64),
    prospective: [
      { assortmentRef: 'assortment', availabilityRef: 'availability', occurrenceId, selectionId, selectionRevision },
    ],
  } as const;
};

const quotedOrder = () => {
  const handoff = quotationHandoff();
  const {
    commitmentVerification: { confirmation },
    lineage,
    terms,
  } = handoff;
  const { purchase: candidate } = confirmation.binding;
  const [item] = candidate.lines;
  const base = acceptedPurchase('RETAIL');
  const [line] = base.lines;
  if (
    !item ||
    candidate.subject.kind !== 'AUTHENTICATED' ||
    terms.decision.purchasingContext.actor.kind !== 'PRINCIPAL' ||
    lineage.kind !== 'QUOTATION_TO_CONFIRMATION'
  ) {
    throw new Error('Expected retail quotation');
  }
  const purchase = Schema.decodeUnknownSync(Schema.toType(AcceptedPurchaseSchema))({
    ...base,
    buyer: {
      ...base.buyer,
      principalId: terms.decision.purchasingContext.actor.principalId,
      profileId: candidate.subject.subjectRef.resourceId,
    },
    channel: { ...base.channel, id: candidate.commercialScope.channelId },
    legalEntityId: candidate.commercialScope.sellingLegalEntityId,
    lines: [
      {
        ...line,
        occurrenceId: item.occurrenceId,
        product: { ...line.product, id: item.selection.productRef.resourceId },
        unit: item.quantity.unitRef.resourceId,
        variant: { ...line.variant, id: item.selection.variantRef.resourceId },
      },
    ],
    market: { ...base.market, id: candidate.commercialScope.marketId },
    tenantId: candidate.tenantId,
  });
  const original = acceptedCommercial(purchase);
  const commercial = Schema.decodeUnknownSync(Schema.toType(AcceptedCommercialSchema))({
    ...original,
    pricing: {
      ...original.pricing,
      breakdown: terms.breakdown,
      lines: [{ ...original.pricing.lines[0], ...terms.publishedLines[0] }],
      pricingNetCommercialTotal: { amount: terms.pricingNetCommercialTotal.amount, currency: 'CZK' },
    },
    pricingResultId: lineage.quotationRef,
  });
  const binding = {
    attemptId: DirectBindingSchema.fields.attemptId.make(lineage.attemptRef),
    bundleHash: lineage.decisionBundleHash,
    bundleId: DirectBindingSchema.fields.bundleId.make(lineage.decisionBundleRef),
    continuityId: DirectBindingSchema.fields.continuityId.make('continuity'),
    legalEntityId: purchase.legalEntityId,
    submissionId: purchase.submissionId,
    tenantId: purchase.tenantId,
  };
  const preparedPricing = {
    cartCandidateHash: 'b'.repeat(64),
    purchase: candidate,
    quotationRef: lineage.quotationRef,
    validUntil: confirmation.expiresAt,
  };
  const bundle = {
    ...candidateFields(purchase),
    bundleVersion: 'order-acceptance-bundle.v2' as const,
    candidateId: DirectBundleSchema.fields.candidateId.make(candidate.candidateRef),
    commercial,
    orderCommitmentTime: terms.decision.operationTime,
    preparedPricing,
    purchase,
  };
  const wire = Schema.encodeSync(PricingAcceptedOrderHandoffWireSchema)(handoff);
  const pricing = Schema.decodeUnknownSync(Schema.fromJsonString(AcceptedPricingSchema))(JSON.stringify(wire));
  return { binding, bundle, handoff, pricing };
};

it('adopts the exact retail #789 including the original revalidation and preserves it past expiry', () => {
  const { binding, bundle, handoff, pricing } = quotedOrder();
  const now = '2026-09-28T12:00:07.000Z';
  expect(isAcceptedPricingValid(pricing, bundle, binding, now)).toBe(true);
  expect(isAcceptedPricingValid(pricing, bundle, binding, '2026-09-28T12:00:25.000Z')).toBe(false);
  expect(Schema.decodeUnknownSync(PricingAcceptedOrderHandoffWireSchema)(pricing)).toEqual(handoff);
  for (const change of [
    { attemptId: DirectBindingSchema.fields.attemptId.make('other') },
    { bundleId: DirectBindingSchema.fields.bundleId.make('other') },
    { bundleHash: 'b'.repeat(64) },
    { tenantId: DirectBindingSchema.fields.tenantId.make('11111111-2222-4111-8111-111111111111') },
    { legalEntityId: DirectBindingSchema.fields.legalEntityId.make('11111111-2222-4111-8111-111111111111') },
  ]) {
    expect(isAcceptedPricingValid(pricing, bundle, { ...binding, ...change }, now)).toBe(false);
  }
  const { preparedPricing } = bundle;
  const { purchase } = preparedPricing;
  for (const change of [
    { candidateRef: 'another' },
    { currencyCode: 'EUR' },
    { subject: { ...purchase.subject, purchaseContext: { contextRef: 'other', contextRevision: '1' } } },
    { lines: purchase.lines.map((line) => ({ ...line, occurrenceId: 'other' })) },
  ]) {
    const changed = {
      ...bundle,
      preparedPricing: Schema.decodeUnknownSync(PreparedPricingSchema)({
        ...preparedPricing,
        purchase: { ...purchase, ...change },
      }),
    };
    expect(isAcceptedPricingValid(pricing, changed, binding, now)).toBe(false);
  }
});

for (const kind of ['GUEST', 'RETAIL', 'COUNTERPARTY'] as const) {
  it(`requires exact controlled Current evidence through write for ${kind}`, () => {
    const purchase = Schema.decodeUnknownSync(Schema.toType(AcceptedPurchaseSchema))({
      ...acceptedPurchase(kind),
      legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: '11111111-1111-4111-8111-111111111111',
    });
    const commercial = acceptedCommercial(purchase);
    const bundle = {
      ...candidateFields(purchase),
      bundleVersion: 'order-acceptance-bundle.v2' as const,
      candidateId: DirectBundleSchema.fields.candidateId.make('candidate'),
      commercial,
      orderCommitmentTime: '2026-12-20T10:00:00.000Z',
      purchase,
    };
    const binding = {
      attemptId: DirectBindingSchema.fields.attemptId.make('attempt'),
      bundleHash: 'c'.repeat(64),
      bundleId: DirectBindingSchema.fields.bundleId.make('bundle'),
      continuityId: DirectBindingSchema.fields.continuityId.make(purchase.authority.proof.id),
      legalEntityId: purchase.legalEntityId,
      submissionId: purchase.submissionId,
      tenantId: purchase.tenantId,
    };
    const pricing = Schema.decodeUnknownSync(AcceptedPricingSchema)(acceptedPricing(bundle, binding));
    const now = '2026-12-20T10:00:07.000Z';
    expect(isAcceptedPricingValid(pricing, bundle, binding, now)).toBe(true);
    expect(isAcceptedPricingValid(pricing, bundle, binding, '2026-12-20T10:00:03.000Z')).toBe(false);
    expect(isAcceptedPricingValid(pricing, bundle, binding, '2026-12-20T10:00:30.000Z')).toBe(false);
    expect(
      isAcceptedPricingValid(
        pricing,
        bundle,
        { ...binding, attemptId: DirectBindingSchema.fields.attemptId.make('other') },
        now,
      ),
    ).toBe(false);
    expect(
      isAcceptedPricingValid(
        pricing,
        { ...bundle, commercial: { ...commercial, pricingResultRevision: 2 } },
        binding,
        now,
      ),
    ).toBe(false);
  });
}

it('keeps v1 buyer identity mandatory and allows a Guest only on the direct binding', () => {
  const {
    commitmentVerification: { confirmation },
  } = quotationHandoff();
  const { binding } = confirmation;
  const { purchase } = binding;
  const { tenantId } = purchase;
  const response = {
    binding,
    cartCandidateHash: 'a'.repeat(64),
    cartCandidateRef: {
      moduleId: 'commerce.cart',
      resourceId: purchase.candidateRef,
      resourceType: 'commerce.cart.final-cart-candidate',
      tenantId,
    },
    legalEntityId: purchase.commercialScope.sellingLegalEntityId,
    observedAt: confirmation.issuedAt,
    tenantId,
    validUntil: confirmation.expiresAt,
  };
  const decode = Schema.decodeUnknownOption(PreparedOrderPricingBindingResponseSchema);
  const guest = {
    ...response,
    binding: {
      ...binding,
      purchase: {
        ...purchase,
        subject: {
          guestEvidenceRef: 'evidence',
          guestSessionRef: 'session',
          kind: 'GUEST',
          purchaseContext: purchase.subject.purchaseContext,
        },
      },
    },
    provenance: 'commerce.order.prepared-pricing-binding.v2',
  };
  const buyerPrincipalId = '12121212-1212-4212-8212-121212121212';
  expect(Option.isSome(decode(guest))).toBe(true);
  expect(Option.isNone(decode({ ...guest, buyerPrincipalId }))).toBe(true);
  const approved = {
    ...response,
    binding: { ...binding, decisionBundleVersion: 'order-acceptance-bundle.v1' },
    provenance: 'commerce.order.prepared-pricing-binding.v1',
  };
  expect(Option.isNone(decode(approved))).toBe(true);
  expect(Option.isSome(decode({ ...approved, buyerPrincipalId }))).toBe(true);
});

it('binds prepared pricing to the exact market, channel and configured choices', () => {
  const { bundle } = quotedOrder();
  const { preparedPricing, purchase } = bundle;
  for (const key of ['market', 'channel'] as const) {
    expect(
      preparedPricingOf({ ...bundle, purchase: { ...purchase, [key]: { ...purchase[key], id: 'other' } } }),
    ).toBeUndefined();
  }
  const [line] = purchase.lines;
  const definition = { ...line.product, kind: 'ConfigurationDefinition' as const, revision: 3 };
  const length = { choiceKey: 'length', definition, unit: line.unit, value: '30' };
  const finish = { choiceKey: 'finish', definition, value: 'red' };
  const frozen = Schema.decodeUnknownSync(PreparedPricingSchema)({
    ...preparedPricing,
    purchase: {
      ...preparedPricing.purchase,
      lines: preparedPricing.purchase.lines.map((item) => ({
        ...item,
        selection: {
          ...item.selection,
          configuration: {
            choices: [
              { choiceKey: 'finish', value: 'red' },
              {
                choiceKey: 'length',
                unit: { resourceRef: { ...item.quantity.unitRef, resourceType: 'commerce.catalog.unit' }, revision: 1 },
                value: '30',
              },
            ],
            definition: {
              resourceRef: { ...item.selection.productRef, resourceType: 'commerce.catalog.configuration-definition' },
              revision: 3,
            },
            productRef: item.selection.productRef,
            variantRef: item.selection.variantRef,
          },
        },
      })),
    },
  });
  const match = (configuration: readonly (typeof length | typeof finish)[]) =>
    preparedPricingOf({
      ...bundle,
      preparedPricing: frozen,
      purchase: Schema.decodeUnknownSync(Schema.toType(AcceptedPurchaseSchema))({
        ...purchase,
        lines: [{ ...line, configuration }],
      }),
    });
  expect(match([length, finish])).toBe(frozen);
  expect(match([length])).toBeUndefined();
  for (const change of [
    { choiceKey: 'width' },
    { unit: 'other' },
    { value: '50' },
    { definition: { ...definition, id: 'other' } },
    { definition: { ...definition, revision: 4 } },
  ]) {
    const changed = { ...length, ...change };
    expect(match([changed, { ...finish, definition: changed.definition }])).toBeUndefined();
  }
});

it('binds prepared pricing to the exact package content, set composition, quantity and unit', () => {
  const { bundle } = quotedOrder();
  const { preparedPricing, purchase } = bundle;
  const [line] = purchase.lines;
  const [item] = preparedPricing.purchase.lines;
  if (!item) {
    throw new Error('Expected a quoted line');
  }
  const packageId = '44444444-4444-4444-8444-444444444444';
  const setId = '55555555-5555-4555-8555-555555555555';
  const owned = (resourceType: string, resourceId: string) => ({
    ...item.selection.productRef,
    resourceId,
    resourceType,
  });
  const frozen = Schema.decodeUnknownSync(PreparedPricingSchema)({
    ...preparedPricing,
    purchase: {
      ...preparedPricing.purchase,
      lines: [
        {
          ...item,
          selection: {
            ...item.selection,
            packageOption: {
              contentRevision: { resourceRef: owned('commerce.catalog.package-definition', packageId), revision: 3 },
              optionRef: owned('commerce.catalog.package-definition', packageId),
            },
            setComposition: { resourceRef: owned('commerce.catalog.set-composition', setId), revision: 4 },
          },
        },
      ],
    },
  });
  const catalog = <K extends string>(kind: K, id: string, revision: number) => ({
    ...line.product,
    id,
    kind,
    revision,
  });
  const packageOption = {
    content: catalog('PackageContent', 'content-1', 3),
    option: catalog('PackageOption', packageId, 2),
    quantity: '10',
    unit: 'pcs',
  };
  const component = {
    membership: line.membership,
    product: line.product,
    quantity: '1',
    unit: line.unit,
    variant: line.variant,
  };
  const set = { components: [component], composition: catalog('SetComposition', setId, 4) };
  const unpacked = { ...line, set };
  const packed = { ...unpacked, packageOption };
  const match = (selected: typeof unpacked & Partial<Pick<typeof packed, 'packageOption'>>) =>
    preparedPricingOf({
      ...bundle,
      preparedPricing: frozen,
      purchase: Schema.decodeUnknownSync(Schema.toType(AcceptedPurchaseSchema))({ ...purchase, lines: [selected] }),
    });
  expect(match(packed)).toBe(frozen);
  for (const selected of [
    // A new Catalog content revision (10 -> 8 pieces) is not the confirmed package.
    { ...packed, packageOption: { ...packageOption, content: { ...packageOption.content, revision: 2 } } },
    { ...packed, packageOption: { ...packageOption, option: { ...packageOption.option, id: 'other' } } },
    // Loose pieces are not the confirmed package, and a later Set composition is not the pinned one.
    unpacked,
    { ...packed, set: { ...set, composition: { ...set.composition, revision: 5 } } },
    { ...packed, set: { ...set, composition: { ...set.composition, id: 'other' } } },
    { ...packed, quantity: '2' },
    { ...packed, unit: 'other' },
  ]) {
    expect(match(selected)).toBeUndefined();
  }
});

it('retains the exact Guest Current request through a bundle round trip and rejects conflicting evidence', () => {
  const { bundle, handoff } = quotedOrder();
  const { buyer } = acceptedPurchase('GUEST');
  if (buyer.kind !== 'GUEST') {
    throw new Error('Expected guest buyer');
  }
  const subject = { guestEvidenceRef: buyer.guestEvidenceRef.id, guestSessionRef: buyer.guestId, kind: buyer.kind };
  const { decision } = handoff.terms;
  const purchasingContext = { ...decision.purchasingContext, actor: subject, subject };
  const currentDecision = { decision: { ...decision, purchasingContext }, subject };
  const candidate = bundle.preparedPricing.purchase;
  const frozen = Schema.decodeUnknownSync(PreparedPricingSchema)({
    cartCandidateHash: bundle.candidateHash,
    currentDecision,
    purchase: { ...candidate, subject: { ...subject, purchaseContext: candidate.subject.purchaseContext } },
    validUntil: bundle.preparedPricing.validUntil,
  });
  const guest = {
    ...bundle,
    preparedPricing: frozen,
    purchase: { ...bundle.purchase, buyer, operationTime: DateTime.makeUnsafe(bundle.orderCommitmentTime) },
  };
  const codec = Schema.fromJsonString(DirectBundleSchema);
  const retained = Schema.decodeSync(codec)(Schema.encodeSync(codec)(guest));
  expect(preparedPricingOf(retained)?.currentDecision).toEqual(currentDecision);
  const reviewed = {
    ...currentDecision,
    decision: {
      ...currentDecision.decision,
      operationTime: new Date(Date.parse(bundle.orderCommitmentTime) - 1000).toISOString(),
    },
  };
  expect(
    preparedPricingOf({ ...guest, preparedPricing: { ...frozen, currentDecision: reviewed } })?.currentDecision,
  ).toEqual(reviewed);
  expect(preparedPricingOf({ ...guest, preparedPricing: { ...frozen, quotationRef: 'quote' } })).toBeUndefined();
  for (const change of [
    { operationTime: '2026-09-28T12:00:01.000Z' },
    {
      commercialScope: {
        ...decision.commercialScope,
        channelId: decision.commercialScope.channelId === 'B2C' ? 'B2B' : 'B2C',
      },
    },
    { purchasingContext: { ...purchasingContext, contextRevision: 'other' } },
    { lines: decision.lines.map((line) => ({ ...line, occurrenceId: 'different' })) },
  ]) {
    const preparedPricing = Schema.decodeUnknownSync(PreparedPricingSchema)({
      ...frozen,
      currentDecision: { decision: { ...currentDecision.decision, ...change }, subject },
    });
    expect(preparedPricingOf({ ...guest, preparedPricing })).toBeUndefined();
  }
});
