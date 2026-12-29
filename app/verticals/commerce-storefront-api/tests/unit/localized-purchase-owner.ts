import { availabilityMaterialOwners } from '@app/availability-contracts/current-availability-values';
import { DateTime } from 'effect';

import { client, json } from './storefront-wire-edge.ts';
import type { Owners } from './storefront-wire-edge.ts';

const instant = '2026-12-01T08:00:00.000Z';
const validUntil = '2026-12-01T08:15:00.000Z';
const { sellingLegalEntityId, storefrontAppId, tenantId } = client;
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

/** The display-only context Customer Context issues an anonymous visitor, which Availability resolves again. */
const anonymousGuest = {
  guestEvidenceRef: 'ccc:display-only:no-owner-evidence:nonce',
  guestSessionRef: 'ccc:display-only:no-guest-session:nonce',
  kind: 'GUEST',
};
const purchasingContext = {
  accessDecision: { decisionRef: 'ccc:display-only:access:anonymous-not-owner-verified', decisionRevision: 'nonce' },
  actor: anonymousGuest,
  commercialSettingsDecision: {
    decisionRef: 'ccc:display-only:commercial-settings:not-an-owner-decision',
    decisionRevision: 'nonce',
  },
  contextRef: 'context',
  contextRevision: '1',
  currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
  subject: anonymousGuest,
};
const verificationRef = 'ccc:display-only:verification:nonce';
/** Now, as an owner states it: the edge binds a context and a stock answer to the request that asked for them. */
const isoAfter = (millis = 0) => DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { milliseconds: millis }));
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

export const preparedQuantity = (productId: string, variant: string) => {
  const productRef = catalogRef('product', productId);
  const selectedRef = catalogRef('variant', variant);
  const selection = { productRef, variantRef: selectedRef };
  return {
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
        { role: 'VARIANT', source: { resourceRef: selectedRef, revision: 2 } },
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
        variant: { resourceRef: selectedRef, revision: 2 },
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
      targetId: selectedRef.resourceId,
      tenantId,
      unitId: unitRef.resourceId,
      unitRuleRevision: 7,
    },
    quantityBasis: {
      targetDivisibilityRevision: 3,
      targetRef: selectedRef,
      unitRef,
      unitRuleRevision: 7,
    },
    selection,
    status: 'READY',
    unitRef,
  };
};
/** Owner answers for one visible Variant, one unit and one display context. */
export const purchaseOwner = (
  productId: string,
  shortageAuthority?: 'CURRENT_EXACT_USE' | 'INFORMATIONAL_ONLY',
): Owners => {
  const productRef = catalogRef('product', productId);
  const selection = { productRef, variantRef };
  // The issued context's interval, which the stock answer's purchasing-context evidence must repeat exactly.
  let issued = { operationTime: instant, validUntil };
  const stockAnswer = () => {
    const evaluatedAt = isoAfter();
    return json(200, {
      bundleDisposition: 'NOT_REPRESENTED',
      currentDecision: {
        authority: shortageAuthority ?? 'INFORMATIONAL_ONLY',
        currentness: 'OWNER_VERIFIED_CURRENT',
        deliveryBoundary: {
          carrierAndMethod: 'NOT_ASSESSED',
          exactDestination: 'NOT_ASSESSED',
          fulfillmentExecution: 'NOT_ASSESSED',
          physicalDeliveryPrerequisite: 'NOT_REQUIRED',
          promiseScope: 'GENERAL_PROSPECTIVE_PURCHASE',
        },
        evaluatedAt,
        materialEvidence: availabilityMaterialOwners.map((owner) =>
          owner === 'COMMERCE_PURCHASING_CONTEXT'
            ? {
                businessAt: evaluatedAt,
                contractRef: `${owner}:contract`,
                evidenceRef: verificationRef,
                invalidationConditions: ['SOURCE_CHANGED'],
                observedAt: evaluatedAt,
                owner,
                sourceRevisionRefs: ['1', '7'],
                validFrom: issued.operationTime,
                validUntil: issued.validUntil,
              }
            : {
                businessAt: evaluatedAt,
                contractRef: `${owner}:contract`,
                evidenceRef: `${owner}:evidence`,
                invalidationConditions: ['SOURCE_CHANGED'],
                observedAt: evaluatedAt,
                owner,
                sourceRevisionRefs: [`${owner}:1`],
                validFrom: evaluatedAt,
                validUntil: issued.validUntil,
              },
        ),
        outcome: shortageAuthority === undefined ? 'AVAILABLE' : 'UNAVAILABLE',
        purchasingContext: {
          contextRef: 'context',
          contextRevision: '1',
          dimensions: { ownerRef: 'context', ownerRevisionRef: '1', storefrontRef: storefrontAppId },
          scope: { channelId: 'B2C', legalEntityId: sellingLegalEntityId, marketId: tenantId, tenantId },
          verificationRef,
        },
        quantity: { amount: '1', unitRef },
        reasons: [],
        reservationProof: 'NOT_PROVIDED',
        selection,
        useBoundary: { kind: 'INFORMATIONAL', requiredAt: evaluatedAt },
      },
    });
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
      issued = { operationTime: isoAfter(), validUntil: isoAfter(15 * 60_000) };
      return json(200, {
        channelId: 'B2C',
        currencyCode: 'CZK',
        marketContextRef: 'context',
        marketId: tenantId,
        operationTime: issued.operationTime,
        outcome: 'ISSUED',
        purchasingContext,
        sellingLegalEntityId,
        validUntil: issued.validUntil,
      });
    }
    if (pathname.endsWith('/reads/quantity-preparation')) {
      return json(200, { items: [preparedQuantity(productId, variantId)] });
    }
    if (pathname.endsWith('/reads/current-pricing-decision')) {
      return json(200, resolvedWire('storefront-display'));
    }
    return pathname.endsWith('/reads/current-availability') ? stockAnswer() : undefined;
  };
};
