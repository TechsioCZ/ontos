import { createServer } from 'node:http';

import { make as makeNodeHttpServer } from '@effect/platform-node/NodeHttpServer';
import { Array as EffectArray, Config, Effect, Schema } from 'effect';

export class NativeFixturePortsUnavailable extends Schema.TaggedError<NativeFixturePortsUnavailable>()(
  'NativeFixturePortsUnavailable',
  { message: Schema.String },
) {}

/**
 * Fixture ports come from a block below the kernel's ephemeral range (32768-60999 on Linux, 49152-65535
 * on macOS), one block per scheduler lane, or block 0 outside the scheduler. A port taken from the
 * ephemeral range and released before an owner child binds it can meanwhile become the local port of
 * any outgoing connection on the runner, and the other lane opens many. Inside its block a lane runs one
 * test process at a time, and that process never hands out a port twice.
 */
const fixturePortBase = 20_000;
const fixturePortBlock = 2000;
const FixturePortLane = Config.Int('ONTOS_CI_WORKER_SLOT').pipe(Config.withDefault(0));
const handedOutPorts = new Set<number>();

// A reservation needs only the scoped listener, not a new HTTP platform and Node service layer.
const bindFixturePort = (port: number) =>
  Effect.isSuccess(makeNodeHttpServer(createServer, { host: '127.0.0.1', port }));

/**
 * Allocates `count` loopback ports with every listener held open at once, so no two of them, and no
 * other fixture of this lane, can receive the same port. The listeners are released together when this
 * effect completes, immediately before the owner children bind the ports.
 */
export const nativePortList = (
  count: number,
): Effect.Effect<readonly number[], Config.ConfigError | NativeFixturePortsUnavailable> =>
  Effect.scoped(
    Effect.gen(function* allocateFixturePorts() {
      const start = fixturePortBase + (yield* FixturePortLane) * fixturePortBlock;
      const ports: number[] = [];
      let candidate = start;
      yield* Effect.whileLoop({
        body: () => (handedOutPorts.has(candidate) ? Effect.succeed(false) : bindFixturePort(candidate)),
        step: (bound) => {
          if (bound) {
            ports.push(candidate);
          }
          candidate += 1;
        },
        while: () => ports.length !== count && candidate < start + fixturePortBlock,
      });
      if (ports.length < count) {
        return yield* new NativeFixturePortsUnavailable({
          message: `Fixture port block ${start} has fewer than ${count} free ports`,
        });
      }
      for (const port of ports) {
        handedOutPorts.add(port);
      }
      return ports;
    }),
  );

/** `nativePortList` for the fixtures that address their ports by owner appId. */
export const nativePorts = (keys: readonly string[]) =>
  nativePortList(keys.length).pipe(Effect.map((ports) => new Map(EffectArray.zip(keys, ports))));
