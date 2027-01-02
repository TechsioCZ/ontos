import { createHash, randomBytes, randomUUID } from 'node:crypto';

import {
  loadDatabaseConnectionPair,
  OAuthAuthenticationAuditLive,
  OAuthGrantRegistryLive,
  PrincipalResolver,
} from '@app/core-runtime';
import { SubjectAccessInspection } from '@app/core-runtime/access/enforcement';
import { agentConnectionIdOfGrant } from '@app/core-runtime/access/intent/agent-connections';
import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '@app/core-runtime/db/client';
import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { NodeCrypto } from '@effect/platform-node';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/client';
import { and, eq, sql } from 'drizzle-orm';
import { Context, Deferred, Effect, Fiber, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpRouter } from 'effect/http';

import { auditEvents } from '../../../../packages/core-runtime/src/db/schema.ts';
import { AuthConfig, loadAuthConfig } from '../../api/auth/config.ts';
import { AuthDatabase, makeAuthDatabase } from '../../api/auth/db/client.ts';
import { OAuthCredentialsLive } from '../../api/auth/db/oauth-credentials-live.ts';
import { OAuthFlowLive } from '../../api/auth/db/oauth-flow-live.ts';
import {
  account,
  oauthAccessToken,
  oauthClient,
  oauthClientResource,
  oauthConsent,
  oauthRefreshToken,
  oauthResource,
  session,
  user,
  verification,
} from '../../api/auth/db/schema.ts';
import { InvitationTransportLive } from '../../api/auth/invitation/transport.ts';
import { refreshTokenStorageKey } from '../../api/auth/oauth-server/endpoint-guards.ts';
import { OAuthServerTransportLive } from '../../api/auth/oauth-server/transport.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import { ensureStageAccountAuthUser } from '../../api/auth/stage-accounts-bootstrap-runtime-infrastructure.ts';
import { authenticateMcpRequest, OAuthAccessTokensLive } from '../../api/mcp/connection.ts';
import { serveMcp } from '../../api/mcp/http.ts';
import { approveDraftGrant, findGrant, insertDraftGrant } from '../../api/oauth-connections/grant-store.ts';
import { loadOAuthServerConfig } from '../../api/oauth-connections/server-config.ts';
import { makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';
import { shellTestAuthentication, testAgentConnectionStoreLive } from '../support/shell-authentication.ts';

const EDGE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
const MCP_PROTOCOL = '2026-07-28';
const CALLBACK = 'http://127.0.0.1:5555/callback';
const notAsked = () => Effect.die('the live check asks only whether the person may use their company');
const inOneHour = sql<Date>`now() + interval '1 hour'`;
const Redirect = Schema.Struct({
  redirect_uri: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
});
const TokensSchema = Schema.Struct({ access_token: Schema.String, refresh_token: Schema.String });

const tokensOf = (response: Response) =>
  Effect.promise(() => response.json()).pipe(Effect.flatMap(Schema.decodeUnknownEffect(TokensSchema)));

/** Like a browser: the last value of a name wins. */
const cookieOf = ({ setCookieHeaders }: { readonly setCookieHeaders: readonly string[] }) => {
  const jar = new Map<string, string>();
  for (const header of setCookieHeaders) {
    const [pair = ''] = header.split(';', 1);
    jar.set(pair.slice(0, pair.indexOf('=')), pair);
  }
  return [...jar.values()].join('; ');
};

/**
 * The real provider, OAuth server, grant registry, audit and MCP authentication behind their HTTP routes. Doubles: how
 * a person's principal is found, and the answer that they may use their company.
 */
const world = Effect.gen(function* connectedAppsWorld() {
  const connections = yield* loadDatabaseConnectionPair();
  const persistence = yield* makeAuthDatabase(connections.runtime);
  const admin = (yield* makeAuthDatabase(connections.admin)).executor;
  const core = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const config = { ...(yield* loadAuthConfig()), connectionString: connections.runtime.connectionString };
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const people = new Map<string, string>();
  const identity = (userId: string) =>
    Effect.succeed({
      authBindingId: randomUUID(),
      displayName: 'Connected',
      principalId: people.get(userId) ?? tenantId,
      principalKind: 'human' as const,
      tenantId,
    });
  const resolver = makePrincipalResolverDouble({
    resolveBetterAuthUserForTenant: identity,
    resolveDefaultBetterAuthUser: identity,
  });
  const databases = Context.empty().pipe(
    Context.add(AuthConfig, config),
    Context.add(AuthDatabase, persistence),
    Context.add(CoreDatabase, core),
  );
  const auth = yield* shellTestAuthentication({ allowFixtureSignUp: true }).pipe(
    Effect.provideContext(Context.add(databases, PrincipalResolver, resolver)),
  );
  const services = (yield* Layer.build(
    Layer.mergeAll(
      OAuthGrantRegistryLive,
      OAuthCredentialsLive,
      OAuthAuthenticationAuditLive,
      OAuthFlowLive,
      OAuthAccessTokensLive,
      testAgentConnectionStoreLive,
    ),
  ).pipe(Effect.provideContext(databases))).pipe(
    Context.add(AuthenticationService, auth),
    Context.add(SubjectAccessInspection, {
      actions: notAsked,
      capabilities: notAsked,
      inspect: notAsked,
      list: notAsked,
      scope: () => Effect.succeed({ decision: 'allowed' as const, inspectionOnly: true as const, reasonCodes: [] }),
      staged: notAsked,
    }),
  );
  const mcp = serveMcp({
    authenticate: (token) =>
      authenticateMcpRequest(token).pipe(
        Effect.match({
          onFailure: () => ({ kind: 'invalid' as const }),
          onSuccess: ({ grant }) => ({
            clientId: grant.clientId,
            grantId: grant.grantId,
            kind: 'ok' as const,
            tools: Effect.succeed({ kind: 'ok' as const, tools: [] }),
          }),
        }),
      ),
    config: loadOAuthServerConfig.pipe(
      Effect.map(({ issuer, resource }) => ({
        issuer,
        prmUrl: `${resource}-metadata`,
        publicOrigin: new URL(resource).origin,
        resource,
      })),
    ),
  });
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        Layer.mergeAll(InvitationTransportLive, OAuthServerTransportLive, requestTelemetryMiddleware),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
  const send = (
    path: string,
    init: {
      readonly body?: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly method?: string;
    } = {},
  ) =>
    Effect.promise(() =>
      handler(
        new Request(new URL(path, config.baseUrl), {
          redirect: 'manual',
          ...init,
          headers: { origin: config.baseUrl, 'user-agent': EDGE, 'x-real-ip': '203.0.113.66', ...init.headers },
        }),
        services,
      ),
    );
  const json = (path: string, body: Readonly<Record<string, boolean | string>>, cookie = '') =>
    send(path, {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', cookie },
      method: 'POST',
    });

  yield* admin.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale) values (${tenantId}, ${tenantId}, 'Connected', 'active', 'cs')`,
    'objects',
  );
  yield* admin.execute(
    sql`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status) values (${legalEntityId}, ${tenantId}, 'Connected', 'CZ', ${legalEntityId}, 'active')`,
    'objects',
  );
  const addPrincipal = Effect.fnUntraced(function* addPrincipal(kind: 'agent' | 'human') {
    const principalId = randomUUID();
    yield* admin.execute(
      sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status) values (${principalId}, ${tenantId}, ${kind}, 'Connected', 'active')`,
      'objects',
    );
    return principalId;
  });
  const clientId = `connected-${randomUUID()}`;
  yield* Effect.acquireRelease(
    admin.insert(oauthClient).values({
      clientId,
      grantTypes: ['authorization_code', 'refresh_token'],
      id: clientId,
      name: 'Connected app',
      redirectUris: [CALLBACK],
      requirePKCE: true,
      responseTypes: ['code'],
      scopes: ['openid', 'profile', 'email', 'offline_access', 'ontos'],
      tokenEndpointAuthMethod: 'none',
    }),
    () =>
      admin
        .delete(user)
        .where(sql`${user.id} = any(${sql.param([...people.keys()])}::text[])`)
        .pipe(
          Effect.andThen(admin.delete(oauthClient).where(eq(oauthClient.clientId, clientId))),
          Effect.andThen(
            admin.execute(sql`delete from core.oauth_connection_grants where tenant_id = ${tenantId}`, 'objects'),
          ),
          Effect.orDie,
        ),
  );
  const resource = `${new URL(config.baseUrl).origin}/mcp`;
  yield* admin
    .insert(oauthResource)
    .values({ id: randomUUID(), identifier: resource, name: 'OntOS MCP' })
    .onConflictDoNothing();
  yield* admin.insert(oauthClientResource).values({ clientId, id: randomUUID(), resourceId: resource });
  const newUser = Effect.gen(function* createUser() {
    const email = `${randomUUID()}@example.test`;
    const password = randomUUID();
    const id = yield* auth.createFixtureUser(email, 'Connected', password);
    people.set(id, yield* addPrincipal('human'));
    yield* admin.update(user).set({ emailVerified: true }).where(eq(user.id, id));
    return { email, id, password };
  });
  const signIn = Effect.fnUntraced(function* signIn(person: Person) {
    const cookie = cookieOf(yield* auth.signIn(person.email, person.password, new Headers()));
    const [opened] = yield* admin
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, person.id))
      .orderBy(sql`${session.createdAt} desc`)
      .limit(1);
    return { cookie, sessionId: opened?.id ?? '' };
  });
  /** What `/oauth-connections/draft` and `/approve` store once the person's rights were read. */
  const draft = Effect.fnUntraced(function* draft(person: Person, sessionId: string, agentId?: string) {
    const principalId = people.get(person.id) ?? '';
    return yield* insertDraftGrant({
      actingKind: agentId === undefined ? 'human' : 'agent',
      actingPrincipalId: agentId ?? principalId,
      clientHost: '127.0.0.1',
      clientId,
      clientKind: 'loopback',
      clientLogoUri: null,
      clientName: 'Connected app',
      legalEntityId,
      modules: 'all',
      profileId: randomUUID(),
      sessionId,
      tenantId,
      userId: person.id,
      userPrincipalId: principalId,
      writePolicy: 'read_only',
    }).pipe(Effect.provideContext(services));
  });
  const approve = (person: Person, grant: Effect.Success<ReturnType<typeof draft>>) =>
    approveDraftGrant({ actorPrincipalId: people.get(person.id) ?? '', grant }).pipe(Effect.provideContext(services));
  const statusOf = (grantId: string) =>
    findGrant(grantId).pipe(
      Effect.provideContext(services),
      Effect.map((grant) => ({ reason: grant?.revokeReason, status: grant?.status })),
    );
  const token = (fields: Readonly<Record<string, string>>) =>
    send('/oauth/oauth2/token', {
      body: new URLSearchParams({ client_id: clientId, ...fields }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
  /** The whole connection of an app, as its person and the app run it over HTTP. */
  const connect = Effect.fnUntraced(function* connect(person: Person) {
    const { cookie, sessionId } = yield* signIn(person);
    const verifier = randomBytes(32).toString('base64url');
    const authorize = new URLSearchParams({
      client_id: clientId,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      redirect_uri: CALLBACK,
      resource,
      response_type: 'code',
      scope: 'openid profile email offline_access ontos',
      state: randomUUID(),
    });
    const started = yield* send(`/oauth/oauth2/authorize?${authorize.toString()}`, { headers: { cookie } });
    const connectPage = new URL(started.headers.get('location') ?? '', config.baseUrl);
    expect(connectPage.pathname, connectPage.href).toBe('/cs/pripojit');
    const grant = yield* draft(person, sessionId);
    expect(yield* approve(person, grant)).toBeDefined();
    const continued = yield* json(
      '/oauth/oauth2/continue',
      { oauth_query: connectPage.search.slice(1), postLogin: true },
      cookie,
    );
    const next = yield* Schema.decodeUnknownEffect(Redirect)(yield* Effect.promise(() => continued.json()));
    const consentPage = new URL(next.url ?? next.redirect_uri ?? '', config.baseUrl);
    expect(consentPage.pathname, consentPage.href).toBe('/cs/pripojit/souhlas');
    const consented = yield* json(
      '/oauth/oauth2/consent',
      { accept: true, oauth_query: consentPage.search.slice(1) },
      cookie,
    );
    const answer = yield* Schema.decodeUnknownEffect(Redirect)(yield* Effect.promise(() => consented.json()));
    const code = new URL(answer.url ?? answer.redirect_uri ?? '').searchParams.get('code') ?? '';
    const tokens = yield* token({
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: CALLBACK,
      resource,
    });
    expect(tokens.status).toBe(200);
    return { cookie, grantId: grant.grantId, tokens: yield* tokensOf(tokens) };
  });
  const refresh = (refreshToken: string) => token({ grant_type: 'refresh_token', refresh_token: refreshToken });
  const callMcp = (accessToken: string) =>
    mcp(
      new Request(new URL('/mcp', config.baseUrl), {
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'tools/list',
          params: {
            _meta: {
              [CLIENT_CAPABILITIES_META_KEY]: {},
              [CLIENT_INFO_META_KEY]: { name: 'connected', version: '1' },
              [PROTOCOL_VERSION_META_KEY]: MCP_PROTOCOL,
            },
          },
        }),
        headers: {
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          'mcp-method': 'tools/list',
          'mcp-protocol-version': MCP_PROTOCOL,
        },
        method: 'POST',
      }),
    ).pipe(
      Effect.provideContext(services),
      Effect.map(({ status }) => status),
    );
  const userInfo = (accessToken: string) =>
    send('/oauth/oauth2/userinfo', { headers: { authorization: `Bearer ${accessToken}` } }).pipe(
      Effect.map(({ status }) => status),
    );
  const setPasswordByInvitation = Effect.fnUntraced(function* setPassword(userId: string, password: string) {
    const secret = randomBytes(32).toString('base64url');
    yield* admin.insert(verification).values({
      expiresAt: inOneHour,
      id: randomUUID(),
      identifier: `reset-password:${secret}`,
      value: userId,
    });
    return (yield* json('/invitation/set-password', { password, token: secret })).status;
  });
  const setPasswordByOperator = (person: Person, password: string) =>
    ensureStageAccountAuthUser(
      { authBaseUrl: config.baseUrl, authSecret: config.secret },
      { displayName: 'Connected', email: person.email, password: Redacted.make(password) },
    ).pipe(Effect.provideService(AuthDatabase, persistence));
  const endings = (grantId: string) =>
    admin
      .select({ evidence: auditEvents.evidenceJson, outcomeCode: auditEvents.outcomeCode })
      .from(auditEvents)
      .where(and(eq(auditEvents.eventType, 'oauth.connection.revoked'), eq(auditEvents.targetResourceId, grantId)));
  const keptOf = (person: Person) =>
    Effect.all(
      [oauthRefreshToken, oauthAccessToken, oauthConsent].map((table) =>
        admin.$count(table, eq(table.userId, person.id)),
      ),
      { concurrency: 1 },
    );
  return {
    addPrincipal,
    admin,
    approve,
    callMcp,
    clientId,
    connect,
    draft,
    endings,
    keptOf,
    newUser,
    refresh,
    setPasswordByInvitation,
    setPasswordByOperator,
    signIn,
    statusOf,
    tenantId,
    userInfo,
  };
});

type Person = Readonly<Record<'email' | 'id' | 'password', string>>;
type World = Effect.Success<typeof world>;

/** Stops every transaction that needs this table: its earlier locks are taken and nothing is committed. */
const holdTable = Effect.fnUntraced(function* holdTable(
  { admin }: World,
  table: 'auth.staff_security_events' | 'core.principal_auth_bindings',
) {
  const held = yield* Deferred.make<boolean>();
  const release = yield* Deferred.make<boolean>();
  const holder = yield* admin
    .transaction((transaction) =>
      transaction
        .execute(sql`lock table ${sql.raw(table)} in share mode`, 'objects')
        .pipe(Effect.andThen(Deferred.succeed(held, true)), Effect.andThen(Deferred.await(release))),
    )
    .pipe(Effect.forkScoped);
  yield* Deferred.await(held);
  return { release: Deferred.succeed(release, true).pipe(Effect.andThen(Fiber.join(holder))) };
});
/** Waits, in the database, until exactly this many of its connections wait for a lock. */
const untilWaiting = ({ admin }: World, connections: 1 | 2) =>
  admin.execute(
    sql`do $$ begin
      for attempt in 1..1000 loop
        perform pg_stat_clear_snapshot();
        if (select count(*) from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock') = ${sql.raw(String(connections))} then
          return;
        end if;
        perform pg_sleep(0.01);
      end loop;
      raise exception 'the expected connections never waited for a lock';
    end $$`,
    'objects',
  );

const ended = { reason: 'password_changed', status: 'revoked' } as const;

const disconnects = Effect.gen(function* disconnectsCase() {
  const here = yield* world;
  const [person, bystander] = [yield* here.newUser, yield* here.newUser];
  const mine = yield* here.connect(person);
  const other = yield* here.connect(bystander);
  // A second token without a browser session behind it, as a connector holds weeks after the sign-in.
  yield* here.admin.delete(session).where(eq(session.userId, person.id));
  const renewed = yield* here.refresh(mine.tokens.refresh_token);
  expect(renewed.status).toBe(200);
  const held = yield* tokensOf(renewed);
  for (const tokens of [held, other.tokens]) {
    expect(yield* here.callMcp(tokens.access_token)).toBe(200);
    expect(yield* here.userInfo(tokens.access_token)).toBe(200);
  }

  expect(yield* here.setPasswordByInvitation(person.id, randomUUID())).toBe(200);

  // The access token is minutes old and unexpired. It is refused at once, everywhere, and nothing renews it.
  expect(yield* here.callMcp(held.access_token)).toBe(401);
  expect(yield* here.userInfo(held.access_token)).toBe(401);
  expect((yield* here.refresh(held.refresh_token)).status).toBe(400);
  expect(yield* here.statusOf(mine.grantId)).toEqual(ended);
  expect(yield* here.keptOf(person)).toEqual([0, 0, 0]);
  const trail = yield* here.endings(mine.grantId);
  expect(trail).toHaveLength(1);
  expect(trail[0]).toMatchObject({
    evidence: {
      reason: 'password_changed',
      requestEvidence: {
        browser: 'Edg/159',
        grantId: mine.grantId,
        path: '/invitation/set-password',
        realIp: '203.0.113.66',
      },
    },
    outcomeCode: 'password_changed',
  });

  expect(yield* here.statusOf(other.grantId)).toMatchObject({ status: 'active' });
  expect(yield* here.callMcp(other.tokens.access_token)).toBe(200);
  expect(yield* here.userInfo(other.tokens.access_token)).toBe(200);
  expect((yield* here.refresh(other.tokens.refresh_token)).status).toBe(200);
  expect(yield* here.endings(other.grantId)).toHaveLength(0);
});

const operatorDisconnects = Effect.gen(function* operatorDisconnectsCase() {
  const here = yield* world;
  const person = yield* here.newUser;
  const mine = yield* here.connect(person);
  yield* here.setPasswordByOperator(person, `Aa1!${randomUUID()}`);
  expect(yield* here.callMcp(mine.tokens.access_token)).toBe(401);
  expect((yield* here.refresh(mine.tokens.refresh_token)).status).toBe(400);
  expect(yield* here.statusOf(mine.grantId)).toEqual(ended);
  expect(yield* here.endings(mine.grantId)).toMatchObject([{ evidence: { requestEvidence: null } }]);
});

const agentDisconnects = Effect.gen(function* agentDisconnectsCase() {
  const here = yield* world;
  const person = yield* here.newUser;
  const { sessionId } = yield* here.signIn(person);
  const grant = yield* here.draft(person, sessionId, yield* here.addPrincipal('agent'));
  expect(yield* here.approve(person, grant)).toBeDefined();
  const connectionId = agentConnectionIdOfGrant(grant.grantId);
  yield* here.admin.execute(
    sql`with company as (
        insert into core.access_scopes (scope_id, tenant_id, legal_entity_id)
        values (${randomUUID()}, ${here.tenantId}, ${grant.legalEntityId})
        on conflict do nothing returning scope_id
      )
      insert into core.access_agent_connections
        (agent_id, ceiling_json, connection_id, principal_id, revision, scope_id, status, tenant_id, valid_from, valid_until)
      select ${grant.actingPrincipalId}::uuid, '{}'::jsonb, ${connectionId}::uuid, ${grant.userPrincipalId}::uuid, 1, scope_id,
        'active', ${here.tenantId}::uuid, now(), now() + interval '1 day'
      from (select scope_id from company union select scope_id from core.access_scopes
        where tenant_id = ${here.tenantId} and legal_entity_id = ${grant.legalEntityId}) as scopes limit 1`,
    'objects',
  );
  expect(yield* here.setPasswordByInvitation(person.id, randomUUID())).toBe(200);
  expect(
    yield* here.admin.execute(
      sql`select status from core.access_agent_connections where connection_id = ${connectionId}`,
      'objects',
    ),
  ).toEqual([{ status: 'revoked' }]);
  expect(yield* here.statusOf(grant.grantId)).toEqual(ended);
});

const failsSafe = Effect.gen(function* failsSafeCase() {
  const here = yield* world;
  const person = yield* here.newUser;
  const mine = yield* here.connect(person);
  const hashOf = here.admin.select({ hash: account.password }).from(account).where(eq(account.userId, person.id));
  const before = yield* hashOf;
  const trigger = sql.identifier(`refuse_disconnect_${randomBytes(6).toString('hex')}`);
  expect(person.id).toMatch(/^[A-Za-z0-9]+$/u);
  const quotedId = `'${person.id}'`;
  // This built-in trigger function raises on any DELETE, so removing this one person's refresh tokens fails.
  yield* Effect.acquireUseRelease(
    here.admin.execute(
      sql`create trigger ${trigger} before delete on auth.oauth_refresh_token for each row when (old.user_id = ${sql.raw(quotedId)}) execute function suppress_redundant_updates_trigger()`,
      'objects',
    ),
    () =>
      here
        .setPasswordByInvitation(person.id, randomUUID())
        .pipe(Effect.tap((status) => Effect.sync(() => expect(status).toBeGreaterThanOrEqual(500)))),
    () => here.admin.execute(sql`drop trigger ${trigger} on auth.oauth_refresh_token`, 'objects').pipe(Effect.orDie),
  );
  // Nobody was told the password is set, and nothing of it happened.
  expect(yield* hashOf).toEqual(before);
  expect(yield* here.statusOf(mine.grantId)).toMatchObject({ status: 'active' });
  expect(yield* here.callMcp(mine.tokens.access_token)).toBe(200);
  expect(yield* here.endings(mine.grantId)).toHaveLength(0);
});

const approvalBehindReset = Effect.gen(function* approvalBehindResetCase() {
  const here = yield* world;
  const person = yield* here.newUser;
  const { sessionId } = yield* here.signIn(person);
  const held = yield* holdTable(here, 'auth.staff_security_events');
  const reset = yield* here.setPasswordByInvitation(person.id, randomUUID()).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 1);
  // The reset has ended what it saw. This request still passed as signed in, and its draft is new.
  const late = yield* here.draft(person, sessionId);
  const approval = yield* here.approve(person, late).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 2);
  yield* held.release;
  expect(yield* Fiber.join(reset)).toBe(200);
  expect(yield* Fiber.join(approval)).toBeUndefined();
  expect(yield* here.statusOf(late.grantId)).toMatchObject({ status: 'draft' });
});

const approvalBeforeReset = Effect.gen(function* approvalBeforeResetCase() {
  const here = yield* world;
  const person = yield* here.newUser;
  const { sessionId } = yield* here.signIn(person);
  const grant = yield* here.draft(person, sessionId);
  // The approval made the grant active but has not committed: the reset has to wait for it, then ends it.
  const held = yield* holdTable(here, 'core.principal_auth_bindings');
  const approval = yield* here.approve(person, grant).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 1);
  const reset = yield* here.setPasswordByInvitation(person.id, randomUUID()).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 2);
  yield* held.release;
  expect(yield* Fiber.join(approval)).toBeDefined();
  expect(yield* Fiber.join(reset)).toBe(200);
  expect(yield* here.statusOf(grant.grantId)).toEqual(ended);
});

const refreshDuringReset = Effect.gen(function* refreshDuringResetCase() {
  const here = yield* world;
  const person = yield* here.newUser;
  const mine = yield* here.connect(person);
  const held = yield* holdTable(here, 'auth.staff_security_events');
  const reset = yield* here.setPasswordByInvitation(person.id, randomUUID()).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 1);
  const refreshed = yield* here.refresh(mine.tokens.refresh_token).pipe(Effect.forkScoped);
  yield* untilWaiting(here, 2);
  yield* held.release;
  expect(yield* Fiber.join(reset)).toBe(200);
  expect((yield* Fiber.join(refreshed)).status).toBe(400);
  // A refresh inserts its new token after it used the old one, so one can land behind the reset. It is worth nothing.
  const stray = randomBytes(24).toString('base64url');
  yield* here.admin.insert(oauthRefreshToken).values({
    clientId: here.clientId,
    expiresAt: inOneHour,
    id: randomUUID(),
    referenceId: mine.grantId,
    scopes: ['openid', 'offline_access', 'ontos'],
    token: refreshTokenStorageKey(stray),
    userId: person.id,
  });
  expect((yield* here.refresh(stray)).status).toBe(400);
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('connected apps of a person who sets a password', (live) => {
  live.effect('end at once: the access token, its renewal and the consent, and nobody else’s', () =>
    Effect.scoped(disconnects),
  );
  live.effect('end when the operator tool sets the password', () => Effect.scoped(operatorDisconnects));
  live.effect('end with the agent connection they act through', () => Effect.scoped(agentDisconnects));
  live.effect('keep the old password when they cannot be ended', () => Effect.scoped(failsSafe));
  live.effect('cannot be approved by a sign-in the password change is ending', () =>
    Effect.scoped(approvalBehindReset),
  );
  live.effect('end when their approval was still being committed', () => Effect.scoped(approvalBeforeReset));
  live.effect('cannot be refreshed past the password change', () => Effect.scoped(refreshDuringReset));
});
