import { AvailabilityConsumerResponseSchema } from '@app/availability-contracts/current-availability-values';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { StorefrontProductVariantAvailabilityResponseSchema } from '@app/commerce-storefront-api-contracts/products';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { projectProductAvailability, projectProductAvailabilityAnswer } from '../../api/ingress/product-projection.ts';

const tenantId = '2a7b7c74-be2a-4c75-9a5b-5b8b2b5bee33';
const productId = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
const unitId = '4fad9e96-db4c-4e97-9fbc-7dad4d7fde55';
const question = { productId, quantity: '2', unitId, variantId };
const instant = '2026-12-01T08:00:00.000Z';
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});

const answerOf = (outcome: string, currentness: string, amount = '2', authority = 'INFORMATIONAL_ONLY') =>
  Schema.decodeUnknownSync(AvailabilityConsumerResponseSchema)({
    bundleDisposition: 'NOT_REPRESENTED',
    currentDecision: {
      authority,
      currentness,
      deliveryBoundary: {
        carrierAndMethod: 'NOT_ASSESSED',
        exactDestination: 'NOT_ASSESSED',
        fulfillmentExecution: 'NOT_ASSESSED',
        physicalDeliveryPrerequisite: 'NOT_REQUIRED',
        promiseScope: 'GENERAL_PROSPECTIVE_PURCHASE',
      },
      evaluatedAt: instant,
      materialEvidence: [],
      outcome,
      purchasingContext: {
        contextRef: 'context',
        contextRevision: '1',
        scope: { channelId: 'B2C', legalEntityId: 'company', marketId: 'market', tenantId },
        verificationRef: 'verification',
      },
      quantity: { amount, unitRef: catalogRef('product-unit', unitId) },
      reasons: [],
      reservationProof: 'NOT_PROVIDED',
      selection: { productRef: catalogRef('product', productId), variantRef: catalogRef('variant', variantId) },
      useBoundary: { kind: 'INFORMATIONAL', requiredAt: instant },
    },
  });

const projected = (outcome: string, currentness = 'OWNER_VERIFIED_CURRENT') =>
  projectProductAvailability(question, Option.some(answerOf(outcome, currentness)));
const availabilityOwner = 'commerce.availability.api.current-availability';
const served = (availability: ReturnType<typeof projected>) =>
  Schema.decodeUnknownSync(StorefrontProductVariantAvailabilityResponseSchema)(
    projectProductAvailabilityAnswer(productId, availability),
  );

describe('Product availability projection', () => {
  it('states a Current positive decision with its own authority and no notice', () => {
    expect(served(projected('AVAILABLE'))).toMatchObject({
      availability: { authority: 'INFORMATIONAL_ONLY', outcome: 'AVAILABLE', reservationProof: 'NOT_PROVIDED' },
      notices: [],
      productId,
      provenance: {
        availability: availabilityOwner,
        visibility: 'commerce.assortment.api.storefront-product-visibility',
      },
      visibilityContext: 'PUBLIC',
    });
  });

  it('answers a pack only from a decision about that pack, never from one about its Variant', () => {
    const packageDefinitionId = '5c2a1d0e-7f64-4a0b-8d3c-2b9f1e6a7c45';
    const pack = { ...question, packageOption: { packageDefinitionId, revision: 2, revisionId: packageDefinitionId } };
    expect(
      projectProductAvailability(pack, Option.some(answerOf('AVAILABLE', 'OWNER_VERIFIED_CURRENT'))),
    ).toMatchObject({ outcome: 'INDETERMINATE', packageOptionId: packageDefinitionId });
  });

  it('never states an informational negative as unavailable: a negative needs proof for the exact use', () => {
    for (const authority of ['INFORMATIONAL_ONLY', 'HISTORICAL_ONLY', 'UNPROVEN']) {
      const availability = projectProductAvailability(
        question,
        Option.some(answerOf('UNAVAILABLE', 'OWNER_VERIFIED_CURRENT', '2', authority)),
      );
      expect(served(availability)).toMatchObject({
        availability: { outcome: 'INDETERMINATE', quantity: '2' },
        notices: [storefrontNotice('AVAILABILITY_INDETERMINATE')],
      });
      expect(served(availability).provenance).not.toHaveProperty('availability');
    }
  });

  it('states a Current informational negative only in its own optional field, beside the unchanged outcome', () => {
    expect(served(projected('UNAVAILABLE')).availability).toMatchObject({
      informationalOutcome: 'UNAVAILABLE',
      outcome: 'INDETERMINATE',
    });
    for (const availability of [
      projected('AVAILABLE'),
      projected('INDETERMINATE'),
      projected('UNAVAILABLE', 'INDETERMINATE'),
      projectProductAvailability(question, Option.none()),
      projectProductAvailability(
        question,
        Option.some(answerOf('UNAVAILABLE', 'OWNER_VERIFIED_CURRENT', '2', 'HISTORICAL_ONLY')),
      ),
    ]) {
      expect(served(availability).availability).not.toHaveProperty('informationalOutcome');
    }
  });

  it('states an exact-use negative as unavailable', () => {
    const availability = projectProductAvailability(
      question,
      Option.some(answerOf('UNAVAILABLE', 'OWNER_VERIFIED_CURRENT', '2', 'CURRENT_EXACT_USE')),
    );
    expect(served(availability)).toMatchObject({
      availability: { outcome: 'UNAVAILABLE' },
      notices: [storefrontNotice('PRODUCT_NOT_AVAILABLE')],
      provenance: { availability: availabilityOwner },
    });
  });

  it('never turns an unverified or unanswered question into a negative', () => {
    const uncertain = [
      projected('INDETERMINATE'),
      projected('UNAVAILABLE', 'INDETERMINATE'),
      projected('AVAILABLE', 'INDETERMINATE'),
      projectProductAvailability(question, Option.none()),
      // A decision about another quantity answers a different question.
      projectProductAvailability(question, Option.some(answerOf('UNAVAILABLE', 'OWNER_VERIFIED_CURRENT', '5'))),
    ];
    for (const availability of uncertain) {
      expect(served(availability)).toMatchObject({
        availability: { outcome: 'INDETERMINATE', quantity: '2' },
        notices: [storefrontNotice('AVAILABILITY_INDETERMINATE')],
      });
      // No owner supplied a value, so none is named.
      expect(served(availability).provenance).not.toHaveProperty('availability');
    }
  });
});
