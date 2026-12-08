// Server process only. Never copy these values into NEXT_PUBLIC_* or next.config env.
import { NodeServices } from "@effect/platform-node";
import { Effect, Exit, FileSystem, Queue, Schema, Stdio } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

class DemoEnvError extends Schema.TaggedError()("DemoEnvError", {}) {}

const file = fileURLToPath(new URL("../../.env.demo.local", import.meta.url));
const app = fileURLToPath(new URL("../", import.meta.url));

const program = Effect.gen(function* withDemoEnv() {
  const fs = yield* FileSystem.FileSystem;
  const stdio = yield* Stdio.Stdio;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const contents = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
  const env = yield* Effect.try({
    catch: () => new DemoEnvError(),
    try: () => parseEnv(contents),
  });
  // The generic company in the shared demo file belongs to Kavárna.
  delete env.ONTOS_STOREFRONT_LEGAL_ENTITY_ID;
  if (env.ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID !== undefined) {
    env.ONTOS_STOREFRONT_LEGAL_ENTITY_ID = env.ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID;
  }
  // Next owns every argument, including help, unknown flags and the "--" separator.
  const [command = "start", ...args] = yield* stdio.args;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      process.execPath,
      [
        `${app}node_modules/next/dist/bin/next`,
        command,
        ...args,
        ...(command === "start" ? ["-p", "3070", "-H", "127.0.0.1"] : []),
      ],
      {
        cwd: app,
        detached: false,
        env,
        extendEnv: true,
        stderr: "inherit",
        stdin: "inherit",
        stdout: "inherit",
      },
    ),
  );
  /** @type {Effect.Effect<Queue.Queue<"SIGTERM" | "SIGINT">>} */
  const createSignals = Queue.unbounded();
  const signals = yield* createSignals;
  /** @type {Array<"SIGTERM" | "SIGINT">} */
  const forwardedSignals = ["SIGTERM", "SIGINT"];
  for (const signal of forwardedSignals) {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const forward = () => {
          Queue.offerUnsafe(signals, signal);
        };
        process.on(signal, forward);
        return forward;
      }),
      (forward) =>
        Effect.sync(() => {
          process.off(signal, forward);
        }),
    );
  }
  yield* Queue.take(signals).pipe(
    Effect.flatMap((signal) =>
      child.kill({ killSignal: signal }).pipe(
        Effect.catch(() => Effect.void),
        Effect.forkScoped,
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  return yield* child.exitCode;
});

const exit = await Effect.runPromiseExit(
  program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
process.exitCode = Exit.match(exit, { onFailure: () => 1, onSuccess: (code) => code });
