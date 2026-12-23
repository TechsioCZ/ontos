import { expect, it } from 'effect-rstest';
import { Schema } from 'effect';
import { AcceptedPurchaseSchema, isAcceptedPurchaseValid } from '../../shared/domain/accepted-purchase.ts';
import { acceptedPurchase } from '../support/accepted-purchase.ts';

const valid = Schema.is(AcceptedPurchaseSchema.check(Schema.makeFilter(isAcceptedPurchaseValid)));

for (const kind of ['GUEST', 'RETAIL', 'COUNTERPARTY'] as const) {
  it(`binds ${kind} authority to this buyer, store and submission`, () => {
    const purchase = acceptedPurchase(kind);
    expect(valid(purchase)).toBe(true);
    for (const change of [
      { tenantId: 'foreign' },
      { legalEntityId: 'foreign' },
      { storefrontId: 'other' },
      { submissionId: 'other' },
      { cartId: 'other' },
      { cartRevision: 1 },
      { closedCartRevision: 2 },
      { buyer: { ...purchase.buyer, partyId: 'other' } },
      { buyer: { ...purchase.buyer, principalId: 'other' } },
      { buyer: { ...purchase.buyer, profileId: 'other' } },
    ]) {
      expect(valid({ ...purchase, ...change })).toBe(false);
    }
    const { authority } = purchase;
    for (const change of [
      { recipient: 'other' },
      { decision: 'REVOKED' },
      { purpose: 'preview' },
      { expiresAt: authority.checkedAt },
      { right: null },
      { proof: { ...authority.proof, owner: 'other' } },
      {
        right:
          kind === 'GUEST'
            ? { ...authority.right, result: 'PARTY_UNRESOLVED' }
            : { ...authority.right, permission: 'retail.cart.prepare' },
      },
    ]) {
      expect(valid({ ...purchase, authority: { ...authority, ...change } })).toBe(false);
    }
  });
}

it('keeps Guest evidence tied to the invoice and confirmation separate from payer contacts', () => {
  const purchase = acceptedPurchase();
  const { confirmation, deliveryDestination, invoiceRecipient } = purchase;
  const payer = {
    channel: { kind: 'EMAIL', value: 'payer@example.test' },
    evidence: confirmation.evidence,
    purpose: 'PAYMENT',
    recipientId: 'payer',
    role: 'PAYER',
    usedAt: confirmation.usedAt,
  };
  expect(valid({ ...purchase, contacts: [payer] })).toBe(true);
  expect(valid({ ...purchase, confirmation: null, contacts: [payer] })).toBe(false);
  expect(valid({ ...purchase, confirmation: { ...confirmation, recipientId: 'payer' } })).toBe(false);
  expect(valid({ ...purchase, invoiceRecipient: { ...invoiceRecipient, origin: { kind: 'PROFILE' } } })).toBe(false);
  if (invoiceRecipient.origin.kind === 'GUEST_SNAPSHOT') {
    const { origin } = invoiceRecipient;
    expect(
      valid({
        ...purchase,
        invoiceRecipient: {
          ...invoiceRecipient,
          origin: { ...origin, guestEvidenceRef: { ...origin.guestEvidenceRef, revision: 1 } },
        },
      }),
    ).toBe(false);
  }
  expect(valid({ ...purchase, deliveryDestination: { ...deliveryDestination, cartRevision: 1 } })).toBe(false);
  expect(valid({ ...purchase, deliveryDestination: { ...deliveryDestination, result: 'DELIVERY_NOT_REQUIRED' } })).toBe(
    false,
  );
});

it('preserves separate identical selections and exact positive decimal quantities', () => {
  const purchase = acceptedPurchase();
  const [line] = purchase.lines;
  const other = { ...line, lineId: 'line-2', occurrenceId: 'occurrence-2' };
  expect(valid({ ...purchase, lines: [other, line] })).toBe(true);
  for (const change of [{ lineId: line.lineId }, { occurrenceId: line.occurrenceId }]) {
    expect(valid({ ...purchase, lines: [line, { ...other, ...change }] })).toBe(false);
  }
  for (const quantity of ['0.5', '10', '0.00000000000000000001']) {
    expect(valid({ ...purchase, lines: [{ ...line, quantity }] })).toBe(true);
  }
  for (const quantity of ['0', '0.00', '-1', '1e2', '1,2', 1]) {
    expect(valid({ ...purchase, lines: [{ ...line, quantity }] })).toBe(false);
  }
});

it('checks variant membership and preserves package and set revisions on one line', () => {
  const purchase = acceptedPurchase();
  const [line] = purchase.lines;
  const ref = (kind: string) => ({ ...line.product, id: kind, kind });
  const packageOption = { content: ref('PackageContent'), option: ref('PackageOption'), quantity: '2', unit: 'pcs' };
  const component = {
    membership: line.membership,
    product: line.product,
    quantity: '0.5',
    unit: 'm',
    variant: line.variant,
  };
  const set = { components: [component], composition: ref('SetComposition') };
  const packed = { ...line, packageOption, set };
  expect(valid({ ...purchase, lines: [packed] })).toBe(true);
  for (const change of [
    { name: '' },
    { language: ' ' },
    { variant: { ...line.variant, id: 'other' } },
    { product: { ...line.product, revision: 3 } },
    { packageOption: { ...packageOption, content: null } },
    { set: { ...set, components: [{ ...component, variant: { ...line.variant, revision: 1 } }] } },
  ]) {
    expect(valid({ ...purchase, lines: [{ ...packed, ...change }] })).toBe(false);
  }
});

it('requires a verified pickup point or explicit no-delivery evidence for this submission', () => {
  const purchase = acceptedPurchase();
  const { deliveryDestination } = purchase;
  const { evidence } = deliveryDestination;
  const place = { ...evidence, kind: 'PickupPoint', owner: 'commerce.delivery' };
  const pickup = { ...deliveryDestination, destination: { kind: 'PICKUP', place } };
  expect(valid({ ...purchase, deliveryDestination: pickup })).toBe(true);
  expect(
    valid({
      ...purchase,
      deliveryDestination: { ...pickup, destination: { kind: 'PICKUP', place: { ...place, tenantId: 'other' } } },
    }),
  ).toBe(false);
  const noDelivery = {
    cartRevision: purchase.cartRevision,
    evidence: { ...evidence, kind: 'ORDER_ACCEPTANCE_NO_DELIVERY_V1' },
    legalEntityId: purchase.legalEntityId,
    profileId: purchase.buyer.profileId,
    result: 'DELIVERY_NOT_REQUIRED',
    submissionId: purchase.submissionId,
  };
  expect(valid({ ...purchase, deliveryDestination: noDelivery })).toBe(true);
  expect(valid({ ...purchase, deliveryDestination: { ...noDelivery, submissionId: 'other' } })).toBe(false);
});

it('requires distinct choice keys under one configuration definition revision', () => {
  const purchase = acceptedPurchase();
  const [line] = purchase.lines;
  const definition = { ...line.product, kind: 'ConfigurationDefinition' };
  const first = { choiceKey: 'finish', definition, value: 'red' };
  const second = { ...first, choiceKey: 'length', value: '30' };
  const accepts = (choice: typeof first) =>
    valid({ ...purchase, lines: [{ ...line, configuration: [first, choice] }] });
  expect(accepts(second)).toBe(true);
  expect(accepts(first)).toBe(false);
  expect(accepts({ ...second, definition: { ...definition, id: 'other' } })).toBe(false);
  expect(accepts({ ...second, definition: { ...definition, revision: 3 } })).toBe(false);
});
