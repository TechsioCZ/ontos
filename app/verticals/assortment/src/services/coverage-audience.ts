import type {
  CounterpartyCoverageBuildRequest,
  CounterpartyCoverageSlice,
} from '@app/assortment-contracts/counterparty-discovery-coverage';
import type { GuestCoverageBuildRequest, GuestCoverageSlice } from '@app/assortment-contracts/guest-discovery-coverage';
import { Schema } from 'effect';

/**
 * Whose discovery a coverage set states: the public Guest of a B2C slice, or exactly one Counterparty of a B2B slice.
 * Each protected entrypoint serves one audience; a build, page, seal or catch-up of the other audience is unknown to it.
 */
export const CoverageAudienceSchema = Schema.Literals(['COUNTERPARTY', 'GUEST']);
export type CoverageAudience = typeof CoverageAudienceSchema.Type;

/** The slice of either audience. */
export type CoverageSlice = CounterpartyCoverageSlice | GuestCoverageSlice;

/** One build operation of either audience; PAGE and SEAL continue the stored build of their own audience. */
export type CoverageBuildRequest = CounterpartyCoverageBuildRequest | GuestCoverageBuildRequest;

export type CoverageBuildStep<Step extends CoverageBuildRequest['step']> = Extract<
  CoverageBuildRequest,
  { readonly step: Step }
>;

/** The stored slice columns of a build: a Guest build names no Counterparty, a Counterparty build exactly one. */
export interface CoverageSliceColumns {
  readonly channel: string;
  readonly counterpartyId: string | null;
  readonly languageTag: string;
  readonly marketId: string;
  readonly storefrontAppId: string;
}

export const coverageSliceColumns = (slice: CoverageSlice): CoverageSliceColumns => ({
  channel: slice.channel,
  counterpartyId: slice.channel === 'B2B' ? slice.counterpartyId : null,
  languageTag: slice.languageTag,
  marketId: slice.marketId,
  storefrontAppId: slice.storefrontAppId,
});

/** The audience a stored build or a slice states. */
export const audienceOfColumns = ({ counterpartyId }: Pick<CoverageSliceColumns, 'counterpartyId'>): CoverageAudience =>
  counterpartyId === null ? 'GUEST' : 'COUNTERPARTY';

/** Two stored or requested slices are the same exact slice of the same audience. */
export const sameCoverageSlice = (left: CoverageSliceColumns, right: CoverageSliceColumns): boolean =>
  left.channel === right.channel &&
  left.counterpartyId === right.counterpartyId &&
  left.languageTag === right.languageTag &&
  left.marketId === right.marketId &&
  left.storefrontAppId === right.storefrontAppId;
