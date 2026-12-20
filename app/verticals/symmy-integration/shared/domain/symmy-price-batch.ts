import {
  CreatePriceGroupDefinitionRevisionPayloadSchema,
  CreatePriceGroupDefinitionRevisionResultSchema,
} from '@app/price-group-catalog/actions/create-price-group-definition-revision';
import { CreatePriceGroupPayloadSchema } from '@app/price-group-catalog/actions/create-price-group';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { CurrentPriceByIdentitySchema } from '@app/pricing/apis/current-prices-by-identity';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import { SymmyPriceListCodeSchema, SymmyPriceRowSchema, SymmyPriceSkuSchema } from './symmy-price-list-batch.ts';

const identity = DefinePricePayloadSchema.fields.identityKey.fields;
const [, pricedGroupSelector] = identity.priceGroupSelector.members;

/** The reason every Symmy price write states. The caller never supplies it. */
export const SYMMY_PRICE_BATCH_REASON = 'Symmy price import';

/** The Price Group ref of a price list. */
export const SymmyPriceGroupRefSchema = pricedGroupSelector.fields.priceGroupRef;

/** The public price batch: one price list by its ERP code, and its prices by stock card code. */
export const SymmyPriceBatchSchema = Schema.Struct({
  priceListCode: SymmyPriceListCodeSchema,
  prices: Schema.NonEmptyArray(SymmyPriceRowSchema).check(Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS)),
});
export type SymmyPriceBatch = typeof SymmyPriceBatchSchema.Type;

const facts = <Item extends Schema.Top>(item: Item) =>
  Schema.Array(item).check(Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS));

/** The variant Catalog holds for a stock card code under the products route's source. */
const SymmyPriceVariantFactSchema = Schema.Struct({
  productRef: identity.catalogSelection.fields.productRef,
  sku: SymmyPriceSkuSchema,
  variantRef: identity.catalogSelection.fields.variantRef,
});

const definition = CreatePriceGroupDefinitionRevisionResultSchema.fields;

/**
 * The price list the source already created under a code. The text fields are what the latest stated definition says
 * (the one in force, or one already scheduled to replace it); `currentEvidence` fences the definition in force.
 */
const SymmyPriceListFactSchema = Schema.Struct({
  businessCode: CreatePriceGroupPayloadSchema.fields.businessCode,
  code: SymmyPriceListCodeSchema,
  compatibilityContracts: definition.compatibilityContracts,
  currentEvidence: CreatePriceGroupDefinitionRevisionPayloadSchema.fields.expectedCurrent,
  description: CreatePriceGroupPayloadSchema.fields.description,
  /** The latest stated definition, whose text the fields above are: the one in force or the one scheduled after it. */
  latestDefinitionRevisionId:
    CreatePriceGroupDefinitionRevisionPayloadSchema.fields.expectedCurrent.fields.definitionRevisionId,
  /** When the latest stated definition starts. */
  effectiveFrom: CreatePriceGroupPayloadSchema.fields.effectiveFrom,
  name: CreatePriceGroupPayloadSchema.fields.displayName,
  priceGroupRef: SymmyPriceGroupRefSchema,
  purpose: CreatePriceGroupPayloadSchema.fields.classificationPurpose,
  /** The list is retired or scheduled to be, so its definition is not edited. */
  retiring: Schema.Boolean,
});
export type SymmyPriceListFact = typeof SymmyPriceListFactSchema.Type;

/**
 * What the owners hold about the lists and stock cards a request names, read when it arrives. A list or a variant
 * that is not there is one the owners do not hold for this source, and a price that is not there is one Pricing does
 * not hold under that identity. It is never caller intent.
 */
export const SymmyPriceFactsSchema = Schema.Struct({
  lists: facts(SymmyPriceListFactSchema),
  prices: facts(CurrentPriceByIdentitySchema),
  variants: facts(SymmyPriceVariantFactSchema),
});
export type SymmyPriceFacts = typeof SymmyPriceFactsSchema.Type;
