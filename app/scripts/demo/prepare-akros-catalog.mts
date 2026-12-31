#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, FileSystem, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { buildAkrosEncoded } from '../../verticals/merchandise/scripts/akros-catalog.mts';
import { correctAkrosCategoryLabels } from './akros-category-labels.mts';
import { akrosCopyDestination } from './akros-playground-copy.mts';
import { checkPhotoExport, importProductMedia, linkCategory, PhotoSelection } from './import-akros-media.mts';
import { connectSeedClient, DemoSeedError, validateSeedTarget } from './seed-client.mts';
import { seedCheckpointDirectory, seedWriteCheckpoint } from './seed-checkpoint.mts';

const staff = Effect.gen(function* staffSession() {
  const fs = yield* FileSystem.FileSystem;
  const target = { ...akrosCopyDestination, shellUrl: yield* Config.String('ONTOS_DEMO_SEED_URL') };
  yield* validateSeedTarget(target);
  const email = yield* Config.String('ONTOS_DEMO_SEED_EMAIL');
  const password = yield* Config.Redacted('ONTOS_DEMO_SEED_PASSWORD');
  const checkpoint = seedWriteCheckpoint(fs, seedCheckpointDirectory(target));
  return yield* Effect.acquireRelease(connectSeedClient(target, email, password, checkpoint), (c) =>
    c.signOut.pipe(Effect.ignore),
  );
});
const labelsCommand = Command.make(
  'labels',
  { apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)) },
  ({ apply }) =>
    Effect.gen(function* labels() {
      const result = yield* correctAkrosCategoryLabels(yield* staff, apply);
      yield* Console.log({ apply, ...result });
    }).pipe(Effect.scoped),
);
const checkCommand = Command.make('check-export', { directory: Flag.String('directory') }, ({ directory }) =>
  Effect.gen(function* check() {
    const fs = yield* FileSystem.FileSystem;
    const result = yield* checkPhotoExport(yield* fs.realPath(directory), yield* buildAkrosEncoded());
    yield* Console.log(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(result));
    if (result.invalid.length + result.missing.length > 0) {
      yield* new DemoSeedError({
        reason: `Export incomplete: ${result.missing.length} missing, ${result.invalid.length} invalid.`,
      });
    }
  }),
);
const photosCommand = Command.make(
  'photos',
  {
    apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)),
    directory: Flag.String('directory'),
    selection: Flag.String('selection'),
  },
  ({ apply, directory, selection }) =>
    Effect.gen(function* run() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(directory);
      const batch = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PhotoSelection))(
        yield* fs.readFileString(selection),
      );
      const client = yield* staff;
      let photos = 0;
      let categories = 0;
      for (const id of batch.products) {
        photos += yield* importProductMedia(client, root, id, apply);
      }
      for (const row of batch.categories) {
        categories += yield* linkCategory(client, row, apply);
      }
      yield* Console.log({ apply, categories, photos });
    }).pipe(Effect.scoped),
);

const cli = Command.make('prepare-akros-catalog').pipe(
  Command.withSubcommands([checkCommand, photosCommand, labelsCommand]),
);
if (import.meta.main) {
  const runtime = Layer.effectDiscard(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.tapError((e) =>
        Console.error(Schema.is(DemoSeedError)(e) ? e.reason : `AKROS catalog preparation stopped (${e._tag})`),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)));
  const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(runtime)));
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
