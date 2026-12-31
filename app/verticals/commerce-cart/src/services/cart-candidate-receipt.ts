/**
 * The candidate receipt (E29 AD-1, ADR-0041, #1946, #1972): what the Cart states, sealed with its own key, about the
 * owner evidence it verified for exactly one candidate.
 *
 * The receipt exists because an Action of the Cart cannot call an owner as a customer. The Read `verify-purchase-
 * candidate` verifies the evidence as the storefront workload of the request and seals the answers; the customer's own
 * write Action recomputes the digest of its candidate from its own payload, opens the receipt and decides on the sealed
 * answers. A receipt is bound to the Tenant, the selling company and the Storefront by its authenticator, to the
 * candidate by its digest, to the purchase-purpose context by the hash of its reference, and to the moment by its
 * expiry (at most 30 seconds). The body is encrypted (XChaCha20-Poly1305 under a subkey derived from the deployment key, with the
 * scope as associated data), so whoever carries a receipt cannot read the owner verdicts and Pricing terms it holds.
 * A missing, expired, foreign, tampered or non-matching receipt opens to nothing.
 */
import { trustedNowAtLatest, trustedNowAtEarliest } from '@app/core-runtime';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  CatalogResourceRefSchema,
  CatalogSelectionRevisionSchema,
  CatalogSelectionSchema,
} from '@app/catalog-selection-contracts';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import {
  CART_CANDIDATE_RECEIPT_LIFETIME_SECONDS,
  CART_CANDIDATE_RECEIPT_PREFIX,
} from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import {
  CartEquivalentSelectionKeySchema,
  CartOwnerVerdictSchema,
  CartTaxStatementSchema,
  CartVoucherResultSchema,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartSelectionIdSchema, CartTenantIdSchema } from '@app/commerce-cart-contracts/resources/cart';
import { PricingMaterialChangeClassificationSchema } from '@app/pricing-contracts/domain/material-change';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { PricingProposedTermsSnapshotSchema } from '@app/pricing-contracts/domain/price-reconfirmation';
import { DateTime, Config, Duration, Effect, Option, Redacted, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64, Base64Url, Hex } from 'effect/encoding';
import { CheckoutChoiceEvidenceSchema } from './checkout-choices-owners.ts';
import { HistoricalSelectionAnswerSchema } from './cart-historical-selection-port.ts';
import type {
  CartOwnerPortSet,
  CatalogPreparationAnswer,
  OccurrenceVerdictsAnswer,
  WholeCandidatePricingAnswer,
  WholeCandidateVerdictAnswer,
} from './cart-owner-ports.ts';

const KEY_BYTES = 32;
const NONCE_BYTES = 16;
/** XChaCha20-Poly1305 takes a 24-byte nonce, long enough to draw at random for every receipt. */
const IV_BYTES = 24;
const RECEIPT_REVISION = 'ontos.commerce.cart.candidate-receipt.v1';
/** A clock of another instance may run a little ahead of this one; a receipt dated further ahead is not accepted. */
const CLOCK_SKEW_MILLIS = 5000;

/** The verified scope a receipt belongs to. A receipt sealed for any other one does not open. */
export interface CartReceiptBinding {
  readonly sellingLegalEntityId: string;
  readonly storefrontId: string;
  readonly tenantId: string;
}

export class CartReceiptKeyUnavailable extends Schema.TaggedError<CartReceiptKeyUnavailable>()(
  'CartReceiptKeyUnavailable',
  { reason: Schema.String },
) {}

const keyUnavailable = (cause?: unknown) => {
  const failure = new CartReceiptKeyUnavailable({ reason: 'No usable Cart candidate receipt key is configured' });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: cause });
};

/**
 * Required deployment configuration, 32 random bytes in base64: there is no default, so a deployment without the key
 * seals no receipt and opens none, and every customer write that needs one answers unavailable.
 */
export const cartCandidateReceiptKey = Config.Redacted('ONTOS_CART_CANDIDATE_RECEIPT_KEY').pipe(
  Effect.flatMap((encoded) => encoded.pipe(Redacted.value, Base64.decode, Effect.fromResult)),
  Effect.mapError(keyUnavailable),
  Effect.filterOrFail(
    (bytes) => bytes.length === KEY_BYTES,
    () => keyUnavailable(),
  ),
  Effect.map((bytes) => Redacted.make(bytes)),
);
export type CartCandidateReceiptKey = Effect.Success<typeof cartCandidateReceiptKey>;

const OccurrenceVerdictsAnswerSchema = Schema.Union([
  Schema.Struct({
    checkoutSubmission: Schema.optionalKey(Schema.Literal(true)),
    status: Schema.Literal('ANSWERED'),
    verdicts: Schema.Array(CartOwnerVerdictSchema),
  }),
  Schema.Struct({ status: Schema.Literal('UNAVAILABLE') }),
]);

const WholeCandidateVerdictAnswerSchema = Schema.Union([
  Schema.Struct({
    currencyCode: Schema.optional(Schema.String),
    status: Schema.Literal('ANSWERED'),
    verdict: CartOwnerVerdictSchema,
  }),
  Schema.Struct({ status: Schema.Literal('UNAVAILABLE') }),
]);

const WholeCandidatePricingAnswerSchema = Schema.Union([
  Schema.Struct({
    coveredOccurrenceIds: Schema.Array(CartSelectionIdSchema),
    currencyCode: Schema.String,
    materialChange: Schema.optional(PricingMaterialChangeClassificationSchema),
    merchandiseTax: Schema.Literals(['NOT_ESTABLISHED', 'VERIFIED']),
    status: Schema.Literal('PRICED'),
    taxStatement: Schema.optional(CartTaxStatementSchema),
    terms: Schema.optional(PricingProposedTermsSnapshotSchema),
    voucher: Schema.optionalKey(CartVoucherResultSchema),
  }),
  Schema.Struct({
    reason: Schema.Literals(['CONTEXT_MISMATCH', 'CURRENCY_UNSUPPORTED', 'NOT_PURCHASABLE']),
    status: Schema.Literal('REJECTED'),
  }),
  Schema.Struct({ status: Schema.Literal('UNAVAILABLE') }),
]);

/** The Catalog preparation of one requested amount of one exact selection, as the Cart reads it and nothing more. */
const CatalogPreparationAnswerSchema = Schema.Union([
  Schema.Struct({
    equivalentSelectionKey: CartEquivalentSelectionKeySchema,
    ownerRevision: Schema.String,
    packageRevision: Schema.optional(
      Schema.Struct({
        reference: CatalogSelectionRevisionSchema,
        setComposition: Schema.optional(CatalogSelectionRevisionSchema),
      }),
    ),
    quantity: Schema.Struct({
      changed: Schema.Boolean,
      notice: Schema.Union([Schema.Literal('ROUNDED'), Schema.Null]),
      requested: Schema.String,
      resulting: Schema.String,
      rounding: Schema.Literals(['DOWN', 'HALF_UP', 'UP']),
      step: Schema.String,
      tenantId: CartTenantIdSchema,
      unitRuleRevision: Schema.Int,
    }),
    selection: CatalogSelectionSchema,
    status: Schema.Literal('READY'),
    unitRef: CatalogResourceRefSchema,
  }),
  Schema.Struct({ status: Schema.Literals(['INVALID', 'STALE', 'UNAVAILABLE', 'UNVERIFIABLE']) }),
]);

/** What the receipt keeps of the Catalog preparation of one requested amount of one exact selection. */
const CatalogEntrySchema = Schema.Struct({ answer: CatalogPreparationAnswerSchema, key: Schema.String });

/** What the receipt keeps of Catalog's equivalence of one historical Selection of a Repeat Order. */
const HistoricalEntrySchema = Schema.Struct({ answer: HistoricalSelectionAnswerSchema, key: Schema.String });
const HistoricalEntriesSchema = Schema.Array(HistoricalEntrySchema);

/** Every owner answer the candidate was judged on. An owner absent here gave none, and is unavailable when replayed. */
export const CartCandidateAnswersSchema = Schema.Struct({
  assortment: Schema.optionalKey(OccurrenceVerdictsAnswerSchema),
  availability: Schema.optionalKey(OccurrenceVerdictsAnswerSchema),
  catalog: Schema.Array(CatalogEntrySchema),
  checkoutAuthority: Schema.optionalKey(Schema.Literals(['READ', 'PREPARE', 'SUBMIT'])),
  checkoutChoices: Schema.optionalKey(CheckoutChoiceEvidenceSchema),
  currentDecision: Schema.optionalKey(CurrentPricingDecisionRequestSchema),
  /** The right the verified purchasing context proved; it decides what the write may show of the Cart. */
  disclosure: Schema.Literals(['ACKNOWLEDGEMENT_ONLY', 'CONTENT']),
  /** The Catalog equivalence of each historical Selection of a Repeat Order the candidate was judged on; absent otherwise. */
  historical: Schema.optionalKey(HistoricalEntriesSchema),
  /** The owner's resolution of the Payment Term the candidate holds; absent when the candidate holds none. */
  paymentTerms: Schema.optionalKey(WholeCandidateVerdictAnswerSchema),
  pricing: Schema.optionalKey(WholeCandidatePricingAnswerSchema),
  /** The owner's resolution of the purchase currency; absent when the candidate holds no explicit choice. */
  purchaseCurrency: Schema.optionalKey(WholeCandidateVerdictAnswerSchema),
  quantityResolution: Schema.optionalKey(OccurrenceVerdictsAnswerSchema),
});
export type CartCandidateAnswers = typeof CartCandidateAnswersSchema.Type;

const ReceiptBodySchema = Schema.Struct({
  answers: CartCandidateAnswersSchema,
  /** The hash of the other context a transfer was verified with (its source side); absent for any other candidate. */
  companionContextRefHash: Schema.optionalKey(Schema.String),
  contextRefHash: Schema.String,
  digest: Schema.String,
  expiresAt: Schema.Int,
  issuedAt: Schema.Int,
  nonce: Schema.String,
  operation: Schema.Literals(['PREPARE', 'READ']),
  revision: Schema.Literal(RECEIPT_REVISION),
});
type ReceiptBody = typeof ReceiptBodySchema.Type;

/** The key that encrypts the body is derived from the deployment key, so one secret serves both purposes apart. */
const bodyEncryptionKey = (key: CartCandidateReceiptKey): Uint8Array =>
  hmac(sha256, Redacted.value(key), utf8ToBytes(`${RECEIPT_REVISION}\u0000body-encryption`));

const bindingText = (binding: CartReceiptBinding): string =>
  [RECEIPT_REVISION, binding.tenantId, binding.sellingLegalEntityId, binding.storefrontId].join('\u0000');

/** Encrypts and authenticates the body for exactly one scope: the verdicts and terms inside are for the Cart alone. */
const encryptBody = (
  key: CartCandidateReceiptKey,
  binding: CartReceiptBinding,
  nonce: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array => xchacha20poly1305(bodyEncryptionKey(key), nonce, utf8ToBytes(bindingText(binding))).encrypt(plaintext);

/** Opens what `encryptBody` sealed; a ciphertext of another key, scope or byte is no plaintext at all. */
const decryptBody = (key: CartCandidateReceiptKey, binding: CartReceiptBinding, payload: Uint8Array) =>
  Effect.try({
    catch: (cause) => keyUnavailable(cause),
    try: () =>
      xchacha20poly1305(bodyEncryptionKey(key), payload.slice(0, IV_BYTES), utf8ToBytes(bindingText(binding))).decrypt(
        payload.slice(IV_BYTES),
      ),
  });

const authenticator = (key: CartCandidateReceiptKey, binding: CartReceiptBinding, body: string): Uint8Array =>
  hmac(sha256, Redacted.value(key), utf8ToBytes([bindingText(binding), body].join('\u0000')));

/** Compares through a second MAC, so the comparison time says nothing about the expected authenticator. */
const sameAuthenticator = (key: CartCandidateReceiptKey, presented: Uint8Array, expected: Uint8Array): boolean => {
  const mask = (value: Uint8Array) => Hex.encode(hmac(sha256, Redacted.value(key), value));
  return mask(presented) === mask(expected);
};

export const contextRefHashOf = (contextRef: string): string => bytesToHex(sha256(utf8ToBytes(contextRef)));

const encodeBody = Schema.encodeEffect(Schema.fromJsonString(ReceiptBodySchema));
const decodeBody = Schema.decodeUnknownEffect(Schema.fromJsonString(ReceiptBodySchema));

/**
 * Seals the answers of one candidate. It lives for `CART_CANDIDATE_RECEIPT_LIFETIME_SECONDS` and never past
 * `notAfter`, the earliest moment any owner evidence or the purchasing context stops being current.
 */
export const sealCartCandidateReceipt = Effect.fn('cartCandidateReceipt.seal')(function* seal(
  key: CartCandidateReceiptKey,
  binding: CartReceiptBinding,
  input: {
    readonly answers: CartCandidateAnswers;
    /** The second context of a transfer, which the receipt then opens only together with the first. */
    readonly companionContextRef?: string | undefined;
    readonly contextRef: string;
    readonly digest: string;
    readonly notAfter?: number | undefined;
    readonly operation: ReceiptBody['operation'];
  },
) {
  const now = yield* trustedNowAtEarliest.pipe(Effect.map(DateTime.toEpochMillis));
  const random = yield* SecureRandom.SecureRandom;
  const [nonceBytes, iv] = yield* Effect.all([random.randomBytes(NONCE_BYTES), random.randomBytes(IV_BYTES)], {
    concurrency: 1,
  });
  const nonce = Base64Url.encode(nonceBytes);
  const lifetime = now + Duration.toMillis(Duration.seconds(CART_CANDIDATE_RECEIPT_LIFETIME_SECONDS));
  const expiresAt = Math.min(lifetime, input.notAfter ?? lifetime);
  const single = {
    answers: input.answers,
    contextRefHash: contextRefHashOf(input.contextRef),
    digest: input.digest,
    expiresAt,
    issuedAt: now,
    nonce,
    operation: input.operation,
    revision: RECEIPT_REVISION,
  } as const;
  const body = yield* encodeBody(
    input.companionContextRef === undefined
      ? single
      : { ...single, companionContextRefHash: contextRefHashOf(input.companionContextRef) },
  ).pipe(Effect.orDie);
  const ciphertext = encryptBody(key, binding, iv, utf8ToBytes(body));
  const payload = new Uint8Array(iv.length + ciphertext.length);
  payload.set(iv, 0);
  payload.set(ciphertext, iv.length);
  const encodedBody = Base64Url.encode(payload);
  return {
    candidateReceipt: `${CART_CANDIDATE_RECEIPT_PREFIX}${encodedBody}.${Base64Url.encode(authenticator(key, binding, encodedBody))}`,
    expiresAt,
  };
});

/** What a write presents to open a receipt: the candidate it recomputed from its own payload and the context it holds. */
export interface CartReceiptPresentation {
  /** The second context of a transfer; a receipt sealed with one opens only when it is presented, and only with it. */
  readonly companionContextRef?: string | undefined;
  readonly contextRef: string;
  readonly digest: string;
  readonly operation: ReceiptBody['operation'];
  readonly receipt: string;
}

/**
 * The sealed answers, or `none` for anything that is not a receipt this Cart sealed for exactly this scope, candidate,
 * context and operation and that is still current. Every refusal is the same answer: nothing says why.
 */
export const openCartCandidateReceipt = Effect.fn('cartCandidateReceipt.open')(function* open(
  key: CartCandidateReceiptKey,
  binding: CartReceiptBinding,
  presented: CartReceiptPresentation,
) {
  const separator = presented.receipt.lastIndexOf('.');
  const encodedBody = presented.receipt.slice(CART_CANDIDATE_RECEIPT_PREFIX.length, separator);
  const authentication = Base64Url.decode(presented.receipt.slice(separator + 1));
  if (
    !presented.receipt.startsWith(CART_CANDIDATE_RECEIPT_PREFIX) ||
    separator === -1 ||
    Result.isFailure(authentication) ||
    !sameAuthenticator(key, authentication.success, authenticator(key, binding, encodedBody))
  ) {
    return Option.none<CartCandidateAnswers>();
  }
  const payload = Base64Url.decode(encodedBody);
  if (Result.isFailure(payload) || payload.success.length <= IV_BYTES) {
    return Option.none<CartCandidateAnswers>();
  }
  const text = yield* decryptBody(key, binding, payload.success).pipe(Effect.option);
  if (Option.isNone(text)) {
    return Option.none<CartCandidateAnswers>();
  }
  const body = yield* decodeBody(new TextDecoder().decode(text.value)).pipe(Effect.option);
  const now = yield* trustedNowAtLatest.pipe(Effect.map(DateTime.toEpochMillis));
  if (
    Option.isNone(body) ||
    body.value.digest !== presented.digest ||
    body.value.operation !== presented.operation ||
    body.value.contextRefHash !== contextRefHashOf(presented.contextRef) ||
    body.value.companionContextRefHash !==
      (presented.companionContextRef === undefined ? undefined : contextRefHashOf(presented.companionContextRef)) ||
    body.value.issuedAt > now + CLOCK_SKEW_MILLIS ||
    body.value.expiresAt <= now
  ) {
    return Option.none<CartCandidateAnswers>();
  }
  return Option.some(body.value.answers);
});

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(CatalogSelectionSchema));

/** The key one Catalog preparation is sealed and replayed under: the requested amount and the exact selection. */
export const catalogEntryKey = (amount: string, selection: CatalogSelection) =>
  encodeSelection(selection).pipe(
    Effect.map((text) => `${amount}\u0000${text}`),
    Effect.orDie,
  );

const verdictsOr = (answer: OccurrenceVerdictsAnswer | undefined) =>
  Effect.succeed(answer ?? ({ status: 'UNAVAILABLE' } as const));
const wholeVerdictOr = (answer: WholeCandidateVerdictAnswer | undefined) =>
  Effect.succeed(answer ?? ({ status: 'UNAVAILABLE' } as const));
const pricingOr = (answer: WholeCandidatePricingAnswer | undefined) =>
  Effect.succeed(answer ?? ({ status: 'UNAVAILABLE' } as const));

/**
 * The owner ports of a write that holds a valid receipt: each answers from the sealed answers and never calls an
 * owner. An owner the receipt holds no answer of, and a Catalog preparation it was not sealed for, is `UNAVAILABLE`.
 */
export const receiptOwnerPorts = (answers: CartCandidateAnswers): CartOwnerPortSet => {
  const preparations = new Map(answers.catalog.map(({ answer, key }) => [key, answer]));
  return {
    assortment: { decide: () => verdictsOr(answers.assortment) },
    availability: { assess: () => verdictsOr(answers.availability) },
    catalog: {
      prepare: ({ amount, selection }) =>
        catalogEntryKey(amount, selection).pipe(
          Effect.map((key): CatalogPreparationAnswer => preparations.get(key) ?? { status: 'UNAVAILABLE' }),
        ),
    },
    paymentTerms: { verify: () => wholeVerdictOr(answers.paymentTerms) },
    pricing: { evaluate: () => pricingOr(answers.pricing) },
    purchaseCurrency: { verify: () => wholeVerdictOr(answers.purchaseCurrency) },
    purchasingContext: {
      verify: () => Effect.succeed({ disclosure: answers.disclosure, status: 'VERIFIED' } as const),
    },
    quantityResolution: { resolve: () => verdictsOr(answers.quantityResolution) },
  };
};
