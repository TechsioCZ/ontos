import type { Effect } from 'effect';
import { Schema } from 'effect';
import type { Destination, Purchase } from '../../shared/domain/applicability.ts';
import type { AdoptionInput, ChargeInput, PricedCharge } from '../../shared/domain/charge.ts';
import type { CheckoutRequest } from '../../shared/domain/checkout.ts';
import type { CollectionSelection, CollectionProof, CollectionTarget } from '../../shared/domain/collection.ts';
import type { Configuration, MethodConfiguration } from '../../shared/domain/configuration.ts';
import type { PickupSelection, PickupProof, PickupQuery, PickupPage } from '../../shared/domain/pickup.ts';
import type { ProviderRoute } from '../../shared/domain/provider.ts';

export class DeliveryEvidenceUnavailable extends Schema.TaggedError<DeliveryEvidenceUnavailable>()(
  'DeliveryEvidenceUnavailable',
  {
    cause: Schema.optionalKey(Schema.Unknown),
    reason: Schema.Literals([
      'UNAVAILABLE',
      'MISMATCH',
      'EXPIRED',
      'MISSING_INPUT',
      'RESTRICTED',
      'STALE',
      'CONFLICT',
      'UNVERIFIABLE',
    ]),
  },
) {}
export type Evidence<A> = Effect.Effect<A, DeliveryEvidenceUnavailable>;
export const optionalField = <const K extends string, A>(key: K, value: A | undefined) =>
  value === undefined ? {} : { [key]: value };
export interface CheckoutFacts {
  readonly destination:
    | Destination
    | {
        readonly evidenceRef: string;
        readonly kind: 'DELIVERY_NOT_REQUIRED';
        readonly purchaseRef: string;
        readonly validUntil: number;
      };
  readonly goods?: ChargeInput['goods'];
  readonly merchandiseProofId?: string;
  readonly promotionRequired: boolean;
  readonly purchase: Purchase;
  readonly voucherRef?: string;
}
export interface ServiceFacts {
  readonly collectionTermsRef: string;
  readonly route?: ProviderRoute;
  readonly service: ChargeInput['service'];
  readonly targetRef: string;
  readonly tax?: ChargeInput['tax'];
}
export interface ServiceRequest {
  readonly configuration: MethodConfiguration;
  readonly destination: Destination;
  readonly purchase: Purchase;
  readonly route?: ProviderRoute;
  readonly targetRef: string;
  readonly weight?: { readonly unit: string; readonly value: string };
}
export interface DirectoryRequest {
  readonly area: string;
  readonly methodRef: string;
  readonly storefrontRef: string;
}
export interface CapabilityRequest {
  readonly amountMinor: number;
  readonly chargeRef: string;
  readonly currency: 'CZK';
  readonly offerRef: string;
  readonly offerRevision: string;
  readonly pickupCapabilityRef?: string;
  readonly purchaseRef: string;
  readonly variant: 'CASH' | 'CARD' | 'APP';
}
/** Only the scoped owner adapter can supply evidence. Public requests contain references, never owner decisions. */
export interface DeliverySources {
  readonly checkout: (request: CheckoutRequest) => Evidence<CheckoutFacts>;
  /** Resolves the current Checkout selection, final payable amount and charge together, independently of the caller. */
  readonly collection: (
    request: CapabilityRequest,
    configuration: Configuration,
  ) => Evidence<{
    readonly chargeRef: string;
    readonly proof: CollectionProof;
    readonly selection: CollectionSelection;
  }>;
  /** Independently resolve the selected charge and current merchant location before enumerating local proofs. */
  readonly collectionOptions?: (
    request: Omit<CapabilityRequest, 'variant' | 'pickupCapabilityRef'>,
    configuration: Configuration,
  ) => Evidence<{
    readonly chargeRef: string;
    readonly proofs: readonly CollectionProof[];
    readonly target: CollectionTarget;
  }>;
  readonly directory: (
    request: DirectoryRequest,
    configuration: Configuration,
  ) => Evidence<{ readonly pages: readonly PickupPage[]; readonly query: PickupQuery }>;
  readonly pickup: (
    request: ServiceRequest,
    priced: PricedCharge,
  ) => Evidence<{ readonly proof: PickupProof; readonly selection: PickupSelection }>;
  readonly promotion: (facts: CheckoutFacts, priced: PricedCharge) => Evidence<NonNullable<AdoptionInput['promotion']>>;
  readonly service: (request: ServiceRequest) => Evidence<ServiceFacts>;
}
