#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { Config, Console, Duration, Effect, Exit, FileSystem, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { buildAkrosEncoded } from '../../verticals/merchandise/scripts/akros-catalog.mts';
import {
  cdnConfig,
  downloadPhotos,
  downloadPhotosInParallel,
  planPhotoDownload,
  proveNoOldPhotos,
  publishCatalogPhotos,
  readLivePhotos,
} from './akros-media-cdn.mts';
import { correctAkrosCategoryLabels } from './akros-category-labels.mts';
import { akrosCopyDestination } from './akros-playground-copy.mts';
import {
  checkPhotoExport,
  importProductMedia,
  linkCategory,
  photoSourcesOf,
  PhotoSelection,
} from './import-akros-media.mts';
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

const fetchCommand = Command.make(
  'fetch-export',
  {
    apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)),
    concurrency: Flag.Int('concurrency').pipe(Flag.withDefault(1)),
    directory: Flag.String('directory'),
    intervalSeconds: Flag.Int('interval-seconds').pipe(Flag.withDefault(15)),
    live: Flag.Boolean('live').pipe(Flag.withDefault(false)),
  },
  ({ apply, concurrency, directory, intervalSeconds, live }) =>
    Effect.gen(function* fetchExport() {
      if (intervalSeconds < 1) {
        return yield* new DemoSeedError({ reason: 'Use an interval of at least one second.' });
      }
      if (concurrency < 1 || concurrency > 16) {
        return yield* new DemoSeedError({ reason: 'Use a concurrency from 1 to 16.' });
      }
      // The sign-in ends before the download, which takes hours.
      const catalog = live
        ? yield* staff.pipe(Effect.flatMap(readLivePhotos), Effect.scoped)
        : yield* buildAkrosEncoded();
      const { pending, ...plan } = yield* planPhotoDownload(directory, photoSourcesOf(catalog));
      const pace =
        concurrency > 1 ? { concurrency } : { hours: Number(((pending.length * intervalSeconds) / 3600).toFixed(1)) };
      yield* Console.log({ apply, ...plan, ...pace, toDownload: pending.length });
      if (apply) {
        yield* Console.log(
          concurrency > 1
            ? yield* downloadPhotosInParallel(pending, concurrency, Duration.seconds(30))
            : { downloaded: yield* downloadPhotos(pending, Duration.seconds(intervalSeconds)) },
        );
      }
      return yield* Effect.void;
    }),
);
const publishCommand = Command.make(
  'publish-cdn',
  { apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)), directory: Flag.String('directory') },
  ({ apply, directory }) =>
    Effect.gen(function* publish() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(directory);
      const config = apply ? yield* cdnConfig : undefined;
      const client = yield* staff;
      const live = yield* readLivePhotos(client);
      const result = yield* publishCatalogPhotos(client, root, live, photoSourcesOf(live), config);
      yield* Console.log(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ apply, ...result }));
      if (apply) {
        yield* Console.log({ leftOnOldShop: yield* proveNoOldPhotos(client) });
      }
      return yield* Effect.void;
    }).pipe(Effect.scoped),
);

const cli = Command.make('prepare-akros-catalog').pipe(
  Command.withSubcommands([checkCommand, fetchCommand, publishCommand, photosCommand, labelsCommand]),
);
// Photos and bucket credentials go only to the address that was asked for.
const noRedirects = Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' });
if (import.meta.main) {
  const runtime = Layer.effectDiscard(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.tapError((e) =>
        Console.error(Schema.is(DemoSeedError)(e) ? e.reason : `AKROS catalog preparation stopped (${e._tag})`),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, noRedirects)));
  const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(runtime)));
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
