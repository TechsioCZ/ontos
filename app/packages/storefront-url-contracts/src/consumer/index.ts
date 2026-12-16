export { ConsumerPurposeSchema } from './purpose.ts';
export type { ConsumerPurpose } from './purpose.ts';
export {
  BATCH_TARGET_MAXIMUM,
  ConsumerCategoryIdSchema,
  ConsumerContentIdSchema,
  ConsumerProductIdSchema,
  ConsumerTargetSchema,
  ConsumerVariantIdSchema,
  decodeBatchReferences,
  decodeTargetReference,
  encodeTargetReference,
  routeTargetOf,
} from './target.ts';
export type { BuiltTarget, ConsumerTarget } from './target.ts';
export {
  AddressFactSchema,
  ConsumerAlternateSchema,
  ConsumerAlternatesSchema,
  ConsumerBatchResultSchema,
  ConsumerCapabilitySchema,
  ConsumerChangeNoticeSchema,
  ConsumerChangesPageSchema,
  ConsumerInventoryPageSchema,
  ConsumerLookupResultSchema,
  INVENTORY_PAGE_DEFAULT,
  INVENTORY_PAGE_MAXIMUM,
  InventoryScopeSchema,
  ResolvedConsumerLookupSchema,
  UnresolvedConsumerLookupSchema,
} from './result.ts';
export type {
  AddressFact,
  ConsumerAlternate,
  ConsumerAlternates,
  ConsumerBatchResult,
  ConsumerCapability,
  ConsumerChangeNotice,
  ConsumerChangesPage,
  ConsumerInventoryPage,
  ConsumerLookupResult,
  InventoryScope,
  ResolvedConsumerLookup,
  UnresolvedConsumerLookup,
} from './result.ts';
