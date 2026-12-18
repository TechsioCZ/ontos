import { Match, Schema } from 'effect';

import type { FeedContext } from '../domain/context.ts';
import type { HeldOfferKey, OfferIdentity } from '../offers/external-id.ts';
import type { OfferExclusion } from '../offers/exclusion.ts';

/*
 * What an update and a removal mean for a full XML feed (#1733). The baseline is a complete document the recipient pulls
 * over HTTPS; an update is a new complete document in which the same offer keeps its id, and a removal is a new complete
 * document in which an offer is no longer listed. There is no recipient API call, no push and no delta, so this module
 * only classifies what changed between the offers a target holds and the offers the next document lists. It claims
 * nothing about the recipient: D27 can state that it issued a document, never that the recipient imported it or removed
 * an offer, because it has no acknowledgement path for any of the three recipients.
 */

type FeedOutput = FeedContext['output'];

/** What the recipient's own documentation states, as read on 2026-12-11. `NOT_DOCUMENTED` is not "no". */
export interface ReceiverSemantics {
  /** Whether an offer missing from the next full file is documented to leave the recipient's catalog. */
  readonly absenceRemovesOffer: 'DOCUMENTED' | 'NOT_DOCUMENTED';
  /** Whether the recipient is documented to accept a full file without any item, and how it reads one. */
  readonly emptyDocument: 'NOT_DOCUMENTED';
  readonly evidence: string;
}

export const RECEIVER_SEMANTICS = {
  GOOGLE_MERCHANT: {
    absenceRemovesOffer: 'DOCUMENTED',
    emptyDocument: 'NOT_DOCUMENTED',
    evidence:
      'https://support.google.com/merchants/answer/14996874?hl=en: delete the product from the data source file and submit it again; removal from ads and free listings can take 24 to 48 hours; products expire 30 days after their last refresh. https://support.google.com/merchants/answer/14987622: the data source must include all products, removing a product from the file removes it from Merchant Center. Neither page says what an empty file does.',
  },
  HEUREKA: {
    absenceRemovesOffer: 'NOT_DOCUMENTED',
    emptyDocument: 'NOT_DOCUMENTED',
    evidence:
      'https://sluzby.heureka.cz/napoveda/xml-feed/: ITEM_ID is a permanent unique id but "Tag se dosud pro párování položek nevyužívá" (it is not yet used for pairing offers); a changed URL, name or category in the XML makes Heureka unpair the affected products (re-pairing takes about four working days); non-sellable, unavailable and sold-out items are excluded from the export. Read again 2026-12-14: the file is downloaded every two hours for paid listing and every four hours for free listing. The page does not say what the absence of an offer or an empty file does.',
  },
  ZBOZI: {
    absenceRemovesOffer: 'NOT_DOCUMENTED',
    emptyDocument: 'NOT_DOCUMENTED',
    evidence:
      'https://napoveda.sklik.cz/reklamy/xml-feed/specifikace/: ITEM_ID is changed when the offer switches to another product. Read again 2026-12-14, with the English page https://napoveda.sklik.cz/en/shopping-ads/xml-feed-shopping/specifications/: VISIBILITY 0 keeps a listed offer off Zboží.cz, which this output does not send; neither page says what the absence of an offer or an empty file does.',
  },
} satisfies Record<FeedOutput, ReceiverSemantics>;

/** D27 states its own issuance and nothing about the recipient's import or removal. */
export const RECEIVER_CLAIM = 'OWN_ISSUANCE_ONLY';

const EndCauseSchema = Schema.Literals([
  'CATALOG_ENTRIES_DISAGREE',
  'DESCRIPTION_LANGUAGE_MISMATCH',
  'FORMAT_REFUSAL',
  'MATERIAL_SUCCESSOR',
  'NOT_IN_COMPLETE_INVENTORY',
  'OWNER_ABSENCE',
  'SUCCESSOR_UNKNOWN',
  'TENANT_EXCLUSION',
]);
export type EndCause = typeof EndCauseSchema.Type;

export interface EndedOffer {
  readonly cause: EndCause;
  readonly externalId: string;
  readonly identityKey: string;
  /**
   * The identity key of the offer that replaces it, only when the same Variant is now sold in exactly one new form and
   * exactly one held form of it ended. With several candidates on either side the cause is `SUCCESSOR_UNKNOWN`.
   */
  readonly successor?: string;
}

export interface OfferChanges {
  /** Listed now and not held before: a new offer with a new identity. */
  readonly added: readonly string[];
  /** Held before and no longer listed. Each has a cause; none is a statement about the recipient. */
  readonly ended: readonly EndedOffer[];
  /** Listed now and held before: the same offer, updated with whatever facts are now true. */
  readonly retained: readonly string[];
}

/** The Product and Variant parts of an offer identity key, which stay equal when only the pack or quantity basis changes. */
const variantOf = (identityKey: string): string => identityKey.split('|').slice(0, 3).join('|');

const withheldCause = (exclusion: OfferExclusion): EndCause =>
  Match.valueTags(exclusion, {
    CatalogEntriesDisagree: () => 'CATALOG_ENTRIES_DISAGREE' as const,
    DescriptionLanguageMismatch: () => 'DESCRIPTION_LANGUAGE_MISMATCH' as const,
    ExplicitConfigurationNotSelected: () => 'TENANT_EXCLUSION' as const,
    FormatRefused: () => 'FORMAT_REFUSAL' as const,
    LinkRefused: () => 'FORMAT_REFUSAL' as const,
    OwnerAbsent: () => 'OWNER_ABSENCE' as const,
    TenantExcluded: () => 'TENANT_EXCLUSION' as const,
  });

/**
 * Compares what this target held with what its next complete document lists. It is only called for a document that was
 * built from an inventory the owner stated complete, so an offer that is neither listed nor withheld is absent from a
 * proven-complete inventory. A traversal that failed or stayed incomplete never reaches this function: nothing of what was
 * held is then called ended (the build stops instead). A successor is named only when the match is unique on both sides
 * (one new form of the Variant and one held form of it that ended); otherwise the offer ended and its successor is unknown.
 */
export const reconcileOffers = (input: {
  readonly held: readonly HeldOfferKey[];
  readonly listed: readonly OfferIdentity[];
  readonly withheld: ReadonlyMap<string, OfferExclusion>;
}): OfferChanges => {
  const listedKeys: string[] = input.listed.map(({ identityKey }) => identityKey);
  const heldKeys = new Set(input.held.map(({ identityKey }) => identityKey));
  const listedSet = new Set(listedKeys);
  const newByVariant = Map.groupBy(
    listedKeys.filter((identityKey) => !heldKeys.has(identityKey)),
    variantOf,
  );
  const endedWithoutCause = input.held.filter(
    ({ identityKey }) => !listedSet.has(identityKey) && !input.withheld.has(identityKey),
  );
  const endingByVariant = Map.groupBy(endedWithoutCause, ({ identityKey }) => variantOf(identityKey));
  const endOf = ({ externalId, identityKey }: HeldOfferKey): EndedOffer => {
    const base = { externalId, identityKey };
    const exclusion = input.withheld.get(identityKey);
    if (exclusion !== undefined) {
      return { ...base, cause: withheldCause(exclusion) };
    }
    const variant = variantOf(identityKey);
    const candidates = newByVariant.get(variant) ?? [];
    const [only] = candidates;
    if (only === undefined) {
      return { ...base, cause: 'NOT_IN_COMPLETE_INVENTORY' };
    }
    return candidates.length === 1 && endingByVariant.get(variant)?.length === 1
      ? { ...base, cause: 'MATERIAL_SUCCESSOR', successor: only }
      : { ...base, cause: 'SUCCESSOR_UNKNOWN' };
  };
  const ended = input.held.flatMap((row) => (listedSet.has(row.identityKey) ? [] : [endOf(row)]));
  return {
    added: listedKeys.filter((key) => !heldKeys.has(key)),
    ended,
    retained: listedKeys.filter((key) => heldKeys.has(key)),
  };
};
