import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Context, Effect, Layer, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';

import { CoreDatabase, CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS } from '../src/db/client.ts';
import { DatabaseConfigLive } from '../src/db/config.ts';
import { MediaAssetIdSchema } from '../src/media/identity.ts';
import { inspectImageStages } from '../src/media/image-stage-inspect.ts';
import { ObjectStorage } from '../src/media/object-storage.ts';
import { r2ImageStorageLayer } from '../src/media/r2-image-storage.ts';
import { mediaRestoreHoldLayer } from '../src/media/restore-hold.ts';
import { ImageMigrationError, ImageMigrationPage, migrateMediaImages } from './media-image-migration.ts';

const database = CoreDatabaseLive.pipe(
  Layer.provide(DatabaseConfigLive),
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
);
const source = Layer.merge(database, mediaRestoreHoldLayer());
const destination = r2ImageStorageLayer.pipe(Layer.provide(FetchHttpClient.layer));

// node scripts/migrate-media-images.mts --tenant UUID [--limit N] [--after UUID]
// Default dry run validates source bytes only. Apply after the schema and all object-capable readers are live;
// do not roll readers back to a bytes-only build. Repeat from the start to sweep late legacy writes.
const command = Command.make(
  'migrate-media-images',
  {
    after: Flag.String('after').pipe(
      Flag.withSchema(MediaAssetIdSchema),
      Flag.withDescription('Resume after the prior page’s nextAfter asset UUID.'),
      Flag.optional,
    ),
    apply: Flag.Boolean('apply').pipe(
      Flag.withDescription('Transfer and verify images. The default dry run validates source data only.'),
      Flag.withDefault(false),
    ),
    inspectStages: Flag.Boolean('inspect-stages').pipe(
      Flag.withDescription(
        'Inspect pending image transfers in R2 without modifying data. Cannot be used with --apply.',
      ),
      Flag.withDefault(false),
    ),
    limit: Flag.Int('limit').pipe(
      Flag.withSchema(ImageMigrationPage.fields.limit),
      Flag.withDescription('Maximum assets this invocation (1–100, default 10).'),
      Flag.withDefault(10),
    ),
    readersReady: Flag.Boolean('readers-ready').pipe(
      Flag.withDescription('Confirm all readers are R2-capable before applying.'),
      Flag.withDefault(false),
    ),
    tenantId: Flag.String('tenant').pipe(
      Flag.withSchema(ImageMigrationPage.fields.tenantId),
      Flag.withDescription('Process only this tenant UUID.'),
    ),
  },
  (flags) => {
    if (flags.inspectStages && flags.apply) {
      return Effect.fail('Choose either --inspect-stages or --apply.');
    }
    if (flags.apply && !flags.readersReady) {
      return Effect.fail('Apply requires --readers-ready after all readers support R2.');
    }
    const page = { after: Option.getOrUndefined(flags.after), limit: flags.limit, tenantId: flags.tenantId };
    return Effect.gen(function* runPage() {
      const { executor } = yield* CoreDatabase;
      if (!flags.apply && !flags.inspectStages) {
        return yield* Console.log(yield* migrateMediaImages(executor, page, { mode: 'dry-run' }));
      }
      const storage = Context.get(yield* Layer.build(destination), ObjectStorage);
      if (flags.inspectStages) {
        return yield* Console.log(yield* inspectImageStages(executor, page, storage));
      }
      return yield* Console.log(yield* migrateMediaImages(executor, page, { mode: 'apply', storage }));
    }).pipe(
      Layer.effectDiscard,
      Layer.provide(source),
      Layer.build,
      Effect.scoped,
      Effect.asVoid,
      Effect.mapError((failure) =>
        Schema.is(ImageMigrationError)(failure)
          ? `Image migration stopped: ${failure.reason}. Retry from the same cursor.`
          : 'Image migration stopped. Check storage and database configuration before retrying.',
      ),
    );
  },
);

NodeRuntime.runMain(command.pipe(Command.run({ version: '1.0.0' }), Effect.provide(NodeServices.layer)));
