import { sql } from 'drizzle-orm';
import { Config, Context, Duration, Effect, FileSystem, Option, Path, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { parse } from 'yaml';
import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import {
  applicationCompositionRevision,
  decodeActiveApplicationCompositionSnapshot,
} from './active-application-composition.mts';
import { validateNativeCompositionSourceUrl } from './configure-runtime-composition-source.mts';
import { InitialCutoverProviderError } from './initial-composition-cutover-provider.mts';
import { ZEROPS_PUBLIC_API_URL } from './zerops-public-api.mts';
import {
  DeploymentRecipes,
  Keys,
  MAIN_NAMESPACE,
  MAIN_PROJECT,
  Namespace,
  Project,
  SOURCE,
  Services,
  allowsMainRun,
  inspectInventory,
  matchesDatabase,
  matchesNamespace,
  proofDocument,
} from './greenfield-inventory.mts';
import type { ApplicationComposition } from '../packages/core-runtime/src/modules/application-composition.ts';

const invalid = (reason: string) =>
  new InitialCutoverProviderError({ operation: 'verify', provider: 'inventory', reason });
const fileKey = 'ONTOS_GREENFIELD_PROOF_FILE';
const projectUrl = `${ZEROPS_PUBLIC_API_URL}/project/${MAIN_PROJECT}`;
const EnvFile = Schema.Struct({ envFile: Schema.NonEmptyString });

/** A missing file setting must not silently downgrade MAIN to an unchecked renewal. */
export const greenfieldFile = Effect.gen(function* selectCutover() {
  const [file, project, main, source] = yield* Effect.all([
    Config.option(Config.String(fileKey)),
    Config.option(Config.String('ZEROPS_PROJECT_ID')),
    Config.option(Config.String('MAIN_ZEROPS_PROJECT_ID')),
    Config.option(Config.String(SOURCE)),
  ]);
  const ids = [...Option.toArray(project), ...Option.toArray(main)];
  if (Option.isNone(file)) {
    if (ids.includes(MAIN_PROJECT) || Option.exists(source, (url) => url.includes(`/${MAIN_NAMESPACE}/`))) {
      return yield* invalid('MAIN requires an explicit greenfield proof file');
    }
    return Option.getOrUndefined(file);
  }
  const path = yield* Path.Path;
  if (
    !path.isAbsolute(file.value) ||
    path.normalize(file.value) !== file.value ||
    file.value.split(path.sep).some((segment) => segment.startsWith('.env')) ||
    !ids.length ||
    ids.some((id) => id !== MAIN_PROJECT) ||
    Option.isSome(yield* Config.option(Config.String('ONTOS_INITIAL_COMPOSITION_EXECUTION_INVENTORY_FILE'))) ||
    Option.isSome(yield* Config.option(Config.String('ONTOS_INITIAL_COMPOSITION_CUTOVER_RECEIPT_FILE')))
  ) {
    return yield* invalid(
      'Greenfield requires the isolated MAIN project, a dedicated absolute path and no legacy cutover options',
    );
  }
  return file.value;
});

// Include response decoding inside the error boundary. In particular, never attach the revealed
// provider env-file, schema issues, URLs with passwords or authorization headers to a failure.
const read = <A, I>(url: string, token: Redacted.Redacted, schema: Schema.Codec<A, I>, label: string) =>
  Effect.gen(function* readProvider() {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.bearerToken(Redacted.value(token)),
        HttpClientRequest.setHeader('cache-control', 'no-cache'),
      ),
    );
    if (response.status !== 200) {
      return yield* invalid(label);
    }
    return yield* Schema.decodeUnknownEffect(schema)(yield* response.json);
  }).pipe(
    Effect.timeout(Duration.seconds(20)),
    Effect.mapError(() => invalid(label)),
  );

const NumericId = Schema.String.check(Schema.isPattern(/^\d+$/u));
const Identity = Schema.Struct({
  cluster: NumericId,
  database: Schema.NonEmptyString,
  enrolled: Schema.Boolean,
  installed: Schema.Boolean,
  oid: NumericId,
  user: Schema.NonEmptyString,
});
const databaseIdentity = Effect.gen(function* identifyDatabase() {
  const db = yield* CoreDatabase;
  const [row] = yield* db.executor.execute<typeof Identity.Type>(
    sql`
    select current_database() as database, current_user as "user", d.oid::text as oid,
      (pg_control_system()).system_identifier::text as cluster,
      to_regclass('public.ontos_greenfield_installation') is not null as enrolled,
      to_regclass('core.application_composition_authority') is not null as installed
    from pg_database d where d.datname=current_database() and current_user=session_user
      and exists (select 1 from pg_locks l join pg_stat_activity a on a.pid=l.pid
        where l.database=d.oid and l.locktype='advisory' and l.granted and l.mode='ExclusiveLock'
          and l.objsubid=1 and a.usename=current_user
          and l.classid::bigint=(hashtextextended('ontos.application-composition-publication',0) >> 32 & 4294967295)
          and l.objid::bigint=(hashtextextended('ontos.application-composition-publication',0) & 4294967295))`,
    'objects',
  );
  if (!Schema.is(Identity)(row)) {
    return yield* invalid('Expected the locked native MAIN database');
  }
  return row;
});

// Only the first successful observation can create this singleton. The file is a portable copy of
// its binding, not authority to enrol an initialized database. No IF NOT EXISTS or upsert here.
const enroll = (digest: string) =>
  Effect.gen(function* enrollDatabase() {
    const db = yield* CoreDatabase;
    yield* db.executor.transaction((tx) =>
      Effect.gen(function* recordEmptyInstallation() {
        const [state] = yield* tx.execute<{ empty: boolean }>(
          sql`
      select not exists (select 1 from pg_namespace where nspname not in ('information_schema','public') and left(nspname,3)<>'pg_')
        and not exists (select 1 from pg_class where relnamespace='public'::regnamespace)
        and not exists (select 1 from pg_proc where pronamespace='public'::regnamespace)
        and not exists (select 1 from pg_type where typnamespace='public'::regnamespace)
        and not exists (select 1 from pg_roles where rolname in ('ontos_runtime','party_registry_runtime','assortment_runtime'))
        and not exists (select 1 from pg_stat_activity where datname=current_database() and backend_type='client backend' and usename<>current_user)
        as empty`,
          'objects',
        );
        if (state?.empty !== true) {
          return yield* invalid('Greenfield enrollment requires a pristine database, not just missing authority');
        }
        yield* tx.execute(
          sql`create table public.ontos_greenfield_installation (
      singleton boolean primary key check (singleton), digest text not null, revision text,
      verified_at timestamptz not null default clock_timestamp())`,
          'objects',
        );
        yield* tx.execute(sql`revoke all on public.ontos_greenfield_installation from public`, 'objects');
        return yield* tx.execute(
          sql`insert into public.ontos_greenfield_installation(singleton,digest) values(true,${digest})`,
          'objects',
        );
      }),
    );
  });

const readBinding = Effect.gen(function* readDatabaseBinding() {
  const db = yield* CoreDatabase;
  const rows = yield* db.executor.execute<{ digest: string; revision: string | null }>(
    sql`
    select digest, revision from public.ontos_greenfield_installation g join pg_class c on c.oid=g.tableoid
    where singleton and c.relkind='r' and pg_get_userbyid(c.relowner)=current_user and verified_at<=clock_timestamp()`,
    'objects',
  );
  const [binding] = rows;
  if (
    rows.length !== 1 ||
    !binding ||
    !/^[0-9a-f]{64}$/u.test(binding.digest) ||
    (binding.revision !== null && !/^[0-9a-f]{64}$/u.test(binding.revision))
  ) {
    return yield* invalid('Invalid MAIN installation binding');
  }
  return binding;
});

interface Check {
  readonly environment: string;
  readonly file: string;
  readonly issue?: boolean;
  readonly migrator?: { readonly projectId: string; readonly serviceId: string };
  readonly target?: ApplicationComposition;
}

const installationHistory = (input: Check) =>
  Effect.gen(function* verifyInstallationHistory() {
    const identity = yield* databaseIdentity;
    if (!identity.enrolled && (input.issue !== true || identity.installed)) {
      return yield* invalid('Missing original empty-installation proof');
    }
    const db = yield* CoreDatabase;
    const binding = identity.enrolled ? yield* readBinding : undefined;
    const revision = binding?.revision ?? null;
    const [repository, ref, event] = yield* Effect.all([
      Config.String('GITHUB_REPOSITORY'),
      Config.String('GITHUB_REF'),
      Config.String('GITHUB_EVENT_NAME'),
    ]);
    if (
      !allowsMainRun(repository, ref, event, revision !== null) ||
      (event === 'schedule' &&
        (input.migrator !== undefined || (input.target !== undefined && input.target.revision !== revision)))
    ) {
      return yield* invalid(
        'Only a MAIN push may enroll or replace an installation; schedules may only renew a published revision',
      );
    }
    const authority = identity.installed
      ? yield* db.executor.execute<{ key: string; revision: string }>(
          sql`
      select authority_key as key, revision from core.application_composition_authority`,
          'objects',
        )
      : [];
    const expected = input.target?.revision ?? revision;
    if (
      expected === null
        ? authority.length !== 0
        : authority.length !== 1 || authority[0]?.key !== 'active' || authority[0].revision !== expected
    ) {
      return yield* invalid('MAIN database authority disagrees with its installation history');
    }
    return { binding, identity, revision };
  });

const observeInstallation = (input: Check, identity: typeof Identity.Type, source: string) =>
  Effect.gen(function* observeMainServices() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const yaml = yield* fs.readFileString(path.resolve(import.meta.dirname, '..', 'zerops.yaml'));
    const recipes = yield* Effect.try(() => Schema.decodeUnknownEffect(DeploymentRecipes)(parse(yaml))).pipe(
      Effect.flatten,
      Effect.mapError(() => invalid('Invalid MAIN deployment recipes')),
    );
    const zerops = yield* Config.Redacted('ZEROPS_TOKEN');
    yield* read(projectUrl, zerops, Project, 'Expected the active tagged OntOS - PROD project');
    const inventory = yield* read(
      `${projectUrl}/service-stack?isSystem=false&limit=100`,
      zerops,
      Services,
      'Invalid MAIN service inventory',
    );
    const admin = yield* Config.Redacted('DATABASE_ADMIN_URL');
    const runtime = yield* Config.Redacted('DATABASE_URL');
    // Only the pinned db18 service may be revealed. Other service secrets are neither needed nor requested.
    const matched = yield* read(
      `${projectUrl}/env-file?name=db18&overrideEnvIsolation=service&userOnly=false&reveal=true`,
      zerops,
      EnvFile,
      'MAIN db18 identity unavailable',
    ).pipe(
      Effect.flatMap(({ envFile }) =>
        Effect.try({
          catch: () => invalid('Invalid MAIN database identity'),
          try: () =>
            matchesDatabase(
              envFile,
              new URL(Redacted.value(admin)),
              new URL(Redacted.value(runtime)),
              identity.database,
              identity.user,
            ),
        }),
      ),
    );
    if (!matched) {
      return yield* invalid('Database configuration does not identify MAIN db18');
    }
    const { envFile } = yield* read(
      `${projectUrl}/env-file?name=&overrideEnvIsolation=none&userOnly=false&reveal=false`,
      zerops,
      EnvFile,
      'MAIN project environment unavailable',
    );
    const services = inspectInventory({
      ...input,
      env: envFile,
      fresh: !identity.enrolled,
      inventory,
      recipes,
      source,
    });
    if (services === undefined) {
      return yield* invalid('MAIN database, placement or service lifecycle differs from the isolated installation');
    }
    return proofDocument(identity, source, services);
  });

const verifyStorage = <E, R>(
  namespaceUrl: string,
  source: string,
  revision: string | null,
  readPointer: Effect.Effect<Option.Option<string>, E, R>,
) =>
  Effect.gen(function* verifyMainStorage() {
    const cloudflare = yield* Config.Redacted('CLOUDFLARE_API_TOKEN');
    const namespace = yield* read(namespaceUrl, cloudflare, Namespace, 'MAIN namespace could not be verified');
    const keys = yield* read(
      `${namespaceUrl}/keys?limit=10`,
      cloudflare,
      Keys,
      'MAIN key inventory could not be verified',
    );
    if (!matchesNamespace(source, namespace, keys, revision !== null)) {
      return yield* invalid('Unexpected MAIN namespace or keys');
    }
    const pointer = yield* readPointer;
    if (Option.isNone(pointer)) {
      if (revision !== null) {
        return yield* invalid('Published MAIN pointer disappeared');
      }
    } else {
      if (revision === null) {
        return yield* invalid('Fresh MAIN requires an absent provider pointer');
      }
      const { composition } = yield* decodeActiveApplicationCompositionSnapshot(pointer.value);
      if (composition.revision !== revision || applicationCompositionRevision(composition) !== revision) {
        return yield* invalid('MAIN pointer does not match the last committed authority');
      }
    }
    return yield* Effect.void;
  });

/** All callers run inside the native publication session lock. During promotion the transaction
 * already sees the NEW authority; the last committed binding must still identify the OLD KV value. */
export const verifyGreenfield = <E, R>(input: Check, readPointer: Effect.Effect<Option.Option<string>, E, R>) =>
  Effect.gen(function* verifyMainInstallation() {
    if (input.environment !== 'production') {
      return yield* invalid('Greenfield is production-only');
    }
    const source = yield* Config.String(SOURCE).pipe(Effect.flatMap(validateNativeCompositionSourceUrl));
    const account = yield* Config.String('CLOUDFLARE_ACCOUNT_ID');
    const namespaceUrl = `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${MAIN_NAMESPACE}`;
    if (
      source !== `${namespaceUrl}/values/active` ||
      Option.exists(yield* Config.option(Config.String('MAIN_COMPOSITION_URL')), (configured) => configured !== source)
    ) {
      return yield* invalid('Expected the dedicated MAIN composition namespace');
    }
    const { binding, identity, revision } = yield* installationHistory(input);
    const proof = yield* observeInstallation(input, identity, source);
    if (binding !== undefined && binding.digest !== proof.digest) {
      return yield* invalid('MAIN database or provider identities changed since enrollment');
    }
    yield* verifyStorage(namespaceUrl, source, revision, readPointer);
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(input.file);
    if (exists) {
      const stat = yield* fs.stat(input.file);
      if (
        !binding ||
        stat.type !== 'File' ||
        stat.size !== BigInt(Buffer.byteLength(proof.document)) ||
        (yield* fs.readFileString(input.file)) !== proof.document
      ) {
        return yield* invalid('Greenfield proof file does not match the native enrollment');
      }
    } else if (input.issue === true) {
      if (binding === undefined) {
        yield* enroll(proof.digest);
      }
      yield* fs.writeFileString(input.file, proof.document, { flag: 'wx', mode: 0o600 });
    } else {
      return yield* invalid('The bound greenfield proof file is required');
    }
    if (input.target && revision !== input.target.revision) {
      const db = yield* CoreDatabase;
      // This write rolls back with Core on provider failure. Never advance on an unlocked renewal.
      if (Option.isNone(Context.getOption(yield* Effect.context(), db.executor.$client.transactionService))) {
        return yield* invalid('MAIN promotion requires the native authority transaction');
      }
      const changed = yield* db.executor.execute<{ singleton: boolean }>(
        sql`
        update public.ontos_greenfield_installation set revision=${input.target.revision}
        where singleton and digest=${proof.digest} and revision is not distinct from ${revision} returning singleton`,
        'objects',
      );
      if (changed.length !== 1) {
        return yield* invalid('MAIN installation binding changed during promotion');
      }
    }
    return yield* Effect.void;
  });
