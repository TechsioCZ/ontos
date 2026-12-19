import {
  CreatePriceGroupDefinitionRevisionPayloadSchema,
  CreatePriceGroupDefinitionRevisionResultSchema,
} from '@app/price-group-catalog/actions/create-price-group-definition-revision';
import { CreatePriceGroupPayloadSchema } from '@app/price-group-catalog/actions/create-price-group';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { RevisePricePayloadSchema } from '@app/pricing/actions/revise-price';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import { SymmyPriceListCodeSchema, SymmyPriceRowSchema, SymmyPriceSkuSchema } from './symmy-price-list-batch.ts';

const define = DefinePricePayloadSchema.fields;
const identity = define.identityKey.fields;
const revise = RevisePricePayloadSchema.members[0].fields;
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

/**
 * A price Pricing holds now in a price list: its identity, the revision a change is fenced on and the source
 * assertion it was last written with.
 */
const SymmyCurrentPriceFactSchema = Schema.Struct({
  amount: define.monetaryAmount.fields.amount,
  channelId: identity.commercialScope.fields.channelId,
  currencyCode: identity.currencyCode,
  currentSourceAssertionId: define.sourceAssertion.fields.sourceAssertionId,
  effectivePeriod: revise.expectedCurrent.fields.effectivePeriod,
  marketId: identity.commercialScope.fields.marketId,
  priceGroupRef: SymmyPriceGroupRefSchema,
  priceRef: revise.priceRef,
  revision: revise.expectedCurrent.fields.revision,
  revisionId: revise.expectedCurrent.fields.revisionId,
  scheduleRevision: revise.expectedCurrent.fields.scheduleRevision,
  sellingLegalEntityId: identity.commercialScope.fields.sellingLegalEntityId,
  sourceRecordRef: define.sourceAssertion.fields.sourceRecord.fields.sourceRecordRef,
  unitBasis: identity.unitBasis,
  variantRef: identity.catalogSelection.fields.variantRef,
});
export type SymmyCurrentPriceFact = typeof SymmyCurrentPriceFactSchema.Type;

const definition = CreatePriceGroupDefinitionRevisionResultSchema.fields;

/** The price list the source already created under a code, with its current definition. */
const SymmyPriceListFactSchema = Schema.Struct({
  businessCode: CreatePriceGroupPayloadSchema.fields.businessCode,
  code: SymmyPriceListCodeSchema,
  compatibilityContracts: definition.compatibilityContracts,
  currentEvidence: CreatePriceGroupDefinitionRevisionPayloadSchema.fields.expectedCurrent,
  description: CreatePriceGroupPayloadSchema.fields.description,
  /** When the current definition starts. */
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
 * that is not there is one the owners do not hold for this source. It is never caller intent.
 */
export const SymmyPriceFactsSchema = Schema.Struct({
  lists: facts(SymmyPriceListFactSchema),
  prices: facts(SymmyCurrentPriceFactSchema),
  variants: facts(SymmyPriceVariantFactSchema),
});
export type SymmyPriceFacts = typeof SymmyPriceFactsSchema.Type;
