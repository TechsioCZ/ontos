import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const root = path.resolve(import.meta.dirname, '../..');
const spiceDbImagePattern = /authzed\/spicedb:v\d+\.\d+\.\d+@sha256:[a-f0-9]{64}/gu;
const RenovateSchema = Schema.fromJsonString(
  Schema.Struct({
    customManagers: Schema.Array(
      Schema.Struct({
        datasourceTemplate: Schema.String,
        depNameTemplate: Schema.optional(Schema.String),
        managerFilePatterns: Schema.Array(Schema.String),
        matchStrings: Schema.Array(Schema.String),
      }),
    ),
    ignoreUnstable: Schema.Boolean,
    minimumReleaseAge: Schema.String,
    packageRules: Schema.Array(
      Schema.Struct({
        dependencyDashboardApproval: Schema.optional(Schema.Boolean),
        matchUpdateTypes: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  }),
);

type RenovateConfiguration = typeof RenovateSchema.Type;
type RenovateManager = RenovateConfiguration['customManagers'][number];

const extractVersions = (source: string, manager: RenovateManager, dependency: string) =>
  manager.matchStrings.flatMap((pattern) =>
    [...source.matchAll(new RegExp(pattern, 'gu'))]
      .filter((match) => (match.groups?.['depName'] ?? manager.depNameTemplate) === dependency)
      .map((match) => match.groups?.['currentValue']),
  );

const extractExternalPin = Effect.fn('extractExternalPin')(function* extractPin(
  config: RenovateConfiguration,
  file: string,
  datasource: string,
  dependency: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(path.join(root, '..', file));
  return config.customManagers
    .filter((manager) => manager.datasourceTemplate === datasource)
    .filter((manager) =>
      manager.managerFilePatterns.some((pattern) => new RegExp(pattern.slice(1, -1), 'u').test(file)),
    )
    .flatMap((manager) => extractVersions(source, manager, dependency));
});

it.effect('uses the same exact SpiceDB image for development, migration and serving', () =>
  Effect.gen(function* imageParity() {
    const fs = yield* FileSystem.FileSystem;
    const images = yield* Effect.all(
      ['docker-compose.yml', 'zerops.yaml', 'scripts/run-zerops-spicedb.sh'].map((file) =>
        fs.readFileString(path.join(root, file)).pipe(Effect.map((source) => source.match(spiceDbImagePattern) ?? [])),
      ),
    );
    expect(images.map((matches) => matches.length)).toEqual([1, 1, 2]);
    expect(new Set(images.flat()).size).toBe(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('uses the same immutable PostgreSQL image for development, CI and datastore tooling', () =>
  Effect.gen(function* postgresImageParity() {
    const fs = yield* FileSystem.FileSystem;
    // CI is covered through docker-compose.yml: the gates workflow declares no PostgreSQL service of its
    // own any more, every job that needs a cluster starts this same Compose file, so pinning the image
    // here and asserting the workflow cannot name any PostgreSQL image, under any tag or digest, is the
    // same guarantee.
    const workflowImages = [
      /\bpostgres(?:@sha256:|:[a-z0-9])/u,
      /^ *image:[ \t]*['"]?(?:[\w.-]+\/)*postgres['"]?[ \t]*$/mu,
    ];
    for (const declared of ['image: postgres:18.5-alpine', 'image: postgres', "image: 'docker.io/library/postgres'"]) {
      expect(workflowImages.some((pattern) => pattern.test(declared))).toBe(true);
    }
    expect(workflowImages.some((pattern) => pattern.test('postgresql://ontos_runtime@localhost:5433/ontos_ci'))).toBe(
      false,
    );
    const workflow = yield* fs.readFileString(path.join(root, '../.github/workflows/ultramodern-workspace-gates.yml'));
    expect(workflowImages.some((pattern) => pattern.test(workflow))).toBe(false);
    const images = yield* Effect.all(
      ['docker-compose.yml', 'zerops.yaml', 'scripts/run-zerops-spicedb.sh'].map((file) =>
        fs
          .readFileString(path.join(root, file))
          .pipe(Effect.map((source) => source.match(/postgres:\d+\.\d+-alpine@sha256:[a-f0-9]{64}/gu) ?? [])),
      ),
    );
    expect(images.map((matches) => matches.length)).toEqual([1, 1, 1]);
    expect(new Set(images.flat()).size).toBe(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('discovers external pins without release-age delays while preserving major-update approval', () =>
  Effect.gen(function* renovationPolicy() {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* fs
      .readFileString(path.join(root, '../.github/renovate.json'))
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(RenovateSchema)));
    expect(yield* fs.exists(path.join(root, '.github/renovate.json'))).toBe(false);
    expect(config.ignoreUnstable).toBe(true);
    expect(config.minimumReleaseAge).toBe('0 days');
    expect(
      config.packageRules.find((rule) => rule.matchUpdateTypes?.includes('major') === true)
        ?.dependencyDashboardApproval,
    ).toBe(true);
    const extracted = yield* Effect.all(
      [
        ['app/scripts/run-zerops-spicedb.sh', 'docker', 'authzed/spicedb'],
        ['app/scripts/locki-feature.sh', 'pypi', 'locki'],
      ].map(([file = '', datasource = '', dependency = '']) =>
        extractExternalPin(config, file, datasource, dependency),
      ),
    );
    expect(
      extracted.every((versions) => versions.length > 0 && versions.every((version) => version !== undefined)),
    ).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('does not retain a custom Node archive installer or binary handoff', () =>
  Effect.gen(function* nativeNodeOnly() {
    const fs = yield* FileSystem.FileSystem;
    expect(yield* fs.exists(path.join(root, 'scripts/install-zerops-node.sh'))).toBe(false);
    const operator = yield* fs.readFileString(path.join(root, 'scripts/demo/pseudonymize-akros-key.sh'));
    expect(operator).toContain('NODE=node\n');
    expect(operator).not.toContain('.zerops/node');
  }).pipe(Effect.provide(NodeServices.layer)),
);
