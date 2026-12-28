/**
 * TAX's own question to Core about the place of the Selling Legal Entity (#892, #907-Q12/Q13.1, E29 D-B): in which
 * country is the seller registered? TAX takes the place of the seller from this answer and from nothing a caller states,
 * and applies its own place rules (`determineTaxJurisdiction`). There is no default country: an unanswered question is an
 * outage and an unknown entity is a missing fact.
 *
 * The question is a declared in-process Core operation of the calling Read (`commerce.tax.requirement.*-seller-place`).
 */
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Match } from 'effect';

import {
  SellerPlaceNotFoundSchema,
  SellerPlaceResolvedSchema,
  SellerPlaceUnavailableSchema,
} from './purchase-owner-facts.ts';
import type { SellerPlaceAnswer } from './purchase-owner-facts.ts';

export interface SellerPlaceRequest {
  readonly legalEntityRef: {
    readonly moduleId: 'core.identity';
    readonly resourceId: string;
    readonly resourceType: 'core.identity.legal-entity';
    readonly tenantId: string;
  };
}

export interface SellerPlaceResponse {
  readonly legalEntityRef: SellerPlaceRequest['legalEntityRef'];
  readonly registrationCountry: string;
  readonly revision: string;
}

export type SellerPlaceCall = (request: SellerPlaceRequest) => Effect.Effect<CallOutcome<SellerPlaceResponse>>;

/** The evidence reference of the place: Core's entity and the revision of the row the country was read from. */
export const sellerPlaceEvidenceRefOf = ({ legalEntityRef, revision }: SellerPlaceResponse): string =>
  `core.identity:legal-entity:${legalEntityRef.resourceId}@${revision}`;

const answerOf = (request: SellerPlaceRequest, value: SellerPlaceResponse): SellerPlaceAnswer =>
  value.legalEntityRef.resourceId === request.legalEntityRef.resourceId &&
  value.legalEntityRef.tenantId === request.legalEntityRef.tenantId
    ? SellerPlaceResolvedSchema.make({
        countryCode: value.registrationCountry,
        evidenceRef: sellerPlaceEvidenceRefOf(value),
      })
    : SellerPlaceUnavailableSchema.make({});

export const sellerPlaceFromCall = (call: SellerPlaceCall) =>
  Effect.fn('SellerPlaceOwner.ask')(function* ask(request: SellerPlaceRequest) {
    const outcome = yield* call(request);
    return Match.valueTags(outcome, {
      Forbidden: (): SellerPlaceAnswer => SellerPlaceUnavailableSchema.make({}),
      NotFound: (): SellerPlaceAnswer => SellerPlaceNotFoundSchema.make({}),
      Ok: ({ value }): SellerPlaceAnswer => answerOf(request, value),
      Rejected: (): SellerPlaceAnswer => SellerPlaceUnavailableSchema.make({}),
      Unavailable: (): SellerPlaceAnswer => SellerPlaceUnavailableSchema.make({}),
    });
  });
