import { QUANTITY_DECIMAL_PLACES } from '@app/merchandise-storefront-contracts/order-quantity';
import type { UseModernI18nReturn } from '@modern-js/plugin-i18n/runtime';

type Translate = UseModernI18nReturn['t'];

/** Stock quantities retain every supported decimal digit in their inputs and ledger. */
export const QUANTITY_FORMAT: Intl.NumberFormatOptions = { maximumFractionDigits: QUANTITY_DECIMAL_PLACES };

/**
 * Whole-number inputs (thresholds, percent). The format allows decimals on purpose: with
 * `maximumFractionDigits: 0` the kit drops the cs-CZ decimal comma, so "2,5" silently becomes 25. Here "2,5"
 * reads as 2.5 and the field's whole-number check refuses it. Pair it with a string `value` (the text as typed)
 * and keep the number from `valueAsNumber`: a numeric value is re-formatted on every keystroke, which eats a
 * trailing comma and prints "NaN" for an emptied field.
 */
export const WHOLE_NUMBER_FORMAT: Intl.NumberFormatOptions = { maximumFractionDigits: 2 };

/**
 * Kč amounts show two decimals, so a stored 490.50 reads back as 490,50 and not 490,5. Pair it with a string
 * `value` (see moneyInputText): a numeric value is re-formatted on every keystroke and appends ",00" while typing.
 */
export const MONEY_FORMAT: Intl.NumberFormatOptions = { maximumFractionDigits: 2, minimumFractionDigits: 2 };

const moneyInputFormatter = new Intl.NumberFormat('cs-CZ', MONEY_FORMAT);

/** Initial text of a Kč input: 490.5 becomes "490,50". Later keystrokes keep the text the user typed. */
export const moneyInputText = (amount: number): string => moneyInputFormatter.format(amount);

/** DataTable pagination labels from the vertical locale, so no kit English default reaches assistive tech. */
export const paginationProps = (t: Translate) => ({
  translations: {
    firstTriggerLabel: t('merchandise.pagination.first'),
    itemLabel: ({ page }: { readonly page: number }) => t('merchandise.pagination.page', { page }),
    lastTriggerLabel: t('merchandise.pagination.last'),
    nextTriggerLabel: t('merchandise.pagination.next'),
    prevTriggerLabel: t('merchandise.pagination.previous'),
    rootLabel: t('merchandise.pagination.root'),
  },
});
