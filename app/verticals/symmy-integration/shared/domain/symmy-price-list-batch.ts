import { CreatePriceGroupPayloadSchema } from '@app/price-group-catalog/actions/create-price-group';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

const group = CreatePriceGroupPayloadSchema.fields;
const price = DefinePricePayloadSchema.fields;
const identity = price.identityKey.fields;

/** Symmy's own key for a price list. It becomes the source record id and is not the owner's business code. */
export const SymmyPriceListCodeSchema = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,80}$/u)).pipe(
  Schema.brand('SymmyPriceListCode'),
);

/** The ERP key of a variant: the code of its stock card. */
export const SymmyPriceSkuSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.isTrimmed(),
).pipe(Schema.brand('SymmyPriceSku'), Schema.decodeTo(Schema.String));

/** The amount with VAT of a price is never below its amount without VAT. */
const scaled = (decimal: string): bigint => {
  const [whole = '0', fraction = ''] = decimal.split('.');
  return BigInt(`${whole}${fraction.padEnd(9, '0')}`);
};
export const amountWithVatNotLower = Schema.makeFilter(
  ({ amount, amountWithVat }: { readonly amount: string; readonly amountWithVat?: string }) =>
    amountWithVat === undefined || scaled(amountWithVat) >= scaled(amount)
      ? undefined
      : 'amountWithVat cannot be lower than amount',
);

/** The fields of one price row, before the rule between its two amounts. */
const symmyPriceRowFields = {
  amount: price.monetaryAmount.fields.amount,
  amountWithVat: Schema.optionalKey(price.monetaryAmount.fields.amount),
  currencyCode: price.monetaryAmount.fields.currencyCode,
  effectiveFrom: Schema.optionalKey(price.effectiveFrom),
  sku: SymmyPriceSkuSchema,
};

/**
 * One price as the ERP states it: the variant by its stock card code and the money, without VAT and, when the ERP
 * has it, with VAT. The commercial scope and the unit basis come from the route enrollment; without a date the price
 * applies from its first admission.
 */
export const SymmyPriceRowSchema = Schema.Struct(symmyPriceRowFields).check(amountWithVatNotLower);
export type SymmyPriceRow = typeof SymmyPriceRowSchema.Type;

/** The tenant every ref of a request belongs to: the tenant of the route scope, never one the body names. */
export const SymmyRequestTenantSchema = identity.catalogSelection.fields.productRef.fields.tenantId;
export type SymmyRequestTenant = typeof SymmyRequestTenantSchema.Type;

/** One public price list with its prices. There is no end date, type, status, customer group or metadata. */
export const SymmyPriceListRowSchema = Schema.Struct({
  businessCode: group.businessCode,
  code: SymmyPriceListCodeSchema,
  description: group.description,
  effectiveFrom: group.effectiveFrom,
  name: group.displayName,
  prices: SymmyPriceRowSchema.pipe(Schema.Array, Schema.optionalKey),
  purpose: group.classificationPurpose,
});
export type SymmyPriceListRow = typeof SymmyPriceListRowSchema.Type;

/** The lists and their prices together are at most one plan: every list and every price is one item. */
const symmyPriceListBatchItemCount = (rows: readonly Pick<SymmyPriceListRow, 'prices'>[]): number =>
  rows.length + rows.reduce((total, { prices }) => total + (prices?.length ?? 0), 0);

export const SymmyPriceListRowsSchema = Schema.NonEmptyArray(SymmyPriceListRowSchema).check(
  Schema.makeFilter(
    (rows) =>
      symmyPriceListBatchItemCount(rows) <= SYMMY_BATCH_MAX_PLAN_ITEMS ||
      `A request holds at most ${SYMMY_BATCH_MAX_PLAN_ITEMS} price lists and prices together`,
  ),
  // A code is one source record, so a request names it once.
  Schema.makeFilter(
    (rows) => new Set(rows.map(({ code }) => code)).size === rows.length || 'Two items name the same list',
  ),
);
export type SymmyPriceListRows = typeof SymmyPriceListRowsSchema.Type;

/**
 * Compatibility the Symmy price lists declare. Commerce assigns a customer only to a price group that declares its
 * assignment contract, which `PUT /price-lists/{code}/customers/batch` needs.
 */
export const SYMMY_PRICE_GROUP_COMPATIBILITY_CONTRACTS = [
  { contractId: 'commerce.customer-price-group-assignment.v1', version: 1 },
  { contractId: 'internal.c14-price-group', version: 1 },
] as const;
export const SYMMY_PRICE_LIST_REASON = 'Symmy price list import';
export const SYMMY_PRICE_REASON = 'Symmy price import';

/** What the route enrolls to define prices: the grant refs a price assertion must name. */
export const SymmyPriceSourceSchema = Schema.Struct({
  /**
   * The one commercial scope and unit basis the route gives a price whose body names none. The price routes take only
   * ERP data, so a route without it cannot price; the products route reports such a price unsupported.
   */
  defaults: Schema.optionalKey(
    Schema.Struct({
      commercialScope: Schema.Struct({
        channelId: identity.commercialScope.fields.channelId,
        marketId: identity.commercialScope.fields.marketId,
      }),
      unitBasis: identity.unitBasis,
    }),
  ),
  mapping: price.sourceAssertion.fields.mapping,
  sourceAuthority: price.sourceAssertion.fields.sourceAuthority,
});
