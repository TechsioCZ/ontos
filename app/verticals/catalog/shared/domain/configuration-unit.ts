import type { CatalogResourceRef } from '@app/catalog-selection-contracts/catalog-resource-reference';

export const CONFIGURATION_UNIT_RESOURCE_TYPE = 'commerce.catalog.unit';

/** Measurement Unit identity is independent of purchase Quantity's Product Unit. */
export interface ConfigurationUnitRevision {
  /** One unit equals `numerator / denominator` of this exact base Unit revision of the same Tenant. */
  readonly base?: {
    readonly denominator: string;
    readonly numerator: string;
    readonly revision: number;
    readonly unitId: string;
  };
  readonly dimension: string;
  readonly effectiveFrom: Date;
  readonly effectiveTo?: Date;
  readonly evidenceRefs: readonly string[];
  readonly lifecycleState: 'ACTIVE' | 'RETIRED';
  readonly meaning: string;
  readonly ref: CatalogResourceRef;
  readonly revision: number;
}

/** Only an owner-local scoped read may issue a confirmed Current result. */
export type ConfigurationUnitCurrent =
  | { readonly assessedAt: Date; readonly revision: ConfigurationUnitRevision; readonly status: 'CONFIRMED' }
  | { readonly status: 'NOT_FOUND' | 'NO_CURRENT' | 'CONFLICT' | 'RETIRED' };
