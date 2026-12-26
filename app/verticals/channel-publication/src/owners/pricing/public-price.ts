import { CatalogTaxCategoryQuestionSchema } from '@app/catalog-selection-contracts/catalog-tax-category';
import type { CatalogTaxCategoryAnswer } from '@app/catalog-selection-contracts/catalog-tax-category';
import { PublicOfferPriceQuestionSchema } from '@app/pricing-contracts/public-offer-price';
import type { PublicOfferPriceAnswer } from '@app/pricing-contracts/public-offer-price';
import { PublicGrossPriceQuestionSchema } from '@app/tax-contracts/public-gross-price';
import type { PublicGrossPriceAnswer } from '@app/tax-contracts/public-gross-price';
import { DateTime, Effect, Layer, Match, Option, Predicate, Schema } from 'effect';

import type { OfferFactRequest } from '../../ports/offer-fact.ts';
import type { OwnerEvidence } from '../../ports/outcomes.ts';
import { PublicPricePort } from '../../ports/public-price.ts';
import { OwnerReadAuthority } from '../authority.ts';
import { askOfferQuantity, packOfferedBy, unverifiable } from '../catalog/source.ts';
import type { CatalogAnswer, CatalogSourceAsk } from '../catalog/source.ts';
import { catalogAskWith, ownerCallsFor } from '../clients.ts';
import type { OwnerCallAcquirer, OwnerCallFailed } from '../clients.ts';

/*
 * The VAT-inclusive public price of one offer (#1722, #1730, #1731). The Catalog states the Unit and the tax category,
 * Pricing states what it charges everybody before Tax, and Tax states the gross amount; Channel Publication calculates
 * nothing. A whole pack is priced and taxed as that exact Package Option, from its own Price and tax category; a pack
 * the Catalog states no meaning for, a set and a configuration have no public price. A reduced price is stated only for
 * a reduction the merchant declared in Pricing, with the reference amount Tax states for the 30 days before it.
 */

const CONTRACT_VERSION = '1';
const RECENT_REDUCTION_DAYS = 30;
const REDUCTION_STATEMENT_SECONDS = 86_400;

const without = (observedAt: string | DateTime.Utc, owner: 'CATALOG' | 'PRICING', reference: string) => {
  const evidence: OwnerEvidence = {
    contractVersion: CONTRACT_VERSION,
    observedAt: DateTime.makeUnsafe(observedAt),
    owner,
    reference: reference.slice(0, 500),
  };
  return { _tag: 'Absent' as const, evidence, reason: 'NOT_ELIGIBLE' as const };
};

/**
 * What Pricing and Tax are asked about: the Variant on its own, one pack of it, or nothing for a selection that has no
 * public price.
 */
const pricedSubject = (
  catalog: CatalogAnswer<'quantified'>,
): Option.Option<{
  readonly packageOption?: { readonly packageDefinitionId: string; readonly revision: number };
}> => {
  const { quantityBasis, selection } = catalog;
  if (selection.setCompositionRevisionId !== undefined || selection.configuration !== undefined) {
    return Option.none();
  }
  return quantityBasis.packageDefinitionId === undefined && selection.packageOptionRevisionId === undefined
    ? Option.some({})
    : Option.map(packOfferedBy(catalog), (packageOption) => ({ packageOption }));
};

const asked = <Answer>(owner: string, call: Effect.Effect<{ readonly items: readonly Answer[] }, OwnerCallFailed>) =>
  call.pipe(
    Effect.tapError(({ failure }) =>
      Effect.logWarning(`${owner} could not be asked`).pipe(Effect.annotateLogs({ failure })),
    ),
    Effect.mapError(({ reason }) => unverifiable(reason, `${owner} did not answer`)),
    Effect.flatMap(({ items }) =>
      items.length === 1 && items[0] !== undefined
        ? Effect.succeed(items[0])
        : Effect.fail(unverifiable('INDETERMINATE', `${owner} did not answer one offer`)),
    ),
  );

const askable = <Request>(owner: string, request: Effect.Effect<Request, Schema.SchemaError>) =>
  request.pipe(
    Effect.catchTag('SchemaError', () =>
      Effect.fail(unverifiable('INDETERMINATE', `${owner} cannot be asked about this offer`)),
    ),
  );

/** The Catalog's stated category, or the outcome that stands in place of a price. */
const statedCategory = (answer: CatalogTaxCategoryAnswer, catalog: CatalogAnswer<'quantified'>) =>
  Match.value(answer).pipe(
    Match.when({ outcome: 'STATED' }, (stated) => Effect.succeed(stated)),
    Match.when({ outcome: 'NOT_STATED' }, () =>
      Effect.fail(without(catalog.observedAt, 'CATALOG', 'commerce.catalog.api.catalog-tax-category:NOT_STATED')),
    ),
    Match.when({ outcome: 'AMBIGUOUS' }, () =>
      Effect.fail(unverifiable('OWNER_CONFLICT', 'The Catalog states more than one tax category')),
    ),
    Match.when({ outcome: 'INDETERMINATE' }, () =>
      Effect.fail(unverifiable('INDETERMINATE', 'The Catalog cannot tell the tax category now')),
    ),
    Match.exhaustive,
  );

/** Pricing's amount before Tax, or the outcome that stands in place of a price. */
const statedNet = (answer: PublicOfferPriceAnswer, observedAt: string) =>
  Match.value(answer).pipe(
    Match.when({ outcome: 'PRICED' }, (priced) => Effect.succeed(priced)),
    Match.when({ outcome: 'NO_PRICE' }, ({ reason }) =>
      Effect.fail(without(observedAt, 'PRICING', `commerce.pricing.api.public-offer-price:${reason}`)),
    ),
    Match.when({ outcome: 'INDETERMINATE' }, ({ reason }) =>
      Effect.fail(unverifiable('INDETERMINATE', `Pricing cannot tell (${reason})`)),
    ),
    Match.when({ outcome: 'CONFLICT' }, ({ reason }) =>
      Effect.fail(unverifiable('OWNER_CONFLICT', `Pricing states a conflict (${reason})`)),
    ),
    Match.exhaustive,
  );

const usable = (
  request: OfferFactRequest,
  gross: Extract<PublicGrossPriceAnswer, { readonly outcome: 'GROSS' }>,
  net: Extract<PublicOfferPriceAnswer, { readonly outcome: 'PRICED' }>,
  catalogValidUntil: string | undefined,
) => {
  const statedAt = DateTime.makeUnsafe(gross.observedAt);
  const reduction =
    net.reduction !== undefined && gross.referenceGrossAmount !== undefined
      ? {
          referenceAmount: gross.referenceGrossAmount,
          startedAt: DateTime.makeUnsafe(net.reduction.startedAt),
          statedAt,
        }
      : undefined;
  /*
   * A reduced price is asked again within a day, so a withdrawn declaration, which no owner signals, does not outlive
   * that in a file, and again when a recipient would stop showing the reduction as recent. Its declared end arrives as
   * the owner's own `validUntil`.
   */
  const reducedUntil =
    reduction === undefined
      ? []
      : [
          DateTime.add(statedAt, { seconds: REDUCTION_STATEMENT_SECONDS }),
          DateTime.add(reduction.startedAt, { days: RECENT_REDUCTION_DAYS }),
        ].filter((bound) => DateTime.isLessThan(statedAt, bound));
  const [validUntil] = [
    ...[gross.validUntil, net.validUntil, catalogValidUntil]
      .filter(Predicate.isNotUndefined)
      .map((bound) => DateTime.makeUnsafe(bound)),
    ...reducedUntil,
  ].toSorted(DateTime.Order);
  const stated = {
    contractVersion: CONTRACT_VERSION,
    observedAt: statedAt,
    owner: 'PRICING' as const,
    reference:
      `commerce.pricing.api.public-offer-price:${net.ownerRevision};commerce.tax.api.public-gross-price:${gross.ownerRevision}`.slice(
        0,
        500,
      ),
  };
  const amount = { currency: request.scope.commercial.currency, grossAmount: gross.grossAmount };
  return {
    _tag: 'Usable' as const,
    evidence: validUntil === undefined ? stated : { ...stated, validUntil },
    value: {
      answeredFor: request,
      fact: {
        ...amount,
        ...(gross.vatRatePercent === undefined ? undefined : { vatRatePercent: gross.vatRatePercent }),
        ...(reduction === undefined ? undefined : { reduction }),
      },
    },
  };
};

/** The port over the Catalog's Unit and tax category, Pricing's public price and Tax's gross amount. */
export const publicPricePortWith = (ask: CatalogSourceAsk = catalogAskWith(), acquire?: OwnerCallAcquirer) =>
  Layer.succeed(PublicPricePort, {
    publicPrice: Effect.fn('PricingOwner.publicPrice')(
      function* publicPrice(request: OfferFactRequest) {
        const caller = yield* OwnerReadAuthority;
        if (Option.isNone(caller)) {
          return unverifiable('NOT_ADMITTED', 'The price was asked without a caller an owner admits');
        }
        const { scope, selection } = request;
        const { sellingLegalEntityId } = scope.commercial;
        const catalog = yield* askOfferQuantity(ask, selection);
        const subject = pricedSubject(catalog);
        if (Option.isNone(subject)) {
          return without(catalog.observedAt, 'CATALOG', 'commerce.catalog:no-public-price-for-composed-selection');
        }
        const calls = ownerCallsFor(caller.value, acquire);
        const offered = { productId: selection.productId, variantId: selection.variantId };
        const { packageOption } = subject.value;
        const sold = packageOption === undefined ? offered : { ...offered, packageOption };
        const [categoryQuestion, priceQuestion] = yield* Effect.all(
          [
            askable(
              'The Catalog',
              Schema.decodeUnknownEffect(CatalogTaxCategoryQuestionSchema)(
                packageOption === undefined
                  ? offered
                  : { ...offered, packageDefinitionId: packageOption.packageDefinitionId },
              ),
            ),
            askable(
              'Pricing',
              Schema.decodeUnknownEffect(PublicOfferPriceQuestionSchema)({
                ...sold,
                channelId: scope.channel,
                currencyCode: scope.commercial.currency,
                marketId: scope.commercial.marketId,
                quantity: selection.quantity.amount,
                unitId: catalog.quantityBasis.unitId,
                unitRuleRevision: catalog.quantityBasis.unitRuleRevision,
              }),
            ),
          ],
          { concurrency: 2 },
        );
        const [category, net] = yield* Effect.all(
          [
            asked('The Catalog', calls.catalogTaxCategory({ items: [categoryQuestion] })).pipe(
              Effect.flatMap((answer) => statedCategory(answer, catalog)),
            ),
            asked('Pricing', calls.publicOfferPrice({ items: [priceQuestion] }, sellingLegalEntityId)).pipe(
              Effect.flatMap((answer) => statedNet(answer, catalog.observedAt)),
            ),
          ],
          { concurrency: 2 },
        );
        // Without a statement of since when the category holds, no earlier price can be computed with it.
        const priorPrice =
          net.reduction === undefined || category.statedSince === undefined
            ? undefined
            : { categoryStatedSince: category.statedSince, charges: net.reduction.charges };
        const grossQuestion = yield* askable(
          'Tax',
          Schema.decodeUnknownEffect(PublicGrossPriceQuestionSchema)({
            ...sold,
            ...(priorPrice === undefined ? undefined : { priorPrice }),
            category: category.category,
            currencyCode: net.currencyCode,
            factRef: category.factRef,
            factRevisionRef: category.factRevisionRef,
            netAmount: net.netAmount,
          }),
        );
        const gross = yield* asked('Tax', calls.publicGrossPrice({ items: [grossQuestion] }, sellingLegalEntityId));
        return gross.outcome === 'GROSS'
          ? usable(request, gross, net, catalog.validUntil)
          : unverifiable('INDETERMINATE', `Tax cannot tell (${gross.reason})`);
      },
      Effect.catchTag(['Absent', 'Unverifiable'], Effect.succeed),
    ),
  });
