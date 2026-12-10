// Fails when the storefront client secret appears anywhere in the browser bundle (.next/static).
// Usage after `next build`: ONTOS_STOREFRONT_CLIENT_SECRET=… node scripts/check-browser-bundle.mjs
// The secret is read from the environment (or ../.env.demo.local for the local demo) and never printed.
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import {
  Config,
  ConfigProvider,
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  Redacted,
} from "effect";
import { parseEnv } from "node:util";

const apiKey = Config.Redacted("ONTOS_STOREFRONT_CLIENT_SECRET").pipe(Config.option);
/**
 * @param {Uint8Array} bytes One browser output file.
 * @param {Buffer} needle The API key bytes.
 */
const containsKey = (bytes, needle) => Buffer.from(bytes).includes(needle);
/** @param {string} message Safe failure text for stderr. */
const failCheck = (message) => Effect.fail(new Error(`[akros] ${message}`));

const main = Effect.gen(function* checkBrowserBundle() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const demoEnv = yield* path.fromFileUrl(new URL("../../.env.demo.local", import.meta.url));
  const root = yield* path.fromFileUrl(new URL("../.next/static", import.meta.url));
  const env = ConfigProvider.fromEnv({ preserveEmptyStrings: true });
  const envKey = yield* apiKey.parse(env);
  let key = envKey;
  if (Option.isNone(envKey) && (yield* fs.exists(demoEnv))) {
    const contents = yield* fs.readFileString(demoEnv);
    const dotenv = ConfigProvider.fromUnknown(parseEnv(contents), { preserveEmptyStrings: true });
    key = yield* apiKey.parse(dotenv);
  }
  if (!(yield* fs.exists(root))) {
    return yield* failCheck(".next/static is missing; run next build first");
  }
  if (Option.isNone(key) || Redacted.value(key.value) === "") {
    return yield* failCheck("ONTOS_STOREFRONT_CLIENT_SECRET is not set; nothing to check against");
  }
  const needle = Buffer.from(Redacted.value(key.value));
  /** @type {(dir: string) => Effect.Effect<number, Error | import("effect/PlatformError").PlatformError>} */
  const scan = (dir) =>
    Effect.gen(function* scanDirectory() {
      let files = 0;
      for (const entry of yield* fs.readDirectory(dir)) {
        const file = path.join(dir, entry);
        const info = yield* fs.lstat(file);
        if (info.type === "Directory") {
          files += yield* scan(file);
        } else {
          files += 1;
          const bytes = yield* fs.readFile(file);
          if (containsKey(bytes, needle)) {
            return yield* failCheck(
              `API key found in browser output: ${path.relative(root, file)}`,
            );
          }
        }
      }
      return files;
    });
  const files = yield* scan(root);
  return yield* Console.log(`[akros] Browser output: no API key (${files} files checked)`);
});

/** @param {Pick<Error, "message">} error Failure from the bundle check. */
const printFailure = ({ message }) => Console.error(message);

NodeRuntime.runMain(main.pipe(Effect.tapError(printFailure), Effect.provide(NodeServices.layer)), {
  disableErrorReporting: true,
});
