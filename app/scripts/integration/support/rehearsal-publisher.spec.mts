import { OntosModuleDeploymentContractSchema } from '@app/core-runtime/modules/manifest';
import { HttpServer, HttpServerResponse } from 'effect/http';
import { NodeHttpServer, NodeRuntime } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Config, Context, Effect, FileSystem, Layer, Option, Schedule, Schema } from 'effect';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  publishApplicationCompositionAuthoritySnapshot,
} from '../../application-composition-authority-publication.mts';
import { ApplicationCompositionLegacyOwnersLive } from '../../application-composition-legacy-owners.mts';
import { makeCompositionPointer, writeAndHold } from '../../zerops/app-host.mts';
import { nativeHttpScenario } from './native-http-platform.mts';
import { buildProductWorker, encodeProductComposition, productComposition } from './symmy-c14-product-runtime.mts';

const run = Effect.gen(function* publisher() {
  const mode = yield* Config.schema(Schema.Literals(['demo', 'drain']), 'REHEARSAL_MODE');
  const dir = yield* Config.String('REHEARSAL_STEP');
  const fs = yield* FileSystem.FileSystem;
  const admin = yield* PgClient.make({ url: yield* Config.Redacted('DATABASE_ADMIN_URL') });
  const [identity] = yield* admin<{ name: string }>`select current_database() as name`;
  if (identity?.name.startsWith('ontos_test_party_gateway_') !== true) {
    return yield* Effect.die('Expected a local gateway clone');
  }
  const backends = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
  )(yield* fs.readFileString(`${dir}/backends`));
  if (!(yield* fs.exists(`${dir}/snapshot`))) {
    const { contracts, snapshot } = yield* productComposition(backends, backends['tax'] === undefined ? [] : ['tax']);
    yield* fs.writeFileString(
      `${dir}/contracts`,
      yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)))(contracts),
    );
    const contract = contracts.find(({ deployment }) => deployment.appId === 'symmy-integration');
    if (!contract) {
      return yield* Effect.die('Missing Symmy contract');
    }
    yield* fs.writeFileString(`${dir}/artifact`, yield* buildProductWorker(contract));
    yield* fs.writeFileString(`${dir}/snapshot`, yield* encodeProductComposition(snapshot));
  }
  const snapshot = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    yield* fs.readFileString(`${dir}/snapshot`),
  );
  const pointer = yield* makeCompositionPointer(
    admin<{
      activatedAtMicros: string;
      phase: string;
      revision: string;
      validUntilMillis: number;
    }>`select phase,revision,(extract(epoch from revision_activated_at)*1000000)::bigint::text as "activatedAtMicros",(extract(epoch from valid_until)*1000)::double precision as "validUntilMillis" from core.application_composition_authority`,
  );
  const announce = (key: string, value: string) =>
    fs
      .writeFileString(`${dir}/${key}.tmp`, value)
      .pipe(Effect.andThen(fs.rename(`${dir}/${key}.tmp`, `${dir}/${key}`)));
  yield* announce('ready', snapshot.composition.revision);
  yield* fs
    .exists(`${dir}/go`)
    .pipe(Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: Boolean }), Effect.timeout('2 minutes'));
  const candidate = (yield* fs.exists(`${dir}/corrupt`))
    ? { ...snapshot, composition: { ...snapshot.composition, revision: '0'.repeat(64) } }
    : snapshot;
  yield* writeAndHold(pointer, candidate, (journal) =>
    publishApplicationCompositionAuthoritySnapshot(candidate, journal, Effect.void, mode),
  );
  const encoded = yield* pointer.load;
  if (Option.isNone(encoded)) {
    return yield* Effect.die('Publication returned without an approved pointer');
  }
  const source = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  if (!Schema.is(Schema.Struct({ port: Schema.Int }))(source.address)) {
    return yield* Effect.die('Missing native pointer port');
  }
  yield* source.serve(
    pointer.load.pipe(
      Effect.map((value) =>
        Option.isSome(value)
          ? HttpServerResponse.text(value.value, { contentType: 'application/json' })
          : HttpServerResponse.empty({ status: 503 }),
      ),
      Effect.orDie,
    ),
  );
  yield* announce('published', `http://127.0.0.1:${source.address.port}/composition`);
  return yield* Effect.never;
});
const services = Layer.merge(
  ApplicationCompositionAuthorityAdminDatabaseLive,
  ApplicationCompositionLegacyOwnersLive,
).pipe(Layer.provideMerge(nativeHttpScenario));
NodeRuntime.runMain(run.pipe(Effect.scoped, Effect.provide(services)));
