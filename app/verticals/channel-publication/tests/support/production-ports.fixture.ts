import { Layer } from 'effect';
import { Mac, SecureRandom } from 'effect/crypto';

import { ChannelPublicationPortsLive } from '../../src/ports/unavailable.ts';

/** The unavailable production ports with what a composition root of this unit gives them. */
export const productionPortsLive = ChannelPublicationPortsLive.pipe(
  Layer.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
);
