import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import { Effect, FileSystem, Option, Predicate, Redacted, Schema } from 'effect';
import { checkOwnerMigrationFolder } from './application-migration-pending.mts';
import { withPgMigrationWriter } from './application-migration-writer-fence.mts';

const ownerConfig = Schema.Struct({
  dbCredentials: Schema.Struct({ url: Schema.RedactedFromValue(Schema.NonEmptyString) }),
  dialect: Schema.Literal('postgresql'),
  migrations: Schema.Struct({ schema: Schema.NonEmptyString, table: Schema.NonEmptyString }),
  out: Schema.NonEmptyString,
});

type Lifecycle = () => ReturnType<Parameters<typeof Effect.promise>[0]>;
type Execute = Parameters<typeof withPgMigrationWriter>[0];
interface Client {
  readonly connect: Lifecycle;
  readonly end: Lifecycle;
  readonly query: Execute;
}
type ClientConstructor = new (url: string) => Client;
interface Database {
  readonly $client: Client;
}
type Drizzle = (options: { client: Client }) => Database;
type Migrate = (
  db: Database,
  options: { migrationsFolder: string; migrationsSchema: string; migrationsTable: string },
) => ReturnType<typeof migratePg>;
const modules = Schema.Struct({
  driver: Schema.Struct({ drizzle: Schema.declare((value): value is Drizzle => Predicate.isFunction(value)) }),
  migrator: Schema.Struct({ migrate: Schema.declare((value): value is Migrate => Predicate.isFunction(value)) }),
  pg: Schema.Struct({ Client: Schema.declare((value): value is ClientConstructor => Predicate.isFunction(value)) }),
});

/** Never unlock while an interrupted ORM promise can still submit statements. */
export const runNativeSession = (
  client: Client,
  attempt: string | undefined,
  migrate: (client: Client) => Effect.Effect<void, Error>,
) =>
  Effect.gen(function* session() {
    const close = yield* Effect.cached(Effect.promise(async () => await client.end()).pipe(Effect.asVoid));
    const work = Effect.suspend(() => migrate(client)).pipe(Effect.uninterruptible);
    yield* Effect.tryPromise({
      catch: () => new Error('Native owner connection failed'),
      try: async () => await client.connect(),
    }).pipe(
      Effect.andThen(withPgMigrationWriter(client.query.bind(client), attempt, 'session', work, close)),
      Effect.ensuring(close),
    );
  });

const loadModules = (file: string) => {
  const owner = createRequire(file);
  // Resolve pg from the exact driver peer, including owners without a direct pg dependency.
  const driver = createRequire(owner.resolve('drizzle-orm/node-postgres'));
  const driverModule: unknown = owner('drizzle-orm/node-postgres');
  const migrator: unknown = owner('drizzle-orm/node-postgres/migrator');
  const pg: unknown = driver('pg');
  return Schema.decodeUnknownEffect(modules)({ driver: driverModule, migrator, pg });
};

export const assertPortalWriter = (directory: string, url: Redacted.Redacted, attempt: string) =>
  Effect.gen(function* portalPreflight() {
    const { pg } = yield* loadModules(path.join(directory, 'package.json'));
    yield* runNativeSession(new pg.Client(Redacted.value(url)), attempt, () => Effect.void).pipe(
      Effect.mapError(
        () =>
          new Error(
            'Portal-auth database cannot verify the application publication marker; a separate database is unsupported',
          ),
      ),
    );
  });

export const migrateNativeOwner = (directory: string, filename: string, attempt: string | undefined) =>
  Effect.gen(function* nativeOwner() {
    const file = path.join(directory, filename);
    const { default: config } = yield* Effect.tryPromise({
      catch: () => new Error(`Cannot load native owner configuration: ${file}`),
      try: async () => {
        const loaded: unknown = await import(pathToFileURL(file).href);
        return { loaded };
      },
    }).pipe(
      Effect.flatMap(({ loaded }) => Schema.decodeUnknownEffect(Schema.Struct({ default: ownerConfig }))(loaded)),
      Effect.mapError(() => new Error(`Invalid native owner configuration: ${file}`)),
    );
    const migrationsFolder = path.resolve(directory, config.out);
    const refusal = yield* checkOwnerMigrationFolder(yield* FileSystem.FileSystem, directory, migrationsFolder);
    if (Option.isSome(refusal)) {
      return yield* Effect.fail(new Error(refusal.value));
    }
    const { driver: orm, migrator, pg } = yield* loadModules(file);
    return yield* runNativeSession(new pg.Client(Redacted.value(config.dbCredentials.url)), attempt, (client) =>
      Effect.tryPromise({
        catch: () => new Error(`Native migration failed: ${file}`),
        try: async () =>
          await migrator.migrate(orm.drizzle({ client }), {
            migrationsFolder,
            migrationsSchema: config.migrations.schema,
            migrationsTable: config.migrations.table,
          }),
      }).pipe(
        Effect.flatMap((result) =>
          result === undefined ? Effect.void : Effect.fail(new Error('Drizzle refused migration initialization')),
        ),
      ),
    );
  });
