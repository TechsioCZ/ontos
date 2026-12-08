import { existsSync } from 'node:fs';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';

const channels = path.resolve(import.meta.dirname, '../demo/module-credential-channels.sh');

/**
 * The local demo's channel helpers, driven by real bash and FIFOs: a handover never blocks (a dead server, or a live
 * process that never opened its channel), a live reader receives both handovers on one FIFO, and the private
 * channel directory is gone once the launching shell exits.
 */
const HARNESS = `
set -eu
say() { printf 'say: %s\\n' "$*"; }
PID_DIR="$(mktemp -d)"
# A fake server as up.sh's are when anything touches them: running (past fork and exec). Killing a background job in
# the instant between fork and exec runs the launching shell's EXIT trap in that child on Linux (it then removes the
# channels or holds the output open), which a real server never meets.
started() { exec sh -c 'touch "$1"; exec sleep 30' sh "$PID_DIR/$1.ready"; }
ready() { while [ ! -e "$PID_DIR/$1.ready" ]; do sleep 0.05; done; }
. "$1"
printf 'dir=%s\\n' "$CHANNEL_DIR"

channel_open dead
started dead & dead=$!; ready dead; echo "$dead" > "$PID_DIR/dead.pid"; kill "$dead"; wait "$dead" 2>/dev/null || true
if hand_over dead 'dead-line'; then echo dead=delivered; else echo dead=refused; fi

channel_open idle
started idle & idle=$!; ready idle; echo "$idle" > "$PID_DIR/idle.pid"
hand_over idle 'idle-line' && echo idle=returned
kill "$idle"; wait "$idle" 2>/dev/null || true

channel_open live
# As up.sh launches a server: its file descriptor 3 is open on the FIFO before the handover happens.
exec 8<>"$CHANNEL_DIR/live"
(
  IFS= read -r got <&8; printf 'live=%s\\n' "$got"
  IFS= read -r got <&8; printf 'rotated=%s\\n' "$got"
) & reader=$!
exec 8>&-
echo "$reader" > "$PID_DIR/live.pid"
hand_over live '{"credentials":{},"schemaVersion":1}'
[ -p "$CHANNEL_DIR/live" ]
hand_over live 'rotation-line'
wait "$reader"
rm -rf "$PID_DIR"
`;

it.live(
  'delivers both demo credential handovers on one FIFO and removes it on exit',
  () =>
    Effect.scoped(
      Effect.gen(function* demoChannels() {
        const handle = yield* ChildProcess.make('bash', ['-c', HARNESS, 'harness', channels], {
          extendEnv: true,
          stderr: 'inherit',
          stdin: 'ignore',
          stdout: 'pipe',
        });
        const [output, code] = yield* Effect.all(
          [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
          { concurrency: 2 },
        );
        expect(code).toBe(0);
        expect(output).toContain('dead=refused');
        expect(output).toContain('idle=returned');
        expect(output).toContain('live={"credentials":{},"schemaVersion":1}');
        expect(output).toContain('rotated=rotation-line');
        const directory = /^dir=(?<directory>.+)$/mu.exec(output)?.groups?.directory;
        expect(directory).toBeDefined();
        expect(directory === undefined ? true : existsSync(directory)).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  // The ordering proof is the harness's own output and exit code, so no wall-clock budget belongs inside the Effect:
  // loaded CI never prints this case among its slow ones (peers print from 366 ms) and its single failure was a 20 s
  // stall (run 43403265958, job 131811813717). 120_000 is this project's budget and 6x that stall, so a hang fails.
  120_000,
);
