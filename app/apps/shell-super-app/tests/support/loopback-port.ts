import { Effect } from 'effect';

import {
  SymmyC14ProductFixtureUnavailable,
  nativePortList,
} from '../../../../scripts/integration/support/symmy-c14-product-runtime.mts';

/**
 * A port for a Shell whose own address is part of its configuration, so it is needed before the Shell starts. It comes
 * from this lane's fixture block below the ephemeral range: seconds pass before the Shell binds it, and meanwhile the
 * kernel can give a released ephemeral port to any outgoing connection.
 */
export const allocateLoopbackPort = Effect.fn('LoopbackPort.allocateLoopbackPort')(function* allocateLoopbackPort() {
  const [port] = yield* nativePortList(1);
  return port ?? (yield* new SymmyC14ProductFixtureUnavailable({ message: 'No fixture port is free' }));
});
