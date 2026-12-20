import type { JsonBody } from './http.mts';
import { Effect, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { withBusinessAccess } from './business-access.mts';
import { PortalPersonSchema } from './customers.mts';
import { StorefrontClientFileSchema } from './config.mts';

const id = (n: number) => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const sellingLegalEntityId = id(2);
const compositionRevision = 'a'.repeat(64);
const administrator = Schema.decodeUnknownSync(PortalPersonSchema)({
  email: 'admin@example.invalid',
  password: 'test',
  principalId: id(3),
});
const client = Schema.decodeUnknownSync(StorefrontClientFileSchema)({
  clientId: id(7),
  marketId: id(8),
  secret: 'test',
  sellingLegalEntityId,
  storefrontAppId: 'shop',
  storefrontApplicationId: id(9),
});
const binding = (n: number, buyer = n + 10) =>
  ({
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: id(n),
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    recipient: { principalId: id(buyer), tenantId },
    sellingLegalEntityId,
    subject: Redacted.make(`buyer${n}`),
  }) as const;
const scenario = (mode: string) =>
  Effect.gen(function* exercise() {
    yield* TestClock.setTime(400_000);
    const claims = {
      aud: 'commerce-storefront-api',
      compositionRevision,
      exp: mode === 'expired' ? 400 : 690,
      iat: mode === 'future' ? 401 : 390,
      iss: 'fixture',
      jti: id(6),
      principal: {
        authBindingId: id(7),
        authContextRef: 'fixture',
        authenticationNamespaceId: 'staff',
        authMethod: mode === 'session' ? 'session' : 'api_key',
        impersonatedByPrincipalId: mode === 'impersonated' ? id(99) : undefined,
        legalEntityId: mode === 'seller' ? id(88) : sellingLegalEntityId,
        principalId: client.clientId,
        tenantId,
        trustedStorefrontId: mode === 'wrongShop' ? 'other' : 'shop',
        trustedStorefrontResourceId: id(9),
      },
      routeScope: mode === 'route' ? { legalEntityId: sellingLegalEntityId, principalId: id(99), tenantId } : undefined,
      sub: client.clientId,
      targetBuildMarker: 'fixture',
      tokenUse: 'storefront_client_access',
      ver: 2,
    };
    const bearer = Redacted.make(`fixture.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`);
    const rows = new Map<number, string>();
    const revoked: string[] = [];
    const keys = new Map<string, string>();
    let out = false;
    let reads = 0;
    let used = false;
    let writes = 0;
    const headers = { 'cache-control': 'no-store' };
    const json = (body: JsonBody, status = 200) => Response.json(body, { headers, status });
    const permissions = ['counterparty.access.read', 'counterparty.access.manage'];
    const grant = (n: number) => ({
      grantId: id(17 + n),
      permission: 'counterparty.profile.read',
      principalId: id(n + 10),
      scope: 'STOREFRONT',
      state: 'ACTIVE',
    });
    const issue = async (req: Request, n: number, replay: boolean) => {
      if (
        (await req.text()) !==
        JSON.stringify({ permission: 'counterparty.profile.read', principalId: id(n + 10), scope: 'STOREFRONT' })
      ) {
        return json({}, 400);
      }
      if (!replay) {
        writes += 1;
      }
      if (n === 5 && mode === 'refused') {
        return json({}, 403);
      }
      if (n === 5 && mode === 'foreign') {
        return json({ grant: { ...grant(n), principalId: id(99) }, outcome: 'APPLIED' }, 201);
      }
      if (n === 5 && mode === 'reused') {
        return json({ grant: grant(n), outcome: 'ALREADY_ACTIVE' }, 201);
      }
      rows.set(n, id(n + 17));
      if (n === 5 && ((mode === 'lost' && !replay) || mode === 'unknown')) {
        throw new Error('lost');
      }
      return json({ grant: grant(n), outcome: 'APPLIED' }, 201);
    };
    const mutate = (req: Request, path: string, base: string, n: number) => {
      const key = req.headers.get('idempotency-key');
      if (key === null || (keys.has(path) && keys.get(path) !== key)) {
        return json({}, 409);
      }
      const replay = keys.has(path);
      keys.set(path, key);
      if (req.method === 'POST' && path === base) {
        return issue(req, n, replay);
      }
      if (req.method === 'DELETE' && path === `${base}/${id(n + 17)}`) {
        if (!replay) {
          revoked.push(id(n + 17));
        }
        if (mode === 'protected' && n === 5) {
          return json({}, 403);
        }
        rows.delete(n);
        if (mode === 'lost' && !replay) {
          throw new Error('lost');
        }
        return new Response(null, { headers, status: 204 });
      }
      return json({}, 404);
    };
    const grants = (req: Request, path: string) => {
      const n = path.includes(id(4)) ? 4 : 5;
      const base = `/storefront/v1/counterparties/${id(n)}/access-grants`;
      if (req.method === 'GET' && path === base) {
        reads += 1;
        const overlap =
          n === 4 &&
          (['overlap', 'wide'].includes(mode) || (mode === 'during' && rows.size === 2) || (mode === 'after' && used));
        return json({
          grants: [
            ...permissions.map((permission, i) => ({
              ...grant(n),
              grantId: id(50 + i),
              permission,
              principalId: administrator.principalId,
            })),
            ...(rows.has(n) ? [grant(n)] : []),
            ...(overlap ? [{ ...grant(5), scope: mode === 'wide' ? 'COUNTERPARTY' : 'STOREFRONT' }] : []),
          ],
        });
      }
      return mutate(req, path, base, n);
    };
    const send: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path.endsWith('/sign-in/email')) {
        return Response.json(
          {
            outcome: 'SESSION_CREATED',
            session: { providerSubjectId: mode === 'subject' ? 'wrong' : 'administrator' },
          },
          { headers: { 'set-cookie': '__Secure-commerce-portal.session_token=admin; Path=/; Secure; HttpOnly' } },
        );
      }
      if (path.endsWith('/sign-out')) {
        out = true;
        return json({ outcome: 'SESSION_REVOKED' });
      }
      if (
        req.headers.get('ontos-channel') !== 'B2B' ||
        req.headers.get('authorization') !== `Bearer ${Redacted.value(bearer)}`
      ) {
        return json({}, 403);
      }
      if (path === '/storefront/v1/context') {
        return json({
          channel: 'B2B',
          choices: [],
          market: { marketId: client.marketId, selectionSource: 'EXPLICIT', sellingLegalEntityId },
          status: 'RESOLVED',
        });
      }
      if (req.headers.get('ontos-customer-session') !== '__Secure-commerce-portal.session_token=admin') {
        return json({}, 403);
      }
      if (path === '/storefront/v1/me') {
        return json({
          counterparties: [4, 5].map((n) => ({
            counterpartyId: id(n),
            permissions: mode === 'missing' && n === 5 ? [] : permissions,
            profileId: id(n + 30),
          })),
        });
      }
      return await grants(req, path);
    };
    const success = yield* Effect.isSuccess(
      withBusinessAccess(
        {
          administrator,
          administratorSubject: Redacted.make('administrator'),
          bearer,
          client,
          compositionRevision,
          pair: [
            binding(4),
            binding(
              5,
              new Map([
                ['self', 3],
                ['duplicate', 14],
              ]).get(mode) ?? 15,
            ),
          ],
          portal: { authBaseUrl: 'https://portal.invalid', trustedOrigin: 'https://shop.invalid' },
          runId: id(80),
          storefrontApi: 'https://edge.invalid',
          tenantId,
        },
        Effect.sync(() => {
          used = true;
        }).pipe(Effect.andThen(mode === 'failure' ? Effect.fail('stop') : Effect.void)),
      ).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, send)),
    );
    return { out, reads, revoked, success, used, writes };
  });
const invalid = ['self', 'duplicate', 'session', 'impersonated', 'seller', 'wrongShop', 'expired', 'future', 'route'];
const before = [...invalid, 'subject', 'missing', 'overlap', 'wide'];
for (const mode of [
  ...before,
  'valid',
  'lost',
  'failure',
  'protected',
  'foreign',
  'reused',
  'refused',
  'unknown',
  'during',
  'after',
]) {
  it.effect(`business access: ${mode}`, () =>
    Effect.gen(function* verify() {
      const result = yield* scenario(mode);
      const used = ['valid', 'lost', 'failure', 'protected', 'after'].includes(mode);
      expect(result.success).toBe(mode === 'valid' || mode === 'lost');
      expect(result.used).toBe(used);
      expect(result.out).toBe(!invalid.includes(mode));
      expect(result.writes).toBe(before.includes(mode) ? 0 : 2);
      expect(result.revoked).toEqual(
        before.includes(mode) ? [] : [id(22), id(21)].slice(used || mode === 'during' ? 0 : 1),
      );
      if (result.success) {
        expect(result.reads).toBe(6);
      }
    }),
  );
}
