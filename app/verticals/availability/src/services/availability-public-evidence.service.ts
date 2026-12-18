import type {
  PublicationDisclosureRequest,
  PublicationDisclosureResponse,
} from '@app/assortment-contracts/publication-disclosure';
import { PublicationDisclosureRequestSchema } from '@app/assortment-contracts/publication-disclosure';
import { CatalogPublicationSourceRequestSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import type {
  CatalogPublicationSelection,
  CatalogPublicationSourceRequest,
  CatalogPublicationSourceResponse,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import type { CallOutcome } from '@app/core-runtime/sdk';
import type {
  CurrentStorefrontApplicationRequest,
  CurrentStorefrontApplicationResponse,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect, Schema } from 'effect';

import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import { ownerFailures } from './availability-owner-failures.ts';

/*
 * The two owner facts both Availability answers about a public offer rest on, asked the same way by each: Catalog's
 * selection meaning and Unit, and Assortment's SHARED PURCHASE rules. Availability derives neither.
 */

export type AvailabilityPublicationSourceRead = (
  request: CatalogPublicationSourceRequest,
) => Effect.Effect<CallOutcome<CatalogPublicationSourceResponse>>;

export type AvailabilityDisclosureRead = (
  request: PublicationDisclosureRequest,
) => Effect.Effect<CallOutcome<PublicationDisclosureResponse>>;

export type AvailabilityStorefrontApplicationRead = (
  request: CurrentStorefrontApplicationRequest,
) => Effect.Effect<CallOutcome<CurrentStorefrontApplicationResponse>>;

const EvidenceOwnerSchema = Schema.Literals(['ASSORTMENT', 'CATALOG', 'INVENTORY']);
type EvidenceOwner = typeof EvidenceOwnerSchema.Type;

export const availabilityEvidenceUnavailable = (owner: EvidenceOwner, cause: unknown) =>
  ownerFailures(owner).unavailable(cause);
export const availabilityEvidenceUnverifiable = (owner: EvidenceOwner, cause: unknown) =>
  ownerFailures(owner).unverifiable(cause);

/** A missing or refused record states no fact about the offer. */
export const availabilityOwnerAnswer = <Value>(
  owner: EvidenceOwner,
  outcome: CallOutcome<Value>,
): Effect.Effect<Value, AvailabilityOwnerFailure> => ownerFailures(owner).answerOf(outcome);

type QuantifiedAnswer = Extract<CatalogPublicationSourceResponse, { readonly kind: 'quantified' }>;
export type AvailabilityCatalogOffer =
  | (QuantifiedAnswer & { readonly exactSelectionMeaning: NonNullable<QuantifiedAnswer['exactSelectionMeaning']> })
  | {
      readonly kind: 'meaning_not_stated' | 'not_found' | 'not_sellable';
      readonly observedAt: QuantifiedAnswer['observedAt'];
    };

const sameOffer = (asked: CatalogPublicationSelection, { selection }: QuantifiedAnswer): boolean =>
  selection.productId === asked.productId &&
  selection.variantId === asked.variantId &&
  selection.packageOptionRevisionId === asked.packageOptionRevisionId &&
  selection.setCompositionRevisionId === asked.setCompositionRevisionId;

/**
 * What Catalog sells under exactly this Selection and what it means. A Catalog that changed under the read is asked
 * once more; an answer about another Selection is no answer.
 */
export const availabilityCatalogOffer = Effect.fn('Availability.catalogOffer')(function* catalogOffer(
  read: AvailabilityPublicationSourceRead,
  selection: CatalogPublicationSelection,
): Effect.fn.Return<AvailabilityCatalogOffer, AvailabilityOwnerFailure> {
  const request = yield* Schema.decodeUnknownEffect(Schema.toType(CatalogPublicationSourceRequestSchema))({
    kind: 'quantity',
    selection,
  }).pipe(Effect.mapError((cause) => availabilityEvidenceUnverifiable('CATALOG', cause)));
  const ask = read(request).pipe(Effect.flatMap((outcome) => availabilityOwnerAnswer('CATALOG', outcome)));
  const first = yield* ask;
  const answer = first.kind === 'restart' ? yield* ask : first;
  if (answer.kind === 'not_found' || answer.kind === 'not_sellable') {
    return { kind: answer.kind, observedAt: answer.observedAt };
  }
  if (answer.kind !== 'quantified' || !sameOffer(selection, answer)) {
    return yield* availabilityEvidenceUnverifiable('CATALOG', answer.kind);
  }
  const { exactSelectionMeaning } = answer;
  return exactSelectionMeaning === undefined
    ? { kind: 'meaning_not_stated', observedAt: answer.observedAt }
    : { ...answer, exactSelectionMeaning };
});

export interface AvailabilityPublicPurchaseQuestion {
  readonly channel: 'B2B' | 'B2C';
  readonly marketId: string;
  /** The Package Definition of the pack asked about; the Variant sold on its own has none. */
  readonly packageOptionId?: string | undefined;
  readonly productId: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontApplicationId: string;
  readonly variantId: string;
}

export type AvailabilityPublicPurchase = Extract<PublicationDisclosureResponse, { readonly kind: 'purchase' }>;

/** Whether anyone may buy the Variant in that one commercial scope, as Assortment's SHARED PURCHASE rules say. */
export const availabilityPublicPurchase = Effect.fn('Availability.publicPurchase')(function* publicPurchase(
  read: AvailabilityDisclosureRead,
  {
    channel,
    marketId,
    packageOptionId,
    productId,
    sellingLegalEntityId,
    storefrontApplicationId,
    variantId,
  }: AvailabilityPublicPurchaseQuestion,
): Effect.fn.Return<AvailabilityPublicPurchase, AvailabilityOwnerFailure> {
  const loose = {
    channel,
    kind: 'purchase',
    productId,
    scopes: [{ marketId, sellingLegalEntityId }],
    storefrontApplicationId,
    variantId,
  } as const;
  const request = yield* Schema.decodeUnknownEffect(PublicationDisclosureRequestSchema)(
    packageOptionId === undefined ? loose : { ...loose, packageOptionId },
  ).pipe(Effect.mapError((cause) => availabilityEvidenceUnverifiable('ASSORTMENT', cause)));
  const answer = yield* availabilityOwnerAnswer('ASSORTMENT', yield* read(request));
  if (
    answer.kind !== 'purchase' ||
    answer.productId !== productId ||
    answer.variantId !== variantId ||
    answer.packageOptionId !== packageOptionId
  ) {
    return yield* availabilityEvidenceUnverifiable('ASSORTMENT', answer.kind);
  }
  return answer;
});
