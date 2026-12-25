import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Effect, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { DestinationSchema, MethodSchema, PurchaseSchema } from '../../shared/domain/applicability.ts';
import { AdoptionInputSchema, PricedChargeSchema } from '../../shared/domain/charge.ts';
import { PickupIdentitySchema, PickupSnapshotSchema } from '../../shared/domain/pickup.ts';
import { ProviderRouteSchema } from '../../shared/domain/provider.ts';
import { DeliveryEvidenceUnavailable } from './delivery-evidence.ts';

// Canonical field order comes from the owner's schemas. References identify terms and never confer access.
const revision =
  <A, I>(prefix: string, schema: Schema.Codec<A, I>) =>
  (value: A) =>
    Schema.encodeEffect(Schema.fromJsonString(schema))(value).pipe(
      Effect.map((text) => `${prefix}:${Hex.encode(sha256(utf8ToBytes(text)))}`),
      Effect.mapError((cause) => new DeliveryEvidenceUnavailable({ cause, reason: 'UNVERIFIABLE' })),
    );
export const offerIdentity = revision(
  'offer',
  Schema.Struct({
    destination: DestinationSchema,
    methodRef: Schema.String,
    methodRevision: Schema.String,
    purchase: PurchaseSchema,
    serviceRef: Schema.String,
  }),
);
// A location retains its identity when its address changes. Service evidence still
// binds the full destination, and the offer revision seals the current snapshot.
export const locationOfferIdentity = revision(
  'offer',
  Schema.Struct({
    kind: Schema.Literals(['MERCHANT', 'PICKUP']),
    methodRef: Schema.String,
    pickupDestinationRef: PickupSnapshotSchema.fields.pickupDestinationRef,
    purchase: PurchaseSchema,
    serviceRef: Schema.String,
  }),
);
export const offerTerms = revision(
  'terms',
  Schema.Struct({
    collectionTermsRef: Schema.String,
    directory: Schema.optionalKey(ProviderRouteSchema),
    language: Schema.String,
    method: MethodSchema,
    price: PricedChargeSchema,
    requiresPhone: Schema.Boolean,
    route: Schema.optionalKey(ProviderRouteSchema),
    shortName: Schema.String,
    targetRef: Schema.String,
  }),
);
export const pickupTerms = revision(
  'terms',
  Schema.Struct({
    identity: Schema.Union([PickupIdentitySchema, PickupSnapshotSchema.fields.pickupDestinationRef]),
    serviceRevision: Schema.String,
    snapshot: PickupSnapshotSchema,
  }),
);
export const shippingIdentity = revision(
  'shipping',
  Schema.Struct({
    offerRevision: Schema.String,
    promotion: AdoptionInputSchema.fields.promotion,
    voucherRef: Schema.optionalKey(Schema.String),
  }),
);
export const inventoryIdentity = revision(
  'inventory',
  Schema.Struct({
    methods: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
    scope: Schema.String,
  }),
);
