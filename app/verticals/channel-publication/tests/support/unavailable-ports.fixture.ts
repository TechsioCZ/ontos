import { Layer } from 'effect';
import { Mac, SecureRandom } from 'effect/crypto';

import { ChannelPublicationPortsLive } from '../../src/ports/unavailable.ts';

/**
 * Every owner port unavailable, with what a composition root of this unit gives them. This is not what production binds:
 * the API and the worker host bind `src/owners/composition.ts`, which adapts the owners that have a contract.
 */
export const unavailablePortsLive = ChannelPublicationPortsLive.pipe(
  Layer.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
);
