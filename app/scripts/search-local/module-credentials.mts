import { NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Clock, Console, Effect, FileSystem, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from '../application-composition-authority-publication.mts';
import { LOCAL_DEVELOPMENT_CONTEXT, loadRootConfiguration } from '../initialize-local-development.mts';
import { signIn } from './session.mts';

/*
 * Module credentials for a local search run (DEPLOYMENT.md "Module credentials and bindings"). Local development sets
 * `ONTOS_GATEWAY_MODULE_BINDINGS=[]`, so every module-to-module call fails closed. `issue` does, as the local owner
 * through the Shell, what the operator does before a deploy: one service Principal per module and one managed API key
 * for it; the keys go to a JSON file outside the repository. Each owner process then runs with its key as
 * `ONTOS_GATEWAY_MODULE_API_KEY` (the combined outbox host with `ONTOS_GATEWAY_MODULE_API_KEY_<UNIT>`). `bindings`
 * prints the Shell's `ONTOS_GATEWAY_MODULE_BINDINGS` for the composition the local composition server serves now: a
 * binding attests the module's app, build marker and composition revision, so it is computed after the composition is
 * published and the Shell is restarted with it.
 */

const AppIdSchema = Schema.String.pipe(Schema.brand('AppId'));
const ProviderKeyIdSchema = Schema.String.pipe(Schema.brand('ProviderKeyId'));

const IssuedSchema = Schema.Struct({
  modules: Schema.Array(
    Schema.Struct({
      appId: AppIdSchema,
      providerKeyId: ProviderKeyIdSchema,
      secret: Schema.RedactedFromValue(Schema.String, { label: 'module credential' }),
      unit: Schema.String,
    }),
  ),
});
const IssuedJson = Schema.fromJsonString(IssuedSchema);

const CompositionSchema = Schema.Struct({
  composition: Schema.Struct({
    modules: Schema.Array(
      Schema.Struct({ deployment: Schema.Struct({ appId: AppIdSchema, buildMarker: Schema.String }) }),
    ),
    revision: Schema.String,
  }),
});

/** The Shell's `ONTOS_GATEWAY_MODULE_BINDINGS` value. */
const BindingsJson = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      compositionRevision: Schema.String,
      providerKeyId: ProviderKeyIdSchema,
      sourceAppId: AppIdSchema,
      sourceBuildMarker: Schema.String,
    }),
  ),
);

/** The environment-variable suffix of a unit: `party-registry` is `PARTY_REGISTRY`. */
const unitOf = (appId: string) => appId.toUpperCase().replaceAll('-', '_');

class ModuleCredentialError extends Schema.TaggedError<ModuleCredentialError>()('ModuleCredentialError', {
  reason: Schema.String,
}) {}

const providerKeyIdOf = (name: string) =>
  Effect.gen(function* providerKeyId() {
    const { executor } = yield* CoreDatabase;
    const rows = yield* executor.execute<{ readonly id: string }>(
      sql`select id from auth.apikey where name = ${name} order by created_at desc limit 1`,
      'objects',
    );
    const [row] = rows;
    return row === undefined
      ? yield* new ModuleCredentialError({ reason: `no provider key named ${name}` })
      : ProviderKeyIdSchema.make(row.id);
  });

const issue = (modules: readonly string[], out: string) =>
  Effect.gen(function* issueModuleCredentials() {
    const configuration = yield* loadRootConfiguration();
    const session = yield* signIn('environment', configuration.authBaseUrl, {
      email: configuration.email,
      legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
      password: configuration.password,
    });
    const nonce = (yield* Clock.currentTimeMillis).toString(36);
    const issued = yield* Effect.forEach(
      modules,
      (appId) =>
        Effect.gen(function* issueOne() {
          const principal = yield* session.client.identity.createNonHumanPrincipal({
            headers: { 'idempotency-key': `module-credential:${appId}:${nonce}` },
            payload: { displayName: `Module ${appId}`, kind: 'service' },
          });
          if (principal.principalId === undefined) {
            return yield* new ModuleCredentialError({ reason: `no principal for ${appId}` });
          }
          // Better Auth key names are at most 32 characters; the nonce keeps a rerun's key distinct.
          const name = `m-${appId.slice(0, 22)}-${nonce.slice(-6)}`;
          const key = yield* session.client.identity.issueManagedApiKey({
            headers: { 'idempotency-key': `module-key:${appId}:${nonce}` },
            payload: { name, principalId: principal.principalId },
          });
          return {
            appId: AppIdSchema.make(appId),
            providerKeyId: yield* providerKeyIdOf(name),
            secret: key.secret,
            unit: unitOf(appId),
          };
        }),
      { concurrency: 1 },
    );
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(out, yield* Schema.encodeEffect(IssuedJson)({ modules: issued }), {
      mode: 0o600,
    });
    yield* Console.log(`Issued ${String(issued.length)} module credentials into ${out}`);
  });

const bindings = (input: string, compositionUrl: string) =>
  Effect.gen(function* printBindings() {
    const fileSystem = yield* FileSystem.FileSystem;
    const { modules } = yield* Schema.decodeUnknownEffect(IssuedJson)(yield* fileSystem.readFileString(input));
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const response = yield* client.get(compositionUrl);
    const { composition } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CompositionSchema))(
      yield* response.text,
    );
    const markers = new Map(composition.modules.map(({ deployment }) => [deployment.appId, deployment.buildMarker]));
    const bound = modules.flatMap(({ appId, providerKeyId }) => {
      const sourceBuildMarker = markers.get(appId);
      return sourceBuildMarker === undefined
        ? []
        : [{ compositionRevision: composition.revision, providerKeyId, sourceAppId: appId, sourceBuildMarker }];
    });
    yield* Console.log(yield* Schema.encodeEffect(BindingsJson)(bound));
  });

const issueCommand = Command.make(
  'issue',
  {
    modules: Flag.String('modules').pipe(Flag.withDescription('Comma-separated topology app ids')),
    out: Flag.String('out').pipe(Flag.withDescription('Where the issued keys are written (outside the repository)')),
  },
  ({ modules, out }) =>
    issue(
      modules.split(',').filter((module) => module.length > 0),
      out,
    ),
);

const bindingsCommand = Command.make(
  'bindings',
  {
    compositionUrl: Flag.String('composition-url').pipe(Flag.withDefault('http://127.0.0.1:6041/active')),
    input: Flag.String('in'),
  },
  ({ compositionUrl, input }) => bindings(input, compositionUrl),
);

const cli = Command.make('search-local-module-credentials').pipe(
  Command.withSubcommands([issueCommand, bindingsCommand]),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  await Effect.runPromise(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.provide(
        Layer.mergeAll(ApplicationCompositionAuthorityAdminDatabaseLive, FetchHttpClient.layer, NodeServices.layer),
      ),
    ),
  );
}
