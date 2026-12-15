import { claimHostedModuleCredentials } from '../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { makeCoreDatabase, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { SecureRandom } from 'effect/crypto';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import {
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_TTL_SECONDS,
  GatewayDelegatedContextRequestSchema,
} from '@app/shared-contracts';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { build } from 'esbuild';
import {
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Ref,
  Schedule,
  Schema,
  Stream,
} from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWTPayload } from 'jose';

import { loadSpiceDbConfig } from '../../packages/core-runtime/src/permissions/config.ts';
import { makeOutboxRepository } from '../../packages/core-runtime/src/outbox/repository.ts';
import { makeOutboxRuntime } from '../../packages/core-runtime/src/outbox/runtime.ts';
import { PortalAuthIssuanceSourceRequestSchema } from '../../packages/portal-auth-contracts/src/apis/portal-auth-issuance-source.ts';
import type { PortalAuthIssuanceSourceRequest } from '../../packages/portal-auth-contracts/src/apis/portal-auth-issuance-source.ts';
import { PortalAuthProtectedReleaseRequestSchema } from '../../packages/portal-auth-contracts/src/apis/portal-auth-protected-release.ts';
import type { PortalAuthProtectedReleaseRequest } from '../../packages/portal-auth-contracts/src/apis/portal-auth-protected-release.ts';
import { PreVerificationEligibilityRequestSchema } from '../../packages/privacy-contracts/src/apis/pre-verification-eligibility.ts';
import type { PreVerificationEligibilityRequest } from '../../packages/privacy-contracts/src/apis/pre-verification-eligibility.ts';
import { PortalAuthIssuanceRefSchema } from '../../packages/portal-auth-contracts/src/portal-auth-issuance.ts';
import { makeCommunicationsApiRuntime } from '../../verticals/communications/api/index.ts';
import { deliveryAttempts } from '../../verticals/communications/src/database/schema.ts';
import { ultramodernApiMarker } from '../../verticals/communications/shared/ultramodern-build.ts';
import { portalAuthVerificationRequest } from '../../verticals/communications/tests/support/portal-auth-request.fixture.ts';
import {
  makeRuntimeDatabase,
  nativeServices,
} from '../../verticals/communications/tests/support/persistence.fixture.ts';
import {
  activateCommunications,
  publishComposition,
} from '../../verticals/communications/tests/support/production-composition.fixture.ts';
import {
  bindWorkload,
  REQUEST_SOURCE,
  seedSourceWorkerDelivery,
  SOURCE_MODULE,
  sourceWorkerClaims,
  SUBMIT_PATH,
} from '../../verticals/communications/tests/support/source-worker-delivery.fixture.ts';
import { approvedDraft, domainFor } from '../../verticals/communications/tests/support/template-fixtures.ts';

/**
 * #1619 AC1 / #1678: ONE Portal Auth verification message from the public HTTP boundary to the provider, through the REAL
 * Communications worker host process.
 *
 * REAL: the Communications production HTTP assembly (assertion redemption, workload gate, intake and relay Actions), the
 * worker host (its own composition admission, claim loop, production owner ports and Messaging Adapter, reading its
 * configuration from its environment) as its own Node process, the Core outbox between them, and native PostgreSQL. The
 * host is started from `src/worker-host/main.ts` bundled here with a plain esbuild run, NOT the deployment's bundle
 * (`scripts/materialize-outbox-worker.mjs`): it proves the host's source in its own process, not the deployed artifact or
 * its packaging. The host claims whatever communications work the environment's database holds, so every assertion names
 * this run's Tenant, issuance, address or relay key.
 *
 * LABELLED doubles and seeds, all on one loopback server: the Shell (it signs the assertion of the relay's key and answers
 * every delegated ask), Portal Auth's two Reads, Privacy's Read, and the provider's HTTP side (the bundle's `fetch` sends
 * `https://api.resend.com` there). SEEDED: the relay principal's workload binding, which has no supported production writer
 * (OD-6), and the source worker's claimed delivery. Keys, copy and references are FICTIONAL. Nothing here is Resend,
 * delivery or production evidence.
 */

const ISSUER = 'https://shell.communications-worker-host.test';
const API_ORIGIN = 'http://communications.worker-host.test';
const KEY_ID = 'communications-worker-host';
const SHELL_PREFIX = '/shell-super-app-api';
const OWN_API_PREFIX = '/communications-api';
const HANDOFF_RELAY_WORKLOAD = 'communications.core.handoff-relay';
const ADDRESS = 'host-recipient@example.test';
const LINK_SECRET = 'HOST-LINK-SECRET-CANARY';
const LINK = `https://portal.invalid/verify-email?token=${LINK_SECRET}`;
const RELAY_KEY = 'FICTIONAL-HOST-RELAY-KEY';
const MODULE_KEY = 'FICTIONAL-HOST-MODULE-KEY';
const PROVIDER_KEY = 're_fictional_host_key';
const DIGEST_KEY = 'FICTIONAL-host-digest-key-of-at-least-32-bytes';
const OWNER_TOKEN = 'FICTIONAL-HOST-OWNER-TOKEN';

const workspaceRoot = path.resolve(import.meta.dirname, '../..');
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

/**
 * TEST-ONLY first lines of the bundled host: CommonJS `require` for bundled dependencies, and the provider double. Only the
 * provider's origin is redirected; every other request leaves as the host makes it.
 */
const bundleBanner = (providerDouble: string) => `
import { createRequire as __createRequire } from 'node:module';
const require = __createRequire(import.meta.url);
const __hostFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  return url.origin === 'https://api.resend.com'
    ? __hostFetch(new URL(url.pathname, ${json(providerDouble)}), init)
    : __hostFetch(input, init);
};
`;

/** The module contracts the composition is published from, derived as a release derives them. */
const generateContracts = Effect.gen(function* contracts() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* Effect.forEach(
    ['communications', 'privacy', 'commerce-customer-context'],
    (vertical) =>
      spawner
        .exitCode(
          ChildProcess.make(
            process.execPath,
            ['scripts/generate-ontos-module-contract.mts', '--vertical', vertical, '--target', 'dist'],
            { cwd: workspaceRoot, extendEnv: true, stderr: 'inherit', stdout: 'ignore' },
          ),
        )
        .pipe(Effect.tap((code) => Effect.sync(() => expect([vertical, Number(code)]).toEqual([vertical, 0])))),
    { concurrency: 1, discard: true },
  );
});

interface Received {
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly path: string;
}

// each double reads what it was asked with the published request contract, so a malformed ask fails the case
const decodeAssessmentAsk = Schema.decodeUnknownSync(PortalAuthIssuanceSourceRequestSchema);
const decodeReleaseAsk = Schema.decodeUnknownSync(PortalAuthProtectedReleaseRequestSchema);
const decodePrivacyAsk = Schema.decodeUnknownSync(PreVerificationEligibilityRequestSchema);

/** Portal Auth's published assessment, as a double answering Current about exactly what was asked. */
const assessmentOf = ({ issuanceRef, recipientSubjectId }: PortalAuthIssuanceSourceRequest) => ({
  binding: recipientSubjectId === undefined ? { issuanceRef } : { issuanceRef, recipientSubjectId },
  kind: 'FACTS',
  latestRevision: 1,
  originalEndpoint: { kind: 'CURRENT', mask: 'h***@example.test' },
  verdict: { kind: 'CURRENT' },
});

/** Portal Auth's published protected release, as a double releasing the fictional address and link for that attempt. */
const releaseOf = ({ binding, issuanceRef, recipientSubjectId, slot }: PortalAuthProtectedReleaseRequest) => ({
  binding,
  endpoint: ADDRESS,
  issuanceRef,
  kind: 'RELEASED',
  recipientSubjectId,
  slot,
  value: LINK,
});

/** Privacy's published pre-verification Read, as a double that allows exactly the scope that was asked. */
const privacyAnswer = (
  { consumerModuleId: _consumer, intendedUse, ...facts }: PreVerificationEligibilityRequest,
  tenantId: string,
) => {
  const at = '2026-11-25T08:00:00.000Z';
  return {
    authorityIncarnation: 'fictional-incarnation',
    authorityRevision: 'fictional-revision',
    evaluatedAt: at,
    evidence: {
      authoritativeReferences: [{ kind: 'fixture.binding', reference: facts.bindingRef, revision: '1' }],
      currentnessConditions: [],
      evaluatedScope: {
        controllerRef: 'fixture-controller',
        dataCategoryRefs: ['fixture:contact'],
        operation: 'FIXTURE_SEND_MESSAGE',
        processingScopeRef: { scopeId: 'fixture-scope', scopeType: 'privacy.processing-scope' },
        purposeRef: 'fixture-purpose',
        purposeVersionId: 'fixture-purpose-version-1',
        recipientRefs: ['fixture.communications'],
        subjectRef: {
          moduleId: 'privacy.core',
          resourceId: facts.bindingRef,
          resourceType: 'privacy.core.privacy-subject',
          tenantId,
        },
      },
      outcome: 'ALLOWED',
      policyRevisions: [{ policyRef: intendedUse.ref, revision: intendedUse.version }],
      reasonCodes: ['fixture_allowed'],
      trustedDecisionTime: at,
    },
    facts,
    intendedUse,
    outcome: 'ALLOWED',
  };
};

describe('one Auth e-mail through the real Communications worker host and its HTTP path (#1619, #1678)', () => {
  it.live(
    'reaches the provider double once with the original address and link, and the host logs neither',
    () =>
      Effect.gen(function* throughTheHost() {
        yield* generateContracts;
        const { core, document, snapshot } = yield* publishComposition();
        const { revision } = snapshot.composition;
        const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
        const database = yield* makeRuntimeDatabase();

        // a Tenant with its staff, module state and SpiceDB relationships, as Core's own operation fixture writes one
        const fixture = yield* makeLiveOperationFixture({
          access: 'allowed',
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          compositionRevision: revision,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        });
        yield* Effect.addFinalizer(() => fixture.close().pipe(Effect.orDie));
        const { tenantId } = fixture;
        yield* activateCommunications(core, tenantId);
        const worker = yield* seedSourceWorkerDelivery(core, tenantId, { bound: true });
        // SEEDED (OD-6): the relay's integration principal, its key binding and its workload binding
        const relay = {
          authBindingId: randomUUID(),
          principalId: randomUUID(),
          providerKeyId: `fictional-host-relay-${randomUUID()}`,
        };
        yield* core.execute(
          sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
              values (${relay.principalId}::uuid, ${tenantId}::uuid, 'integration', 'FICTIONAL relay', 'active')`,
          'objects',
        );
        yield* core.execute(
          sql`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id,
                authentication_namespace_id, provider, subject_type, provider_subject_id, status)
              values (${relay.authBindingId}::uuid, ${tenantId}::uuid, ${relay.principalId}::uuid,
                ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', ${relay.providerKeyId}, 'active')`,
          'objects',
        );
        yield* core.execute(bindWorkload(tenantId, relay.principalId, HANDOFF_RELAY_WORKLOAD, randomUUID()), 'objects');
        yield* database.withPorts(tenantId, (templates) =>
          Effect.forEach(
            ['cs', 'en'] as const,
            (language) => {
              const domain = domainFor(templates);
              return domain
                .prepare(approvedDraft({ language }))
                .pipe(Effect.flatMap((prepared) => domain.approve(prepared.revision.revisionId)));
            },
            { concurrency: 1, discard: true },
          ),
        );

        const { privateKey, publicKey } = yield* Effect.promise(async () => await generateKeyPair('Ed25519'));
        const publicJwk = yield* Effect.promise(async () => await exportJWK(publicKey));
        /** The Shell double's signature: one fresh assertion for Communications. */
        const sign = Effect.fnUntraced(function* signed(claims: JWTPayload, subject: string) {
          const issuedAt = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000);
          return yield* Effect.promise(
            async () =>
              await new SignJWT(claims)
                .setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID, typ: 'JWT' })
                .setIssuer(ISSUER)
                .setAudience('communications')
                .setSubject(subject)
                .setIssuedAt(issuedAt)
                .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
                .setJti(randomUUID())
                .sign(privateKey),
          );
        });
        const relayAssertion = sign(
          {
            compositionRevision: revision,
            principal: {
              authBindingId: relay.authBindingId,
              authContextRef: `better-auth-api-key:${relay.providerKeyId}`,
              authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
              authMethod: 'api_key',
              principalId: relay.principalId,
              tenantId,
            },
            targetBuildMarker: ultramodernApiMarker.buildMarker,
            ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
          },
          relay.principalId,
        );

        const received = yield* Ref.make<readonly Received[]>([]);
        const api = yield* Ref.make(Option.none<(request: Request) => Promise<Response>>());
        const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
        const issued = (apiBaseUrl: string, token: string) =>
          HttpServerResponse.json({ apiBaseUrl, compositionRevision: revision, expiresAt: 4_070_908_800, token });
        yield* server.serve(
          HttpServerRequest.HttpServerRequest.use((request) =>
            Effect.gen(function* answer() {
              const { pathname } = new URL(request.url, 'http://peer.test');
              if (pathname === '/active') {
                return HttpServerResponse.text(document, {
                  contentType: 'application/json',
                  headers: { 'cache-control': 'no-store' },
                });
              }
              const text = request.method === 'POST' ? yield* request.text : '';
              const body = Option.getOrUndefined(readJson(text));
              yield* Ref.update(received, (all) => [...all, { body, headers: request.headers, path: pathname }]);
              if (pathname.startsWith(`${OWN_API_PREFIX}/`)) {
                const handler = Option.getOrThrow(yield* Ref.get(api));
                const forwarded = new Request(`${API_ORIGIN}${pathname.slice(OWN_API_PREFIX.length)}`, {
                  body: text,
                  headers: new Headers(Object.entries(request.headers)),
                  method: request.method,
                });
                const response = yield* Effect.promise(async () => await handler(forwarded));
                return HttpServerResponse.fromWeb(response);
              }
              if (pathname.endsWith('/auth/api-key/gateway-context')) {
                return request.headers['x-api-key'] === RELAY_KEY
                  ? yield* issued(OWN_API_PREFIX, yield* relayAssertion)
                  : HttpServerResponse.empty({ status: 401 });
              }
              if (pathname.endsWith('/auth/delegated/gateway-context')) {
                if (request.headers['x-api-key'] !== MODULE_KEY) {
                  return HttpServerResponse.empty({ status: 401 });
                }
                const asked = yield* Schema.decodeUnknownEffect(GatewayDelegatedContextRequestSchema)(body);
                return yield* issued(`/${asked.audience}-api`, OWNER_TOKEN);
              }
              if (pathname.endsWith('/reads/portal-auth-issuance-source')) {
                return yield* HttpServerResponse.json(assessmentOf(decodeAssessmentAsk(body)));
              }
              if (pathname.endsWith('/reads/portal-auth-protected-release')) {
                return yield* HttpServerResponse.json(releaseOf(decodeReleaseAsk(body)));
              }
              if (pathname.endsWith('/reads/pre-verification-eligibility')) {
                return yield* HttpServerResponse.json(privacyAnswer(decodePrivacyAsk(body), tenantId));
              }
              return pathname === '/emails'
                ? yield* HttpServerResponse.json({ id: 'provider-message-host' })
                : HttpServerResponse.empty({ status: 404 });
            }).pipe(Effect.orDie),
          ),
        );
        const address = yield* Option.match(Option.liftPredicate(server.address, NetAddress.isInetAddress), {
          onNone: () => Effect.die('the peer must bind one loopback TCP server'),
          onSome: Effect.succeed,
        });
        const peer = `http://127.0.0.1:${address.port}`;
        const askedOf = (suffix: string) =>
          Ref.get(received).pipe(Effect.map((all) => all.filter(({ path: asked }) => asked.endsWith(suffix))));

        const spiceDb = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
        const caCertificate = yield* Effect.fromOption(Option.fromUndefinedOr(spiceDb.caCertificate));
        const receiver = yield* claimHostedModuleCredentials(['communications']);
        yield* receiver.accept({ credentials: { communications: Redacted.make(MODULE_KEY) }, schemaVersion: 1 });
        const configuration = {
          DATABASE_URL: connections.runtime.connectionString,
          ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `${peer}/active`,
          ONTOS_GATEWAY_ISSUER: ISSUER,
          ONTOS_GATEWAY_PUBLIC_JWKS: json({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: KEY_ID, use: 'sig' }] }),
          ONTOS_SHELL_GATEWAY_BASE_URL: `${peer}${SHELL_PREFIX}`,
          SPICEDB_CA_CERT: caCertificate,
          SPICEDB_ENDPOINT: spiceDb.endpoint,
          SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
        };
        const runtime = yield* Effect.acquireRelease(
          Effect.sync(() => makeCommunicationsApiRuntime(ConfigProvider.fromUnknown(configuration)).createHandler()),
          (mounted) => Effect.promise(async () => await mounted.dispose()).pipe(Effect.orDie),
        );
        yield* Ref.set(api, Option.some(runtime.handler));

        // the source worker submits over HTTP, naming its Privacy intended use and subject binding
        const issuanceRef = PortalAuthIssuanceRefSchema.make(`pae-${randomUUID().replaceAll('-', '')}`);
        const request = yield* portalAuthVerificationRequest(
          {
            expiresAt: DateTime.makeUnsafe('2099-01-01T00:00:00.000Z'),
            issuanceRef,
            issuedAt: DateTime.makeUnsafe('2026-11-25T08:00:00.000Z'),
            providerSubjectId: randomUUID(),
          },
          { tenantId },
        );
        const sourceBuildMarker = Option.getOrThrow(
          Option.fromNullishOr(snapshot.composition.modules.find(({ moduleId }) => moduleId === SOURCE_MODULE)),
        ).deployment.buildMarker;
        const submitToken = yield* sign(
          sourceWorkerClaims({
            compositionRevision: revision,
            seed: worker,
            sourceBuildMarker,
            sourceModule: SOURCE_MODULE,
            tenantId,
            workloadKey: REQUEST_SOURCE,
          }),
          worker.principalId,
        );
        const [recipient] = request.originalRecipients;
        const submitted = yield* Effect.promise(
          async () =>
            await runtime.handler(
              new Request(`${API_ORIGIN}${SUBMIT_PATH}`, {
                body: json({
                  ...request,
                  originalRecipients: [
                    {
                      ...recipient,
                      privacy: {
                        intendedUse: { ref: 'fixture:intended-use', version: 'fixture-use-version-1' },
                        subject: { bindingRef: '30000000-0000-4000-8000-0000000000b1', kind: 'PRIVACY_BINDING' },
                      },
                    },
                  ],
                }),
                headers: {
                  authorization: `Bearer ${submitToken}`,
                  'content-type': 'application/json',
                  'idempotency-key': request.idempotency.key,
                  origin: API_ORIGIN,
                  'x-correlation-id': `communications-worker-host-${randomUUID()}`,
                },
                method: 'POST',
              }),
            ),
        );
        const decision = yield* Effect.promise(async () => await submitted.text());
        expect(submitted.status, decision).toBe(200);
        expect(decision).toContain('PENDING_HANDOFF');
        expect(yield* askedOf('/emails')).toHaveLength(0);

        const files = yield* FileSystem.FileSystem;
        const cache = path.join(workspaceRoot, 'node_modules/.cache');
        yield* files.makeDirectory(cache, { recursive: true });
        const directory = yield* files.makeTempDirectoryScoped({ directory: cache, prefix: 'communications-host-' });
        const bundle = path.join(directory, 'main.mjs');
        yield* Effect.promise(
          async () =>
            await build({
              absWorkingDir: path.join(workspaceRoot, 'verticals/communications'),
              banner: { js: bundleBanner(peer) },
              bundle: true,
              format: 'esm',
              logLevel: 'error',
              outfile: bundle,
              platform: 'node',
              stdin: {
                contents: `
                  import { Effect, Redacted } from 'effect';
                  import { claimHostedModuleCredentials } from '../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
                  const receiver = await Effect.runPromise(claimHostedModuleCredentials(['communications']));
                  await Effect.runPromise(receiver.accept({ credentials: { communications: Redacted.make(${json(MODULE_KEY)}) }, schemaVersion: 1 }));
                  await import('./src/worker-host/main.ts');
                `,
                resolveDir: path.join(workspaceRoot, 'verticals/communications'),
              },
              target: 'node26',
            }),
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // the whole environment of the host: nothing of this test process is inherited
        const host = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [bundle], {
            env: {
              APP_ENV_PATH: '/dev/null',
              DATABASE_ADMIN_URL: connections.admin.connectionString,
              DATABASE_URL: connections.runtime.connectionString,
              ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `${peer}/active`,
              ONTOS_COMMUNICATIONS_API_BASE_URL: `${peer}${OWN_API_PREFIX}`,
              ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY: json({ key: DIGEST_KEY, ref: 'digest-host' }),
              ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS: json([{ apiKey: RELAY_KEY, tenantId }]),
              ONTOS_COMMUNICATIONS_PROVIDER_SENDERS: json([
                {
                  accountRef: 'account-host',
                  apiKey: PROVIDER_KEY,
                  configurationRef: 'sender-host',
                  environment: 'production',
                  from: 'no-reply@host.example.test',
                  tenantId,
                },
              ]),
              ONTOS_SHELL_GATEWAY_BASE_URL: `${peer}${SHELL_PREFIX}`,
              OUTBOX_WORKER_POLL_INTERVAL_MS: '100',
            },
            extendEnv: false,
          }),
        );
        const output: string[] = [];
        const drained = yield* host.all.pipe(
          Stream.decodeText,
          Stream.runForEach((chunk) => Effect.sync(() => output.push(chunk))),
          Effect.forkScoped,
        );

        // the worker host only claims; matching a committed message to its workers is Core's matcher, which a deployment
        // runs in the Shell and this scenario runs here
        const matcher = makeOutboxRuntime(
          makeOutboxRepository(
            (yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest)).executor,
            yield* SecureRandom.SecureRandom,
          ),
        );
        yield* matcher
          .matchMessages({ compositionRevision: revision })
          .pipe(Effect.repeat(Schedule.spaced('200 millis')), Effect.forkScoped);

        const attempts = database.inTenant(tenantId, (transaction) =>
          transaction.select({ state: deliveryAttempts.state }).from(deliveryAttempts),
        );
        const finished = yield* attempts.pipe(
          Effect.repeat({
            schedule: Schedule.spaced('500 millis'),
            until: (rows) => rows.some(({ state }) => state !== 'PREPARED'),
          }),
          Effect.timeoutOption('90 seconds'),
        );
        expect(
          Option.getOrElse(finished, () => []),
          output.join(''),
        ).toEqual([{ state: 'ACCEPTED' }]);
        // several further polls of the host add nothing
        yield* Effect.sleep('2 seconds');

        const [sent, ...more] = (yield* askedOf('/emails')).filter(({ body }) => json(body).includes(ADDRESS));
        expect(more).toEqual([]);
        expect(sent?.headers['authorization']).toBe(`Bearer ${PROVIDER_KEY}`);
        expect(json(sent?.body)).toContain(ADDRESS);
        expect(json(sent?.body)).toContain(LINK_SECRET);
        // the relay's key was exchanged once, and Auth released this issuance once
        expect(
          (yield* askedOf('/auth/api-key/gateway-context')).filter(({ headers }) => headers['x-api-key'] === RELAY_KEY),
        ).toHaveLength(1);
        const releases = yield* askedOf('/reads/portal-auth-protected-release');
        expect(releases.filter(({ body }) => json(body).includes(issuanceRef))).toHaveLength(1);
        expect((yield* askedOf('/reads/pre-verification-eligibility')).length).toBeGreaterThan(0);
        const deliveries = yield* core.execute<{ readonly status: string; readonly worker_key: string }>(
          sql`select worker_key, status from core.outbox_deliveries
              join core.outbox_messages using (outbox_message_id)
              where consumer_module_key = 'communications.core' and tenant_id = ${tenantId}::uuid order by worker_key`,
          'objects',
        );
        expect(deliveries).toEqual([
          { status: 'done', worker_key: 'communications.core.prepare-message-handoff' },
          { status: 'done', worker_key: 'communications.core.request-message-handoff' },
        ]);

        yield* host.kill({ killSignal: 'SIGTERM' });
        // every line the host wrote, its shutdown included. Its tracer exports no span, so this is all it emits
        yield* Fiber.join(drained);
        const log = output.join('');
        // the capture is first shown to hold the host's own lines about this message
        expect(log).toContain('Outbox Worker loop started');
        expect(log).toContain('Message Intent handoff requested');
        expect(
          [ADDRESS, LINK_SECRET, RELAY_KEY, MODULE_KEY, PROVIDER_KEY, DIGEST_KEY, OWNER_TOKEN].filter((value) =>
            log.includes(value),
          ),
        ).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(services, nativeServices))),
    240_000,
  );
});
