import type { CoreSearchTierMechanism } from '@app/core-runtime/search/structured/contracts';

import type { SearchTier } from '../../../shared/configuration/policy.ts';

export {
  BusinessDefaultsSchema,
  ConfigurationScopeSchema,
  FacetSelectionKeySchema,
  FacetSelectionPatchSchema,
  FacetSelectionSchema,
  FieldKeySchema,
  FieldOptionsListSchema,
  FieldOptionsPatchSchema,
  GroupLimitsSchema,
  OptionsSectionSchema,
  SearchOptionsSchema,
  SearchSortSchema,
  facetSelectionKeyText,
  fieldKeyText,
  optionsLayerKey,
} from '../../../shared/configuration/policy.ts';
export type {
  BusinessDefaults,
  ConfigurationScope,
  FacetSelectionKey,
  FieldKey,
  FieldOptions,
  OptionsLayer,
  SearchGroup,
  SearchOptions,
  SearchOptionsPatch,
  SearchSort,
  SearchTier,
} from '../../../shared/configuration/policy.ts';

/** The order Core receives: the same order without the tier Core does not know. */
export const lexicalTierOrder = (tierOrder: readonly SearchTier[]): readonly CoreSearchTierMechanism[] =>
  tierOrder.filter((tier) => tier !== 'semantic_only');
