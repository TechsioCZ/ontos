import { Context, Effect, Layer, Match, Predicate, Schema } from 'effect';

import type { FeedContext } from '../domain/context.ts';
import { isXmlRepresentable } from '../domain/xml-text.ts';
import type { FieldNote } from '../offers/descriptive.ts';
import { resolveOfferFact, settled } from '../offers/projection.ts';
import { askOfferFact, offerFactOutcome } from '../ports/offer-fact.ts';
import type { OfferFactRequest } from '../ports/offer-fact.ts';
import { capabilityMissing } from '../ports/outcomes.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import { NO_CATALOG_CATEGORY } from './category-notes.ts';
import { CatalogCategoryIdSchema } from './configuration.ts';
import type { FeedConfiguration } from './configuration.ts';

/*
 * The recipient category of one offer (#1732). A Tenant maps real Catalog categories to the recipient's taxonomy and may
 * set one explicit exception for one offer. The Catalog classification is only read, never changed, and no category is
 * proposed, derived from an address or promoted to a "primary" one. When the applicable mappings disagree beyond what the
 * recipient accepts there is no category at all: the first one is never chosen. A category is optional in all three
 * recipient formats, so an unresolved one is left out of the item and reported; an unverifiable Catalog answer, where the
 * Tenant configured mappings that need it, stops the output. A category is published only when it is in the recipient
 * category list the operator supplied; without a list, or outside it, that offer is published without a category.
 */

/** A Catalog category assignment of one offer's Product, with its hierarchy meaning stated by the Catalog (#451). */
const CategoryAssignmentSchema = Schema.Struct({
  categoryId: CatalogCategoryIdSchema,
  /** `INHERITED` is an ancestor of a direct assignment; an ancestor is not a direct assignment. */
  kind: Schema.Literals(['DIRECT', 'INHERITED']),
});
type CategoryAssignment = typeof CategoryAssignmentSchema.Type;

const CategoriesOutcomeSchema = offerFactOutcome(
  Schema.Struct({ assignments: Schema.Array(CategoryAssignmentSchema) }),
);
type CategoriesOutcome = typeof CategoriesOutcomeSchema.Type;

/**
 * The Catalog category assignments of the Product behind an exact Selection. A Channel Publication interface only: the
 * Catalog contract is not delivered, so production answers `CAPABILITY_MISSING`.
 */
export class CatalogCategoriesPort extends Context.Service<
  CatalogCategoriesPort,
  { readonly categoriesOf: (request: OfferFactRequest) => Effect.Effect<CategoriesOutcome> }
>()('@app/channel-publication/feeds/categories/CatalogCategoriesPort') {}

export const CatalogCategoriesPortUnavailable = Layer.succeed(CatalogCategoriesPort, {
  categoriesOf: () => Effect.succeed(capabilityMissing('CatalogCategoriesPort.categoriesOf')),
});

/** How many categories one item may carry at the recipient. Google and Heureka take one; Zbozi takes up to ten. */
type FeedOutput = FeedContext['output'];

const CATEGORY_CARDINALITY = { GOOGLE_MERCHANT: 1, HEUREKA: 1, ZBOZI: 10 } satisfies Record<FeedOutput, number>;
const ZBOZI_CATEGORY_MAX_LENGTH = 500;
const GOOGLE_CATEGORY_MAX_LENGTH = 750;

/**
 * A numeric id, or a full path of names joined by ` > `; the full path of a top-level category is its name alone. An id
 * with a name (`222 - Electronics`, a line of the taxonomy list) is both at once and is refused.
 */
const hasGoogleCategoryForm = (category: string): boolean =>
  /^\d+$/u.test(category) ||
  (!/^\d+ - /u.test(category) &&
    category.split(' > ').every((name) => name !== '' && name === name.trim() && !/[>|]/u.test(name)));

/**
 * Whether the text has the form the recipient's specification states for a category. This never proves that the category
 * exists: that is checked against the operator's list at build time.
 */
export const isWellFormedRecipientCategory = (output: FeedOutput, category: string): boolean =>
  category.trim() !== '' &&
  isXmlRepresentable(category) &&
  Match.value(output).pipe(
    Match.when(
      'GOOGLE_MERCHANT',
      () => category.length <= GOOGLE_CATEGORY_MAX_LENGTH && hasGoogleCategoryForm(category),
    ),
    Match.when('HEUREKA', () => category.includes('|')),
    Match.when('ZBOZI', () => category.length <= ZBOZI_CATEGORY_MAX_LENGTH && category.includes('|')),
    Match.exhaustive,
  );

export interface ResolvedCategories {
  readonly categories: readonly string[];
  readonly evidence: readonly OwnerEvidence[];
  readonly notes: readonly FieldNote[];
}

const noCategory = (reason: string, evidence: readonly OwnerEvidence[] = []): ResolvedCategories => ({
  categories: [],
  evidence,
  notes: [{ field: 'category', reason }],
});

/** Why a well-formed category may still not be published; `undefined` when the supplied list holds it. */
const unlistedReason = (category: string, listed: ReadonlySet<string> | undefined): string | undefined => {
  if (listed === undefined) {
    return 'no recipient category list is supplied to check the category against';
  }
  return listed.has(category) ? undefined : 'a mapped category is not in the supplied recipient category list';
};

/** The mapped recipient categories of the assignments, distinct and in a fixed order that carries no preference. */
const mappedCategories = (assignments: readonly CategoryAssignment[], configuration: FeedConfiguration): string[] => {
  const mapped = assignments.flatMap(({ categoryId, kind }) => {
    const mapping = configuration.categoryMappings.get(categoryId);
    return mapping !== undefined && (kind === 'DIRECT' || mapping.appliesTo === 'DIRECT_AND_INHERITED')
      ? [mapping.recipientCategory]
      : [];
  });
  return [...new Set(mapped)].toSorted();
};

export const readOfferCategories = Effect.fn('Categories.readOfferCategories')(function* readCategories(
  request: OfferFactRequest,
  identityKey: string,
  output: FeedOutput,
  configuration: FeedConfiguration,
) {
  const override = configuration.categoryOverrides.get(identityKey);
  if (override !== undefined) {
    if (!isWellFormedRecipientCategory(output, override)) {
      return noCategory("the Tenant's category for this offer is no category of the recipient taxonomy");
    }
    const unlisted = unlistedReason(override, configuration.recipientCategories);
    return unlisted === undefined
      ? ({ categories: [override], evidence: [], notes: [] } satisfies ResolvedCategories)
      : noCategory(unlisted);
  }
  if (configuration.categoryMappings.size === 0) {
    return { categories: [], evidence: [], notes: [] } satisfies ResolvedCategories;
  }
  const port = yield* CatalogCategoriesPort;
  const answered = yield* settled(
    resolveOfferFact('CATEGORY', yield* askOfferFact(port, 'categoriesOf', request), request.selection),
  );
  if (Predicate.isTagged(answered, 'OfferWithheld')) {
    return noCategory(NO_CATALOG_CATEGORY, answered.evidence);
  }
  const categories = mappedCategories(answered.value.assignments, configuration);
  if (categories.length > CATEGORY_CARDINALITY[output]) {
    const limit = CATEGORY_CARDINALITY[output];
    return noCategory(
      limit === 1
        ? 'the applicable category mappings disagree and no explicit choice resolves them'
        : `${String(categories.length)} distinct categories apply and the recipient takes at most ${String(limit)}; none is chosen and none is published`,
      [answered.evidence],
    );
  }
  const wellFormed = categories.filter((category) => isWellFormedRecipientCategory(output, category));
  const usable = wellFormed.filter(
    (category) => unlistedReason(category, configuration.recipientCategories) === undefined,
  );
  const reasons = [
    ...(wellFormed.length === categories.length ? [] : ['a mapped category is no category of the recipient taxonomy']),
    ...new Set(wellFormed.flatMap((category) => unlistedReason(category, configuration.recipientCategories) ?? [])),
  ];
  return {
    categories: usable,
    evidence: [answered.evidence],
    notes: reasons.map((reason) => ({ field: 'category', reason })),
  } satisfies ResolvedCategories;
});
