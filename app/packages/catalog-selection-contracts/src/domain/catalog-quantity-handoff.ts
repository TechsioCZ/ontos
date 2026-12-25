import { BigDecimal, DateTime, Duration, Option, Schema } from 'effect';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';

import { CatalogResourceRefSchema } from './catalog-resource-reference.ts';
import { CatalogSelectionValidEvidenceSchema } from './catalog-selection-evidence.ts';
import { CatalogSelectionRevisionSchema, CatalogSelectionSchema } from './catalog-selection.ts';
import { CatalogIdentityScopeSchema } from './identity-scope.ts';

const quantityText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed());
const CatalogQuantityTargetIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogQuantityTargetId'),
  Schema.decodeTo(Schema.String),
);
const CatalogQuantityTenantIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogQuantityTenantId'),
  Schema.decodeTo(Schema.String),
);
const CatalogQuantityUnitIdSchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed()).pipe(
  Schema.brand('CatalogQuantityUnitId'),
  Schema.decodeTo(Schema.String),
);
const CatalogQuantityConfigurationKeySchema = quantityText.pipe(
  Schema.brand('CatalogQuantityConfigurationKey'),
  Schema.decodeTo(quantityText),
);
const validQuantitySchema = Schema.Struct({
  changed: Schema.Boolean,
  notice: Schema.Union([Schema.Literal('ROUNDED'), Schema.Null]),
  requested: quantityText,
  resulting: quantityText,
  rounding: Schema.Literals(['UP', 'DOWN', 'HALF_UP']),
  status: Schema.Literal('VALID'),
  step: quantityText,
  targetId: CatalogQuantityTargetIdSchema,
  tenantId: CatalogQuantityTenantIdSchema,
  unitId: CatalogQuantityUnitIdSchema,
  unitRuleRevision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
});
const packageResolutionSchema = Schema.Struct({
  amount: quantityText,
  path: Schema.Array(CatalogSelectionRevisionSchema),
  status: Schema.Literal('VALID'),
  unitRef: CatalogResourceRefSchema,
});
const packageContentRevisionSchema = Schema.Struct({
  amount: quantityText,
  configurationKey: Schema.optionalKey(CatalogQuantityConfigurationKeySchema),
  form: CatalogIdentityScopeSchema,
  lower: Schema.optionalKey(Schema.Struct({ count: quantityText, revision: CatalogSelectionRevisionSchema })),
  reference: CatalogSelectionRevisionSchema,
  setComposition: Schema.optionalKey(CatalogSelectionRevisionSchema),
  unitRef: CatalogResourceRefSchema,
});

const CatalogQuantityHandoffCoreReadySchema = Schema.Struct({
  divisible: Schema.Boolean,
  evidence: CatalogSelectionValidEvidenceSchema,
  packageContent: Schema.optionalKey(packageResolutionSchema),
  packageRevision: Schema.optionalKey(packageContentRevisionSchema),
  quantity: validQuantitySchema,
  selection: CatalogSelectionSchema,
  status: Schema.Literal('READY'),
  unitRef: CatalogResourceRefSchema,
});

const CatalogQuantityHandoffFailureSchema = Schema.Struct({
  reason: Schema.String,
  status: Schema.Literals(['INVALID', 'UNVERIFIABLE', 'STALE']),
});

const ownerReference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed());
const CatalogEquivalentSelectionKeySchema = ownerReference.pipe(
  Schema.brand('CatalogEquivalentSelectionKey'),
  Schema.decodeTo(ownerReference),
);
export const CatalogQuantityBasisSchema = Schema.Struct({
  targetDivisibilityRevision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
  targetRef: CatalogResourceRefSchema,
  unitRef: CatalogResourceRefSchema,
  unitRuleRevision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
}).check(
  Schema.makeFilter(({ targetRef, unitRef }) =>
    targetRef.tenantId === unitRef.tenantId ? undefined : 'Quantity target and Unit must share one Tenant',
  ),
);
export type CatalogQuantityBasis = typeof CatalogQuantityBasisSchema.Type;

export const CatalogQuantityHandoffReadySchema = Schema.Struct({
  ...CatalogQuantityHandoffCoreReadySchema.fields,
  completeness: Schema.toEncoded(OwnerVerifiableSetCompletenessEvidenceSchema),
  equivalentSelectionKey: CatalogEquivalentSelectionKeySchema,
  hierarchyRevision: ownerReference,
  ownerRevision: ownerReference,
  quantityBasis: CatalogQuantityBasisSchema,
});
export type CatalogQuantityHandoffReady = typeof CatalogQuantityHandoffReadySchema.Type;

/** Public Commerce handoff: exact Catalog facts and evidence, without a customer policy verdict. */
export const CatalogQuantityHandoffSchema = Schema.Union([
  CatalogQuantityHandoffReadySchema,
  CatalogQuantityHandoffFailureSchema,
]);
export type CatalogQuantityHandoff = typeof CatalogQuantityHandoffSchema.Type;

/**
 * How many questions about handoffs one Pricing read of Catalog answers; a larger set is asked in parts. Pricing asks
 * for sixteen lines of a decision at once, or for one line each of up to six purchases it compares.
 */
export const CATALOG_PRICING_QUESTIONS_MAXIMUM = 16;

/** Catalog leases an unscheduled Pricing meaning for five to ten minutes on a stable grid. */
export const pricingLeaseEnd = (assessedAt: string): string => {
  const pricingLeaseStep = Duration.toMillis(Duration.minutes(5));
  const step = Math.floor(DateTime.toEpochMillis(DateTime.makeUnsafe(assessedAt)) / pricingLeaseStep);
  return DateTime.formatIso(DateTime.makeUnsafe((step + 2) * pricingLeaseStep));
};

export const catalogQuantityPredicate = (selectionKey: string, purpose: string, requested: string): string =>
  `commerce.catalog.quantity-preparation:${selectionKey}:${purpose}:${requested}`;

const isDecimalText = Schema.is(quantityText.check(Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u)));
const positiveDecimal = (value: string): Option.Option<BigDecimal.BigDecimal> =>
  isDecimalText(value) ? Option.filter(BigDecimal.fromString(value), BigDecimal.isPositive) : Option.none();

const normalizedDecimal = (value: string) =>
  Option.filter(positiveDecimal(value), (decimal) => decimal.scale === 0 || !value.endsWith('0'));

export const matchesExactPurchaseIncrement = (
  quantity: CatalogQuantityHandoffReady['quantity'],
  divisible: boolean,
): boolean => {
  const amount = normalizedDecimal(quantity.requested);
  const step = normalizedDecimal(quantity.step);
  return (
    !quantity.changed &&
    quantity.notice === null &&
    quantity.requested === quantity.resulting &&
    Option.isSome(amount) &&
    Option.isSome(step) &&
    (divisible || BigDecimal.isInteger(amount.value)) &&
    amount.value.pipe(BigDecimal.remainder(step.value), Option.exists(BigDecimal.isZero))
  );
};

export const matchesConvertedAmount = (
  quantity: Pick<typeof validQuantitySchema.Type, 'resulting'>,
  content: Pick<typeof packageResolutionSchema.Type, 'amount'>,
  revision: Pick<typeof packageContentRevisionSchema.Type, 'amount' | 'lower'>,
): boolean => {
  const count = positiveDecimal(quantity.resulting);
  const perPackage = positiveDecimal(revision.amount);
  const total = positiveDecimal(content.amount);
  return (
    Option.isSome(count) &&
    count.value.scale === 0 &&
    (revision.lower === undefined ||
      Option.exists(positiveDecimal(revision.lower.count), (lower) => lower.scale === 0)) &&
    Option.isSome(perPackage) &&
    Option.isSome(total) &&
    count.value.pipe(BigDecimal.multiply(perPackage.value), BigDecimal.equals(total.value))
  );
};
