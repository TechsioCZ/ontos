// What a customer with a price list and a discount pays for the previewed cards, by the rules of the e-shop: the price of
// their list, else the base one, less the discount where the goods allow it. Cards and their order never change.
import type { HomepageSectionPreviewCard } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { discountedNetMinor, grossUnitPriceMinor } from '@app/merchandise-storefront-contracts/merchandise-model';
import { exactHundredthsOf } from '@app/pricing-contracts/domain/exact-decimal';
import { Effect } from 'effect';
import { readPriceListPrices } from '../../provoz/produkty/price-list-reads.ts';
import type { ListPrice, PriceGroups } from '../../provoz/produkty/price-list-reads.ts';

export interface CustomerPriceTerms {
  readonly directory: PriceGroups;
  /** Hundredths of a percent. */
  readonly discountBps: number;
  /** Absent for a customer without a price list of their own. */
  readonly priceListId: string | undefined;
}

/** `withheld`: the customer's own price is not known, so no amount may be shown instead. */
export type OwnPrice = 'withheld' | { readonly grossMinor: number; readonly netMinor: number };
type OwnPrices = ReadonlyMap<string, OwnPrice>;

/** The percentage as staff type it, at most two decimals; undefined when it is not a discount below 100 %. */
export const discountBpsOf = (text: string): number | undefined => {
  const typed = text.trim();
  return /^\d{1,2}(?:[.,]\d{1,2})?$/u.test(typed) ? Math.round(Number(typed.replace(',', '.')) * 100) : undefined;
};

/** The list's net price; the base one where the list has none. Undefined when it cannot be told or is not in haléře. */
const sourceNetOf = (listed: ListPrice | undefined, baseNetMinor: number): number | undefined => {
  if (listed === undefined || listed.state === 'absent') {
    return baseNetMinor;
  }
  const netMinor = listed.state === 'found' ? exactHundredthsOf(listed.amount) : undefined;
  return netMinor === 0 ? baseNetMinor : netMinor;
};

/** The own price of each card that has one, by variant; the other cards cost everyone the same. */
export const readOwnPrices = Effect.fn('HomepageSections.ownPrices')(function* readOwnPrices(
  cards: readonly HomepageSectionPreviewCard[],
  { directory, discountBps, priceListId }: CustomerPriceTerms,
) {
  // ERP prices are in one currency; a market in another one sells to everybody at its own price.
  const linked = cards.flatMap(({ catalogVariantId, ownPriceBasis, price, variant }) =>
    catalogVariantId === undefined ||
    ownPriceBasis === undefined ||
    price === undefined ||
    price.currency !== directory.scope.currencyCode
      ? []
      : [{ ...ownPriceBasis, baseNetMinor: price.netMinor, catalogVariantId, variantId: variant.variantId }],
  );
  const listed =
    priceListId === undefined || linked.length === 0
      ? []
      : yield* readPriceListPrices(directory, priceListId, linked).pipe(
          Effect.orElseSucceed(() => linked.map((): ListPrice => ({ state: 'unavailable' }))),
        );
  const prices: OwnPrices = new Map(
    linked.map(({ baseNetMinor, discountable, variantId, vatRate }, index): readonly [string, OwnPrice] => {
      const source = sourceNetOf(listed[index], baseNetMinor);
      if (source === undefined) {
        return [variantId, 'withheld'];
      }
      const netMinor = discountedNetMinor(source, discountable ? discountBps : 0);
      return [variantId, { grossMinor: grossUnitPriceMinor(netMinor, vatRate), netMinor }];
    }),
  );
  return prices;
});
