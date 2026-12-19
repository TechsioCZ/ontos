import { Effect, Schema } from 'effect';
import { Digest } from 'effect/crypto';

import { canonicalKey } from '../domain/identifiers.ts';
import { OfferSelectionSchema, itemIdentityKey } from '../domain/items.ts';
import type { OfferSelection } from '../domain/items.ts';

/*
 * The stable identity of one exported offer and the external id a recipient pairs it by (#1729). The identity key of
 * an offer item (`itemIdentityKey`) names exactly the Product, the Variant, the content revision of a Package Option or
 * a fixed Set, the meaning of a Configuration (its choices, values and Units, and the definition revision the Catalog
 * attests that meaning from) and the Quantity with its Unit. The external id is a one-way, deterministic function of
 * that key and of nothing else, so:
 *   - an unchanged offer keeps its id across title, price, address, availability and category changes, across a
 *     configuration definition revision the Catalog attests equivalent and across every regeneration;
 *   - a material change (another pack revision, another set composition, another choice, value, Unit or meaning of a
 *     configuration, another quantity basis) is another key and therefore another id, and the old id is never given to
 *     the new thing;
 *   - one offer has the same id in every language and every target, which is what Google requires of the same
 *     product in two languages, while the recipient namespace (`offerKeyNamespace`) still keeps the contexts apart;
 *   - nothing is read from a database, so a repeated or retried build cannot allocate a second id.
 * A collision is refused where it is found (`findExternalIdCollisions`); a replacement id is never allocated.
 *
 * Assumption about the Unit: the identity key carries the Unit exactly as the Catalog and the minimum-quantity owner
 * write it (a free string of at most 80 characters), because no committed port states an owner Unit id. Renaming a
 * Unit label at its owner therefore reads as another quantity basis: the offer gets a new external id and the old one
 * ends (#1733). This holds until a Unit id is available through a port (`BLOCKED_UPSTREAM`: Catalog or the quantity
 * owner); it is not a defect of the derivation. A Unit with a lone surrogate cannot be keyed and stops the output.
 */

/** 128 bits of SHA-256, in lower-case hexadecimal: valid in every recipient's id alphabet and length. */
export const OfferExternalIdSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)).pipe(
  Schema.brand('PublicationOfferExternalId'),
);
export type OfferExternalId = typeof OfferExternalIdSchema.Type;

/** Changes only with a deliberate decision to renumber every offer; it is part of what is hashed. */
const EXTERNAL_ID_DERIVATION = 'ontos-offer-external-id-v1';

/** The identity key of an offer item, as `itemIdentityKey` writes it. */
export const OfferIdentityKeySchema = Schema.String.pipe(Schema.brand('PublicationOfferIdentityKey'));

export const OfferIdentitySchema = Schema.Struct({
  externalId: OfferExternalIdSchema,
  identityKey: OfferIdentityKeySchema,
  selection: OfferSelectionSchema,
});
export type OfferIdentity = typeof OfferIdentitySchema.Type;

export const offerIdentityKey = (selection: OfferSelection) =>
  OfferIdentityKeySchema.make(itemIdentityKey({ _tag: 'OfferItem', selection }));

export const offerExternalId = Effect.fn('OfferExternalId.derive')(function* deriveExternalId(
  selection: OfferSelection,
) {
  const digest = yield* Digest.Digest;
  const hex = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(canonicalKey(EXTERNAL_ID_DERIVATION, offerIdentityKey(selection))),
  );
  return OfferExternalIdSchema.make(hex.slice(0, 32));
});

export const identityOf = Effect.fn('OfferExternalId.identityOf')(function* identityOfSelection(
  selection: OfferSelection,
) {
  return {
    externalId: yield* offerExternalId(selection),
    identityKey: offerIdentityKey(selection),
    selection,
  } satisfies OfferIdentity;
});

/** An external id already held in the recipient namespace by a row of this Tenant. */
export interface HeldOfferKey {
  readonly externalId: string;
  readonly identityKey: string;
  readonly targetId: string;
}

export interface OfferKeyCollision {
  readonly externalId: string;
  /** The target that already holds the id; absent when the other offer is in this very build. */
  readonly holderTargetId?: string;
  readonly identityKey: string;
  readonly kind: 'OTHER_ITEM_OF_THIS_TARGET' | 'OTHER_TARGET' | 'SAME_BUILD';
  readonly otherIdentityKey: string;
}

/**
 * Every place where two different offers would carry one external id: inside this build, against a key another target
 * of the Tenant holds in the same recipient namespace, or against another item this target already holds it for. The
 * same offer holding its own key is not a collision. Nothing here chooses a substitute id; a collision stops the output.
 */
export const findExternalIdCollisions = (
  offers: readonly OfferIdentity[],
  held: readonly HeldOfferKey[],
  targetId: string,
): readonly OfferKeyCollision[] => {
  const collisions: OfferKeyCollision[] = [];
  const seen = new Map<string, string>();
  for (const offer of offers) {
    const first = seen.get(offer.externalId);
    if (first !== undefined && first !== offer.identityKey) {
      collisions.push({
        externalId: offer.externalId,
        identityKey: offer.identityKey,
        kind: 'SAME_BUILD',
        otherIdentityKey: first,
      });
    }
    seen.set(offer.externalId, offer.identityKey);
  }
  for (const row of held) {
    const mine = seen.get(row.externalId);
    if (mine !== undefined && (row.targetId !== targetId || row.identityKey !== mine)) {
      collisions.push({
        externalId: row.externalId,
        holderTargetId: row.targetId,
        identityKey: mine,
        kind: row.targetId === targetId ? 'OTHER_ITEM_OF_THIS_TARGET' : 'OTHER_TARGET',
        otherIdentityKey: row.identityKey,
      });
    }
  }
  return collisions;
};
