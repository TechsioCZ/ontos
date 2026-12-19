import { Schema } from 'effect';
import {
  GuestMaterialBasisIntervalSchema,
  GuestMaterialBasisKeySchema,
  GuestMaterialBasisRevisionsSchema,
  GuestMaterialFactsSchema,
  GuestProjectionTupleSchema,
} from './guest-projection-basis.ts';
import { counterpartyId as admissibleCounterpartyId, strictDiscoveryWire } from './storefront-discovery-proof.ts';

const { languageTag, marketId, sellingLegalEntityId, storefrontAppId, tenantId } = GuestProjectionTupleSchema.fields;
const { storefrontApplicationId } = GuestMaterialFactsSchema.fields;

/**
 * The exact B2B discovery slice of a storefront: the same storefront, Market, seller and language dimensions as the
 * Guest slice, on the B2B Channel. It names no Counterparty: a company's discovery lane on this slice is a separate
 * fact, the enrolment answered by `b2b-discovery-counterparties`.
 */
export const B2bDiscoveryTupleSchema = Schema.Struct({
  channel: Schema.Literal('B2B'),
  languageTag,
  marketId,
  sellingLegalEntityId,
  storefrontAppId,
  tenantId,
});
export type B2bDiscoveryTuple = typeof B2bDiscoveryTupleSchema.Type;

/** Stable owner facts of a B2B slice before its key is issued: the Guest material facts of the B2B tuple. */
export const B2bMaterialFactsSchema = Schema.Struct({
  interval: GuestMaterialBasisIntervalSchema,
  revisions: GuestMaterialBasisRevisionsSchema,
  storefrontApplicationId,
  tuple: B2bDiscoveryTupleSchema,
});
export type B2bMaterialFacts = typeof B2bMaterialFactsSchema.Type;

/** The material facts of a B2B slice with the stable key issued over them. A key never equals a Guest key. */
export const B2bMaterialBasisSchema = Schema.Struct({
  basisKey: GuestMaterialBasisKeySchema,
  interval: GuestMaterialBasisIntervalSchema,
  revisions: GuestMaterialBasisRevisionsSchema,
  storefrontApplicationId,
  tuple: B2bDiscoveryTupleSchema,
});
export type B2bMaterialBasis = typeof B2bMaterialBasisSchema.Type;

/**
 * ELIGIBLE_PROJECTION_BASIS: the Storefront Registry and Market Catalog both attest the exact B2B tuple now.
 * NOT_APPLICABLE: an owner says the tuple is not a B2B slice (the storefront is not enrolled for B2B, the Market is not
 * associated for B2B, the language is not offered). UNAVAILABLE: no owner answer proves either.
 */
export const B2bDiscoverySliceBasisOutcomeSchema = strictDiscoveryWire(
  Schema.Union([
    Schema.Struct({ basis: B2bMaterialBasisSchema, outcome: Schema.Literal('ELIGIBLE_PROJECTION_BASIS') }),
    Schema.Struct({ outcome: Schema.Literal('NOT_APPLICABLE') }),
    Schema.Struct({ outcome: Schema.Literal('UNAVAILABLE'), retryable: Schema.Literal(true) }),
  ]),
);
export type B2bDiscoverySliceBasisOutcome = typeof B2bDiscoverySliceBasisOutcomeSchema.Type;

/** The most Counterparties one page of the enrolment list carries. */
export const MAX_B2B_DISCOVERY_COUNTERPARTIES_PAGE = 200;

const uuid = Schema.String.check(Schema.isUUID());
/**
 * The company's Counterparty purchasing profile in Customer Context, in the shape the `profileId` of a B2B admission
 * has. The Counterparty itself is named with exactly the identity a B2B admission accepts (`counterpartyId`), so an
 * enrolled company is always one a buyer can be admitted for, spelled as the owner stores it.
 */
export const B2bDiscoveryCounterpartyProfileIdSchema = uuid.pipe(
  Schema.brand('B2bDiscoveryCounterpartyProfileId'),
  Schema.decodeTo(uuid),
);
const generationText = Schema.String.check(Schema.isPattern(/^v1:[a-f0-9]{64}$/u));
/**
 * The revision of the whole enrolled set of one Tenant, seller and storefront. It is a digest of exactly that set, so it
 * moves whenever a Counterparty joins or leaves it, and only then.
 */
export const B2bDiscoveryEnrolmentGenerationSchema = generationText.pipe(
  Schema.brand('B2bDiscoveryEnrolmentGeneration'),
  Schema.decodeTo(generationText),
);

/**
 * Where the next page starts: strictly after `counterpartyId` in bytewise order, valid only while the set is still
 * `generation`. Admissible identities are ASCII, so bytewise order is also JavaScript's string order.
 */
export const B2bDiscoveryCounterpartiesPositionSchema = Schema.Struct({
  counterpartyId: admissibleCounterpartyId,
  generation: B2bDiscoveryEnrolmentGenerationSchema,
});
export type B2bDiscoveryCounterpartiesPosition = typeof B2bDiscoveryCounterpartiesPositionSchema.Type;

export const B2bDiscoveryEnrolledCounterpartySchema = Schema.Struct({
  counterpartyId: admissibleCounterpartyId,
  profileId: B2bDiscoveryCounterpartyProfileIdSchema,
});
export type B2bDiscoveryEnrolledCounterparty = typeof B2bDiscoveryEnrolledCounterpartySchema.Type;

const pageLimit = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(MAX_B2B_DISCOVERY_COUNTERPARTIES_PAGE),
);

/**
 * One page of the Counterparties enrolled for B2B discovery on a storefront. Tenant and seller are never payload: they
 * come from the verified build workload. The first page names no `after`.
 */
export const B2bDiscoveryCounterpartiesQuestionSchema = Schema.Struct({
  after: Schema.optionalKey(B2bDiscoveryCounterpartiesPositionSchema),
  limit: pageLimit,
  storefrontAppId,
});
export type B2bDiscoveryCounterpartiesQuestion = typeof B2bDiscoveryCounterpartiesQuestionSchema.Type;

interface EnrolledPage {
  readonly counterparties: readonly B2bDiscoveryEnrolledCounterparty[];
  readonly generation: string;
  readonly next?: B2bDiscoveryCounterpartiesPosition;
}

/** Ascending without repeats, and a next position only from the last Counterparty of this very generation. */
const pageIsOrdered = ({ counterparties, generation, next }: EnrolledPage) => {
  const ordered = counterparties.every(
    ({ counterpartyId }, index) => index === 0 || (counterparties[index - 1]?.counterpartyId ?? '') < counterpartyId,
  );
  const last = counterparties.at(-1);
  const continues =
    next === undefined ||
    (last !== undefined && next.counterpartyId === last.counterpartyId && next.generation === generation);
  return ordered && continues ? undefined : 'Expected one ordered page of one enrolment generation';
};

/**
 * ENROLLED_COUNTERPARTIES: one page in ascending `counterpartyId` order; `next` is present exactly when more follow.
 * GENERATION_CHANGED: the set moved since the `after` position was issued; restart from the first page.
 * UNAVAILABLE: the enrolment cannot be read now. It is never an empty list.
 */
export const B2bDiscoveryCounterpartiesAnswerSchema = strictDiscoveryWire(
  Schema.Union([
    Schema.Struct({
      counterparties: Schema.Array(B2bDiscoveryEnrolledCounterpartySchema).check(
        Schema.isMaxLength(MAX_B2B_DISCOVERY_COUNTERPARTIES_PAGE),
      ),
      generation: B2bDiscoveryEnrolmentGenerationSchema,
      next: Schema.optionalKey(B2bDiscoveryCounterpartiesPositionSchema),
      outcome: Schema.Literal('ENROLLED_COUNTERPARTIES'),
    }).check(Schema.makeFilter(pageIsOrdered)),
    Schema.Struct({ generation: B2bDiscoveryEnrolmentGenerationSchema, outcome: Schema.Literal('GENERATION_CHANGED') }),
    Schema.Struct({ outcome: Schema.Literal('UNAVAILABLE'), retryable: Schema.Literal(true) }),
  ]),
);
export type B2bDiscoveryCounterpartiesAnswer = typeof B2bDiscoveryCounterpartiesAnswerSchema.Type;
