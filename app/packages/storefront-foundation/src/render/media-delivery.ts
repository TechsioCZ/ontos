import '../d24/server-only.ts';
import { Context, Effect, Layer } from 'effect';

import type { MediaState } from './view/page-view.ts';

export interface MediaDeliveryService {
  readonly stateOf: (assetId: string) => Effect.Effect<MediaState>;
}

/** The consumer seam for Media bytes. */
export class MediaDelivery extends Context.Service<MediaDelivery, MediaDeliveryService>()(
  '@app/storefront-foundation/render/media-delivery/MediaDelivery',
) {}

/** No owner delivers Media bytes yet: every asset is blocked, and no placeholder, key or provider address is made up. */
export const mediaDeliveryBlocked = Layer.succeed(MediaDelivery, {
  stateOf: () => Effect.succeed<MediaState>({ kind: 'BLOCKED_UPSTREAM' }),
});
