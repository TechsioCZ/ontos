import { Effect, Layer } from 'effect';

import { RestoreHold, parseRestoreHold, restoreHoldLayerOver } from '../../src/refresh/restore-hold.ts';
import type { RestoreHoldService } from '../../src/refresh/restore-hold.ts';

/** The hold a host provides: what the tests pass where a deployment's boot would build it from its key. */
export type RestoreHoldLayer = Layer.Layer<RestoreHold>;

/** The hold of a deployment nobody restored: the key is empty, so nothing is held. */
export const noRestoreHold: RestoreHoldLayer = restoreHoldLayerOver(parseRestoreHold(''));

/** The hold a deployment states with this text of `ONTOS_CHANNEL_PUBLICATION_RESTORE_HOLD`. */
export const restoreHoldOf = (text: string): RestoreHoldLayer => restoreHoldLayerOver(parseRestoreHold(text));

/** The text that holds the given Tenants, one entry each. */
export const holdText = (...tenantIds: readonly string[]): string =>
  JSON.stringify(tenantIds.map((tenantId) => ({ tenantId })));

/**
 * A hold that a test takes up and lifts while work is running, to stand for the moment a restore starts or ends: the
 * real hold is read once at boot, and what it decides at every step is the same question this one answers.
 */
export const switchableRestoreHold = () => {
  const state = { held: false };
  const service: RestoreHoldService = {
    holds: () => Effect.sync(() => state.held),
    verdictOf: () => (state.held ? 'held' : 'allowed'),
  };
  return {
    hold: () => {
      state.held = true;
    },
    layer: Layer.succeed(RestoreHold, service),
    lift: () => {
      state.held = false;
    },
  };
};
