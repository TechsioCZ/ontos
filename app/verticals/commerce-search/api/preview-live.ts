import type { ReadServiceFactory } from '@app/core-runtime';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import type { DiscoveryQueryCallSet } from '../src/requirements/query-calls.ts';
import { Effect } from 'effect';
import type { Redacted } from 'effect';
import type { CommerceSearchCapabilities } from '../src/capabilities/registry.ts';
import type { QueryUnavailable } from '../src/query/outcome.ts';
import { previewDiscovery } from '../src/query/preview.ts';
import type { GuestPreviewServices, PreviewReads, PreviewRequest } from '../src/query/preview.ts';
import { readPreviewProfile } from '../src/query/slice-directory.ts';
import { discoveryQueryServiceFactory, storefrontFullSearchQueryOptions } from './query-live.ts';
import type { DiscoveryQueryServices } from './query-live.ts';

export type PreviewQueryServices = DiscoveryQueryServices & PreviewReads;

export const previewQueryServiceFactory: ReadServiceFactory<PreviewQueryServices> = (
  transaction,
  scope,
  compositionRevision,
  listAccess,
) =>
  discoveryQueryServiceFactory(transaction, scope, compositionRevision, listAccess).pipe(
    Effect.map((reads): PreviewQueryServices => ({
      ...reads,
      readPreviewProfile: (discovery) => readPreviewProfile(transaction, scope, discovery),
    })),
  );

type Services = GuestPreviewServices<InstanceType<typeof QueryUnavailable>, CommerceSearchCapabilities>;
type GuestContext = Pick<
  ReadRunContext<PreviewQueryServices, DiscoveryQueryCallSet, NoAccessQuestions>,
  'call' | 'scope' | 'transaction'
>;

/** The runtime supplies the entire independently governed storefront execution, not just its scope. */
export const guestPreviewServices = ({ call, scope, transaction }: GuestContext): Services => ({
  context: { call, scope, transaction },
  resolveTerms: storefrontFullSearchQueryOptions.resolveTerms,
});

export const runGuestPreview = (request: PreviewRequest, receipt: Redacted.Redacted, guest: GuestContext) =>
  previewDiscovery(request, receipt, guestPreviewServices(guest));
