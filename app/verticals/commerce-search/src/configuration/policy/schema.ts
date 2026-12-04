import type { CoreSearchTierMechanism } from '@app/core-runtime/search/structured/contracts';

import type { SearchTier } from '../../../shared/configuration/policy.ts';

export {
  AttributeDefinitionRefSchema,
  BusinessDefaultsSchema,
  ClassWeightsSchema,
  ConfigurationScopeSchema,
  FacetSelectionKeySchema,
  FacetSelectionPatchSchema,
  FacetSelectionSchema,
  FacetSelectionsSchema,
  FieldKeySchema,
  FieldOptionsListSchema,
  FieldOptionsPatchSchema,
  FieldOptionsSchema,
  FullSearchGroupsSchema,
  GroupLimitsSchema,
  GroupOrderSchema,
  LanguageSearchOptionsPatchSchema,
  MembershipModeSchema,
  OptionsLayerSchema,
  OptionsSectionSchema,
  PriceAvailabilityPolicySchema,
  SEARCH_TIERS,
  SearchGroupSchema,
  SearchLanguageTagSchema,
  SearchOptionsPatchSchema,
  SearchOptionsSchema,
  SearchSortSchema,
  TierOrderSchema,
  TypoBudgetsSchema,
  VariantPolicySchema,
  WeightClassSchema,
  facetSelectionKeyText,
  fieldKeyText,
  optionsLayerKey,
} from '../../../shared/configuration/policy.ts';
export type {
  AttributeDefinitionRef,
  BusinessDefaults,
  ConfigurationScope,
  FacetSelectionKey,
  FieldKey,
  FieldOptions,
  LanguageSearchOptionsPatch,
  OptionsLayer,
  OptionsSection,
  SearchGroup,
  SearchOptions,
  SearchOptionsPatch,
  SearchSort,
  SearchTier,
} from '../../../shared/configuration/policy.ts';

/** The order Core receives: the same order without the tier Core does not know. */
export const lexicalTierOrder = (tierOrder: readonly SearchTier[]): readonly CoreSearchTierMechanism[] =>
  tierOrder.filter((tier) => tier !== 'semantic_only');
