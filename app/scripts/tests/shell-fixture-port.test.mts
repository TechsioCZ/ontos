import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { allocateLoopbackPort } from '../../apps/shell-super-app/tests/support/loopback-port.ts';

it.live('hands a Shell a port no outgoing connection can take before the Shell binds it', () =>
  Effect.gen(function* fixtureShellPorts() {
    const ports = yield* Effect.all([allocateLoopbackPort(), allocateLoopbackPort()]);
    expect(new Set(ports).size).toBe(2);
    // The lowest ephemeral port of the kernels the suites run on: 32768 on Linux, 49152 on macOS.
    expect(Math.max(...ports)).toBeLessThan(32_768);
  }),
);
