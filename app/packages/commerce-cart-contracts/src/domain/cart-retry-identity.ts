/**
 * What makes two sends of one Cart change the same intent for the Action's idempotency (E29 #1973, ADR-0041).
 *
 * Core fingerprints an Action by its normalized payload: the payload encoded through the Action's own schema. Four
 * fields of a Cart change are proofs of the moment it was sent, not part of what the customer intended: the purchase-
 * purpose `contextRef` (it ends within minutes), a Guest's evidence reference (issued anew with every send), the sealed
 * `candidateReceipt` (a new nonce and expiry at every verification) and the revision of `base` (the first send itself moves it, so a retry of an answered change reads
 * another one). A retry with the same Idempotency-Key must find the stored reply across all four, and a different
 * intent under the same key must still be refused, so the fingerprint states the intent alone: the scope, the change
 * and the Cart it names.
 *
 * The proofs stay in the payload the Action decodes (the handler needs the real receipt), and the Cart still verifies
 * the receipt and the context at every execution and at replay authorization: only the fingerprint Core computes leaves
 * them out, by the request identity this schema declares. The wire codec, which a client encodes, is untouched.
 */
import type { Schema } from 'effect';
import type { CartPreWriteBase } from './cart-scope.ts';

/** The carriers of the moment: the fields the fingerprint states as one constant, whatever they were sent with. */
interface CartChangeProofs {
  readonly base: CartPreWriteBase;
  readonly candidateReceipt?: string | undefined;
  readonly contextRef: string;
}

/** Well-formed constants that satisfy nothing about any real proof: what Core's request hash states in their place. */
const FINGERPRINT_CONTEXT_REF = `ccc:purchase:${'0'.repeat(20)}`;
const FINGERPRINT_GUEST_EVIDENCE = 'ccc:guest-evidence:fingerprint';
export const CART_RETRY_RECEIPT_FINGERPRINT = `cart:candidate-receipt:${'A'.repeat(4)}.${'A'.repeat(43)}`;

/**
 * The annotation Core's Action runtime reads to build the request hash from the intent alone
 * (`packages/core-runtime/src/actions/request-identity.ts`; the unit test of this file pins both to one key): at each
 * path that exists in the encoded payload, the constant stands in for the value.
 */
const REQUEST_IDENTITY_ANNOTATION = 'ontos/action-request-identity';

/** An addition may open a Cart or join one: both are one intent. Any other change names the Cart, not its revision. */
const proofConstants = (prefix: readonly string[], names: 'NO_OPEN_CART' | 'OPEN_CART') => [
  names === 'NO_OPEN_CART'
    ? { path: [...prefix, 'base'], value: { kind: 'NO_OPEN_CART' } }
    : { path: [...prefix, 'base', 'revision'], value: 1 },
  { path: [...prefix, 'contextRef'], value: FINGERPRINT_CONTEXT_REF },
  // A Guest's evidence is issued anew with every send; the Guest session beside it is the stable part (ADR-0041).
  { path: [...prefix, 'scope', 'holder', 'continuity', 'guestEvidenceRef'], value: FINGERPRINT_GUEST_EVIDENCE },
  // The receipt is absent or present, never a constant for a missing one: no receipt is another request.
  { path: [...prefix, 'candidateReceipt'], value: CART_RETRY_RECEIPT_FINGERPRINT },
];

/**
 * The payload schema of a Cart change Action: the wire schema itself, so the Action's handler, policies and access facts
 * receive the real `contextRef`, `base` and `candidateReceipt`, annotated with the intent Core fingerprints: the same for
 * every send of one change. `'NO_OPEN_CART'` is for the addition, whose base may be an open Cart or none; `'OPEN_CART'`
 * for a change that names the Cart it changes.
 */
export const retryIdentityOf = <Wire extends Schema.Codec<CartChangeProofs, unknown>>(
  wire: Wire,
  base: 'NO_OPEN_CART' | 'OPEN_CART',
) => wire.annotate({ [REQUEST_IDENTITY_ANNOTATION]: proofConstants([], base) });

/** Both sides of a transfer carry their own proofs of the moment; neither is part of the intent. */
interface CartTransferProofs {
  readonly source: CartChangeProofs;
  readonly target: CartChangeProofs;
}

/**
 * The payload schema of the transfer Action: the fingerprint states the choice and the two Cart Scopes alone. A transfer
 * names no Cart, so each side's base is the constant of an addition.
 */
export const transferRetryIdentityOf = <Wire extends Schema.Codec<CartTransferProofs, unknown>>(wire: Wire) =>
  wire.annotate({
    [REQUEST_IDENTITY_ANNOTATION]: [
      ...proofConstants(['source'], 'NO_OPEN_CART'),
      ...proofConstants(['target'], 'NO_OPEN_CART'),
    ],
  });

/** The proofs of the moment a Checkout request carries: it names its Cart by id and its revision as the intent itself. */
interface CheckoutProofs {
  readonly candidateReceipt?: string | undefined;
  readonly contextRef: string;
}

/**
 * The payload schema of the Checkout Action (E33 #2153): the fingerprint keeps the scope, the Cart, the presented revision
 * and the whole intent, so one submission keeps its target, content and expected revision under its key. Only the proofs
 * of the moment become constants, so a retry with a fresh context and receipt finds the stored reply.
 */
export const checkoutRetryIdentityOf = <Wire extends Schema.Codec<CheckoutProofs, unknown>>(wire: Wire) =>
  wire.annotate({
    [REQUEST_IDENTITY_ANNOTATION]: [
      { path: ['contextRef'], value: FINGERPRINT_CONTEXT_REF },
      { path: ['scope', 'holder', 'continuity', 'guestEvidenceRef'], value: FINGERPRINT_GUEST_EVIDENCE },
      { path: ['candidateReceipt'], value: CART_RETRY_RECEIPT_FINGERPRINT },
    ],
  });
