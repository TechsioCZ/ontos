import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseEnv } from 'node:util';

import { Config, Effect, FileSystem, Schema } from 'effect';

export class StackStartupError extends Schema.TaggedError<StackStartupError>()('StackStartupError', {
  message: Schema.String,
}) {}

export const DEFAULT_VERTICALS = [
  'party-registry',
  'privacy',
  'property-portfolio',
  'property-leasing',
  'legal-agreements',
  'work-tasks',
  'finance-billing',
  'commerce-customer-context',
  'workforce',
  'tagging',
  'sales-pipeline',
  'merchandise',
  'sales-insights',
  'crm',
  'facility-operations',
];

const HttpPort = Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1 }));
const port = (key: string, value: number) => Config.schema(HttpPort, key).pipe(Config.withDefault(value));

export const StackOptions = Config.all({
  buildJobs: Config.schema(Schema.Int.check(Schema.isGreaterThan(0)), 'DEMO_BUILD_JOBS').pipe(Config.withDefault(1)),
  compositionPort: port('DEMO_COMPOSITION_PORT', 3041),
  dispatcherPort: port('EMAIL_DISPATCHER_PORT', 3096),
  rebuild: Config.String('DEMO_REBUILD').pipe(
    Config.withDefault('0'),
    Config.map((value) => value === '1'),
  ),
  reset: Config.String('DEMO_RESET').pipe(
    Config.withDefault('1'),
    Config.map((value) => value !== '0'),
  ),
  reuseBuilds: Config.String('DEMO_SKIP_BUILD').pipe(
    Config.withDefault('0'),
    Config.map((value) => value === '1'),
  ),
  verticals: Config.String('DEMO_VERTICALS').pipe(
    Config.withDefault(DEFAULT_VERTICALS.join(' ')),
    Config.map((value) => [
      ...new Set(
        value
          .trim()
          .split(/[\s,]+/u)
          .filter(Boolean),
      ),
    ]),
  ),
});

const Topology = Schema.fromJsonString(
  Schema.Struct({
    verticals: Schema.Array(
      Schema.Struct({
        backendFederation: Schema.optional(
          Schema.Struct({
            executionSurfaces: Schema.Struct({ node: Schema.optional(Schema.Struct({ manifestUrl: Schema.String })) }),
          }),
        ),
        id: Schema.String,
      }),
    ),
  }),
);

export const ownerPlans = Effect.fn('Demo.ownerPlans')(function* ownerPlans(app: string, verticals: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  const topology = yield* fs
    .readFileString(path.join(app, 'topology/reference-topology.json'))
    .pipe(Effect.flatMap(Schema.decodeEffect(Topology)));
  const shell = {
    directory: 'apps/shell-super-app',
    id: 'shell-super-app',
    manifest: '/.well-known/ontos-shell-runtime.json',
    port: 3020,
  };
  const modules = yield* Effect.forEach([...verticals], (id) =>
    Effect.gen(function* modulePlan() {
      const manifestUrl = topology.verticals.find((vertical) => vertical.id === id)?.backendFederation
        ?.executionSurfaces.node?.manifestUrl;
      if (manifestUrl === undefined) {
        return yield* new StackStartupError({ message: `Unknown Node owner in DEMO_VERTICALS: ${id}` });
      }
      const url = new URL(manifestUrl);
      return {
        directory: `verticals/${id}`,
        id,
        manifest: '/.well-known/ontos-module-manifest.json',
        port: Number(url.port),
      };
    }),
  );
  return { all: [shell, ...modules], modules, shell };
});

export type OwnerPlan = Effect.Success<ReturnType<typeof ownerPlans>>['all'][number];

export const COMPOSE_ARGS = ['compose', '-f', 'docker-compose.yml', '-f', 'scripts/demo/compose.demo.yml'];

export const ensureDemoEnv = Effect.fn('Demo.ensureDemoEnv')(function* ensureDemoEnv(app: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = path.join(app, '.env');
  if (yield* fs.exists(file)) {
    return;
  }
  const example = yield* fs.readFileString(path.join(app, '.env.example'));
  const content = example
    .replace(/^BETTER_AUTH_SECRET=.*$/mu, `BETTER_AUTH_SECRET=${randomBytes(24).toString('hex')}`)
    .replace(/^POSTGRES_DB=.*$/mu, 'POSTGRES_DB=siampark_demo')
    .replaceAll(/@localhost:5433\/ontos$/gmu, '@localhost:5433/siampark_demo')
    .replace(/^COMMERCE_PORTAL_AUTH_URL=.*$/mu, 'COMMERCE_PORTAL_AUTH_URL=http://localhost:3070')
    .replace(/^COMMERCE_PORTAL_AUTH_SECRET=.*$/mu, `COMMERCE_PORTAL_AUTH_SECRET=${randomBytes(32).toString('hex')}`)
    .replace(
      /^COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS=.*$/mu,
      'COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS=http://localhost:3020,http://127.0.0.1:3070',
    )
    .replaceAll(/^COMMERCE_CORE_IDENTITY_.*\n/gmu, '');
  yield* fs.writeFileString(file, content, { flag: 'wx', mode: 0o600 });
});

export const readDemoEnv = Effect.fn('Demo.readDemoEnv')(function* readDemoEnv(app: string) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(path.join(app, '.env'));
  return parseEnv(contents);
});
