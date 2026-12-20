import { randomUUID } from 'node:crypto';

import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { PgClient } from '@effect/sql-pg';
import { Config, Duration, Effect, Match, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  SymmyC14ProductFixtureUnavailable,
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  logOwnerDiagnostics,
  nativePorts,
  publishedComposition,
  publishedOwnerContracts,
  startProductOwner,
  startProductWorker,
} from './symmy-c14-product-runtime.mts';
import { runRouteEnrollmentCommand } from './symmy-c14-route-enrollment-command.mts';

/*
 * A fresh Tenant as an operator sets one up for Symmy: its company and modules, the API-key integration Principal with
 * its workload bindings, the system Principal enrolled for the Symmy job through Core's Action, and routes enrolled
 * through the operator command. The owners and the worker are the real ones, each its own process.
 */

const workerKey = 'integration.symmy.execute-symmy-job';
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
type OwnerPrefix = Parameters<typeof startProductOwner>[0]['prefix'];
const JobIdSchema = SymmyJobStatusResponseSchema.members[0].fields.jobId;
const AcceptedSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.Literal('queued') });
/** The job as the public poll states it; `items` only once the job has ended. */
const JobSchema = Schema.Struct({
  items: Schema.optionalKey(Schema.Array(Schema.Json)),
  jobId: JobIdSchema,
  status: Schema.String,
});
const terminal: ReadonlySet<string> = new Set([
  'completed_all',
  'completed_partial',
  'completed_none',
  'indeterminate',
  'blocked',
]);

const seedPrincipal = Effect.fn('SymmyC14EnrolledTenant.seedPrincipal')(function* seedPrincipal(
  admin: PgClient.PgClient,
  tenantId: string,
  kind: 'human' | 'integration' | 'service',
) {
  const principalId = randomUUID();
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name) values(${principalId},${tenantId},${kind},'active','INTERNAL_C14 enrolled tenant principal')`;
  return { principalId, tenantId };
});
const bindAuth = (
  admin: PgClient.PgClient,
  principal: { readonly principalId: string; readonly tenantId: string },
  subjectType: 'api_key' | 'user',
  providerSubjectId: string,
) =>
  admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values(${randomUUID()},${principal.tenantId},${principal.principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth',${subjectType},${providerSubjectId},'active')`;

export interface EnrolledSymmyTenantScopeInput {
  readonly admin: PgClient.PgClient;
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly tenantId: string;
}

export const prepareEnrolledSymmyTenant = Effect.fn('SymmyC14EnrolledTenant.prepare')(function* prepare<
  Failure,
  Requirements,
>(input: {
  /** Capabilities the Tenant's administrator holds by role, besides the system workload enrollment. */
  readonly administratorCapabilities?: readonly string[];
  /** Writes the access scopes and Ready fences Core's Tenant bootstrap writes, as the Tenant's administrator. */
  readonly initializeScopes: (scope: EnrolledSymmyTenantScopeInput) => Effect.Effect<void, Failure, Requirements>;
  /** The workloads the API-key integration Principal is bound to. */
  readonly integrationWorkloads: readonly string[];
  /** The owners of the composition; `symmy-integration` is always one of them. */
  readonly ownerApps: readonly string[];
}) {
  const ports = yield* nativePorts(input.ownerApps);
  const contracts = yield* publishedOwnerContracts(input.ownerApps);
  const { snapshot } = yield* publishedComposition(
    contracts,
    Object.fromEntries([...ports].map(([appId, port]) => [appId, `http://127.0.0.1:${port}/`])),
  );
  const symmy = contracts.find(({ deployment }) => deployment.appId === 'symmy-integration');
  if (symmy === undefined) {
    return yield* unavailable('The composition has no Symmy integration');
  }
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  const adminConnectionString = Redacted.make(isolated.connections.admin.connectionString);
  const admin = yield* PgClient.make({ url: adminConnectionString });
  const shell = yield* makeApiKeyGatewayNativeFixture({
    ownedDatabase: isolated,
    productionGate: true,
    relaySource: { sourceAppId: 'symmy-integration' },
    snapshotJson: yield* encodeProductComposition(snapshot),
  });

  const tenantId = randomUUID();
  const slug = `internal-c14-enrolled-${tenantId}`;
  yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale) values(${tenantId},'INTERNAL_C14 enrolled Symmy tenant',${slug},'active','en')`;
  const legalEntityId = randomUUID();
  yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status) values(${legalEntityId},${tenantId},'INTERNAL_C14 selling company','CZ','INTERNAL_C14_ENROLLED','active')`;
  // `core.identity` owns the enrollment capability, as the stage bootstrap installs it for every Tenant.
  for (const moduleId of ['core.identity', ...snapshot.composition.modules.map((module) => module.moduleId)]) {
    yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${moduleId},'active')`;
  }
  const administrator = yield* seedPrincipal(admin, tenantId, 'human');
  yield* bindAuth(admin, administrator, 'user', shell.providerUserId);
  yield* input.initializeScopes({ admin, legalEntityId, principalId: administrator.principalId, tenantId });
  yield* provisionFixtureStaffSearch({
    adminConnectionString,
    principalId: administrator.principalId,
    snapshot,
    tenantId,
  });
  const integration = yield* seedPrincipal(admin, tenantId, 'integration');
  for (const workload of input.integrationWorkloads) {
    yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status) values(${randomUUID()},${randomUUID()},${tenantId},${integration.principalId},${workload},'active')`;
  }
  const key = yield* shell.issueFixtureProviderKey({ ...integration, issuerPrincipalId: administrator.principalId });
  yield* bindAuth(admin, integration, 'api_key', key.providerKeyId);
  yield* key.acknowledgeBinding;
  if (shell.relaySourceProviderUserId === undefined) {
    return yield* unavailable('The Symmy module issuer was not prepared');
  }
  const moduleIssuer = yield* seedPrincipal(admin, tenantId, 'human');
  yield* bindAuth(admin, moduleIssuer, 'user', shell.relaySourceProviderUserId);
  const modulePrincipal = yield* seedPrincipal(admin, tenantId, 'service');
  const moduleKey = yield* shell.issueFixtureRelaySourceProviderKey({
    ...modulePrincipal,
    issuerPrincipalId: moduleIssuer.principalId,
  });
  yield* bindAuth(admin, modulePrincipal, 'api_key', moduleKey.providerKeyId);
  yield* moduleKey.acknowledgeBinding;
  // The administrator's own key: the gateway assertions the suite asks the Shell for are theirs.
  const administratorKey = yield* shell.issueFixtureSetupActorKey();
  yield* bindAuth(admin, administrator, 'api_key', administratorKey.providerKeyId);
  yield* administratorKey.acknowledgeBinding;

  // The administrator enrolls the Tenant's system Principal for the Symmy job through Core's Action: it then holds
  // the job key and every owner workload Symmy's published contract declares for that job on an installed receiver.
  yield* grantTestTenantRoleAccess({
    adminConnectionString,
    holders: [
      {
        capabilityKeys: ['core.identity.system-workload-enrollment.change', ...(input.administratorCapabilities ?? [])],
        principalId: administrator.principalId,
      },
    ],
    legalEntityIds: [legalEntityId],
    spiceDb: yield* liveFixtureSpiceDb(
      yield* Config.all({
        SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
        SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
        SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
      }),
    ),
    tenantId,
  });
  const enrollment = yield* shell
    .changeFixtureSystemWorkloadEnrollment({
      idempotencyKey: 'INTERNAL_C14_ENROLLED_TENANT_SYSTEM_WORKLOAD',
      payload: {
        _tag: 'ENROLL',
        moduleKey: 'integration.symmy',
        reason: 'INTERNAL_C14 the Tenant runs its Symmy jobs',
        workloadKey: workerKey,
      },
    })
    .pipe(
      Effect.flatMap((answer) =>
        Match.value(answer).pipe(
          Match.tag('ENROLLED', (enrolled) => Effect.succeed(enrolled)),
          Match.orElse(({ _tag }) => Effect.fail(unavailable(`The system workload enrollment answered ${_tag}`))),
        ),
      ),
    );

  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(key.secret) };
  const processDiagnostics = new Map<string, Effect.Effect<string>>();
  /** What the Shell gateway, the owners and the worker recorded: a refusal names its cause only there. */
  const logDiagnostics = Effect.suspend(() => logOwnerDiagnostics(shell.gatewayDiagnostics(), processDiagnostics));
  /** Fails the suite with `message`, after the diagnostics that explain it are logged. */
  const refused = (message: string) => logDiagnostics.pipe(Effect.andThen(Effect.fail(unavailable(message))));
  /** What every owner, the worker and the operator command run with; the retention policies name the job routes. */
  const environmentFor = Effect.fn('SymmyC14EnrolledTenant.environment')(function* environmentFor(
    policies: readonly { readonly policyId: string; readonly revision: string; readonly routeId: string }[],
  ) {
    return {
      APP_ENV_PATH: '/dev/null',
      DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
      DATABASE_URL: isolated.connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
      ONTOS_C14_TRACE_PROBLEMS: 'true',
      ONTOS_GATEWAY_ISSUER: shell.issuer,
      ONTOS_GATEWAY_MODULE_API_KEY: Redacted.value(moduleKey.secret),
      ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
      ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
      ONTOS_SYMMY_JOB_RETENTION_POLICIES: yield* encodeJson(
        policies.map((policy) => ({
          ...policy,
          governanceLegalEntityId: legalEntityId,
          retentionMs: Duration.toMillis(Duration.minutes(1)),
          targetLegalEntityId: legalEntityId,
          tenantId,
        })),
      ),
    };
  });
  type Environment = Effect.Success<ReturnType<typeof environmentFor>>;

  return {
    admin,
    administrator,
    client,
    /** One route through the operator command, for this Tenant and its integration Principal. */
    enroll: (environment: Environment, route: Readonly<Record<string, Schema.Json>>) =>
      runRouteEnrollmentCommand(environment, {
        principalId: integration.principalId,
        tenantId,
        ...route,
      }).pipe(Effect.map(({ outcome }) => outcome)),
    environmentFor,
    headers,
    heldWorkloads: enrollment.held.map(({ workloadKey }) => workloadKey),
    legalEntityId,
    ports,
    refused,
    seedHuman: () => seedPrincipal(admin, tenantId, 'human'),
    shell,
    snapshot,
    startOwners: Effect.fn('SymmyC14EnrolledTenant.startOwners')(function* startOwners(
      environment: Environment,
      owners: readonly (readonly [appId: string, prefix: OwnerPrefix])[],
    ) {
      for (const [appId, prefix] of owners) {
        const contract = contracts.find(({ deployment }) => deployment.appId === appId);
        const port = ports.get(appId);
        if (contract === undefined || port === undefined) {
          return yield* unavailable(`The composition has no ${appId}`);
        }
        const owner = yield* startProductOwner({
          artifacts: yield* buildProductOwner(contract),
          contract,
          environment,
          port,
          prefix,
        });
        processDiagnostics.set(appId, owner.diagnostic);
      }
      return yield* Effect.void;
    }),
    startWorker: Effect.fn('SymmyC14EnrolledTenant.startWorker')(function* startWorker(environment: Environment) {
      const worker = yield* startProductWorker(yield* buildProductWorker(symmy), {
        ...environment,
        ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_ENROLLED_TENANT_WORKER',
      });
      processDiagnostics.set('symmy-integration worker', worker.diagnostic);
    }),
    /** Submits one job route body and waits until the real worker brings the job to its end. */
    submitJob: Effect.fn('SymmyC14EnrolledTenant.submitJob')(function* submitJob(
      path: string,
      idempotencyKey: string,
      body: Schema.Json,
    ) {
      const admitted = yield* client.post(`${shell.baseUrl}/api/symmy/v1/${path}`, {
        body: yield* HttpBody.json(body),
        headers: { ...headers, 'idempotency-key': idempotencyKey },
      });
      if (admitted.status !== 202) {
        return yield* refused(`${path} answered ${String(admitted.status)}: ${yield* admitted.text}`);
      }
      const accepted = yield* admitted.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AcceptedSchema)));
      const readJob = client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${accepted.jobId}`, { headers }).pipe(
        Effect.flatMap((response) => response.json),
        Effect.flatMap(Schema.decodeUnknownEffect(JobSchema)),
      );
      let job = yield* readJob;
      for (let attempt = 0; attempt < 1200 && !terminal.has(job.status); attempt += 1) {
        yield* Effect.sleep(Duration.millis(100));
        job = yield* readJob;
      }
      if (!terminal.has(job.status)) {
        return yield* refused(`The ${path} job stayed ${job.status}`);
      }
      return job;
    }),
    tenantId,
  };
});
