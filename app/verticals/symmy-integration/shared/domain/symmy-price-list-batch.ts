import { CreatePriceGroupPayloadSchema } from '@app/price-group-catalog/actions/create-price-group';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { Schema } from 'effect';

const group = CreatePriceGroupPayloadSchema.fields;
const price = DefinePricePayloadSchema.fields;
const identity = price.identityKey.fields;

/** Symmy's own key for a price list. It becomes the source record id and is not the owner's business code. */
export const SymmyPriceListCodeSchema = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,80}$/u)).pipe(
  Schema.brand('SymmyPriceListCode'),
);

/** One price of a price list created by the same request. The price scope and unit basis are explicit. */
export const SymmyPriceListPriceSchema = Schema.Struct({
  amount: price.monetaryAmount.fields.amount,
  commercialScope: Schema.Struct({
    channelId: identity.commercialScope.fields.channelId,
    marketId: identity.commercialScope.fields.marketId,
  }),
  currencyCode: price.monetaryAmount.fields.currencyCode,
  effectiveFrom: price.effectiveFrom,
  productRef: identity.catalogSelection.fields.productRef,
  unitBasis: identity.unitBasis,
  variantRef: identity.catalogSelection.fields.variantRef,
});
export type SymmyPriceListPrice = typeof SymmyPriceListPriceSchema.Type;

/** The tenant every ref of a request belongs to: the tenant of the route scope, never one the body names. */
export const SymmyRequestTenantSchema = SymmyPriceListPriceSchema.fields.productRef.fields.tenantId;
export type SymmyRequestTenant = typeof SymmyRequestTenantSchema.Type;

/** One public price list with its prices. There is no end date, type, status, customer group or metadata. */
export const SymmyPriceListRowSchema = Schema.Struct({
  businessCode: group.businessCode,
  code: SymmyPriceListCodeSchema,
  description: group.description,
  effectiveFrom: group.effectiveFrom,
  name: group.displayName,
  prices: SymmyPriceListPriceSchema.pipe(Schema.Array, Schema.optionalKey),
  purpose: group.classificationPurpose,
});
export type SymmyPriceListRow = typeof SymmyPriceListRowSchema.Type;

/** What a price list needs in a plan: the list and each of its prices is one item. */
export const symmyPriceListPlanItems = ({ prices }: Pick<SymmyPriceListRow, 'prices'>): number =>
  1 + (prices?.length ?? 0);

/** The price lists of one request, however many: OntOS cuts them into jobs itself (`symmyAdmissionUnits`). */
export const SymmyPriceListRowsSchema = Schema.NonEmptyArray(SymmyPriceListRowSchema);
export type SymmyPriceListRows = typeof SymmyPriceListRowsSchema.Type;

/**
 * Compatibility the Symmy price lists declare. The second contract is the one Commerce requires of a Price Group
 * before it can be assigned to a customer profile (CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT): an imported price
 * list is what a wholesale customer is assigned, so a list that did not declare it could never be anyone's price.
 */
export const SYMMY_PRICE_GROUP_COMPATIBILITY_CONTRACTS = [
  { contractId: 'internal.c14-price-group', version: 1 },
  { contractId: 'commerce.customer-price-group-assignment.v1', version: 1 },
] as const;
export const SYMMY_PRICE_LIST_REASON = 'Symmy price list import';
export const SYMMY_PRICE_REASON = 'Symmy price import';

/** What the route enrolls to define prices: the grant refs a price assertion must name. */
export const SymmyPriceSourceSchema = Schema.Struct({
  /**
   * The one commercial scope and unit basis the route gives a price whose body names none. Only the products route
   * reads it: a price without its own and without this default is reported unsupported, never given a guess.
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
  /** Products must name the policy of the list writer separately from the base-price policy. */
  groupPolicy: Schema.optionalKey(
    Schema.Struct({
      mapping: price.sourceAssertion.fields.mapping,
      sourceAuthority: price.sourceAssertion.fields.sourceAuthority,
    }),
  ),
  mapping: price.sourceAssertion.fields.mapping,
  sourceAuthority: price.sourceAssertion.fields.sourceAuthority,
});
