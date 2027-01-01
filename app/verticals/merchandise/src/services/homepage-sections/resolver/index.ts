// What one domain shows one customer (#2466). Each function runs before the read's transaction, where owners may be
// called, and answers the step that reads this company's rows inside it.
import type {
  HomepageSectionsPreviewRequest,
  HomepageSectionsPreviewResponse,
  ResolvedHomepageSectionsRequest,
  ResolvedHomepageSectionsResponse,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect } from 'effect';
import type { MerchandiseDb, MerchandiseStoreFailure, StoreScope } from '../../merchandise-store.ts';

export type HomepageSectionsStep<Response> = (
  db: MerchandiseDb,
  scope: StoreScope,
) => Effect.Effect<Response, MerchandiseStoreFailure>;

export const resolveHomepageSections = Effect.fn('HomepageSections.resolve')(function* resolveHomepageSections(
  _request: ResolvedHomepageSectionsRequest,
  _scope: OperationalScope,
) {
  const resolvedAt = yield* DateTime.now;
  const step: HomepageSectionsStep<ResolvedHomepageSectionsResponse> = () =>
    Effect.succeed({ resolvedAt, sections: [] });
  return step;
});

export const previewHomepageSections = Effect.fn('HomepageSections.preview')(function* previewHomepageSections(
  request: HomepageSectionsPreviewRequest,
  _scope: OperationalScope,
) {
  const resolvedAt = request.at ?? (yield* DateTime.now);
  const step: HomepageSectionsStep<HomepageSectionsPreviewResponse> = () =>
    Effect.succeed({ resolvedAt, sections: [] });
  return step;
});
