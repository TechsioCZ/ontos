import { client, json } from './storefront-wire-edge.ts';
import type { Owners } from './storefront-wire-edge.ts';

const instant = '2026-12-01T08:00:00.000Z';
const validUntil = '2026-12-01T08:15:00.000Z';
const { sellingLegalEntityId, tenantId } = client;
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});

export const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
export const unmeasuredVariantId = '1c7a6b63-ae1f-4b64-8c8f-4a7a1a4dab22';
export const unitId = '4fad9e96-db4c-4e97-9fbc-7dad4d7fde55';
const unitRef = catalogRef('product-unit', unitId);
const variantRef = catalogRef('variant', variantId);

const purchasingContext = {
  accessDecision: { decisionRef: 'access', decisionRevision: '1' },
  actor: { guestEvidenceRef: 'evidence', guestSessionRef: 'session', kind: 'GUEST' },
  commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
  contextRef: 'context',
  contextRevision: '1',
  currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
  subject: { guestEvidenceRef: 'evidence', guestSessionRef: 'session', kind: 'GUEST' },
};
const resolvedWire = (occurrenceId: string) => ({
  candidate: { occurrenceIds: [occurrenceId] },
  outcome: 'PRICE_RESOLVED',
  projectionVersion: 'CURRENT_PRICING_DECISION_CUSTOMER_V1',
  result: {
    currencyCode: 'CZK',
    lines: [{ occurrenceId, publishedPreTaxAmount: { amount: '200', currencyCode: 'CZK' } }],
    monetaryBoundary: 'PRE_TAX',
    total: { amount: '200', currencyCode: 'CZK' },
    totalMethod: 'EXACT_SUM_OF_ROUNDED_LINES',
  },
  retryable: false,
});

/** Owner answers for one visible Variant, one unit and one display context. */
export const purchaseOwner = (productId: string): Owners => {
  const productRef = catalogRef('product', productId);
  const selection = { productRef, variantRef };
  const catalog = {
    completeness: {
      nextApplicabilityBoundary: validUntil,
      observedAt: instant,
      ownerRevision: 'opaque:commerce.catalog:set-revision',
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'catalog:selection-a' },
    },
    divisible: false,
    equivalentSelectionKey: 'catalog-selection:selection-a',
    evidence: {
      assessedAt: instant,
      basis: [
        { role: 'PRODUCT', source: { resourceRef: productRef, revision: 1 } },
        { role: 'VARIANT', source: { resourceRef: variantRef, revision: 2 } },
        {
          provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
          role: 'PRODUCT_TYPE_UNTYPED_DECISION',
          source: { resourceRef: productRef, revision: 1 },
        },
      ],
      membership: {
        attestationId: '99999999-9999-4999-8999-999999999999',
        observedAt: instant,
        productRef,
        source: 'CATALOG_OWNER_CURRENT_READ',
        variant: { resourceRef: variantRef, revision: 2 },
      },
      purpose: 'PRICING',
      selection,
      status: 'VALID',
      validUntil,
    },
    hierarchyRevision: 'catalog-hierarchy:9',
    ownerRevision: 'opaque:commerce.catalog:set-revision',
    quantity: {
      changed: false,
      notice: null,
      requested: '1',
      resulting: '1',
      rounding: 'HALF_UP',
      status: 'VALID',
      step: '1',
      targetId: variantRef.resourceId,
      tenantId,
      unitId: unitRef.resourceId,
      unitRuleRevision: 7,
    },
    quantityBasis: {
      targetDivisibilityRevision: 3,
      targetRef: variantRef,
      unitRef,
      unitRuleRevision: 7,
    },
    selection,
    status: 'READY',
    unitRef,
  };

  return ({ pathname }) => {
    if (pathname.endsWith('/reads/customer-product-detail')) {
      return json(200, {
        locale: 'cs-CZ',
        name: 'Test',
        productId,
        translationStatus: 'PRESENT',
        variants: [{ variantId: unmeasuredVariantId }, { unitId, variantId }],
      });
    }
    if (pathname.endsWith('/reads/storefront-purchasing-context')) {
      return json(200, {
        channelId: 'B2C',
        currencyCode: 'CZK',
        marketContextRef: 'sealed-market-context',
        marketId: tenantId,
        operationTime: instant,
        outcome: 'ISSUED',
        purchasingContext,
        sellingLegalEntityId,
        validUntil,
      });
    }
    if (pathname.endsWith('/reads/quantity-preparation')) {
      return json(200, catalog);
    }
    if (pathname.endsWith('/reads/current-pricing-decision')) {
      return json(200, resolvedWire('storefront-display'));
    }
    return pathname.endsWith('/reads/current-availability')
      ? json(200, {
          bundleDisposition: 'NOT_REPRESENTED',
          currentDecision: {
            authority: 'INFORMATIONAL_ONLY',
            currentness: 'OWNER_VERIFIED_CURRENT',
            deliveryBoundary: {
              carrierAndMethod: 'NOT_ASSESSED',
              exactDestination: 'NOT_ASSESSED',
              fulfillmentExecution: 'NOT_ASSESSED',
              physicalDeliveryPrerequisite: 'NOT_REQUIRED',
              promiseScope: 'GENERAL_PROSPECTIVE_PURCHASE',
            },
            evaluatedAt: instant,
            materialEvidence: [],
            outcome: 'AVAILABLE',
            purchasingContext: {
              contextRef: 'context',
              contextRevision: '1',
              scope: { channelId: 'B2C', legalEntityId: sellingLegalEntityId, marketId: tenantId, tenantId },
              verificationRef: 'verification',
            },
            quantity: { amount: '1', unitRef },
            reasons: [],
            reservationProof: 'NOT_PROVIDED',
            selection,
            useBoundary: { kind: 'INFORMATIONAL', requiredAt: instant },
          },
        })
      : undefined;
  };
};
