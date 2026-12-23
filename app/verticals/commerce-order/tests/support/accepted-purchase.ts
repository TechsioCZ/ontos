import { Schema } from 'effect';
import { AcceptedPurchaseSchema } from '../../shared/domain/accepted-purchase.ts';
import type { AcceptedPurchase } from '../../shared/domain/accepted-purchase.ts';

const defaults = {
  cartId: 'cart-1',
  cartRevision: 2,
  legalEntityId: 'seller-1',
  storefrontId: 'store-1',
  submissionId: 'submission-1',
  tenantId: 'tenant-1',
};
const address = { city: 'Prague', country: 'CZ', postalCode: '11000', street: 'Main 1' };
const operationTime = '2026-01-01T10:00:00Z';

export const acceptedPurchase = (
  path: 'GUEST' | 'RETAIL' | 'COUNTERPARTY' = 'GUEST',
  overrides: Partial<typeof defaults> = {},
): AcceptedPurchase => {
  const scope = { ...defaults, ...overrides };
  const ref = <O extends string, K extends string>(owner: O, kind: K, id: string) => ({
    id,
    kind,
    owner,
    revision: 2,
    tenantId: scope.tenantId,
  });
  const customer = <K extends string>(kind: K) => ref('commerce.customer-context', kind, `${kind}-1`);

  const identity = { partyId: 'party-1', profileId: 'profile-1' };
  const guestEvidenceRef = customer('GuestPurchaseContext');
  const counterpartyId = 'counterparty-1';
  const principalId = '12345678-4321-4123-a123-123456789abc';
  const { buyer, origin, right } = (
    {
      COUNTERPARTY: {
        buyer: { ...identity, counterpartyId, kind: 'COUNTERPARTY', principalId },
        origin: { counterpartyId, kind: 'COUNTERPARTY' },
        right: {
          binding: customer('CounterpartyBuyer'),
          grant: customer('CounterpartyPermissionGrant'),
          kind: 'COUNTERPARTY',
          permission: 'counterparty.purchase.submit',
        },
      },
      GUEST: {
        buyer: { ...identity, guestEvidenceRef, guestId: 'guest-1', kind: 'GUEST', principalId: null },
        origin: { guestEvidenceRef, kind: 'GUEST_SNAPSHOT' },
        right: {
          attribution: customer('GuestAttribution'),
          continuity: 'VERIFIED',
          kind: 'GUEST',
          result: 'ATTRIBUTED',
        },
      },
      RETAIL: {
        buyer: { ...identity, kind: 'RETAIL', principalId },
        origin: { kind: 'PROFILE' },
        right: {
          binding: customer('RetailPortalProfileBinding'),
          grant: customer('RetailPortalPermissionGrant'),
          kind: 'RETAIL',
          permission: 'retail.purchase.submit',
        },
      },
    } as const
  )[path];
  const resolution = {
    cartRevision: scope.cartRevision,
    legalEntityId: scope.legalEntityId,
    profileId: identity.profileId,
    submissionId: scope.submissionId,
  };
  return Schema.decodeSync(AcceptedPurchaseSchema)({
    ...scope,
    authority: {
      decision: 'GRANTED',
      profileState: 'ACTIVE',
      ...scope,
      buyer,
      checkedAt: '2026-01-01T10:00:04Z',
      expiresAt: '2026-01-01T10:00:34Z',
      proof: customer('PurchaseSubmission'),
      purpose: 'commerce.order.order.commit',
      recipient: 'commerce.order',
      right,
    },
    buyer,
    channel: ref('commerce.channel', 'Channel', 'channel-1'),
    choices: [],
    closedCartRevision: 3,
    confirmation: {
      email: 'buyer@example.test',
      evidence: customer('Contact'),
      purpose: 'ORDER_CONFIRMATION',
      recipientId: path === 'GUEST' ? 'guest-1' : principalId,
      role: 'ORDERER',
      usedAt: operationTime,
    },
    contacts: [],
    currency: 'CZK',
    deliveryDestination: {
      ...resolution,
      destination: { address, kind: 'POSTAL' },
      evidence: customer('ORDER_ACCEPTANCE_DELIVERY_DESTINATION_V1'),
      recipient: 'Recipient',
      result: 'DELIVERY_DESTINATION_RESOLVED',
    },
    invoiceRecipient: {
      ...resolution,
      address,
      evidence: customer('ORDER_ACCEPTANCE_INVOICE_RECIPIENT_V1'),
      name: 'Example',
      origin,
      partyId: identity.partyId,
      result: 'INVOICE_RECIPIENT_RESOLVED',
    },
    lines: [
      {
        configuration: [],
        language: 'cs',
        lineId: 'line-1',
        membership: {
          evidence: ref('catalog', 'SelectionMembership', 'membership-1'),
          productId: 'product-1',
          productRevision: 2,
          variantId: 'variant-1',
          variantRevision: 2,
        },
        name: 'Stůl',
        occurrenceId: 'occurrence-1',
        product: ref('catalog', 'Product', 'product-1'),
        quantity: '1',
        selectionId: 'selection-1',
        selectionRevision: 2,
        unit: 'pcs',
        variant: ref('catalog', 'Variant', 'variant-1'),
      },
    ],
    locale: 'cs-CZ',
    market: ref('commerce.market-catalog', 'Market', 'market-1'),
    operationTime,
  });
};
