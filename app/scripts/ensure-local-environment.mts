#!/usr/bin/env node
import { Cause, Config, Effect, Exit, FileSystem, Option, Path, Redacted, Schema } from 'effect';

import { APP_ENV_PATH } from '../packages/core-runtime/src/environment/workspace-environment.ts';
import {
  localDatabaseIdentityValues,
  localModuleValues,
  localPublicClientValues,
  localSpiceDbValues,
  localStorefrontValues,
} from './local-environment-values.mts';
import { LocalSpicedbTlsLive, ensureLocalSpicedbTls } from './local-spicedb-tls.mts';

const ShellIdSchema = Schema.String.pipe(Schema.brand('ShellId'));
const TopologySchema = Schema.fromJsonString(
  Schema.Struct({
    shell: Schema.Struct({
      id: ShellIdSchema,
    }),
  }),
);
const LocalOverlaySchema = Schema.fromJsonString(
  Schema.Struct({
    apis: Schema.Struct({
      'commerce-customer-context': Schema.String,
      'party-registry': Schema.String,
      'price-group-catalog': Schema.String,
    }),
    ports: Schema.Record(Schema.String, Schema.Number),
  }),
);
const PublicClientTopologySchema = Schema.Struct({
  commerceCustomerContextApiBaseUrl: Schema.String,
  partyRegistryApiBaseUrl: Schema.String,
  priceGroupCatalogApiBaseUrl: Schema.String,
  shellId: ShellIdSchema,
  shellPort: Schema.Number,
});

const optionalTrimmedString = (name: string) => Config.option(Config.schema(Schema.Trim, name));
const LocalEnvironmentOverrides = Config.all({
  grpcPort: optionalTrimmedString('LOCAL_SPICEDB_GRPC_PORT'),
  httpPort: optionalTrimmedString('LOCAL_SPICEDB_HTTP_PORT'),
  preSharedKey: Config.option(
    Config.schema(
      Schema.RedactedFromValue(Schema.Trim, {
        label: 'LOCAL_SPICEDB_PRESHARED_KEY',
      }),
      'LOCAL_SPICEDB_PRESHARED_KEY',
    ),
  ),
});

const nonEmptyValue = (value: Option.Option<string>): string | undefined =>
  value.pipe(
    Option.filter((candidate) => candidate.length > 0),
    Option.getOrUndefined,
  );

const nonEmptyRedactedValue = (value: Option.Option<Redacted.Redacted>): Redacted.Redacted | undefined =>
  value.pipe(
    Option.filter((candidate) => Redacted.value(candidate).length > 0),
    Option.getOrUndefined,
  );

const main = Effect.gen(function* ensureLocalEnvironment() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const topologyPath = yield* path.fromFileUrl(new URL('../topology/reference-topology.json', import.meta.url));
  const overlayPath = yield* path.fromFileUrl(new URL('../topology/local-overlays/development.json', import.meta.url));
  const [original, topologySource, overlaySource, overrides, certificate] = yield* Effect.all([
    fileSystem.readFileString(APP_ENV_PATH, 'utf-8'),
    fileSystem.readFileString(topologyPath, 'utf-8'),
    fileSystem.readFileString(overlayPath, 'utf-8'),
    LocalEnvironmentOverrides,
    ensureLocalSpicedbTls,
  ]);
  const topology = yield* Schema.decodeUnknownEffect(TopologySchema)(topologySource);
  const overlay = yield* Schema.decodeUnknownEffect(LocalOverlaySchema)(overlaySource);
  const lines = original.replaceAll('\r\n', '\n').split('\n');
  const shellId = topology.shell.id;
  const publicClientTopology = yield* Schema.decodeUnknownEffect(PublicClientTopologySchema)({
    commerceCustomerContextApiBaseUrl: overlay.apis['commerce-customer-context'],
    partyRegistryApiBaseUrl: overlay.apis['party-registry'],
    priceGroupCatalogApiBaseUrl: overlay.apis['price-group-catalog'],
    shellId,
    shellPort: overlay.ports[shellId],
  });
  const remaining = new Map(
    Object.entries({
      // Only missing identity URLs are returned, so the replacement below never rewrites one.
      ...(yield* localDatabaseIdentityValues(lines)),
      ...localModuleValues(lines),
      ...localStorefrontValues(lines),
      ...localPublicClientValues(lines, publicClientTopology),
      ...localSpiceDbValues(
        lines,
        {
          grpcPort: nonEmptyValue(overrides.grpcPort),
          httpPort: nonEmptyValue(overrides.httpPort),
          preSharedKey: nonEmptyRedactedValue(overrides.preSharedKey),
        },
        certificate,
      ),
    }),
  );
  const updated = lines.map((line) => {
    const match = /^(?<key>[A-Z][A-Z0-9_]*)=/u.exec(line);
    const key = match?.groups?.['key'];
    if (key === undefined || !remaining.has(key)) {
      return line;
    }
    const value = remaining.get(key);
    remaining.delete(key);
    return `${key}=${value}`;
  });

  while (updated.at(-1) === '') {
    updated.pop();
  }
  if (remaining.size > 0) {
    updated.push('', '# Development-only local service values.');
    for (const [key, value] of remaining) {
      updated.push(`${key}=${value}`);
    }
  }

  const temporaryPath = `${APP_ENV_PATH}.tmp-${process.pid}`;
  yield* fileSystem.writeFileString(temporaryPath, `${updated.join('\n')}\n`, {
    mode: 0o600,
  });
  yield* fileSystem.rename(temporaryPath, APP_ENV_PATH);
  console.log(`Updated the canonical local environment at ${APP_ENV_PATH}`);
});

const exit = await Effect.runPromiseExit(
  main.pipe(
    Effect.tapCause((cause) => Effect.logError(Cause.pretty(cause))),
    Effect.provide(LocalSpicedbTlsLive),
  ),
);
if (Exit.isFailure(exit)) {
  process.exitCode = 1;
}
