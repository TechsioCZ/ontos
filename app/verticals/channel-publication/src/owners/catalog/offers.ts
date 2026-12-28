import type { CatalogPublicationFacts } from '@app/catalog-selection-contracts/catalog-publication-source';
import { CatalogPublicationCursorSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import { CatalogSearchLocaleSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Equal, Option, Schema } from 'effect';

import type { SellingScope } from '../../domain/context.ts';
import { LanguageTagSchema } from '../../domain/identifiers.ts';
import type { LanguageTag } from '../../domain/identifiers.ts';
import { OfferSelectionSchema, itemIdentityKey } from '../../domain/items.ts';
import type { OfferSelection } from '../../domain/items.ts';
import type { CatalogOffersPort } from '../../ports/catalog-offers.ts';
import { OpaqueCursorSchema } from '../../ports/outcomes.ts';
import type { OpaqueCursor } from '../../ports/outcomes.ts';
import {
  absent,
  askCatalog,
  askCatalogStably,
  catalogEvidence,
  catalogSelectionOf,
  unanswered,
  unverifiable,
} from './source.ts';
import type { CatalogAnswer, CatalogSourceAsk } from './source.ts';

/*
 * The Catalog's sellable Selections and their descriptive facts (#1722, #1729, #1730). The list is the Tenant's and is
 * the same for every selling scope: Price, Availability and disclosure narrow it, never the Catalog. A configured
 * Selection is never enumerated; it is described when it is named. A fact the Catalog states longer than a feed field
 * holds is left out, never cut.
 */

type Offers = typeof CatalogOffersPort.Service;
type Description = Extract<
  Effect.Success<ReturnType<Offers['describeSelection']>>,
  { readonly _tag: 'Usable' }
>['value'];

const PAGE_LIMIT = 50;
const NAME_MAX = 500;
const SHORT_TEXT_MAX = 200;
const DESCRIPTION_MAX = 10_000;
const GTIN = /^\d{8,14}$/u;

const decodeSelection = Schema.decodeUnknownOption(OfferSelectionSchema);
const decodeLocale = Schema.decodeUnknownOption(CatalogSearchLocaleSchema);

/** A list position: the Catalog's cursor, and whether an earlier page already held something it could not judge. */
const ListPositionSchema = Schema.fromJsonString(
  Schema.Struct({ cursor: CatalogPublicationCursorSchema, unsettled: Schema.Boolean }),
);
const decodePosition = Schema.decodeUnknownOption(ListPositionSchema);
const encodePosition = Schema.encodeEffect(ListPositionSchema);

/** The optional facts that say what a recipient may be told about a used item, a pack or a set. */
const itemKindOf = ({ condition, pack, set }: CatalogPublicationFacts) => {
  const kind: {
    -readonly [Key in 'condition' | 'packDefinedBy' | 'packItemCount' | 'packName' | 'setDefinedBy']?: Description[Key];
  } = {};
  if (condition !== undefined) {
    kind.condition = condition;
  }
  if (pack?.definedBy !== undefined) {
    kind.packDefinedBy = pack.definedBy;
  }
  if (pack?.identicalItemCount !== undefined) {
    kind.packItemCount = pack.identicalItemCount;
  }
  if (pack?.name !== undefined) {
    kind.packName = pack.name;
  }
  if (set?.definedBy !== undefined) {
    kind.setDefinedBy = set.definedBy;
  }
  return kind;
};

const descriptionOf = (facts: CatalogPublicationFacts, selection: OfferSelection): Description => {
  const { brandName, description, gtin, media, name, sku } = facts;
  const optional: {
    -readonly [
      Key in 'brandName' | 'description' | 'gtin' | 'gtinLevel' | 'mediaRepresentation' | 'sku'
    ]?: Description[Key];
  } = {};
  if (brandName !== undefined && brandName.length <= SHORT_TEXT_MAX) {
    optional.brandName = brandName;
  }
  if (description !== undefined && description.length <= DESCRIPTION_MAX) {
    optional.description = description;
  }
  if (gtin !== undefined && GTIN.test(gtin.value)) {
    optional.gtin = gtin.value;
    optional.gtinLevel = gtin.level;
  }
  if (media !== undefined) {
    optional.mediaRepresentation = media.representation;
  }
  if (sku !== undefined && sku.length <= SHORT_TEXT_MAX) {
    optional.sku = sku;
  }
  // The Catalog locale is a canonical tag. Keep the actual answer so the mapper can withhold a mismatch.
  return { ...optional, ...itemKindOf(facts), language: LanguageTagSchema.make(facts.language), name, selection };
};

const describedOutcome = (answer: CatalogAnswer<'described'>, asked: OfferSelection) => {
  // The asked quantity is kept: which quantity may be bought is another owner's fact, the Unit is the Catalog's.
  const stated = decodeSelection(answer.selection);
  if (Option.isNone(stated)) {
    return unverifiable('OWNER_CONFLICT', 'The Catalog described a selection that cannot be named');
  }
  const echo: OfferSelection = { ...stated.value, quantity: asked.quantity };
  if (
    itemIdentityKey({ _tag: 'OfferItem', selection: echo }) !== itemIdentityKey({ _tag: 'OfferItem', selection: asked })
  ) {
    return unverifiable('OWNER_CONFLICT', 'The Catalog described another selection than asked');
  }
  if (stated.value.quantity.unit !== asked.quantity.unit) {
    return absent(answer, 'NOT_SELLABLE');
  }
  if (answer.facts.name.length > NAME_MAX) {
    return unverifiable('INDETERMINATE', 'The Catalog name is longer than an item can carry');
  }
  return {
    _tag: 'Usable' as const,
    evidence: catalogEvidence(answer),
    value: descriptionOf(answer.facts, echo),
  };
};

const listOutcome = Effect.fnUntraced(function* listOutcome(answer: CatalogAnswer<'page'>, unsettledBefore: boolean) {
  const named = answer.entries.flatMap((entry) => Option.toArray(decodeSelection(entry)));
  // An entry that cannot be named leaves the set unproven. What the Catalog names as unconfirmed it does not list: where
  // no Unit is assigned that is a fact about the offer, where its records do not establish it nothing is known, so those
  // Variants are passed on. A read that failed answers no page at all.
  const unsettled = unsettledBefore || named.length !== answer.entries.length;
  const evidence = catalogEvidence(answer);
  const notEstablished = answer.unconfirmed.flatMap(({ productId, reason, variantId }) =>
    reason === 'NOT_ESTABLISHED' ? [{ productId, variantId }] : [],
  );
  if (answer.next !== undefined) {
    if (!Equal.equals(answer.next.basis, answer.basis)) {
      return unverifiable('OWNER_CONFLICT', 'The Catalog cursor does not belong to its page');
    }
    // The position is built from a decoded answer, so its encoding cannot fail.
    const next = yield* encodePosition({ cursor: answer.next, unsettled }).pipe(Effect.orDie);
    return { _tag: 'MorePages' as const, evidence, items: named, next: OpaqueCursorSchema.make(next), notEstablished };
  }
  return {
    _tag: 'FinalPage' as const,
    completeness: unsettled ? { _tag: 'SetNotEstablished' as const } : { _tag: 'SetComplete' as const, evidence },
    evidence,
    items: named,
    notEstablished,
  };
});

export const catalogOffersWith = (ask: CatalogSourceAsk): Offers => {
  const describeSelection = Effect.fn('CatalogOwner.describeSelection')(
    function* describeSelection(selection: OfferSelection, language: LanguageTag) {
      const locale = decodeLocale(language);
      if (Option.isNone(locale)) {
        return unverifiable('INDETERMINATE', 'The Catalog cannot be asked about this language tag');
      }
      const answer = yield* askCatalogStably(ask, {
        kind: 'describe',
        language: locale.value,
        selection: catalogSelectionOf(selection),
      });
      if (answer.kind === 'described') {
        return describedOutcome(answer, selection);
      }
      if (answer.kind === 'not_found' || answer.kind === 'no_text') {
        return absent(answer, 'NOT_FOUND');
      }
      if (answer.kind === 'not_sellable') {
        return absent(answer, 'NOT_SELLABLE');
      }
      return unanswered(answer);
    },
    Effect.catchTag('Unverifiable', Effect.succeed),
  );

  const sellableSelections = Effect.fn('CatalogOwner.sellableSelections')(
    function* sellableSelections(_scope: SellingScope, _language: LanguageTag, cursor?: OpaqueCursor) {
      if (cursor === undefined) {
        const first = yield* askCatalogStably(ask, { kind: 'list', limit: PAGE_LIMIT });
        return first.kind === 'page' ? yield* listOutcome(first, false) : unanswered(first);
      }
      const position = decodePosition(cursor);
      if (Option.isNone(position)) {
        return unverifiable('OWNER_CONFLICT', 'The list position is none this adapter issued');
      }
      const { cursor: after, unsettled } = position.value;
      const answer = yield* askCatalog(ask, { cursor: after, kind: 'list', limit: PAGE_LIMIT });
      // A later page over another state does not continue the pages already read.
      if (answer.kind === 'restart') {
        return {
          _tag: 'IncompleteTraversal' as const,
          evidence: catalogEvidence(answer),
          reason: 'CURSOR_EXPIRED' as const,
        };
      }
      if (answer.kind !== 'page') {
        return unanswered(answer);
      }
      return Equal.equals(answer.basis, after.basis)
        ? yield* listOutcome(answer, unsettled)
        : unverifiable('OWNER_CONFLICT', 'The Catalog continued the list over a different basis');
    },
    Effect.catchTag('Unverifiable', Effect.succeed),
  );

  return { describeSelection, sellableSelections };
};
