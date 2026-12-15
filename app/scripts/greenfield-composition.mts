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
  decodeEnrolledPlacement,
  inspectEnrolledInventory,
  inspectInventory,
  matchesDatabase,
  matchesNamespace,
  proofDocument,
} from './greenfield-inventory.mts';
import {
  ApplicationCompositionSchema,
  canonicalizeApplicationComposition,
} from '../packages/core-runtime/src/modules/application-composition.ts';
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
const enroll = ({ digest, document }: ReturnType<typeof proofDocument>) =>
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
      singleton boolean primary key check (singleton), digest text not null, document text not null, revision text,
      pending_run text, pending_sha text, pending_target text, progress text,
      verified_at timestamptz not null default clock_timestamp())`,
          'objects',
        );
        yield* tx.execute(sql`revoke all on public.ontos_greenfield_installation from public`, 'objects');
        return yield* tx.execute(
          sql`insert into public.ontos_greenfield_installation(singleton,digest,document) values(true,${digest},${document})`,
          'objects',
        );
      }),
    );
  });

interface Binding extends Record<string, unknown> {
  digest: string;
  document: string;
  pendingRun: string | null;
  pendingSha: string | null;
  pendingTarget: string | null;
  progress: string | null;
  revision: string | null;
}

const readBinding = Effect.gen(function* readDatabaseBinding() {
  const db = yield* CoreDatabase;
  const rows = yield* db.executor.execute<Binding>(
    sql`
    select digest, document, revision, progress, pending_run as "pendingRun", pending_sha as "pendingSha", pending_target as "pendingTarget"
    from public.ontos_greenfield_installation g join pg_class c on c.oid=g.tableoid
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

export interface GreenfieldPublication {
  readonly baselineRevision: string | null;
  readonly target: ApplicationComposition;
}

// Receipts are private release evidence, never workflow artifacts. The admin-owned singleton
// survives a lost runner. Only the same push can restore it, under the publication lock.
const Progress = Schema.Struct({
  baselineRevision: Schema.toEncoded(Schema.OptionFromNullOr(ApplicationCompositionSchema.fields.revision)),
  files: Schema.Record(Schema.String, Schema.Unknown),
  run: NumericId,
  sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  target: ApplicationCompositionSchema,
});
const decodeProgress = Schema.decodeUnknownEffect(Schema.fromJsonString(Progress), { onExcessProperty: 'error' });

/** Called inside the installer's guarded publication lock after a witnessed readback. */
export const saveGreenfieldProgress = (file: string, encoded: string) =>
  Effect.gen(function* saveProgress() {
    const progress = yield* decodeProgress(encoded);
    const [run, sha, event] = yield* Effect.all([
      Config.String('GITHUB_RUN_ID'),
      Config.String('GITHUB_SHA'),
      Config.String('GITHUB_EVENT_NAME'),
    ]);
    const binding = yield* readBinding;
    const fs = yield* FileSystem.FileSystem;
    if (
      event !== 'push' ||
      progress.run !== run ||
      progress.sha !== sha ||
      progress.baselineRevision !== binding.revision ||
      applicationCompositionRevision(progress.target) !== progress.target.revision ||
      binding.document !== (yield* fs.readFileString(file))
    ) {
      return yield* invalid('MAIN progress must belong to this installation and push');
    }
    const db = yield* CoreDatabase;
    const changed = yield* db.executor.execute<{ singleton: boolean }>(
      sql`
      update public.ontos_greenfield_installation set progress=${encoded}
      where singleton and digest=${binding.digest} and revision is not distinct from ${binding.revision}
      and progress is not distinct from ${binding.progress} returning singleton`,
      'objects',
    );
    if (changed.length !== 1) {
      return yield* invalid('MAIN enrollment changed during installation');
    }
    return yield* Effect.void;
  });

interface Check {
  readonly environment: string;
  readonly file: string;
  readonly issue?: boolean;
  readonly migrator?: { readonly projectId: string; readonly serviceId: string };
  readonly publication?: GreenfieldPublication & { readonly phase: 'cutover' | 'provider' };
}

const installationHistory = (input: Check) =>
  Effect.gen(function* verifyInstallationHistory() {
    const identity = yield* databaseIdentity;
    if (!identity.enrolled && (input.issue !== true || identity.installed || input.publication !== undefined)) {
      return yield* invalid('Missing original empty-installation proof');
    }
    const db = yield* CoreDatabase;
    const binding = identity.enrolled ? yield* readBinding : undefined;
    const revision = binding ? binding.revision : null;
    const { publication } = input;
    const [repository, ref, event] = yield* Effect.all([
      Config.String('GITHUB_REPOSITORY'),
      Config.String('GITHUB_REF'),
      Config.String('GITHUB_EVENT_NAME'),
    ]);
    if (
      !allowsMainRun(repository, ref, event, revision !== null) ||
      (event === 'schedule' &&
        (input.migrator !== undefined || (publication && publication.target.revision !== revision)))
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
    const expected = publication?.phase === 'provider' ? publication.target.revision : revision;
    if (
      expected === null
        ? authority.length !== 0
        : authority.length !== 1 || authority[0]?.key !== 'active' || authority[0].revision !== expected
    ) {
      return yield* invalid('MAIN database authority disagrees with its installation history');
    }
    return { binding, event, identity, revision };
  });

const enrollmentRecipes = Effect.gen(function* readEnrollmentRecipes() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const yaml = yield* fs.readFileString(path.resolve(import.meta.dirname, '..', 'zerops.yaml'));
  return yield* Effect.try(() => Schema.decodeUnknownEffect(DeploymentRecipes)(parse(yaml))).pipe(
    Effect.flatten,
    Effect.mapError(() => invalid('Invalid MAIN deployment recipes')),
  );
});

const observeInstallation = (
  input: Check,
  identity: typeof Identity.Type,
  source: string,
  renewal: Binding | undefined,
  target: ApplicationComposition | undefined,
) =>
  Effect.gen(function* observeMainServices() {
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
    const fleet = { ...input, env: envFile, inventory, source, ...(target && { target }) };
    const placement = renewal && decodeEnrolledPlacement(renewal.document);
    if (renewal && !placement) {
      return yield* invalid('Invalid MAIN enrollment document');
    }
    const services = placement
      ? inspectEnrolledInventory({ ...fleet, placement })
      : inspectInventory({ ...fleet, fresh: !identity.enrolled, recipes: yield* enrollmentRecipes });
    if (services === undefined) {
      return yield* invalid('MAIN database, placement or service lifecycle differs from the isolated installation');
    }
    return proofDocument(identity, source, services);
  });

interface Promotion extends GreenfieldPublication {
  readonly frozen: boolean;
  readonly phase: 'cutover' | 'provider';
  readonly run: string;
  readonly sha: string;
}

// A cutover sees committed B. Only after observing B in both stores may it freeze this push
// outside the Core transaction. A rollback then leaves the witness intact, even for B = null.
const promotionWitness = (publication: Check['publication'], binding: Binding | undefined) =>
  Effect.gen(function* identifyPromotion() {
    if (!publication || !binding || publication.target.revision === binding.revision) {
      return Option.none<Promotion>();
    }
    const [run, sha] = yield* Effect.all([Config.String('GITHUB_RUN_ID'), Config.String('GITHUB_SHA')]);
    const { baselineRevision, target } = publication;
    if (
      !/^[1-9]\d*$/u.test(run) ||
      !/^[a-f0-9]{40}$/u.test(sha) ||
      baselineRevision !== binding.revision ||
      applicationCompositionRevision(target) !== target.revision
    ) {
      return yield* invalid('MAIN promotion requires the captured baseline and canonical push target');
    }
    const frozen = binding.pendingRun === run;
    if (frozen && (binding.pendingSha !== sha || binding.pendingTarget !== target.revision)) {
      return yield* invalid('MAIN push differs from its frozen promotion');
    }
    if (!frozen && publication.phase === 'provider') {
      return yield* invalid('MAIN promotion requires a locked cutover witness');
    }
    return Option.some({ ...publication, frozen, run, sha });
  });

const recoverProgress = (input: Check, event: string, binding: Binding | undefined) =>
  Effect.gen(function* restorePush() {
    const none = { encoded: null, pending: Option.none<Promotion>(), target: input.publication?.target };
    if (!binding || binding.progress === null || input.issue !== true || event !== 'push' || input.publication) {
      return none;
    }
    const progress = yield* decodeProgress(binding.progress);
    if (progress.run !== (yield* Config.String('GITHUB_RUN_ID'))) {
      return none;
    }
    if (
      progress.sha !== (yield* Config.String('GITHUB_SHA')) ||
      progress.baselineRevision !== binding.revision ||
      applicationCompositionRevision(progress.target) !== progress.target.revision
    ) {
      return yield* invalid('MAIN recovery requires the original push, baseline and canonical target');
    }
    // Only the final ordered receipt can accompany an interrupted publication. A partial
    // installation may resume at B, but is never evidence for accepting an advanced KV.
    const target = Object.hasOwn(progress.files, 'shell-super-app.receipt') ? progress.target : undefined;
    const pending =
      target && binding.pendingRun === progress.run
        ? yield* promotionWitness({ baselineRevision: binding.revision, phase: 'cutover', target }, binding)
        : Option.none<Promotion>();
    return { encoded: binding.progress, pending, target };
  });

const verifyStorage = <E, R>(
  namespaceUrl: string,
  source: string,
  revision: string | null,
  promotion: Promotion | undefined,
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
    const pointer = yield* readPointer;
    if (!matchesNamespace(source, namespace, keys, Option.isSome(pointer))) {
      return yield* invalid('Unexpected MAIN namespace or keys');
    }
    if (Option.isNone(pointer)) {
      if (revision !== null) {
        return yield* invalid('Published MAIN pointer disappeared');
      }
      return Option.none<ApplicationComposition>();
    }
    const { composition } = yield* decodeActiveApplicationCompositionSnapshot(pointer.value);
    if (
      applicationCompositionRevision(composition) !== composition.revision ||
      (composition.revision !== revision &&
        (promotion?.frozen !== true ||
          canonicalizeApplicationComposition(composition) !== canonicalizeApplicationComposition(promotion.target)))
    ) {
      return yield* invalid('MAIN pointer does not match the committed authority or this push’s frozen target');
    }
    return Option.some(composition);
  });

const recordPromotion = (promotion: Promotion, digest: string) =>
  Effect.gen(function* recordMainPromotion() {
    const { baselineRevision, phase, run, sha, target } = promotion;
    if (phase === 'cutover' && promotion.frozen) {
      return yield* Effect.void;
    }
    const db = yield* CoreDatabase;
    const inTransaction = Option.isSome(
      Context.getOption(yield* Effect.context(), db.executor.$client.transactionService),
    );
    if (inTransaction !== (phase === 'provider')) {
      return yield* invalid('Only the native authority transaction may advance the MAIN binding');
    }
    const change =
      phase === 'cutover'
        ? sql`set pending_run=${run}, pending_sha=${sha}, pending_target=${target.revision} where pending_run is distinct from ${run}`
        : sql`set revision=${target.revision}, pending_run=null, pending_sha=null, pending_target=null, progress=null
          where pending_run=${run} and pending_sha=${sha} and pending_target=${target.revision}`;
    const changed = yield* db.executor.execute<{ singleton: boolean }>(
      sql`update public.ontos_greenfield_installation ${change}
        and singleton and digest=${digest} and revision is not distinct from ${baselineRevision} returning singleton`,
      'objects',
    );
    if (changed.length !== 1) {
      return yield* invalid('MAIN installation binding changed during promotion');
    }
    return yield* Effect.void;
  });

/** All callers run inside the native publication session lock. */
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
    const { binding, event, identity, revision } = yield* installationHistory(input);
    const promotion = Option.getOrUndefined(yield* promotionWitness(input.publication, binding));
    const recovery = yield* recoverProgress(input, event, binding);
    const approved = yield* verifyStorage(
      namespaceUrl,
      source,
      revision,
      promotion ?? Option.getOrUndefined(recovery.pending),
      readPointer,
    );
    const target = event === 'schedule' ? Option.getOrUndefined(approved) : recovery.target;
    const proof = yield* observeInstallation(
      input,
      identity,
      source,
      event === 'schedule' ? binding : undefined,
      target,
    );
    if (binding && (binding.digest !== proof.digest || binding.document !== proof.document)) {
      return yield* invalid('MAIN database or provider identities changed since enrollment');
    }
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
        yield* enroll(proof);
      }
      yield* fs.writeFileString(input.file, proof.document, { flag: 'wx', mode: 0o600 });
    } else {
      return yield* invalid('The bound greenfield proof file is required');
    }
    if (recovery.encoded !== null) {
      yield* fs.writeFileString(`${input.file}.resume`, recovery.encoded, { flag: 'wx', mode: 0o600 });
    }
    if (promotion) {
      yield* recordPromotion(promotion, proof.digest);
    }
    return yield* Effect.void;
  });
