/**
 * TEST DOUBLE. A restore hold that holds no tenant, for a test that runs the byte Reads with nothing to protect. It is
 * never wired into a production composition (a static guard test keeps `src/` from importing it); production composes
 * `mediaRestoreHoldLayer`.
 */
import { Layer } from 'effect';

import { MediaRestoreHold, makeMediaRestoreHold, parseRestoreHold } from '../media/restore-hold.ts';

export const releasedMediaRestoreHold = makeMediaRestoreHold(parseRestoreHold(''));
export const mediaRestoreHoldReleasedLayer = Layer.succeed(MediaRestoreHold, releasedMediaRestoreHold);
