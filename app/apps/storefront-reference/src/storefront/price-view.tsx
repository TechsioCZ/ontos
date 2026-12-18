import type { RenderPriceFact } from '@app/storefront-foundation/render/view';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { PriceBlock } from '@techsio/ui-kit/molecules/price-block';
import { Match } from 'effect';

import { amountOf } from './amount.ts';
import type { Labels } from './labels.ts';

interface PriceViewProps {
  readonly labels: Labels;
  readonly language: string;
  readonly price: RenderPriceFact;
  /** The quantity the price was read for, as the exact decimal it was asked as. */
  readonly quantity: string;
  readonly unitLabel?: string | undefined;
}

/**
 * What the amount is the total of: the quantity asked, in the unit asked, written as it was and never divided. The unit is
 * the Catalog's text, so it is put in by a function: nothing in it is read as a replacement pattern.
 */
const forQuantity = (labels: Labels['product']['price'], quantity: string, unitLabel?: string): string =>
  unitLabel === undefined
    ? labels.forQuantityOnly.replace('{quantity}', () => quantity)
    : labels.forQuantity.replace('{quantity}', () => quantity).replace('{unit}', () => unitLabel);

/**
 * The price of one exact purchase, each fact in its own words. Only a priced answer has an amount: it is the total of the
 * quantity asked before tax, shown as the owner wrote it (`amountOf` never rounds), never as a unit price. The five
 * outcomes of Pricing that carry no amount and the four reasons a read has no answer are nine states apart, so that
 * one is never taken for another and none is turned into a zero. A failed read is no price on request: it is marked
 * `not-read`, apart from the `on-request` of an outcome the owner stated.
 */
export const PriceView = ({ labels, language, price, quantity, unitLabel }: PriceViewProps) => {
  const words = labels.product.price;
  return Match.value(price).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONFIGURATION_ERROR: () => <PriceBlock label={words.outcome.CONFIGURATION_ERROR} state="on-request" />,
      CONFLICT: () => <PriceBlock label={words.outcome.CONFLICT} state="on-request" />,
      INDETERMINATE: () => <PriceBlock label={words.outcome.INDETERMINATE} state="on-request" />,
      NO_PRICE: () => <PriceBlock label={words.outcome.NO_PRICE} state="on-request" />,
      NOT_READ: ({ reason }) => (
        <StatusText data-state="not-read" status="error">
          {words.notRead[reason]}
        </StatusText>
      ),
      PRICED: ({ amount, currencyCode }) => (
        <PriceBlock
          amountLabel={amountOf(language, amount, currencyCode)}
          state="known"
          taxLabel={words.totalBeforeTax}
          unitLabel={forQuantity(words, quantity, unitLabel)}
        />
      ),
      STALE: () => <PriceBlock label={words.outcome.STALE} state="on-request" />,
    }),
  );
};
