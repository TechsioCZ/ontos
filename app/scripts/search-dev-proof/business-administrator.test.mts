import { Layer, Effect, Option, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { openShellClient } from '../search-local/session.mts';
import { bootstrapBusinessAdministrator } from './business-administrator.mts';
import { PortalPersonSchema } from './customers.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

const id = (n: number) => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const sellingLegalEntityId = id(2);
const compositionRevision = 'a'.repeat(64);
const principalId = id(3);
const shellOrigin = 'https://shell.invalid';
const audience = 'commerce-customer-context';
const administrator = Schema.decodeUnknownSync(PortalPersonSchema)({
  email: 'admin@example.invalid',
  password: 'private',
  principalId: id(4),
});
const recipient = { principalId: administrator.principalId, tenantId };
const registry = 'party.registry';
const company = (n: number) =>
  ({
    counterpartyRef: {
      moduleId: registry,
      resourceId: id(n),
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    partyRef: { moduleId: registry, resourceId: id(n + 10), resourceType: 'party.registry.party', tenantId },
    profileRef: {
      moduleId: 'commerce.customer-context',
      resourceId: id(n + 20),
      resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
      tenantId,
    },
    rolePeriodRef: {
      moduleId: registry,
      resourceId: id(n + 30),
      resourceType: 'party.registry.counterparty-role-period',
      tenantId,
    },
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: sellingLegalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
  }) as const;
const buyer = (n: number) => ({
  counterpartyRef: company(n).counterpartyRef,
  recipient: { principalId: id(n + 40), tenantId },
  sellingLegalEntityId,
  subject: Redacted.make(`buyer${n}`),
});
const gateway = (mode: string) => {
  const claims = {
    aud: audience,
    compositionRevision,
    exp: 690,
    iat: 390,
    iss: 'fixture',
    jti: id(8),
    principal: {
      authBindingId: id(9),
      authContextRef: 'fixture',
      authenticationNamespaceId: 'ontos.staff.better-auth.v1',
      authMethod: 'api_key',
      legalEntityId: mode === 'seller' ? id(99) : sellingLegalEntityId,
      principalId: mode === 'owner' ? id(99) : principalId,
      tenantId: mode === 'tenant' ? id(99) : tenantId,
    },
    sub: principalId,
    targetBuildMarker: 'fixture',
    ver: 2,
  };
  return Response.json({
    apiBaseUrl: `/shell-super-app-api/module-api/${audience}/fixture/${audience}-api`,
    compositionRevision: mode === 'revision' ? 'b'.repeat(64) : compositionRevision,
    expiresAt: 690,
    token: `fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`,
  });
};
const exercise = (mode = 'ok') =>
  Effect.gen(function* simulate() {
    yield* TestClock.setTime(400_000);
    const keys: (string | null)[] = [];
    const requests: Schema.JsonObject[] = [];
    const receipts = new Map<string, Response>();
    const paths: string[] = [];
    const loginSubject = mode === 'subject' ? 'other' : 'administrator';
    const send: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      paths.push(path);
      if (path.endsWith('/sign-in/email')) {
        return Response.json(
          {
            outcome: 'SESSION_CREATED',
            session: {
              authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
              providerSubjectId: loginSubject,
              sessionRef: 'better-auth-session:ontos.commerce.portal.better-auth.v1:fixture',
              subjectType: 'user',
            },
          },
          { headers: { 'set-cookie': '__Secure-commerce-portal.session_token=admin; Path=/; Secure; HttpOnly' } },
        );
      }
      if (path.endsWith('/sign-out')) {
        return Response.json({ outcome: mode === 'logout' ? 'FAILED' : 'SESSION_REVOKED' });
      }
      const lifecycle = {
        authBindingId: id(9),
        cleanupPending: false,
        createdAt: '2026-01-01T00:00:00Z',
        enabled: true,
        expiresAt: null,
        name: null,
        start: null,
      };
      if (path.endsWith('/self')) {
        return Response.json({ ...lifecycle, secret: 'offline-only' });
      }
      if (path.endsWith('/self/status')) {
        return Response.json({ ...lifecycle, cleanupPending: mode === 'pending', enabled: false });
      }
      const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(await req.text());
      if (path.endsWith('/gateway-context')) {
        requests.push(body);
        return gateway(mode);
      }
      if (!path.endsWith('/actions/bootstrap-counterparty-access-administrator')) {
        return new Response(null, { status: 404 });
      }
      const key = req.headers.get('idempotency-key');
      keys.push(key);
      if (key === null) {
        return new Response(null, { status: 400 });
      }
      const cached = receipts.get(key);
      if (cached) {
        return cached.clone();
      }
      const n = Schema.decodeUnknownSync(Schema.JsonObject)(body['counterpartyRef'])['resourceId'] === id(5) ? 5 : 6;
      if (['partial', 'replay'].includes(mode) && keys.length === 2) {
        return new Response('private', { status: 503 });
      }
      if (
        JSON.stringify(body['recipient']) !== JSON.stringify({ principalId: recipient.principalId, tenantId }) ||
        req.headers.get('authorization')?.startsWith('Bearer fixture.') !== true
      ) {
        return new Response(null, { status: 403 });
      }
      const response = Response.json({
        grant: {
          catalogVersion: '1',
          counterpartyRef: company(mode === 'other' ? 8 : n).counterpartyRef,
          grantedAt: '1970-01-01T00:06:30.000Z',
          grantedBy: { principalId, tenantId },
          grantRef: {
            moduleId: 'commerce.customer-context',
            resourceId: id(mode === 'duplicate' ? 90 : n + 70),
            resourceType: 'commerce.customer-context.counterparty-commerce-access-grant',
            tenantId,
          },
          permission: 'counterparty.access.manage',
          reason: body['reason'],
          recipient: mode === 'wrong' ? buyer(5).recipient : recipient,
          revision: 1,
          scope: { kind: 'counterparty' },
          state: 'ACTIVE',
        },
        outcome: mode === 'existing' ? 'ALREADY_ACTIVE' : 'APPLIED',
      });
      receipts.set(key, response.clone());
      return response;
    };
    return yield* Effect.gen(function* run() {
      const client = yield* openShellClient(shellOrigin);
      const attempt = Effect.result(
        bootstrapBusinessAdministrator(
          {
            administrator,
            administratorSubject: Redacted.make('administrator'),
            companies: { companyA: company(5), companyB: company(6) },
            pair: [buyer(5), mode === 'overlap' ? { ...buyer(6), recipient } : buyer(6)],
            portal: { authBaseUrl: 'https://portal.invalid', trustedOrigin: shellOrigin },
            runId: id(10),
            sellingLegalEntityId,
            session: {
              client,
              compositionRevision,
              email: 'owner@example.invalid',
              principalId,
              shellOrigin,
              tenantId,
            },
          },
          (login) =>
            Option.isSome(login.sessionRef) &&
            Redacted.value(login.sessionRef.value) ===
              'better-auth-session:ontos.commerce.portal.better-auth.v1:fixture' &&
            Option.isSome(login.session) &&
            Option.isSome(login.subject) &&
            Redacted.value(login.session.value) === '__Secure-commerce-portal.session_token=admin' &&
            Redacted.value(login.subject.value) === 'administrator' &&
            mode !== 'mapping'
              ? Effect.succeed(recipient)
              : Effect.fail('private'),
        ),
      );
      const result = yield* attempt;
      const replay = mode === 'replay' ? yield* attempt : undefined;
      const checks = yield* (yield* ProofRecorder).checks;
      return { checks, installed: receipts.size, keys, paths, replay, requests, result };
    }).pipe(
      Effect.provideServiceEffect(ProofRecorder, proofRecorder),
      Effect.provideContext(yield* Layer.build(FetchHttpClient.layer)),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
  });
it.effect('uses fresh seller assertions, replays distinct company keys and revokes only the setup key', () =>
  Effect.gen(function* replay() {
    const first = yield* exercise();
    expect(Result.isSuccess(first.result)).toBe(true);
    expect(first.requests).toEqual(
      Array.from({ length: 2 }, () => ({ audience, compositionRevision, legalEntityId: sellingLegalEntityId })),
    );
    expect(new Set(first.keys).size).toBe(2);
    expect(first.keys).not.toContain(null);
    expect((yield* exercise()).keys).toEqual(first.keys);
    expect(first.paths.at(-1)).toMatch(/self\/status$/u);
  }),
);
it.effect('rejects unauthenticated, overlapping and foreign identities before granting', () =>
  Effect.gen(function* reject() {
    for (const mode of ['overlap', 'subject', 'mapping', 'logout', 'tenant', 'seller', 'revision', 'owner']) {
      const attempt = yield* exercise(mode);
      expect(Result.isFailure(attempt.result)).toBe(true);
      expect(attempt.keys).toEqual([]);
    }
  }),
);
it.effect('never adopts existing or ambiguous grants or removes a last administrator on partial failure', () =>
  Effect.gen(function* reject() {
    for (const mode of ['existing', 'other', 'wrong', 'duplicate', 'partial']) {
      const attempt = yield* exercise(mode);
      expect(Result.isFailure(attempt.result)).toBe(true);
      expect(JSON.stringify(attempt.result)).not.toContain('private');
      expect(attempt.keys).toHaveLength(['duplicate', 'partial'].includes(mode) ? 2 : 1);
      expect(attempt.paths.at(-1)).toMatch(/self\/status$/u);
      expect(attempt.paths.some((p) => p.includes('revoke'))).toBe(false);
    }
  }),
);

it.effect('replays the committed first receipt after a second-company failure without sign-in drift', () =>
  Effect.gen(function* replayPartial() {
    const { installed, keys, paths, replay, result } = yield* exercise('replay');
    expect(Result.isFailure(result)).toBe(true);
    expect(replay && Result.isSuccess(replay)).toBe(true);
    expect(keys).toHaveLength(4);
    expect(keys.slice(2)).toEqual(keys.slice(0, 2));
    expect(installed).toBe(2);
    expect(paths.filter((p) => p.endsWith('/sign-in/email'))).toHaveLength(2);
    expect(paths.filter((p) => p.endsWith('/sign-out'))).toHaveLength(2);
    expect(paths.filter((p) => p.endsWith('/self/status'))).toHaveLength(2);
  }),
);
it.effect('never validates administrator setup when key cleanup is unconfirmed', () =>
  Effect.gen(function* cleanupFailure() {
    const { checks, installed, result } = yield* exercise('pending');
    expect(installed).toBe(2);
    expect(Result.isFailure(result)).toBe(true);
    expect(checks).toMatchObject([{ phase: 'cleanup', step: 'owner api key revoke', verdict: 'FAIL' }]);
    expect(JSON.stringify({ checks, result })).not.toContain('offline-only');
  }),
);
