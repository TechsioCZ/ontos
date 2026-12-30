import { Option, Schema } from 'effect';

const LocalDatabaseUrl = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    url.protocol === 'postgresql:' && ['localhost', '127.0.0.1'].includes(url.hostname)
      ? undefined
      : 'CI integration workers require a local PostgreSQL cluster',
  ),
);
const workerSlots = ['1', '2', '3', '4'] as const;
const IsolatedWorkerCount = Schema.Literals(['1', '2', '4']);
const WorkerSlotSchema = Schema.Literals(workerSlots);
export const isIntegrationWorkerEndpoint = (input: {
  readonly container: string;
  readonly isolatedWorkers: string;
  readonly port: number;
}) =>
  Schema.is(IsolatedWorkerCount)(input.isolatedWorkers) &&
  workerSlots
    .filter((worker) => Number(worker) <= Number(input.isolatedWorkers))
    .some((worker) => input.container === `ontos-ci-db-${worker}` && input.port === 5540 + Number(worker));
export const IntegrationWorkerSettingsSchema = Schema.Union([
  Schema.Struct({ ONTOS_CI_ISOLATED_WORKERS: Schema.optionalKey(Schema.Undefined) }),
  Schema.Struct({
    ASSORTMENT_DATABASE_URL: LocalDatabaseUrl,
    ASSORTMENT_WORKER_DATABASE_URL: LocalDatabaseUrl,
    DATABASE_ADMIN_URL: LocalDatabaseUrl,
    DATABASE_URL: LocalDatabaseUrl,
    // A suite that cuts the engine connection reaches it through a relay its harness starts on this port.
    ONTOS_CI_ENGINE_RELAY_PORT: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[1-9]\d{3,4}$/u))),
    ONTOS_CI_ISOLATED_WORKERS: IsolatedWorkerCount,
    // run-integration-suites.sh assigns every lane its slot. Rstest worker ids grow past the provisioned
    // clusters when one process runs many files, so they never select a cluster.
    ONTOS_CI_WORKER_SLOT: WorkerSlotSchema,
    PARTY_REGISTRY_DATABASE_URL: LocalDatabaseUrl,
    PARTY_REGISTRY_WORKER_DATABASE_URL: LocalDatabaseUrl,
    SHELL_GATEWAY_ISSUER_DATABASE_URL: LocalDatabaseUrl,
  }).check(
    Schema.makeFilter((settings) =>
      Number(settings.ONTOS_CI_WORKER_SLOT) <= Number(settings.ONTOS_CI_ISOLATED_WORKERS)
        ? undefined
        : 'CI integration worker slot is not provisioned',
    ),
  ),
]);
type IntegrationWorkerSettings = typeof IntegrationWorkerSettingsSchema.Type;

const retargetDatabase = (original: URL, worker: string) => {
  const url = new URL(original.href);
  url.port = String(5540 + Number(worker));
  return url.href;
};

/** Each scheduler lane owns a whole cluster: ALTER ROLE is not database-local. */
export const integrationWorkerEnvironment = (settings: IntegrationWorkerSettings) => {
  if (settings.ONTOS_CI_ISOLATED_WORKERS === undefined) {
    return Option.none();
  }
  const worker = settings.ONTOS_CI_WORKER_SLOT;
  const engine = `localhost:${15_050 + Number(worker)}`;
  // With a relay, the clients under test reach the relay and the relay forwards to this lane's own engine.
  const engineEndpoints =
    settings.ONTOS_CI_ENGINE_RELAY_PORT === undefined
      ? { SPICEDB_ENDPOINT: engine }
      : { D20_E2E_ENGINE_UPSTREAM: engine, SPICEDB_ENDPOINT: `localhost:${settings.ONTOS_CI_ENGINE_RELAY_PORT}` };
  return Option.some({
    ...engineEndpoints,
    ASSORTMENT_DATABASE_URL: retargetDatabase(settings.ASSORTMENT_DATABASE_URL, worker),
    ASSORTMENT_WORKER_DATABASE_URL: retargetDatabase(settings.ASSORTMENT_WORKER_DATABASE_URL, worker),
    DATABASE_ADMIN_URL: retargetDatabase(settings.DATABASE_ADMIN_URL, worker),
    DATABASE_URL: retargetDatabase(settings.DATABASE_URL, worker),
    ONTOS_TEST_DB_CONTAINER: `ontos-ci-db-${worker}`,
    ONTOS_TEST_SCHEMA_TEMPLATE: 'ontos_ci_schema_template',
    ONTOS_TEST_SCHEMA_TEMPLATE_SOURCE: settings.DATABASE_ADMIN_URL.pathname.slice(1),
    PARTY_REGISTRY_DATABASE_URL: retargetDatabase(settings.PARTY_REGISTRY_DATABASE_URL, worker),
    PARTY_REGISTRY_WORKER_DATABASE_URL: retargetDatabase(settings.PARTY_REGISTRY_WORKER_DATABASE_URL, worker),
    POSTGRES_PORT: String(5540 + Number(worker)),
    SHELL_GATEWAY_ISSUER_DATABASE_URL: retargetDatabase(settings.SHELL_GATEWAY_ISSUER_DATABASE_URL, worker),
    SPICEDB_GRPC_PORT: String(15_050 + Number(worker)),
    SPICEDB_HTTP_PORT: String(18_440 + Number(worker)),
  });
};
