import { Effect } from 'effect';
import type { Purchase } from '../../shared/domain/applicability.ts';
import type { Configuration } from '../../shared/domain/configuration.ts';
import { DeliveryEvidenceUnavailable, optionalField } from '../../src/domain/delivery-evidence.ts';
import type { DeliverySources, CheckoutFacts } from '../../src/domain/delivery-evidence.ts';

export const scope = {
  legalEntityId: '00000000-0000-4000-8000-000000000002',
  principalId: '00000000-0000-4000-8000-000000000003',
  tenantId: '00000000-0000-4000-8000-000000000001',
  trustedStorefrontId: 'shop',
};
export const binding = { cartRef: 'cart', cartRevision: '1', contextRef: 'context', purchaseRef: 'purchase' };
const proof = { revision: '1', sourceRef: 'owner', state: 'CURRENT', validUntil: 100 } as const;
const quantity = { unit: 'pc', value: '1' };
const market = { legalEntityId: scope.legalEntityId, marketId: 'market', tenantId: scope.tenantId };
export const guest: Purchase = {
  ...market,
  ...proof,
  ...binding,
  actor: { continuityVerified: true, guestContextRef: 'session', guestId: 'guest', kind: 'GUEST' },
  cartRevisionId: '00000000-0000-4000-8000-000000000004',
  channel: 'B2C',
  contextRevision: '1',
  occurrences: [
    {
      availability: quantity,
      catalog: { ...proof, selectionRef: 'stock' },
      catalogSelectionIdentity: 'stock',
      occurrenceRef: 'line',
      pricing: quantity,
      requested: quantity,
      resulting: quantity,
      selectionRef: 'stock',
      variantRef: 'sku',
    },
  ],
  preparation: 'VERIFIED',
  priceMode: { ...proof, ...binding, mode: 'GROSS' },
  storefrontId: 'shop',
};
export const home = (amountMinor = 9900, methodRef = 'home', channel: Purchase['channel'] = 'B2C'): Configuration => {
  const context = { ...market, channel, storefrontId: 'shop' };
  const service = { ...proof, serviceRef: methodRef, sourceRef: 'PPL' };
  const method = { ...service, enabled: true, kind: 'HOME', methodRef } as const;
  return {
    methods: [
      {
        language: 'cs',
        method: {
          ...method,
          countries: ['CZ'],
          excludedSelections: [],
          excludedVariants: [],
          geography: { ...service, authority: 'CARRIER', carrierProvidesRules: true, requirement: 'COUNTRY' },
          prepaymentOnly: true,
          providerRef: 'PPL',
          quantityLimits: [],
          scopes: [context],
        },
        requiresPhone: false,
        revision: 1,
        shortName: 'Home',
        tariffs: [
          {
            ...market,
            amountBasis: 'GROSS',
            amountMinor,
            audience: 'COMMON',
            country: 'CZ',
            currency: 'CZK',
            methodRef,
            revision: 1,
            tariffId: 'fixed',
            validFrom: 1,
            validUntil: 100,
          },
        ],
      },
    ],
    providers: [
      {
        revision: 1,
        route: {
          ...context,
          ...method,
          accountRef: 'simulation',
          country: 'CZ',
          credentialRef: 'simulation',
          environment: 'TEST',
          family: 'SERVICE',
          path: 'SYMMY',
          routeRef: 'route',
          symmyAvailable: true,
        },
      },
    ],
  };
};
const unexpected = () => Effect.die('Unexpected owner request');
export const simulatedOwners = (purchase = guest, overrides: Partial<CheckoutFacts> = {}): DeliverySources => {
  const { actor, cartRevision, channel, purchaseRef } = purchase;
  const evidence = {
    purchase: {
      ...market,
      cartRevision,
      channel,
      purchaseRef,
      ...optionalField('counterpartyId', channel === 'B2B' && actor.kind === 'PRINCIPAL' ? actor.subjectId : undefined),
    },
    revision: '1',
    sourceRef: 'owner',
    validUntil: 100,
  };
  return {
    checkout: () =>
      Effect.succeed<CheckoutFacts>({
        destination: { ...proof, country: 'CZ', destinationRef: 'address', kind: 'HOME' },
        goods: {
          ...evidence,
          displayBasis: 'GROSS',
          sellerVatPayer: true,
          ...optionalField('buyerVatPayer', channel === 'B2B' ? false : undefined),
        },
        promotionRequired: false,
        purchase,
        ...overrides,
      }),
    collection: unexpected,
    directory: unexpected,
    pickup: unexpected,
    promotion: unexpected,
    service: ({ configuration, route, targetRef }) =>
      configuration.method.methodRef === 'outage'
        ? Effect.fail(new DeliveryEvidenceUnavailable({ reason: 'UNAVAILABLE' }))
        : Effect.succeed({
            targetRef,
            ...optionalField('route', route),
            collectionTermsRef: 'prepaid',
            service: {
              ...evidence,
              country: 'CZ',
              kind: 'FIXED',
              methodRef: configuration.method.methodRef,
              status: 'SUPPORTED',
            },
          }),
  };
};
