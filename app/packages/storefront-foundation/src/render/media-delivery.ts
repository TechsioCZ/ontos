import '../d24/server-only.ts';
import type { PublicUrl } from '@app/storefront-url-contracts';
import { Context, Effect, Layer, Option } from 'effect';

import type { MediaState } from './view/page-view.ts';

/** One asset a text places, with the id of its current public-use grant when the published read answered one. */
export interface PlacedMedia {
  readonly assetId: string;
  readonly publicId?: string | undefined;
}

export interface MediaDeliveryService {
  readonly stateOf: (media: PlacedMedia) => Effect.Effect<MediaState>;
}

/** The consumer seam for Media bytes. */
export class MediaDelivery extends Context.Service<MediaDelivery, MediaDeliveryService>()(
  '@app/storefront-foundation/render/media-delivery/MediaDelivery',
) {}

const blocked: MediaState = { kind: 'BLOCKED_UPSTREAM' };

/** A deployment that states no public base delivers no Media bytes: no placeholder, key or provider address is made up. */
export const mediaDeliveryBlocked = Layer.succeed(MediaDelivery, { stateOf: () => Effect.succeed(blocked) });

/** The anonymous route of Core Media, below the public base of the Shell. */
const PUBLIC_MEDIA_PATH = '/core/media/public/';

/**
 * The bytes of a placed asset are addressed by the id of its public-use grant, below the stated public base, and by
 * nothing else: an asset without one is blocked, and its asset id never becomes an address.
 */
export const coreMediaDelivery = (publicBaseUrl: Option.Option<PublicUrl>) =>
  Option.match(publicBaseUrl, {
    onNone: () => mediaDeliveryBlocked,
    onSome: (base) => {
      const prefix = `${base.replace(/(?<!\/)\/+$/u, '')}${PUBLIC_MEDIA_PATH}`;
      return Layer.succeed(MediaDelivery, {
        stateOf: ({ publicId }) =>
          Effect.succeed<MediaState>(
            publicId === undefined ? blocked : { kind: 'DELIVERED', src: `${prefix}${publicId}` },
          ),
      });
    },
  });
