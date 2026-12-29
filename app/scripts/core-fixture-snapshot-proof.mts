import { createHash } from 'node:crypto';
import path from 'node:path';

import { Config, Effect, FileSystem, Option, Redacted, Schema } from 'effect';
import type { PlatformError } from 'effect/PlatformError';

const Receipt = Schema.Struct({
  attempt: Schema.String,
  fingerprint: Schema.String,
  head: Schema.String,
  job: Schema.String,
  run: Schema.String,
  runnerReceipt: Schema.String,
  version: Schema.Literal(1),
});
const receiptConfig = Config.all({
  attempt: Config.String('GITHUB_RUN_ATTEMPT'),
  head: Config.String('GITHUB_SHA'),
  job: Config.String('GITHUB_JOB'),
  path: Config.String('ONTOS_NATIVE_CORE_SNAPSHOT_RECEIPT'),
  run: Config.String('GITHUB_RUN_ID'),
  temp: Config.String('RUNNER_TEMP'),
}).pipe(Config.option);

const fixtureUrl = (value: string) => {
  if (!URL.canParse(value)) {
    return Option.none();
  }
  const url = new URL(value);
  const owned =
    ['postgres:', 'postgresql:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1'].includes(url.hostname) &&
    /^\/ontos_test_party_gateway_[a-f0-9]{32}$/u.test(url.pathname);
  return owned ? Option.some(`${url.hostname}:${url.port || '5432'}${url.pathname}`) : Option.none();
};

export const coreSnapshotReceiptIdentity = Effect.gen(function* coreSnapshotReceiptIdentity() {
  const configured = yield* receiptConfig;
  if (Option.isNone(configured)) {
    return Option.none();
  }
  const { attempt, head, job, path: file, run, temp } = configured.value;
  const relative = path.relative(temp, file);
  const valid =
    /^[a-f0-9]{40}$/u.test(head) &&
    /^[1-9]\d*$/u.test(run) &&
    /^[1-9]\d*$/u.test(attempt) &&
    /^[a-zA-Z0-9_-]+$/u.test(job) &&
    path.isAbsolute(file) &&
    path.isAbsolute(temp) &&
    /^ontos-core-snapshot\.[a-zA-Z0-9]+\/receipt\.json$/u.test(relative);
  return valid ? configured : Option.none();
});

export const requireOwnedLocalCoreFixture = Effect.gen(function* requireOwnedLocalCoreFixture() {
  const admin = fixtureUrl(Redacted.value(yield* Config.Redacted('DATABASE_ADMIN_URL')));
  const runtime = fixtureUrl(Redacted.value(yield* Config.Redacted('DATABASE_URL')));
  if (Option.isNone(admin) || Option.isNone(runtime) || admin.value !== runtime.value) {
    return yield* Effect.fail('Core fixture receipt requires the same locally owned empty database');
  }
  return yield* Effect.void;
});

const fingerprint = Effect.fn('CoreFixtureSnapshotProof.fingerprint')(function* snapshotInputFingerprint(root: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = createHash('sha256');
  const owner = path.join(root, 'packages/core-runtime');
  const kitRoot = yield* fs.realPath(path.join(owner, 'node_modules/drizzle-kit'));
  const decoder = new TextEncoder();
  hash.update(
    decoder.encode(`core-snapshot-v1\0${process.version}\0${process.platform}\0${process.arch}\0${kitRoot}\0`),
  );
  const addFile = Effect.fn('CoreFixtureSnapshotProof.addFile')(function* addSnapshotInput(name: string, file: string) {
    const bytes = yield* fs.readFile(file);
    hash.update(decoder.encode(`${name}\0${bytes.byteLength}\0`));
    hash.update(bytes);
  });
  const inventory = (base: string, relative: string): Effect.Effect<void, PlatformError | string> =>
    Effect.gen(function* walkSnapshotInputs() {
      const file = path.join(base, relative);
      const info = yield* fs.lstat(file);
      if (info.type === 'File') {
        return yield* addFile(relative, file);
      }
      if (info.type !== 'Directory') {
        return yield* Effect.fail('unsupported snapshot proof input file');
      }
      for (const entry of (yield* fs.readDirectory(file)).toSorted()) {
        yield* inventory(base, path.join(relative, entry));
      }
      return yield* Effect.void;
    });
  yield* addFile('node executable', process.execPath);
  yield* addFile('workspace lockfile', path.join(root, 'pnpm-lock.yaml'));
  yield* addFile('workspace toolchain', path.join(root, '.mise.toml'));
  yield* addFile('snapshot validation code', path.join(root, 'scripts/migration-convergence-cli.mts'));
  yield* addFile('owner snapshot SDK check', path.join(root, 'scripts/application-migration-pending.mts'));
  yield* addFile('snapshot receipt code', path.join(root, 'scripts/core-fixture-snapshot-proof.mts'));
  yield* inventory(root, 'packages/core-runtime/drizzle');
  yield* inventory(kitRoot, '.');
  return hash.digest('hex');
});

export const writeCoreSnapshotReceipt = Effect.fn('CoreFixtureSnapshotProof.preflight')(function* preflight<E, R>(
  root: string,
  nativeCheck: Effect.Effect<void, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const identity = yield* coreSnapshotReceiptIdentity;
  if (Option.isNone(identity)) {
    return yield* Effect.fail('Runner-local Core snapshot receipt location is unavailable');
  }
  const { attempt, head, job, path: file, run } = identity.value;
  const before = yield* fingerprint(root);
  yield* nativeCheck;
  const after = yield* fingerprint(root);
  if (before !== after) {
    return yield* Effect.fail('Core snapshot inputs changed during native validation');
  }
  const receipt = yield* Schema.encodeEffect(Schema.fromJsonString(Receipt))({
    attempt,
    fingerprint: before,
    head,
    job,
    run,
    runnerReceipt: path.basename(path.dirname(file)),
    version: 1,
  });
  return yield* fs.writeFileString(file, receipt, { flag: 'wx', mode: 0o600 });
});

export const matchesCoreSnapshotReceipt = Effect.fn('CoreFixtureSnapshotProof.verify')(
  function* verifyCoreSnapshotReceipt(root: string) {
    const fs = yield* FileSystem.FileSystem;
    const configured = yield* coreSnapshotReceiptIdentity;
    if (Option.isNone(configured)) {
      return false;
    }
    const { attempt, head, job, path: file, run } = configured.value;
    const info = yield* fs.lstat(file);
    if (info.type !== 'File' || info.mode % 0o1000 !== 0o600) {
      return false;
    }
    const raw = yield* fs.readFileString(file);
    const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Receipt))(raw);
    if (
      receipt.attempt !== attempt ||
      receipt.head !== head ||
      receipt.job !== job ||
      receipt.run !== run ||
      receipt.runnerReceipt !== path.basename(path.dirname(file))
    ) {
      return false;
    }
    return receipt.fingerprint === (yield* fingerprint(root));
  },
);
