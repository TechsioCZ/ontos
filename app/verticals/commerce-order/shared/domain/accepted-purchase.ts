import { CommunicationRecipientPrivacySchema } from '@app/communications-contracts/communication-request';
import { DateTime, Schema } from 'effect';

const text = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(256));
const revision = Schema.Int.check(Schema.isGreaterThan(0));
const quantity = Schema.String.check(Schema.isPattern(/^(?=.*[1-9])(?:0|[1-9]\d*)(?:\.\d+)?$/u));
const instant = Schema.DateTimeUtcFromString;
const source = <O extends string, K extends string>(owner: O, kind: K) =>
  Schema.Struct({
    id: text,
    kind: Schema.Literal(kind),
    owner: Schema.Literal(owner),
    revision,
    tenantId: text.pipe(Schema.brand('TenantId')),
  });
const customer = <K extends string>(kind: K) => source('commerce.customer-context', kind);
const catalog = <K extends string>(kind: K) => source('catalog', kind);
const measure = { quantity, unit: text };
const selection = {
  membership: Schema.Struct({
    evidence: catalog('SelectionMembership'),
    productId: text.pipe(Schema.brand('ProductId')),
    productRevision: revision,
    variantId: text.pipe(Schema.brand('VariantId')),
    variantRevision: revision,
  }),
  product: catalog('Product'),
  variant: catalog('Variant'),
};
const line = Schema.Struct({
  language: text,
  lineId: text.pipe(Schema.brand('LineId')),
  name: text,
  occurrenceId: text.pipe(Schema.brand('PurchaseDemandOccurrenceId')),
  productCode: Schema.optionalKey(text),
  selectionId: text.pipe(Schema.brand('SelectionId')),
  selectionRevision: revision,
  ...measure,
  ...selection,
  configuration: Schema.Array(
    Schema.Struct({
      choiceKey: text.pipe(Schema.brand('CatalogConfigurationChoiceKey')),
      definition: catalog('ConfigurationDefinition'),
      unit: Schema.optionalKey(text),
      value: text,
    }),
  ).check(
    Schema.makeFilter((choices) => {
      const [first] = choices;
      return (
        new Set(choices.map(({ choiceKey }) => choiceKey)).size === choices.length &&
        choices.every(
          ({ definition }) =>
            definition.id === first?.definition.id && definition.revision === first.definition.revision,
        )
      );
    }),
  ),
  normalization: Schema.optionalKey(Schema.Struct({ ...measure, rule: catalog('QuantityRule') })),
  packageOption: Schema.optionalKey(
    Schema.Struct({ content: catalog('PackageContent'), option: catalog('PackageOption'), ...measure }),
  ),
  set: Schema.optionalKey(
    Schema.Struct({
      components: Schema.NonEmptyArray(Schema.Struct({ ...selection, ...measure })),
      composition: catalog('SetComposition'),
    }),
  ),
});
const scope = {
  cartId: text.pipe(Schema.brand('CartId')),
  cartRevision: revision,
  legalEntityId: text.pipe(Schema.brand('LegalEntityId')),
  storefrontId: text.pipe(Schema.brand('StorefrontId')),
  submissionId: text.pipe(Schema.brand('OrderSubmissionRef')),
  tenantId: text.pipe(Schema.brand('TenantId')),
};
const identity = { partyId: text.pipe(Schema.brand('PartyId')), profileId: text.pipe(Schema.brand('ProfileId')) };
const guest = {
  guestEvidenceRef: customer('GuestPurchaseContext'),
  guestId: text.pipe(Schema.brand('GuestId')),
  kind: Schema.Literal('GUEST'),
  principalId: Schema.Null,
};
const buyer = Schema.Union([
  Schema.Struct({ ...identity, ...guest }),
  Schema.Struct({ ...identity, kind: Schema.Literal('RETAIL'), principalId: text.pipe(Schema.brand('PrincipalId')) }),
  Schema.Struct({
    ...identity,
    counterpartyId: text.pipe(Schema.brand('CounterpartyId')),
    kind: Schema.Literal('COUNTERPARTY'),
    principalId: text.pipe(Schema.brand('PrincipalId')),
  }),
]);
const address = Schema.Struct({ city: text, country: text, postalCode: text, street: text });
const resolution = {
  cartRevision: revision,
  legalEntityId: text.pipe(Schema.brand('LegalEntityId')),
  profileId: text.pipe(Schema.brand('ProfileId')),
  submissionId: text.pipe(Schema.brand('OrderSubmissionRef')),
};
const contact = {
  evidence: customer('Contact'),
  privacy: Schema.optionalKey(CommunicationRecipientPrivacySchema),
  recipientId: text.pipe(Schema.brand('RecipientId')),
  usedAt: instant,
};
const email = text.check(Schema.isPattern(/^[^\s@]+@[^\s@]+$/u));

export const AcceptedPurchaseSchema = Schema.Struct({
  ...scope,
  authority: Schema.Struct({
    decision: Schema.Literal('GRANTED'),
    profileState: Schema.Literal('ACTIVE'),
    ...scope,
    buyer,
    checkedAt: instant,
    expiresAt: instant,
    proof: customer('PurchaseSubmission'),
    purpose: Schema.Literal('commerce.order.order.commit'),
    recipient: Schema.Literal('commerce.order'),
    right: Schema.Union([
      Schema.Struct({
        attribution: customer('GuestAttribution'),
        continuity: Schema.Literal('VERIFIED'),
        kind: Schema.Literal('GUEST'),
        result: Schema.Literal('ATTRIBUTED'),
      }),
      Schema.Struct({
        binding: customer('RetailPortalProfileBinding'),
        grant: customer('RetailPortalPermissionGrant'),
        kind: Schema.Literal('RETAIL'),
        permission: Schema.Literal('retail.purchase.submit'),
      }),
      Schema.Struct({
        binding: customer('CounterpartyBuyer'),
        grant: customer('CounterpartyPermissionGrant'),
        kind: Schema.Literal('COUNTERPARTY'),
        permission: Schema.Literal('counterparty.purchase.submit'),
      }),
    ]),
  }),
  buyer,
  channel: source('commerce.channel', 'Channel'),
  choices: Schema.Array(Schema.Struct({ key: text, value: text })),
  closedCartRevision: revision,
  confirmation: Schema.Struct({
    ...contact,
    email,
    purpose: Schema.Literal('ORDER_CONFIRMATION'),
    role: Schema.Literal('ORDERER'),
  }),
  contacts: Schema.Array(
    Schema.Struct({
      ...contact,
      channel: Schema.Union([
        Schema.Struct({ kind: Schema.Literal('EMAIL'), value: email }),
        Schema.Struct({ kind: Schema.Literal('PHONE'), value: text }),
      ]),
      purpose: Schema.Literals(['DELIVERY', 'PAYMENT', 'INVOICE']),
      role: Schema.Literals(['SHIPMENT_RECIPIENT', 'PAYER', 'INVOICE_RECIPIENT']),
    }),
  ),
  currency: text,
  deliveryDestination: Schema.Union([
    Schema.Struct({
      ...resolution,
      evidence: customer('ORDER_ACCEPTANCE_NO_DELIVERY_V1'),
      result: Schema.Literal('DELIVERY_NOT_REQUIRED'),
    }),
    Schema.Struct({
      ...resolution,
      destination: Schema.Union([
        Schema.Struct({ address, kind: Schema.Literal('POSTAL') }),
        Schema.Struct({ kind: Schema.Literal('PICKUP'), place: source('commerce.delivery', 'PickupPoint') }),
      ]),
      evidence: customer('ORDER_ACCEPTANCE_DELIVERY_DESTINATION_V1'),
      recipient: text,
      result: Schema.Literal('DELIVERY_DESTINATION_RESOLVED'),
    }),
  ]),
  invoiceRecipient: Schema.Struct({
    ...resolution,
    address,
    evidence: customer('ORDER_ACCEPTANCE_INVOICE_RECIPIENT_V1'),
    name: text,
    origin: Schema.Union([
      Schema.Struct({ guestEvidenceRef: guest.guestEvidenceRef, kind: Schema.Literal('GUEST_SNAPSHOT') }),
      Schema.Struct({ kind: Schema.Literal('PROFILE') }),
      Schema.Struct({
        counterpartyId: text.pipe(Schema.brand('CounterpartyId')),
        kind: Schema.Literal('COUNTERPARTY'),
      }),
    ]),
    partyId: text.pipe(Schema.brand('PartyId')),
    registrationId: Schema.optionalKey(text.pipe(Schema.brand('RegistrationId'))),
    result: Schema.Literal('INVOICE_RECIPIENT_RESOLVED'),
    vatId: Schema.optionalKey(text.pipe(Schema.brand('VatId'))),
  }),
  lines: Schema.NonEmptyArray(line),
  locale: text,
  market: source('commerce.market-catalog', 'Market'),
  operationTime: instant,
});
export type AcceptedPurchase = typeof AcceptedPurchaseSchema.Type;

const sameBuyer = Schema.toEquivalence(buyer);
const sameGuest = Schema.toEquivalence(guest.guestEvidenceRef);
const validSelection = ({
  membership,
  product,
  variant,
}: Pick<AcceptedPurchase['lines'][number], 'product' | 'variant' | 'membership'>) =>
  product.id === membership.productId &&
  product.revision === membership.productRevision &&
  variant.id === membership.variantId &&
  variant.revision === membership.variantRevision;

const inTenant = (purchase: AcceptedPurchase): boolean => {
  const { authority, confirmation, deliveryDestination, invoiceRecipient, lines, tenantId } = purchase;
  const { right } = authority;
  const sources = [
    purchase.channel,
    purchase.market,
    authority,
    authority.proof,
    ...(right.kind === 'GUEST' ? [right.attribution] : [right.binding, right.grant]),
    purchase.buyer.kind === 'GUEST' ? purchase.buyer.guestEvidenceRef : undefined,
    invoiceRecipient.evidence,
    deliveryDestination.evidence,
    deliveryDestination.result === 'DELIVERY_DESTINATION_RESOLVED' && deliveryDestination.destination.kind === 'PICKUP'
      ? deliveryDestination.destination.place
      : undefined,
    ...[confirmation, ...purchase.contacts].map((item) => item.evidence),
    ...lines.flatMap((item) => [
      item.normalization?.rule,
      item.packageOption?.option,
      item.packageOption?.content,
      item.set?.composition,
      ...item.configuration.map((entry) => entry.definition),
      ...[item, ...(item.set?.components ?? [])].flatMap((entry) => [
        entry.product,
        entry.variant,
        entry.membership.evidence,
      ]),
    ]),
  ];
  return sources.every((item) => item === undefined || item.tenantId === tenantId);
};

const validRecipient = (purchase: AcceptedPurchase) => {
  const {
    buyer: subject,
    confirmation,
    invoiceRecipient: { origin, partyId },
  } = purchase;
  const actor: string = subject.principalId ?? subject.guestId;
  if (subject.partyId !== partyId || confirmation.recipientId !== actor) {
    return false;
  }
  if (subject.kind === 'GUEST') {
    return origin.kind === 'GUEST_SNAPSHOT' && sameGuest(origin.guestEvidenceRef, subject.guestEvidenceRef);
  }
  if (subject.kind === 'RETAIL') {
    return origin.kind === 'PROFILE';
  }
  return origin.kind === 'COUNTERPARTY' && origin.counterpartyId === subject.counterpartyId;
};

const purposes = { INVOICE_RECIPIENT: 'INVOICE', PAYER: 'PAYMENT', SHIPMENT_RECIPIENT: 'DELIVERY' } as const;

export const isAcceptedPurchaseValid = (purchase: AcceptedPurchase): boolean => {
  if (!Schema.is(AcceptedPurchaseSchema)(purchase)) {
    return false;
  }
  const { authority, buyer: subject, lines } = purchase;
  return (
    inTenant(purchase) &&
    authority.storefrontId === purchase.storefrontId &&
    authority.cartId === purchase.cartId &&
    [authority, purchase.invoiceRecipient, purchase.deliveryDestination].every(
      (item) =>
        item.submissionId === purchase.submissionId &&
        item.cartRevision === purchase.cartRevision &&
        item.legalEntityId === purchase.legalEntityId,
    ) &&
    purchase.invoiceRecipient.profileId === subject.profileId &&
    purchase.deliveryDestination.profileId === subject.profileId &&
    sameBuyer(subject, authority.buyer) &&
    authority.right.kind === subject.kind &&
    DateTime.isLessThan(authority.checkedAt, authority.expiresAt) &&
    purchase.closedCartRevision > purchase.cartRevision &&
    validRecipient(purchase) &&
    purchase.contacts.every((item) => purposes[item.role] === item.purpose) &&
    new Set(lines.map((item) => item.lineId)).size === lines.length &&
    new Set(lines.map((item) => item.occurrenceId)).size === lines.length &&
    lines.every((item) => validSelection(item) && (item.set === undefined || item.set.components.every(validSelection)))
  );
};
