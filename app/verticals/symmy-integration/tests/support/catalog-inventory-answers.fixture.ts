import { Schema } from 'effect';

// Items of committed bulk Catalog and Inventory calls, in the form Core saves the reply of their Actions.
const tenantId = '10000000-0000-4000-8000-000000000001';
const CATALOG = 'commerce.catalog';
const refOf = (moduleId: string, resourceType: string, index: number) => ({
  moduleId,
  resourceId: `10000000-0000-4000-8000-0000000000${String(index)}`,
  resourceType: `${moduleId}.${resourceType}`,
  tenantId,
});
const productRef = refOf(CATALOG, 'product', 15);
const variantRef = refOf(CATALOG, 'variant', 16);
const unitRef = refOf(CATALOG, 'product-unit', 24);
const variant = { lifecycle: 'ACTIVE', productRef, variantId: variantRef.resourceId, variantRef };
const product = {
  catalogReady: false,
  createdAt: '2026-11-07T10:00:00.000Z',
  lifecycle: 'DRAFT',
  name: 'Internal Product',
  productRef,
  revision: 1,
  updatedAt: '2026-11-07T10:00:00.000Z',
  variants: [{ ...variant, lifecycle: 'WORK_IN_PROGRESS' }],
};
type ItemAnswer = Readonly<Record<string, Schema.Json>>;
const completed = <Result extends Schema.Json>(result: Result) => ({ outcome: 'COMPLETED' as const, result });

/** A creation that states these fields besides its Product. */
export const createdAnswer = (stated: ItemAnswer) =>
  completed({ ...stated, product, variantId: variantRef.resourceId });
/** The Variants a created Product may state: the created one, another one, or the created one twice. */
export const createdVariants = {
  another: [{ ...variant, variantId: productRef.resourceId }],
  none: [],
  twice: [variant, variant],
};
/** A creation whose Product holds these Variants. */
export const createdWith = (originalId: string, variants: Schema.Json) =>
  completed({
    businessOriginalCreateInvocationId: originalId,
    initialVariantRevision: 1,
    product: { ...product, variants },
    variantId: variantRef.resourceId,
  });
/** A creation as Catalog answers it now, with the id that created its Product. */
export const createdBy = (originalId: string) =>
  createdAnswer({ businessOriginalCreateInvocationId: originalId, initialVariantRevision: 1 });
export const creationRefused = {
  outcome: 'REFUSED',
  refusal: {
    _tag: 'ProductPersistenceConflict',
    code: 'product_persistence_conflict',
    conflict: 'PRODUCT_ID',
    reason: 'Taken',
  },
} satisfies ItemAnswer;
export const skuAnswer = (rest: ItemAnswer) => completed({ revision: 1, ...rest });

/** What each readiness step answers under its own name. */
const readinessResults = (changed: boolean) => ({
  ACTIVATE: { changed, product: { ...product, lifecycle: 'ACTIVE', revision: 2 } },
  AXES: { axisRevision: 1, changed, productRef },
  CONFIRM: {
    changed,
    combinationAxisRevision: 1,
    combinationKey: 'a'.repeat(64),
    variant,
    variantRevision: 2,
  },
  UNIT: { changed, ruleRevision: { revision: 1, rounding: 'UP', step: '1', unit: unitRef }, unit: unitRef },
  UNTYPED: { changed, decisionRevision: 1, decisionState: 'CONFIRMED', productRef },
});
export const readinessAnswer = (step: keyof ReturnType<typeof readinessResults>, changed: boolean) =>
  completed({ result: readinessResults(changed)[step], step });
/** The Product a completion was sent for. */
export const completedProductRef = productRef;
/** A Product completed at once, as Catalog answers it. */
export const completionAnswer = (changed: boolean, completedRef: typeof productRef = productRef) =>
  completed({ changed, lifecycle: 'ACTIVE', productRef: completedRef, productRevision: 2 });
export const readinessRefused = {
  outcome: 'REFUSED',
  refusal: {
    _tag: 'SourceProductReadinessRefused',
    code: 'product_revision_conflict',
    kind: 'CONFLICT',
    reason: 'Moved',
  },
} satisfies ItemAnswer;

const stockRef = (resourceType: string, index: number) => refOf('commerce.inventory', resourceType, index);
const StockPartSchema = Schema.Literals(['binding', 'itemCorrelation', 'position', 'stockItem']);
type StockPart = typeof StockPartSchema.Type;
export const stockParts = StockPartSchema.literals;
/** A stock item whose named parts this call established; it found every other one. */
export const stockAnswer = (established: readonly StockPart[], replaced?: ItemAnswer) => {
  const disposition = (part: StockPart) => (established.includes(part) ? 'ESTABLISHED' : 'ADOPTED');
  return completed({
    binding: { disposition: disposition('binding'), ref: stockRef('catalog-to-stock-binding', 63) },
    itemCorrelation: {
      disposition: disposition('itemCorrelation'),
      ref: stockRef('external-stock-correlation', 64),
    },
    itemKey: 'unseen-SKU',
    policyRef: stockRef('source-provisioning-policy', 62),
    positions: [
      {
        disposition: disposition('position'),
        locationKey: 'warehouse-1',
        positionRef: stockRef('stock-position', 65),
        stockLocationRef: stockRef('stock-location', 61),
      },
    ],
    stockItem: { disposition: disposition('stockItem'), ref: stockRef('stock-item', 66) },
    ...replaced,
  });
};
export const stockRefused = {
  outcome: 'REFUSED',
  refusal: {
    _tag: 'SourceStockItemProvisioningRejected',
    code: 'source_stock_item_provisioning_rejected',
    reason: 'POLICY_NOT_FOUND',
  },
} satisfies ItemAnswer;
