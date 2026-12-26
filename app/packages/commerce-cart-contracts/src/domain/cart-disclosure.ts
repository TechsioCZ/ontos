/**
 * Read versus prepare, on every response path (E29 #1979).
 *
 * The right to read a Cart, the right to change it and the right to see operational diagnostics are three separate
 * rights. What a response may carry is decided by one function from the grants that hold when the response is made,
 * never from the grants that held when the write began, and the same decision applies to a success, a partial result,
 * an error and the replay of a stored result. A caller without the read right gets the minimal acknowledgement of its
 * own write and nothing else: no selections, quantities, profile, individual prices or owner evidence.
 */
import { Schema } from 'effect';
import type { CartOwnerVerdict } from './cart-evaluation.ts';

export type CartActor =
  | { readonly continuity: 'INVALID' | 'VALID'; readonly kind: 'GUEST' }
  | { readonly kind: 'OTHER_BUYER_OF_SAME_COUNTERPARTY' | 'STOREFRONT_CLIENT_ONLY' | 'TECHNICAL_WORKER' }
  | { readonly kind: 'PRINCIPAL'; readonly prepare: boolean; readonly read: boolean };

export const CartDisclosureSchema = Schema.Literals(['ACKNOWLEDGEMENT_ONLY', 'CONTENT', 'NOTHING']);
export type CartDisclosure = typeof CartDisclosureSchema.Type;

export const CartResponsePathSchema = Schema.Literals(['ERROR', 'PARTIAL', 'READ', 'REPLAY', 'WRITE_RESULT']);
export type CartResponsePath = typeof CartResponsePathSchema.Type;

/**
 * What the response of `path` may carry for `actor` right now. A Guest holds read and prepare together through its
 * continuity; a Principal holds them separately; the Storefront client alone, another Buyer of the same company and a
 * technical worker hold neither, and diagnostics access never grants either.
 */
export const decideCartDisclosure = (actor: CartActor, path: CartResponsePath): CartDisclosure => {
  if (actor.kind === 'GUEST') {
    return actor.continuity === 'VALID' ? 'CONTENT' : 'NOTHING';
  }
  if (actor.kind !== 'PRINCIPAL') {
    return 'NOTHING';
  }
  if (path === 'READ') {
    return actor.read ? 'CONTENT' : 'NOTHING';
  }
  if (!actor.prepare) {
    return 'NOTHING';
  }
  return actor.read ? 'CONTENT' : 'ACKNOWLEDGEMENT_ONLY';
};

/**
 * What a response of `path` may carry for a caller the purchasing context verified with the right it granted. It is the
 * one rule every response path of a service applies: reading the Cart needs the read right itself, an acknowledgement
 * of an own write does not, and an error or a partial result never shows more than the write result would.
 */
export const disclosureOnPath = (granted: CartDisclosure, path: CartResponsePath): CartDisclosure =>
  path === 'READ' && granted !== 'CONTENT' ? 'NOTHING' : granted;

/** A verdict is shown without the occurrence it names unless the caller may see the Cart's content. */
export const redactVerdictsFor = (
  disclosure: CartDisclosure,
  verdicts: readonly CartOwnerVerdict[],
): readonly CartOwnerVerdict[] =>
  disclosure === 'CONTENT'
    ? verdicts
    : verdicts.map((verdict): CartOwnerVerdict => {
        const { occurrenceId: _occurrence, ...rest } = verdict;
        return rest;
      });
