import { CatalogPublicationSelectionSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import type { CatalogPublicationSelectionMeaning } from '@app/catalog-selection-contracts/catalog-publication-source';
import type { OperationalScope } from '@app/core-runtime';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { CatalogToStockBindingResolutionRequestSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { DateTime, Effect, Schema } from 'effect';

import type { AvailabilityMaterialEvidence } from '../../shared/domain/availability-currentness.ts';
import type { AvailabilityAssortmentOwner } from '../../shared/domain/availability-assortment-owner.ts';
import type { AvailabilityCatalogOwner } from '../../shared/domain/availability-catalog-owner.ts';
import type { AvailabilityAttestationRequest } from '../../shared/domain/availability-owner-attestation.ts';
import type { AvailabilitySubject } from '../../shared/domain/availability-subject.ts';
import {
  availabilityCatalogOffer,
  availabilityEvidenceUnavailable,
  availabilityEvidenceUnverifiable,
  availabilityOwnerAnswer,
  availabilityPublicPurchase,
} from './availability-public-evidence.service.ts';
import type {
  AvailabilityPublicationSourceRead,
  AvailabilityDisclosureRead,
  AvailabilityStorefrontApplicationRead,
} from './availability-public-evidence.service.ts';

/*
 * The Catalog and Assortment owners of the current availability of a public offer, over their publication Reads (#874,
 * #1722, #1745). The current answer asks them about one pack, which neither Catalog's stock meaning nor Assortment's
 * storefront eligibility states. Assortment states only what anyone may buy, so the purchase of an identified subject
 * has no decision source and stays INDETERMINATE. Publications rest on the same two owner facts.
 */

/** The governed reads of one execution the two owners ask through; nothing about them outlives it. */
export interface AvailabilityEvidenceExecution {
  readonly assortment: AvailabilityDisclosureRead;
  readonly catalog: AvailabilityPublicationSourceRead;
  readonly scope: OperationalScope;
  readonly storefrontApplication: AvailabilityStorefrontApplicationRead;
}

const instant = (value: DateTime.Utc) => DateTime.formatIso(value);
const boundedBy = (
  evidence: AvailabilityMaterialEvidence,
  validUntil: DateTime.Utc | undefined,
): AvailabilityMaterialEvidence =>
  validUntil === undefined ? evidence : { ...evidence, validUntil: instant(validUntil) };

/**
 * Catalog is asked about a Variant sold on its own, or about one pack of it that names the Catalog's own id of its
 * content revision; a set or configuration has no stated meaning yet.
 */
const askedSelection = ({ selection }: AvailabilitySubject) => {
  const { configuration, packageOption, productRef, setComposition, variantRef } = selection;
  const loose = { productId: productRef.resourceId, variantId: variantRef.resourceId };
  if (configuration !== undefined || setComposition !== undefined) {
    return Effect.fail(availabilityEvidenceUnverifiable('CATALOG', 'The Selection has no stated meaning'));
  }
  if (packageOption === undefined) {
    return Effect.succeed(loose);
  }
  const { revisionId } = packageOption.contentRevision;
  return revisionId === undefined
    ? Effect.fail(availabilityEvidenceUnverifiable('CATALOG', 'The pack names no content revision of the Catalog'))
    : Effect.succeed({ ...loose, packageOptionRevisionId: revisionId });
};

/** The pack the Catalog's meaning names is the asked one: that Package Definition at that content revision. */
const meansAsked = (
  { selection: { packageOption } }: AvailabilitySubject,
  packageContent: CatalogPublicationSelectionMeaning['packageContent'],
) =>
  packageContent?.packageDefinitionId === packageOption?.optionRef.resourceId &&
  packageContent?.revision === packageOption?.contentRevision.revision;

const catalogOwner = ({ catalog }: AvailabilityEvidenceExecution) => {
  const offerOf = Effect.fnUntraced(function* offerOf(subject: AvailabilitySubject) {
    const offer = yield* availabilityCatalogOffer(
      catalog,
      yield* Schema.decodeUnknownEffect(CatalogPublicationSelectionSchema)(yield* askedSelection(subject)).pipe(
        Effect.mapError((cause) => availabilityEvidenceUnverifiable('CATALOG', cause)),
      ),
    );
    if (offer.kind !== 'quantified') {
      return offer;
    }
    if (!meansAsked(subject, offer.exactSelectionMeaning.packageContent)) {
      return yield* availabilityEvidenceUnverifiable('CATALOG', 'The Catalog means another pack than asked');
    }
    return offer.quantityBasis.unitId === subject.quantity.unitRef.resourceId
      ? offer
      : yield* availabilityEvidenceUnverifiable('CATALOG', 'The Selection is not sold in the asked Unit');
  });

  return {
    attest: Effect.fn('AvailabilityCatalogOwner.attest')(function* attest({
      subject,
      useBoundary,
    }: AvailabilityAttestationRequest) {
      const offer = yield* offerOf(subject);
      if (offer.kind !== 'quantified') {
        return { _tag: 'NOT_CURRENT' as const, reason: `CATALOG_${offer.kind.toUpperCase()}` };
      }
      const { basis, exactSelectionMeaning, observedAt, validUntil } = offer;
      const decodedMeaning = yield* Schema.decodeUnknownEffect(
        CatalogToStockBindingResolutionRequestSchema.fields.demand.fields.exactSelectionMeaning,
      )({ id: exactSelectionMeaning.id, kind: exactSelectionMeaning.kind }).pipe(
        Effect.mapError((cause) => availabilityEvidenceUnverifiable('CATALOG', cause)),
      );
      const evidence: AvailabilityMaterialEvidence = {
        businessAt: useBoundary.requiredAt,
        contractRef: 'commerce.catalog.api.catalog-publication-source@1',
        evidenceRef: exactSelectionMeaning.id,
        invalidationConditions: ['CATALOG_SELECTION_CHANGED'],
        observedAt: instant(DateTime.makeUnsafe(observedAt)),
        owner: 'CATALOG',
        sourceRevisionRefs: [`catalog-publication:${basis.publicationEpoch}:${basis.discoveryEpoch}`],
        validFrom: useBoundary.requiredAt,
      };
      return {
        _tag: 'CURRENT' as const,
        exactSelectionMeaning: decodedMeaning,
        materialEvidence: boundedBy(evidence, validUntil === undefined ? undefined : DateTime.makeUnsafe(validUntil)),
      };
    }),
    resolveStockMeaning: Effect.fn('AvailabilityCatalogOwner.resolveStockMeaning')(function* resolveStockMeaning({
      subject,
    }: Pick<AvailabilityAttestationRequest, 'subject'>) {
      const offer = yield* offerOf(subject);
      if (offer.kind !== 'quantified') {
        return yield* availabilityEvidenceUnverifiable('CATALOG', offer.kind);
      }
      const { id, kind } = offer.exactSelectionMeaning;
      return yield* Schema.decodeUnknownEffect(
        CatalogToStockBindingResolutionRequestSchema.fields.demand.fields.exactSelectionMeaning,
      )({ id, kind }).pipe(Effect.mapError((cause) => availabilityEvidenceUnverifiable('CATALOG', cause)));
    }),
  };
};

const assortmentOwner = ({ assortment, scope, storefrontApplication }: AvailabilityEvidenceExecution) => {
  /** The Registry's identity of the trusted Storefront, which Assortment's rules name. */
  const applicationOf = Effect.fnUntraced(function* applicationOf(requestedChannel: 'B2B' | 'B2C') {
    const storefrontAppId = scope.trustedStorefrontId;
    if (storefrontAppId === undefined) {
      return yield* availabilityEvidenceUnverifiable('ASSORTMENT', 'No trusted Storefront');
    }
    const request = yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationRequestSchema)({
      effectiveAt: instant(yield* DateTime.now),
      requestedChannel,
      storefrontAppId,
      tenantId: scope.tenantId,
    }).pipe(Effect.mapError((cause) => availabilityEvidenceUnverifiable('ASSORTMENT', cause)));
    const answer = yield* availabilityOwnerAnswer('ASSORTMENT', yield* storefrontApplication(request));
    return answer.outcome === 'CURRENT' && answer.storefrontApplicationId !== undefined
      ? answer.storefrontApplicationId
      : yield* availabilityEvidenceUnverifiable('ASSORTMENT', answer.outcome);
  });

  return {
    attest: Effect.fn('AvailabilityAssortmentOwner.attest')(function* attest({
      subject,
      useBoundary,
    }: AvailabilityAttestationRequest) {
      const { evidence: verification, request } = subject.purchasingContext.contextVerification;
      if (request.actor.kind !== 'GUEST' || request.subject.kind !== 'GUEST') {
        return yield* availabilityEvidenceUnavailable('ASSORTMENT', 'No decision source for an identified subject');
      }
      const { channelId, legalEntityId, marketId } = verification.verifiedScope;
      if (channelId !== 'B2B' && channelId !== 'B2C') {
        return yield* availabilityEvidenceUnverifiable('ASSORTMENT', 'Unknown Channel');
      }
      const answer = yield* availabilityPublicPurchase(assortment, {
        channel: channelId,
        marketId,
        packageOptionId: subject.selection.packageOption?.optionRef.resourceId,
        productId: subject.selection.productRef.resourceId,
        sellingLegalEntityId: legalEntityId,
        storefrontApplicationId: yield* applicationOf(channelId),
        variantId: subject.selection.variantRef.resourceId,
      });
      if (answer.outcome === 'INDETERMINATE') {
        return yield* availabilityEvidenceUnverifiable('ASSORTMENT', answer.outcome);
      }
      if (answer.outcome === 'NOT_ELIGIBLE') {
        return { _tag: 'NOT_CURRENT' as const, reason: 'PUBLIC_PURCHASE_NOT_ELIGIBLE' };
      }
      const { generation, validUntil } = answer.position;
      const material: AvailabilityMaterialEvidence = {
        businessAt: useBoundary.requiredAt,
        contractRef: 'commerce.assortment.api.publication-disclosure@1',
        evidenceRef: `assortment-shared-purchase:${generation}`,
        invalidationConditions: ['ASSORTMENT_RULES_CHANGED'],
        observedAt: instant(answer.observedAt),
        owner: 'ASSORTMENT',
        sourceRevisionRefs: [generation],
        validFrom: useBoundary.requiredAt,
      };
      return { _tag: 'CURRENT' as const, materialEvidence: boundedBy(material, validUntil) };
    }),
  };
};

export interface AvailabilitySelectionOwners {
  readonly assortment: AvailabilityAssortmentOwner;
  readonly catalog: AvailabilityCatalogOwner;
}

export const availabilityPublicEvidenceOwners = (
  execution: AvailabilityEvidenceExecution,
): AvailabilitySelectionOwners => ({
  assortment: assortmentOwner(execution),
  catalog: catalogOwner(execution),
});
