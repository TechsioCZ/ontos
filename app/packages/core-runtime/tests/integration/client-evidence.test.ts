import type { RequestEvidence } from '../../src/http/request-evidence.ts';
import { SecureRandom } from 'effect/crypto';
import { Context, Effect, Layer, Logger, Schema } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { OAuthAuthenticationAudit, OAuthAuthenticationAuditLive } from '../../src/auth/oauth-authentication-audit.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { requestTelemetryMiddleware } from '../../src/observability/request-telemetry.ts';
import { persistReadEvidence } from '../../src/reads/repository.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

it.live('projects trusted IDs and HTTP evidence into read and connection rows without credential material', () =>
  Effect.scoped(
    Effect.gen(function* storedClients() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* makeTestPgClient(connections.admin.connectionString);
      const executor = yield* makeTestDatabaseFromClient(
        yield* makeTestPgClient(connections.runtime.connectionString),
        coreRelations,
      );
      const tenantId = SecureRandom.uuidV4Unsafe();
      const principalId = SecureRandom.uuidV4Unsafe();
      const legalEntityId = SecureRandom.uuidV4Unsafe();
      const grantId = SecureRandom.uuidV4Unsafe();
      const authBindingId = SecureRandom.uuidV4Unsafe();
      const keyId = SecureRandom.uuidV4Unsafe();
      const logs: string[] = [];
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* cleanup() {
          yield* admin.unsafe('delete from core.audit_events where tenant_id=$1', [tenantId]);
          yield* admin.unsafe('delete from core.data_access_events where tenant_id=$1', [tenantId]);
          yield* admin.unsafe('delete from core.principal_auth_bindings where tenant_id=$1', [tenantId]);
          yield* admin.unsafe('delete from core.principals where tenant_id=$1', [tenantId]);
          yield* admin.unsafe('delete from core.legal_entities where tenant_id=$1', [tenantId]);
          yield* admin.unsafe('delete from core.tenants where tenant_id=$1', [tenantId]);
        }).pipe(Effect.orDie),
      );
      yield* admin.unsafe(
        `insert into core.tenants (tenant_id,slug,name,status,default_locale) values ($1,$2,'Clients','active','en')`,
        [tenantId, `clients-${tenantId}`],
      );
      yield* admin.unsafe(
        `insert into core.legal_entities (tenant_id,legal_entity_id,legal_name,registration_country,registration_number,status) values ($1,$2,'Client','CZ',$3,'active')`,
        [tenantId, legalEntityId, legalEntityId],
      );
      yield* admin.unsafe(
        `insert into core.principals (tenant_id,principal_id,kind,display_name,status) values ($1,$2,'service','Client','active')`,
        [tenantId, principalId],
      );
      yield* admin.unsafe(
        `insert into core.principal_auth_bindings (tenant_id,principal_id,principal_auth_binding_id,authentication_namespace_id,provider,provider_subject_id,subject_type,status) values ($1,$2,$3,'client.fixture','better_auth',$4,'api_key','active')`,
        [tenantId, principalId, authBindingId, keyId],
      );
      const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
        authBindingId,
        authContextRef: `better-auth-api-key:${keyId}`,
        authMethod: 'api_key',
        principalId,
        tenantId,
      });
      const read = persistReadEvidence(executor, {
        accessKind: 'list',
        captureMode: 'metadata_only',
        outcome: 'allowed',
        outcomeCode: 'read_allowed',
        outcomeStage: 'execution',
        policyKey: 'client.fixture',
        readKey: 'client.list',
        resultCount: 1,
        scope: { ...principal, correlationId: SecureRandom.uuidV4Unsafe() },
        servingModuleKey: 'core.shell',
      }).pipe(Effect.as(HttpServerResponse.empty()), Effect.orDie);
      const audit = Context.get(
        yield* Layer.build(OAuthAuthenticationAuditLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, { executor })))),
        OAuthAuthenticationAudit,
      );
      const exchange = (operation: 'mcp' | 'mcp_tool') =>
        audit
          .record({
            authBindingId: null,
            authMethod: 'oauth_connection',
            eventType: 'authn.connector_exchange',
            evidence: { operation },
            grant: {
              clientId: 'client-fixture',
              clientName: 'Client',
              grantId,
              legalEntityId,
              tenantId,
              userPrincipalId: principalId,
            },
            outcome: 'succeeded',
            outcomeCode: 'connector_exchange',
            principalId,
          })
          .pipe(Effect.as(HttpServerResponse.empty()), Effect.orDie);
      const { dispose, handler } = HttpRouter.toWebHandler(
        Layer.mergeAll(
          requestTelemetryMiddleware,
          HttpRouter.add('POST', '/reads/list', read),
          HttpRouter.add('POST', '/api/symmy/v1/jobs', read),
          HttpRouter.add('POST', '/mcp', exchange('mcp_tool')),
          HttpRouter.add('POST', '/oauth/token', exchange('mcp')),
          Logger.layer([Logger.formatJson.pipe(Logger.map((line) => logs.push(line)))]),
        ),
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const send = (path: string, headers: Record<string, string>) =>
        Effect.promise(() =>
          handler(
            new Request(`https://example.invalid${path}`, {
              headers: { ...headers, 'x-real-ip': '192.0.2.3' },
              method: 'POST',
            }),
            Context.empty(),
          ),
        );
      yield* send('/reads/list', { 'user-agent': 'curl/8', 'x-api-key': 'FAKE_KEY' });
      yield* send('/api/symmy/v1/jobs', { 'user-agent': 'python-requests/2', 'x-api-key': 'FAKE_SYMMY_KEY' });
      yield* send('/mcp', {
        authorization: 'Bearer FAKE_TOKEN',
        'mcp-method': 'tools/call',
        'mcp-name': 'ontos_read',
        'mcp-protocol-version': '2026-07-28',
        'mcp-session-id': 'FAKE_SESSION',
      });
      yield* send('/oauth/token', { authorization: 'Basic FAKE_OAUTH' });
      const rows = yield* admin.unsafe(
        `select request_evidence || jsonb_build_object('authMethod', auth_method, 'apiKeyId', replace(auth_context_ref, 'better-auth-api-key:', '')) as evidence from core.data_access_events where tenant_id=$1 union all select evidence_json->'requestEvidence' as evidence from core.audit_events where tenant_id=$1`,
        [tenantId],
      );
      expect(rows).toHaveLength(4);
      const match = (details: Partial<Extract<RequestEvidence, { version: 2 }>>) =>
        expect(rows).toContainEqual({ evidence: expect.objectContaining({ realIp: '192.0.2.3', ...details }) });
      match({ apiKeyId: keyId, authMethod: 'api_key', sdk: 'curl' });
      match({ apiKeyId: keyId, path: '/api/symmy/v1/jobs', sdk: 'python-requests' });
      match({ clientId: 'client-fixture', grantId, path: '/oauth/token' });
      match({
        clientKind: 'mcp',
        grantId,
        mcp: expect.objectContaining({ name: 'ontos_read', sessionDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) }),
      });
      expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ logs, rows })).not.toContain('FAKE_');
      expect(logs.join('')).not.toContain(keyId);
    }),
  ),
);
