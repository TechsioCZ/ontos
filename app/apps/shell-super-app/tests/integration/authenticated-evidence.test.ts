import { randomUUID } from 'node:crypto';
import {
  loadDatabaseConnectionPair,
  makePrincipalResolver,
  OAuthAuthenticationAuditLive,
  ContextAccess,
  OAuthConnectionCompanies,
} from '@app/core-runtime';
import { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '@app/core-runtime/db/client';
import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { OAUTH_GRANT_CLAIM } from '@app/shared-contracts/oauth-connections';
import { NodeCrypto } from '@effect/platform-node';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/client';
import { Context, Effect, Layer, Logger, Redacted, Schema } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { OAuthGrantRegistryLive } from '../../../../packages/core-runtime/src/auth/oauth-grant-registry-live.ts';
import { persistReadEvidence } from '../../../../packages/core-runtime/src/reads/repository.ts';
import { makeTestPgClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { makeApiKeyService } from '../../api/auth/api-key-service.ts';
import { AuthConfig, loadAuthConfig } from '../../api/auth/config.ts';
import { AccessRefusalsLive } from '../../api/auth/db/access-refusals.ts';
import { AuthDatabase, makeAuthDatabase } from '../../api/auth/db/client.ts';
import { OAuthCredentialsLive } from '../../api/auth/db/oauth-credentials-live.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import { authenticateMcpRequest, OAuthAccessTokensLive } from '../../api/mcp/connection.ts';
import { serveMcp } from '../../api/mcp/http.ts';
import type { McpAuthentication } from '../../api/mcp/http.ts';
import { serveMcpHttpAdapter, toolObserver } from '../../api/mcp/transport.ts';
import { OAuthFlow } from '../../api/oauth-connections/oauth-flow.ts';
import { loadOAuthServerConfig } from '../../api/oauth-connections/server-config.ts';
import { agentConnectionStoreDouble, unusedPeopleCommandsLayer } from '../support/agent-connection-store-double.ts';
import {
  pageCarrierCatalog,
  subjectInspectionFixture,
} from '../unit/oauth-connections-admin/subject-inspection.fixture.ts';

import type { RequestEvidence } from '@app/core-runtime/http/request-evidence';

const toolResult = () => Effect.succeed({ content: [] });
const describeTool =
  (live: Effect.Success<ReturnType<typeof authenticateMcpRequest>>) =>
  (observe: Effect.Success<ReturnType<typeof toolObserver>>): McpAuthentication => ({
    clientId: live.grant.clientId,
    grantId: live.grant.grantId,
    kind: 'ok',
    tools: Effect.succeed({
      kind: 'ok',
      tools: [
        {
          annotations: { readOnlyHint: true },
          description: 'Read',
          handler: toolResult,
          inputSchema: { properties: {}, type: 'object' },
          name: 'fixture_read',
          observeCall: observe('fixture_read'),
          title: 'Read',
        },
      ],
    }),
  });

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) =>
  suite.effect('authenticates issued keys and signed grant tokens before writing HTTP evidence', () =>
    Effect.scoped(
      Effect.gen(function* authenticatedEvidence() {
        const connections = yield* loadDatabaseConnectionPair();
        const admin = yield* makeTestPgClient(connections.admin.connectionString);
        const core = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
        const auth = yield* makeAuthDatabase(connections.runtime);
        const config = yield* loadAuthConfig();
        const keys = yield* makeApiKeyService().pipe(
          Effect.provideService(AuthConfig, config),
          Effect.provideService(AuthDatabase, auth),
        );
        const tenantId = randomUUID();
        const legalEntityId = randomUUID();
        const principalId = randomUUID();
        const userId = randomUUID();
        const integration = randomUUID();
        const grantId = randomUUID();
        const binding = randomUUID();
        const clientId = `https://example.test/${grantId}`;
        const suffix = `%${tenantId}`;
        const email = `${userId}@example.test`;
        const logs: string[] = [];
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* cleanup() {
            yield* admin`delete from auth.staff_security_events where request_evidence->>'userAgent' like ${suffix}`;
            yield* admin`delete from core.audit_events where tenant_id=${tenantId}`;
            yield* admin`delete from core.data_access_events where tenant_id=${tenantId}`;
            yield* admin`delete from core.oauth_connection_grants where tenant_id=${tenantId}`;
            yield* admin`delete from core.principal_auth_bindings where tenant_id=${tenantId}`;
            yield* admin`delete from core.principals where tenant_id=${tenantId}`;
            yield* admin`delete from core.legal_entities where tenant_id=${tenantId}`;
            yield* admin`delete from core.tenants where tenant_id=${tenantId}`;
            yield* admin`delete from auth.apikey where reference_id=${userId}`;
            yield* admin`delete from auth.user where id=${userId}`;
          }).pipe(Effect.orDie),
        );
        yield* admin`insert into auth.user(id,name,email,email_verified) values(${userId},'Evidence',${email},true)`;
        const issued = yield* keys.issueServerOwned({
          expiresInSeconds: 86_400,
          issuerPrincipalId: principalId,
          lifecycleOperationId: randomUUID(),
          name: 'integration-test',
          ownerUserId: userId,
          tenantId,
        });
        yield* admin`insert into core.tenants(tenant_id,slug,name,status,default_locale) values(${tenantId},${tenantId},'Evidence','active','en')`;
        yield* admin`insert into core.legal_entities(tenant_id,legal_entity_id,legal_name,registration_country,registration_number,status) values(${tenantId},${legalEntityId},'Evidence','CZ',${legalEntityId},'active')`;
        yield* admin`insert into core.principals(tenant_id,principal_id,kind,display_name,status) values(${tenantId},${principalId},'human','User','active'),(${tenantId},${integration},'integration','Integration','active')`;
        yield* admin`insert into core.principal_auth_bindings(tenant_id,principal_id,principal_auth_binding_id,authentication_namespace_id,provider,provider_subject_id,subject_type,status) values(${tenantId},${principalId},${binding},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth',${grantId},'oauth_grant','active'),(${tenantId},${integration},${randomUUID()},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth',${issued.providerKeyId},'api_key','active')`;
        yield* admin`insert into core.oauth_connection_grants(grant_id,tenant_id,legal_entity_id,user_id,user_principal_id,acting_principal_id,acting_kind,client_id,client_name,client_host,client_kind,modules_json,write_policy,profile_id,auth_binding_id,status,consented_at) values(${grantId},${tenantId},${legalEntityId},${userId},${principalId},${principalId},'human',${clientId},'Client','localhost','loopback','"all"','read_only',${randomUUID()},${binding},'active',now())`;
        const resolver = makePrincipalResolver(core, { authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID });
        const read = (raw: string) =>
          Effect.gen(function* authenticatedRead() {
            const { providerKeyId } = yield* keys.verify(raw);
            const identity = yield* resolver.resolveBetterAuthApiKey(providerKeyId);
            yield* persistReadEvidence(core.executor, {
              accessKind: 'list',
              captureMode: 'metadata_only',
              outcome: 'allowed',
              outcomeCode: 'read_allowed',
              outcomeStage: 'execution',
              policyKey: 'evidence.fixture',
              readKey: 'client.list',
              resultCount: 1,
              scope: {
                authBindingId: identity.authBindingId,
                authContextRef: `better-auth-api-key:${providerKeyId}`,
                authMethod: 'api_key',
                correlationId: randomUUID(),
                principalId: identity.principalId,
                tenantId: identity.tenantId,
              },
              servingModuleKey: 'core.shell',
            });
            return HttpServerResponse.empty();
          }).pipe(
            Effect.catchTag('ApiKeyCredentialInvalidError', () =>
              Effect.succeed(HttpServerResponse.empty({ status: 401 })),
            ),
            Effect.orDie,
          );
        const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('EdDSA'));
        const key = yield* Effect.promise(() => exportJWK(publicKey));
        const { issuer, resource } = yield* loadOAuthServerConfig;
        const token = yield* Effect.promise(() =>
          new SignJWT({ [OAUTH_GRANT_CLAIM]: grantId, scope: 'ontos' })
            .setProtectedHeader({ alg: 'EdDSA' })
            .setIssuer(issuer)
            .setAudience(resource)
            .setSubject(userId)
            .setExpirationTime('5m')
            .sign(privateKey),
        );
        const { snapshot } = yield* pageCarrierCatalog(['work.tasks']);
        const services = yield* Layer.build(
          Layer.mergeAll(
            OAuthAccessTokensLive,
            Layer.mock(AuthenticationService, {
              oauth: { handler: () => Effect.succeed(Response.json({ keys: [key] })), issuer },
            }),
            agentConnectionStoreDouble().layer,
            unusedPeopleCommandsLayer,
            subjectInspectionFixture({
              capabilities: [{ key: 'work.tasks.page.open', modes: ['run'] }],
              snapshot,
              subjects: [{ legalEntityId, principalId, tenantId }],
            }).layer,
            Layer.mock(ActionAuthority, {}),
            Layer.mock(ContextAccess, {}),
            Layer.mock(OAuthConnectionCompanies, {}),
            Layer.mock(OAuthFlow, {}),
            OAuthCredentialsLive,
            OAuthGrantRegistryLive,
            OAuthAuthenticationAuditLive,
          ).pipe(
            Layer.provideMerge(Layer.succeed(AuthDatabase, auth)),
            Layer.provideMerge(Layer.succeed(CoreDatabase, core)),
            Layer.provideMerge(NodeCrypto.layer),
          ),
        );
        const authenticate = (bearer: string) => authenticateMcpRequest(bearer).pipe(Effect.provideContext(services));
        const mcp = serveMcpHttpAdapter(
          serveMcp({
            authenticate: (bearer) =>
              authenticate(bearer).pipe(
                Effect.flatMap((live) =>
                  toolObserver(live).pipe(Effect.provideContext(services), Effect.map(describeTool(live))),
                ),
                Effect.catchTag('ConnectionUnauthorized', () => Effect.succeed({ kind: 'invalid' as const })),
                Effect.orDie,
              ),
            config: Effect.succeed({
              issuer,
              prmUrl: `${new URL(resource).origin}/.well-known/oauth-protected-resource/mcp`,
              publicOrigin: new URL(resource).origin,
              resource,
            }),
          }),
        );
        const { dispose, handler } = HttpRouter.toWebHandler(
          Layer.mergeAll(
            requestTelemetryMiddleware,
            AccessRefusalsLive.pipe(Layer.provide(Layer.succeed(AuthDatabase, auth))),
            HttpRouter.add('POST', '/mcp', (request) => mcp(request)),
            HttpRouter.add('POST', '/oauth/check', (request) =>
              authenticate(request.headers['authorization']?.slice(7) ?? '').pipe(
                Effect.as(HttpServerResponse.empty()),
                Effect.catchTag('ConnectionUnauthorized', () =>
                  Effect.succeed(HttpServerResponse.empty({ status: 401 })),
                ),
                Effect.orDie,
              ),
            ),
            HttpRouter.add('POST', '/reads/list', (request) => read(request.headers['x-api-key'] ?? '')),
            HttpRouter.add('POST', '/api/symmy/v1/jobs', (request) => read(request.headers['x-api-key'] ?? '')),
            Logger.layer([Logger.formatJson.pipe(Logger.map((line) => logs.push(line)))]),
          ),
        );
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const version = '2026-07-28';
        const session = `FAKE_SESSION_${randomUUID()}`;
        const send = (path: string, sdk: string, headers: Record<string, string>) =>
          Effect.promise(() =>
            handler(
              new Request(new URL(path, resource), {
                body: JSON.stringify({
                  id: 1,
                  jsonrpc: '2.0',
                  method: 'tools/call',
                  params: {
                    _meta: {
                      [CLIENT_CAPABILITIES_META_KEY]: {},
                      [CLIENT_INFO_META_KEY]: { name: 'Evidence', version: '1' },
                      [PROTOCOL_VERSION_META_KEY]: version,
                    },
                    arguments: {},
                    name: 'fixture_read',
                  },
                }),
                headers: { ...headers, 'user-agent': `${sdk}/1 ${tenantId}`, 'x-real-ip': '192.0.2.3' },
                method: 'POST',
              }),
              Context.makeUnsafe<unknown>(new Map()),
            ),
          );
        for (const [path, sdk] of [
          ['/reads/list', 'curl'],
          ['/api/symmy/v1/jobs', 'python-requests'],
        ] as const) {
          expect((yield* send(path, sdk, { 'x-api-key': Redacted.value(issued.secret) })).status).toBe(204);
          expect((yield* send(path, sdk, { 'x-api-key': 'FAKE_KEY' })).status).toBe(401);
        }
        const protocol = {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-method': 'tools/call',
          'mcp-name': 'fixture_read',
          'mcp-protocol-version': version,
          'mcp-session-id': session,
        };
        expect((yield* send('/oauth/check', 'undici', { authorization: `Bearer ${token}` })).status).toBe(204);
        expect((yield* send('/oauth/check', 'undici', { authorization: 'Bearer FAKE_TOKEN' })).status).toBe(401);
        expect((yield* send('/mcp', 'node', { ...protocol, authorization: `Bearer ${token}` })).status).toBe(200);
        expect((yield* send('/mcp', 'node', { ...protocol, authorization: 'Bearer FAKE_TOKEN' })).status).toBe(401);
        const rows =
          yield* admin`select request_evidence || jsonb_build_object('apiKeyId', replace(auth_context_ref, 'better-auth-api-key:', '')) as evidence from core.data_access_events where tenant_id=${tenantId} union all select evidence_json->'requestEvidence' from core.audit_events where tenant_id=${tenantId}`;
        const refused =
          yield* admin`select * from auth.staff_security_events where request_evidence->>'userAgent' like ${suffix}`;
        const completeRows =
          yield* admin`select to_jsonb(d) from core.data_access_events d where tenant_id=${tenantId} union all select to_jsonb(a) from core.audit_events a where tenant_id=${tenantId}`;
        const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          completeRows,
          logs,
          refused,
        });
        for (const secret of [Redacted.value(issued.secret), token, session, 'FAKE_']) {
          expect(serialized.includes(secret)).toBe(false);
        }
        expect(rows).toHaveLength(4);
        expect(refused).toHaveLength(4);
        for (const [failureCode, sdk] of [
          ['api_key_unknown', 'curl'],
          ['api_key_unknown', 'python-requests'],
          ['mcp_refused', 'node'],
          ['oauth_refused', 'undici'],
        ] as const) {
          expect(refused).toContainEqual(
            expect.objectContaining({
              failure_code: failureCode,
              kind: 'access_refused',
              request_evidence: expect.objectContaining({ realIp: '192.0.2.3', sdk }),
            }),
          );
        }
        const match = (sdk: string, details: Partial<Extract<RequestEvidence, { version: 2 }>>) =>
          expect(rows).toContainEqual({
            evidence: expect.objectContaining({
              realIp: '192.0.2.3',
              sdk,
              userAgent: `${sdk}/1 ${tenantId}`,
              ...details,
            }),
          });
        match('curl', { apiKeyId: issued.providerKeyId, clientKind: 'api' });
        match('python-requests', { apiKeyId: issued.providerKeyId, clientKind: 'api' });
        match('undici', { clientId, clientKind: 'api', grantId });
        match('node', {
          clientId,
          clientKind: 'mcp',
          grantId,
          mcp: expect.objectContaining({ clientInfo: { name: 'Evidence', version: '1' }, name: 'fixture_read' }),
        });
      }),
    ),
  ),
);
