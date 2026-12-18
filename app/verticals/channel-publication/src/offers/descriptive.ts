import { Effect, Predicate, Result, Struct } from 'effect';

import type { LanguageTag } from '../domain/identifiers.ts';
import { publicLinkVerdict } from '../eligibility/public-links.ts';
import { CatalogOffersPort } from '../ports/catalog-offers.ts';
import type { OfferDescription } from '../ports/catalog-offers.ts';
import { askOfferFact } from '../ports/offer-fact.ts';
import type { OfferFactRequest } from '../ports/offer-fact.ts';
import { OfferTextPort } from '../ports/offer-text.ts';
import { PublicMediaPort } from '../ports/public-media.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import { offerIdentityKey } from './external-id.ts';
import { OutputStopped } from './output-stopped.ts';
import { resolveFact, resolveOfferFact, settled, withhold } from './projection.ts';

/*
 * The descriptive facts of one exact offer (#1730): the name, description, brand and identifiers the Catalog states for
 * the exact Selection in the target's language, and the public image the media owner grants for this offer. Nothing is
 * derived: a GTIN is only what the Catalog states for this Selection (a valid check digit proves a well-formed code, not
 * that it belongs to the right packaging level, so an invalid code is refused and a valid one is passed on as the owner
 * stated it), no placeholder image or identifier is made up, a SKU is never offered as an MPN or a GTIN, and no text is
 * written, translated or taken from another language. The one text that is not the Catalog's is a description the
 * offer's own application has approved for feeds; it replaces the Catalog's description and nothing else.
 *
 * What the committed owner ports do not carry is named, not guessed (see the field and owner matrix in
 * `CHANNEL_PUBLICATION.md`): structured parameters, a media set with order and additional images, the Catalog
 * categories, Content marketing headlines and an MPN. This module therefore maps none of them.
 */

/** Condition and pack or set origin, each present only when the Catalog states it. */
const ITEM_KIND_FACTS = ['condition', 'packDefinedBy', 'packItemCount', 'packName', 'setDefinedBy'] as const;

export interface DescriptiveFacts extends Pick<OfferDescription, (typeof ITEM_KIND_FACTS)[number]> {
  /** Further published images of the same Selection, for the formats that take them. */
  readonly additionalImageUrls?: readonly string[];
  readonly brand: string | undefined;
  readonly description: string | undefined;
  /** Present only when the Catalog states it for this Selection and its check digit holds. */
  readonly gtin: string | undefined;
  readonly imageUrl: string | undefined;
  readonly name: string;
  /** Kept for diagnostics only; no recipient field is filled from it. */
  readonly sku: string | undefined;
}

/** A field that was left out although a value was offered, and why. Public documents never carry it. */
export interface FieldNote {
  readonly field: string;
  readonly reason: string;
}

export interface Described {
  readonly evidence: readonly OwnerEvidence[];
  readonly facts: DescriptiveFacts;
  readonly notes: readonly FieldNote[];
}

/** GTIN-8, -12, -13 and -14 are the lengths GS1 defines; the check digit is the GS1 mod-10 of the others. */
export const hasValidGtinCheckDigit = (gtin: string): boolean => {
  if (![8, 12, 13, 14].includes(gtin.length) || !/^\d+$/u.test(gtin)) {
    return false;
  }
  const digits = Array.from(gtin, Number);
  const check = digits.pop() ?? -1;
  const sum = digits.toReversed().reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
};

export interface DescriptiveNeeds {
  /** Whether the format cannot carry the offer without a text description. */
  readonly descriptionRequired: boolean;
  /**
   * Whether the format's published specification makes the image show the offered thing itself. The Catalog's
   * illustrative Product media is no evidence of that, so such a format takes no offer that has nothing else (#1730 F9).
   */
  readonly exactImageRequired?: boolean;
  /** Whether the format cannot carry the offer without a public image. */
  readonly imageRequired: boolean;
}

const nonBlank = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === '' ? undefined : value;

/** A further image passes the same link rules as the main one; a refused one is left out, the offer stays. */
const withFurtherImages = (
  facts: DescriptiveFacts,
  picture: { readonly _tag?: string; readonly value?: { readonly additionalUrls?: readonly string[] } },
  notes: FieldNote[],
): DescriptiveFacts => {
  const further = picture.value?.additionalUrls ?? [];
  const additionalImageUrls = further.filter((url) => Result.isSuccess(publicLinkVerdict(url)));
  if (additionalImageUrls.length < further.length) {
    notes.push({ field: 'image', reason: 'an additional image address may not be published; it is left out' });
  }
  return additionalImageUrls.length === 0 ? facts : { ...facts, additionalImageUrls };
};

/** The Product's illustration in place of the Variant's image: noted where the format takes it, refused where not. */
const illustration = Effect.fnUntraced(function* illustration(
  request: OfferFactRequest,
  needs: DescriptiveNeeds,
  evidence: readonly OwnerEvidence[],
) {
  if (needs.exactImageRequired === true) {
    return yield* withhold(request.selection, evidence, {
      _tag: 'FormatRefused',
      detail: "the Catalog has no image of the exact Variant, and the Product's illustration never stands in for one",
      reason: 'REQUIRED_FIELD_MISSING',
    });
  }
  return {
    field: 'image',
    reason: "the Catalog assigns the Product's media as an illustration; it is no evidence of the exact Variant",
  } satisfies FieldNote;
});

interface DescribedText {
  readonly evidence: readonly OwnerEvidence[];
  readonly text: string | undefined;
}

/**
 * The description of one offer: the one its application approved, else the Catalog's. Approval is asked only for a
 * Variant sold on its own: a text about a Variant says nothing about a pack, a set or a configuration of it. Where
 * nothing is approved, the output holds no Content text and depends on nothing of Content's.
 */
const describedAs = Effect.fnUntraced(function* describedAs(
  request: OfferFactRequest,
  language: LanguageTag,
  catalogText: string | undefined,
) {
  const catalog = { evidence: [], text: nonBlank(catalogText) } satisfies DescribedText;
  const { configuration, configurationRevisionId, packageOptionRevisionId, setCompositionRevisionId } =
    request.selection;
  const composed = configuration ?? configurationRevisionId ?? packageOptionRevisionId ?? setCompositionRevisionId;
  if (composed !== undefined) {
    return catalog;
  }
  const port = yield* OfferTextPort;
  const answer = yield* port.approvedText(request, language);
  if (Predicate.isTagged(answer, 'Absent')) {
    return catalog;
  }
  const { evidence, value } = yield* resolveFact('DESCRIPTION', answer, request.selection);
  return { evidence: [evidence], text: value.text };
});

export const readDescriptiveFacts = Effect.fn('Descriptive.readDescriptiveFacts')(function* readDescriptive(
  request: OfferFactRequest,
  language: LanguageTag,
  needs: DescriptiveNeeds,
) {
  const [catalog, media] = yield* Effect.all([CatalogOffersPort, PublicMediaPort], { concurrency: 2 });
  const [described, image] = yield* Effect.all(
    [catalog.describeSelection(request.selection, language), askOfferFact(media, 'publicImage', request)],
    { concurrency: 2 },
  );
  const description = yield* resolveFact('DESCRIPTION', described, request.selection);
  // The Catalog states which Selection it described. Another one is the owner contradicting the request.
  if (offerIdentityKey(description.value.selection) !== offerIdentityKey(request.selection)) {
    return yield* new OutputStopped({
      cause: 'DESCRIPTION: the Catalog described another selection than asked',
      reason: 'MANDATORY_FACT_UNVERIFIABLE',
    });
  }
  // The text is the target's language or nothing: a Catalog text in another language is never published under it. One
  // offer whose text is in another language (an untranslated Variant answered in the default language) is kept out of
  // this target with its own reason; it does not stop the offers that do have a translation.
  if (description.value.language !== language) {
    return yield* withhold(request.selection, [description.evidence], { _tag: 'DescriptionLanguageMismatch' });
  }
  const picture = yield* settled(
    resolveOfferFact('IMAGE', image, request.selection).pipe(
      Effect.flatMap((granted) =>
        Result.match(publicLinkVerdict(granted.value.url), {
          onFailure: (refusal) =>
            withhold(request.selection, [granted.evidence], { _tag: 'LinkRefused', fact: 'IMAGE', refusal }),
          onSuccess: () => Effect.succeed(granted),
        }),
      ),
    ),
  );
  const notes: FieldNote[] = [];
  const { gtin, gtinLevel, mediaRepresentation } = description.value;
  const level = request.selection.packageOptionRevisionId === undefined ? 'VARIANT' : 'PACKAGE';
  const sameLevel = (gtinLevel ?? level) === level;
  const usableGtin = gtin !== undefined && sameLevel && hasValidGtinCheckDigit(gtin) ? gtin : undefined;
  if (gtin !== undefined && usableGtin === undefined) {
    notes.push({
      field: 'gtin',
      reason: sameLevel
        ? 'the identifier is no GS1 code with a valid check digit; it is not published'
        : 'the identifier belongs to another packaging level; it is not published',
    });
  }
  const { evidence: textEvidence, text } = yield* describedAs(request, language, description.value.description);
  if (text === undefined && needs.descriptionRequired) {
    return yield* withhold(request.selection, [description.evidence], {
      _tag: 'FormatRefused',
      detail: 'no description is approved for the application, the Catalog states none and none is made up',
      reason: 'REQUIRED_FIELD_MISSING',
    });
  }
  if (!Predicate.isTagged(picture, 'OfferWithheld') && mediaRepresentation === 'ILLUSTRATIVE_PRODUCT') {
    notes.push(yield* illustration(request, needs, [description.evidence, picture.evidence]));
  }
  if (Predicate.isTagged(picture, 'OfferWithheld')) {
    if (needs.imageRequired) {
      return yield* withhold(request.selection, [description.evidence, ...picture.evidence], picture.exclusion);
    }
    notes.push({
      field: 'image',
      reason: Predicate.isTagged(picture.exclusion, 'LinkRefused')
        ? `the image address may not be published (${picture.exclusion.refusal}); none is made up`
        : 'the media owner grants no public image; none is made up',
    });
  }
  const stated: DescriptiveFacts = {
    ...Struct.pick(description.value, ITEM_KIND_FACTS),
    brand: description.value.brandName,
    description: text,
    gtin: usableGtin,
    imageUrl: Predicate.isTagged(picture, 'OfferWithheld') ? undefined : picture.value.url,
    name: description.value.name,
    sku: description.value.sku,
  };
  const facts = withFurtherImages(stated, picture, notes);
  return {
    evidence: [
      description.evidence,
      ...textEvidence,
      ...(Predicate.isTagged(picture, 'OfferWithheld') ? picture.evidence : [picture.evidence]),
    ],
    facts,
    notes,
  } satisfies Described;
});
