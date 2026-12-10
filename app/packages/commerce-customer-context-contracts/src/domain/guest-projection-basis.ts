import { Schema, SchemaParser } from 'effect';
import { constTrue, constUndefined } from 'effect/Function';

const uuid = Schema.String.check(Schema.isUUID());
const noNul = Schema.makeFilter((value: string) => !value.includes('\u0000') || 'Expected text without NUL');
const boundedText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed(), noNul);
const tenantId = uuid.pipe(Schema.brand('GuestProjectionTenantId'), Schema.decodeTo(uuid));
const sellingLegalEntityId = uuid.pipe(Schema.brand('GuestProjectionSellingLegalEntityId'), Schema.decodeTo(uuid));
const storefrontApplicationIdText = uuid.check(Schema.isLowercased());
const storefrontApplicationId = storefrontApplicationIdText.pipe(
  Schema.brand('GuestProjectionStorefrontApplicationId'),
  Schema.decodeTo(storefrontApplicationIdText),
);
const storefrontAppIdText = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
);
const storefrontAppId = storefrontAppIdText.pipe(
  Schema.brand('GuestProjectionStorefrontAppId'),
  Schema.decodeTo(storefrontAppIdText),
);
const marketIdText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed(), noNul);
const marketId = marketIdText.pipe(Schema.brand('GuestProjectionMarketId'), Schema.decodeTo(marketIdText));
const marketAssociationId = boundedText.pipe(
  Schema.brand('GuestProjectionMarketAssociationId'),
  Schema.decodeTo(boundedText),
);
const marketDefinitionRevisionId = boundedText.pipe(
  Schema.brand('GuestProjectionMarketDefinitionRevisionId'),
  Schema.decodeTo(boundedText),
);
const basisKeyText = Schema.String.check(Schema.isPattern(/^v1:[a-f0-9]{64}$/u));
const languageTag = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(35),
  Schema.makeFilter((value) => {
    try {
      return Intl.getCanonicalLocales(value).at(0) === value ? undefined : 'Expected a canonical language tag';
    } catch {
      return 'Expected a canonical language tag';
    }
  }),
);
/** Pass these options explicitly when decoding a Guest projection contract. */
export const GUEST_PROJECTION_BASIS_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;

/** The exact Guest discovery slice. Only the public B2C Guest class has a projection basis. */
export const GuestProjectionTupleSchema = Schema.Struct({
  channel: Schema.Literal('B2C'),
  languageTag,
  marketId,
  sellingLegalEntityId,
  storefrontAppId,
  tenantId,
});
export type GuestProjectionTuple = typeof GuestProjectionTupleSchema.Type;

/**
 * Exact owner versions of the Registry application and of the one eligible Market association.
 * Every version is scoped to the exact tuple, so a live read and a build read of the same unchanged
 * tuple agree. Stamps over a wider selection (all sellers, all Markets of a storefront, default
 * selection) are currentness evidence of one read and never belong here.
 */
export const GuestMaterialBasisRevisionsSchema = Schema.Struct({
  marketAssociationId,
  marketAssociationRevision: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  marketDefinitionRevisionId,
  registryOwnerRevision: boundedText,
});
export type GuestMaterialBasisRevisions = typeof GuestMaterialBasisRevisionsSchema.Type;

/**
 * How long both owners keep the tuple unchanged: `validUntil` is the earlier exclusive owner end, absent
 * when neither owner has a scheduled change. Neither owner attests when its current revision started,
 * so the basis claims no lower bound: the reader's own observation instant is evidence of one read and
 * stays outside the basis.
 */
export const GuestMaterialBasisIntervalSchema = Schema.Struct({
  validUntil: Schema.optionalKey(Schema.DateTimeUtcFromString),
});
export type GuestMaterialBasisInterval = typeof GuestMaterialBasisIntervalSchema.Type;

export const GuestMaterialBasisKeySchema = basisKeyText.pipe(
  Schema.brand('GuestMaterialBasisKey'),
  Schema.decodeTo(basisKeyText),
);

/**
 * Stable material facts of a Guest discovery slice before its key is issued. `storefrontApplicationId`
 * is the canonical lowercase UUID of the active application the Storefront Registry answered with; the
 * tuple keeps the slug a caller selects by. It carries no evaluation time, client, token, binding
 * revision, admission evidence or default-selection evidence, so it is never an admission of a customer.
 */
export const GuestMaterialFactsSchema = Schema.Struct({
  interval: GuestMaterialBasisIntervalSchema,
  revisions: GuestMaterialBasisRevisionsSchema,
  storefrontApplicationId,
  tuple: GuestProjectionTupleSchema,
});
export type GuestMaterialFacts = typeof GuestMaterialFactsSchema.Type;

/** The material facts of a Guest discovery slice with the stable key issued over them. */
export const GuestMaterialBasisSchema = Schema.Struct({
  basisKey: GuestMaterialBasisKeySchema,
  interval: GuestMaterialBasisIntervalSchema,
  revisions: GuestMaterialBasisRevisionsSchema,
  storefrontApplicationId,
  tuple: GuestProjectionTupleSchema,
});
export type GuestMaterialBasis = typeof GuestMaterialBasisSchema.Type;

const guestDiscoverySliceBasisOutcome = Schema.Union([
  Schema.Struct({ basis: GuestMaterialBasisSchema, outcome: Schema.Literal('ELIGIBLE_PROJECTION_BASIS') }),
  Schema.Struct({ outcome: Schema.Literal('NOT_APPLICABLE') }),
  Schema.Struct({ outcome: Schema.Literal('UNAVAILABLE'), retryable: Schema.Literal(true) }),
]);
const encodedOutcome = Schema.toEncoded(guestDiscoverySliceBasisOutcome);
const decodeEncodedOutcome = SchemaParser.decodeUnknownEffect(encodedOutcome, GUEST_PROJECTION_BASIS_PARSE_OPTIONS);

// Validate the raw wire value before a Struct can discard excess keys. Keep the union's
// published structure and its normal encoding, including conversion of the interval instant.
const strictOutcomeWire = Schema.declareConstructor<typeof encodedOutcome.Type>()(
  [],
  () => (input) => decodeEncodedOutcome(input),
  { toCodecJson: constUndefined },
).check(
  Schema.makeFilter(constTrue, {
    representation: {
      id: 'customer-context/strict-guest-discovery-slice-basis',
      payload: null,
      schemas: [encodedOutcome.ast],
    },
    toJsonSchema: ({ schemas: [structure] }) => structure ?? { not: {} },
  }),
);

export const GuestDiscoverySliceBasisOutcomeSchema = guestDiscoverySliceBasisOutcome.rebuild(
  strictOutcomeWire.pipe(Schema.decodeTo(guestDiscoverySliceBasisOutcome)).ast,
);
export type GuestDiscoverySliceBasisOutcome = typeof GuestDiscoverySliceBasisOutcomeSchema.Type;
