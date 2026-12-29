import { Context, Effect, Layer, Schema, Tuple } from 'effect';

import type { SellingScope } from '../domain/context.ts';
import { LanguageTagSchema } from '../domain/identifiers.ts';
import type { LanguageTag } from '../domain/identifiers.ts';
import { OfferSelectionSchema } from '../domain/items.ts';
import type { OfferSelection } from '../domain/items.ts';
import { capabilityMissing, ownerOutcome, pageOutcome } from './outcomes.ts';
import type { OpaqueCursor } from './outcomes.ts';

/* What Channel Publication reads about what is for sale (#1722). The Catalog owns Products, Variants and Selections; an answer names no address, price or availability. */

const shortText = (maxLength: number) => Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxLength));

const DefinitionOriginSchema = Schema.Literals(['MANUFACTURER', 'MERCHANT']);

/**
 * What a feed item says about the thing, in one language, from the Catalog's own record. `selection` and `language` echo
 * what the answer describes: a text in another language than the target's is never published under it, so a builder
 * withholds that one offer (`DescriptionLanguageMismatch`) instead of translating or guessing, and the other offers are
 * not stopped by it. A Catalog that has no text in the target's language should answer `Absent` (a confirmed absence), the
 * same outcome without the mismatch; it must not answer with its default-language text and a wrong `language`.
 */
const OfferDescriptionSchema = Schema.Struct({
  brandName: Schema.optionalKey(shortText(200)),
  /** The item's condition; absent where the Catalog states none, which is never read as a statement. */
  condition: Schema.optionalKey(Schema.Literals(['NEW', 'REFURBISHED', 'USED', 'UNDETERMINED'])),
  description: Schema.optionalKey(shortText(10_000)),
  gtin: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d{8,14}$/u))),
  /** The packaging level the GTIN is confirmed for; a GTIN of another level than the Selection's is never published. */
  gtinLevel: Schema.optionalKey(Schema.Literals(['VARIANT', 'PACKAGE'])),
  language: LanguageTagSchema,
  /** Whose media the Catalog assigns: the exact Variant's own, or the Product's standing in as an illustration. */
  mediaRepresentation: Schema.optionalKey(Schema.Literals(['EXACT_VARIANT', 'ILLUSTRATIVE_PRODUCT'])),
  name: shortText(500),
  /** Who defined the Package Option of the Selection, and how many identical items the merchant put in it. */
  packDefinedBy: Schema.optionalKey(DefinitionOriginSchema),
  packItemCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(2))),
  /** The Package Option's own stated name in the asked language; `name` already carries it. */
  packName: Schema.optionalKey(shortText(240)),
  selection: OfferSelectionSchema,
  /** Who defined the Set Composition of the Selection. */
  setDefinedBy: Schema.optionalKey(DefinitionOriginSchema),
  sku: Schema.optionalKey(shortText(200)),
});

export type OfferDescription = typeof OfferDescriptionSchema.Type;

/**
 * A Variant with something to sell that the Catalog's records do not establish as sellable. It is not listed, which
 * says nothing about whether it ended: the lifecycle issues no file that would drop a published offer of it.
 */
const notEstablished = {
  notEstablished: Schema.Struct({ productId: shortText(200), variantId: shortText(200) }).pipe(
    Schema.Array,
    Schema.optionalKey,
  ),
};

const SellableSelectionsOutcomeSchema = pageOutcome(OfferSelectionSchema).mapMembers(
  Tuple.evolve([
    (morePages) => morePages.pipe(Schema.fieldsAssign(notEstablished)),
    (finalPage) => finalPage.pipe(Schema.fieldsAssign(notEstablished)),
  ]),
);
type SellableSelectionsOutcome = typeof SellableSelectionsOutcomeSchema.Type;

const OfferDescriptionOutcomeSchema = ownerOutcome(OfferDescriptionSchema);
type OfferDescriptionOutcome = typeof OfferDescriptionOutcomeSchema.Type;

export class CatalogOffersPort extends Context.Service<
  CatalogOffersPort,
  {
    readonly describeSelection: (
      selection: OfferSelection,
      language: LanguageTag,
    ) => Effect.Effect<OfferDescriptionOutcome>;
    /**
     * One page of the Catalog Selections that are sellable in the selling scope (application, Channel and commercial
     * scope). The owner states completeness on the final page. A configured Selection states its choices and the
     * definition revision the Catalog attests their meaning from (`meaningRevisionId`); where the Catalog can neither
     * attest nor deny that a successor definition means the same, it has no Selection to list and answers
     * `Unverifiable` (#1724).
     */
    readonly sellableSelections: (
      scope: SellingScope,
      language: LanguageTag,
      cursor?: OpaqueCursor,
    ) => Effect.Effect<SellableSelectionsOutcome>;
  }
>()('@app/channel-publication/ports/catalog-offers/CatalogOffersPort') {}

export const CatalogOffersPortUnavailable = Layer.succeed(CatalogOffersPort, {
  describeSelection: () => Effect.succeed(capabilityMissing('CatalogOffersPort.describeSelection')),
  sellableSelections: () => Effect.succeed(capabilityMissing('CatalogOffersPort.sellableSelections')),
});
