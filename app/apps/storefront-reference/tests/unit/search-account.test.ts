import { constVoid } from 'effect/Function';
import { accountLifecycle } from '../../src/search/account-lifecycle.ts';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { withNewD24Page } from '@app/storefront-foundation/d24';
import { fakeNetwork, json, referenceApiRules } from '@app/storefront-foundation/testing';
import { ConfigProvider, Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { answerAccount } from '../../src/bff/search-account.ts';
import { refreshAccount } from '../../src/search/account-request.ts';
import { storefrontWorld } from '../support/world.ts';

const host = 'shop.example.test';
const origin = `https://${host}`;
const company = '3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a';
const profileId = '93ae00b4-9c89-4453-a3aa-9b48ca21c023';
const portal = 'https://api.example.test/commerce-storefront-api-api/storefront/v1/portal-sessions';
const trusted = 'https://portal.example.test';
const pair = '__Secure-commerce-portal.session_token=abcdefgh.abc%2B%2F%3D';
const login = 'action=login&email=test%40example.test&password=example-only';
const cookie = `__Host-ontos-session=${encodeURIComponent(pair)}`;
const request = (body: string, session = '', headers: Record<string, string> = {}) =>
  new Request(`${origin}/search/account`, {
    body,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: session,
      host,
      origin,
      'sec-fetch-site': 'same-origin',
      'x-ontos-account': '1',
      ...headers,
    },
    method: 'POST',
  });
const run = (
  req: Request,
  signOut = 204,
  issued = json(
    201,
    { outcome: 'SESSION_CREATED' },
    {
      location: '/storefront/v1/portal-account',
      'ontos-portal-set-cookies': JSON.stringify([`${pair}; Max-Age=600; Domain=example.test; Secure; HttpOnly`]),
    },
  ),
  channel: 'B2B' | 'B2C' = 'B2B',
  me?: Response,
) => {
  const world = storefrontWorld({ channel }, [
    [(s) => s.method === 'POST' && s.url.href === portal, issued],
    [(s) => s.method === 'DELETE' && s.url.href === `${portal}/current`, new Response(null, { status: signOut })],
    [
      (s) => s.url.pathname.endsWith('/me'),
      me ??
        json(
          200,
          channel === 'B2C'
            ? { retailProfiles: [{ profileId, state: 'ACTIVE' }] }
            : { counterparties: [{ counterpartyId: company, permissions: [], profileId }] },
        ),
    ],
    ...referenceApiRules,
  ]);
  return Effect.gen(function* execute() {
    const { profile } = yield* StorefrontDeployment;
    const response = yield* answerAccount(profile, req);
    return { response, seen: world.network.seen };
  }).pipe(
    withNewD24Page(3),
    Effect.provide(world.layer),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          ONTOS_STOREFRONT_PORTAL_ORIGIN: trusted,
        }),
      ),
    ),
  );
};
it.effect('issues a private host cookie only after portal sign-in and trusted me admission', () =>
  Effect.gen(function* check() {
    const { response, seen } = yield* run(request(login));
    expect(response.status).toBe(204);
    const edge = seen.find((s) => s.url.href === portal);
    expect(edge?.headers['origin']).toBe(trusted);
    expect(edge?.headers['authorization']).toMatch(/^Bearer .+/u);
    expect(edge?.headers['ontos-channel']).toBe('B2B');
    expect(edge?.headers['idempotency-key']).toBeTruthy();
    expect(JSON.parse(edge?.body ?? '{}')).toEqual({ email: 'test@example.test', password: 'example-only' });
    expect(seen.find((s) => s.url.pathname.endsWith('/me'))?.headers['ontos-customer-session']).toBe(pair);
    const issued = response.headers.getSetCookie().find((value) => value.startsWith('__Host-ontos-session='));
    expect(issued).toContain(cookie);
    expect(issued).toContain('HttpOnly');
    expect(issued).toContain('Max-Age=600');
    expect(issued).toContain('Secure');
    expect(issued).toContain('Path=/');
    expect(issued).not.toContain('Domain');
    expect(response.body).toBeNull();
  }),
);
it.effect('no portal call on cross-origin, native form, or ambiguous credentials', () =>
  Effect.gen(function* check() {
    for (const req of [
      request(login, '', { origin: trusted }),
      request(login, '', { 'sec-fetch-site': 'same-site' }),
      request(login, '', { 'x-ontos-account': '' }),
      request(`${login}&password=other`),
      request(login, `${cookie}; ${cookie}`),
    ]) {
      const { response, seen } = yield* run(req);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(seen).toEqual([]);
    }
  }),
);
it.effect('rejects duplicate same-name session cookies even when the response claims success', () =>
  Effect.gen(function* check() {
    const issued = json(
      201,
      { outcome: 'SESSION_CREATED' },
      { location: '/storefront/v1/portal-account', 'ontos-portal-set-cookies': JSON.stringify([pair, pair]) },
    );
    const { response } = yield* run(request(login), 204, issued);
    expect(response.status).toBe(401);
    expect(response.headers.has('set-cookie')).toBe(false);
  }),
);
it.effect('never admits MFA or a raw Set-Cookie as a completed edge session', () =>
  Effect.gen(function* check() {
    const location = '/storefront/v1/portal-account';
    for (const issued of [
      json(
        201,
        { methods: ['otp'], outcome: 'MFA_REQUIRED' },
        { location, 'ontos-portal-set-cookies': JSON.stringify([pair]) },
      ),
      json(201, { outcome: 'SESSION_CREATED' }, { location, 'set-cookie': pair }),
    ]) {
      const { response, seen } = yield* run(request(login), 204, issued);
      expect(response.status).toBe(401);
      expect(response.headers.has('set-cookie')).toBe(false);
      expect(seen.some((s) => s.url.pathname.endsWith('/me'))).toBe(false);
    }
  }),
);
it.effect('revokes an inadmissible new session with a distinct mutation key', () =>
  Effect.gen(function* check() {
    const { response, seen } = yield* run(request(login), 204, undefined, 'B2C', json(200, { retailProfiles: [] }));
    expect(response.status).toBe(403);
    const mutations = seen.filter((s) => s.url.href.startsWith(portal));
    expect(mutations.map((s) => s.method)).toEqual(['POST', 'DELETE']);
    expect(mutations.map((s) => s.headers['ontos-channel'])).toEqual(['B2C', 'B2C']);
    expect(mutations[1]?.headers['ontos-customer-session']).toBe(pair);
    expect(mutations[0]?.headers['idempotency-key']).not.toBe(mutations[1]?.headers['idempotency-key']);
  }),
);
it.effect('company state and changes use only current me grants', () =>
  Effect.gen(function* check() {
    const state = yield* run(request('action=state', cookie));
    expect(yield* Effect.promise(() => state.response.json())).toEqual({
      audience: { company: null, market: null, signedIn: true },
      companies: [company],
    });
    const allowed = yield* run(request(`action=company&company=${company}`, cookie));
    expect(allowed.response.headers.get('set-cookie')).toContain(`ontos-company=${company}`);
    const denied = yield* run(request(`action=company&company=${profileId}`, cookie));
    expect(denied.response.status).toBe(403);
    expect(denied.response.headers.has('set-cookie')).toBe(false);
  }),
);
it.effect('revokes the exact portal pair and clears both cookies even when revocation fails', () =>
  Effect.gen(function* check() {
    for (const status of [204, 503]) {
      const { response, seen } = yield* run(request('action=logout', `${cookie}; ontos-company=${company}`), status);
      expect(response.status).toBe(status === 204 ? 204 : 502);
      const edge = seen.find((s) => s.url.href === `${portal}/current`);
      expect(edge?.headers['cookie']).toBeUndefined();
      expect(edge?.headers['ontos-customer-session']).toBe(pair);
      expect(edge?.headers['origin']).toBe(trusted);
      expect(edge?.headers['idempotency-key']).toBeTruthy();
      expect(edge?.headers['authorization']).toMatch(/^Bearer .+/u);
      const cleared = response.headers.getSetCookie();
      expect(cleared).toHaveLength(2);
      expect(cleared.every((value) => value.includes('Max-Age=0'))).toBe(true);
    }
  }),
);

it.effect(
  'a failed logout re-reads the audience and cannot restore private results from a still-signed-in response',
  () =>
    Effect.gen(function* check() {
      for (const signedIn of [false, true]) {
        const network = fakeNetwork([
          [(s) => s.body === 'action=logout', new Response(null, { status: 502 })],
          [
            (s) => s.body === 'action=state',
            json(200, { audience: { company: null, market: null, signedIn }, companies: [] }),
          ],
        ]);
        const result = yield* refreshAccount(origin, constVoid, { action: 'logout' }).pipe(
          Effect.provide(network.layer),
        );
        expect(network.seen.map(({ body }) => body)).toEqual(['action=logout', 'action=state']);
        expect(result.failed).toBe(true);
        if (signedIn) {
          expect(result.account).toBeNull();
        } else {
          expect(result.account?.audience.signedIn).toBe(false);
        }
      }
    }),
);

it.effect('a forbidden company is a denial, not an empty listing or a successful switch', () =>
  Effect.gen(function* check() {
    for (const status of [204, 403, 503]) {
      const selected = status === 204 ? profileId : company;
      const network = fakeNetwork([
        [(s) => s.body === `action=company&company=${profileId}`, new Response(null, { status })],
        [
          (s) => s.body === 'action=state',
          json(200, { audience: { company: selected, market: null, signedIn: true }, companies: [selected] }),
        ],
      ]);
      const result = yield* refreshAccount(origin, constVoid, { action: 'company', company: profileId }).pipe(
        Effect.provide(network.layer),
      );
      expect(result.denied).toBe(status === 403);
      expect(result.failed).toBe(status !== 204);
      expect(result.account?.companies).toEqual([selected]);
      expect(network.seen.map((s) => s.headers['x-ontos-account'])).toEqual(['1', '1']);
    }
  }),
);

it.effect('Retail login admits an active profile and state never offers a company', () =>
  Effect.gen(function* check() {
    const issued = yield* run(request(login), 204, undefined, 'B2C');
    expect(issued.response.status).toBe(204);
    expect(issued.response.headers.get('set-cookie')).toContain(cookie);
    const current = yield* run(request('action=state', cookie), 204, undefined, 'B2C');
    expect(yield* Effect.promise(() => current.response.json())).toEqual({
      audience: { company: null, market: null, signedIn: true },
      companies: [],
    });
  }),
);

const reply = (signedIn: boolean) => ({
  account: { audience: { company: Option.none<string>(), market: Option.none<string>(), signedIn }, companies: [] },
  denied: false,
  failed: false,
});
it('drops late account reads across peer changes, page hiding, restoration and disposal', () => {
  const pending: Parameters<Parameters<typeof accountLifecycle>[2]>[0][] = [];
  const events: string[] = [];
  const lifecycle = accountLifecycle(
    () => {
      events.push('clear');
    },
    (state, transitioned) => {
      events.push(`${String(state.account?.audience.signedIn)}:${String(transitioned)}`);
    },
    (receive) => {
      pending.push(receive);
    },
    reply(true).account.audience,
    constVoid,
  );
  lifecycle.read();
  lifecycle.transition();
  pending[1]?.(reply(false));
  pending[0]?.(reply(true));
  expect(events).toEqual(['clear', 'false:true']);
  lifecycle.transition({ action: 'company', company });
  lifecycle.hide();
  pending[2]?.(reply(true));
  lifecycle.transition();
  expect(pending).toHaveLength(3);
  lifecycle.restore();
  expect(events.slice(2)).toEqual(['clear', 'clear', 'clear', 'clear']);
  pending[3]?.(reply(false));
  lifecycle.read();
  lifecycle.dispose();
  pending[4]?.(reply(true));
  expect(events.at(-1)).toBe('false:true');
});

it.effect('a revoked selection expires only the company cookie before the next state read', () =>
  Effect.gen(function* check() {
    const { response } = yield* run(request('action=state', `${cookie}; ontos-company=${profileId}`));
    expect(response.status).toBe(409);
    expect(response.headers.getSetCookie()).toEqual([expect.stringContaining('ontos-company=')]);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(response.body).toBeNull();
  }),
);

it.effect('expiry and revocation invalidate before retry, even if the retry fails', () =>
  Effect.gen(function* check() {
    for (const status of [401, 409]) {
      const events: string[] = [];
      const network = fakeNetwork([
        [() => events.length === 0, new Response(null, { status })],
        [() => true, new Response(null, { status: 503 })],
      ]);
      const result = yield* refreshAccount(origin, () => {
        events.push(`lost after ${network.seen.length}`);
      }).pipe(Effect.provide(network.layer));
      expect(events).toEqual(['lost after 1']);
      expect(network.seen).toHaveLength(2);
      expect(result.account).toBeNull();
    }
  }),
);

const selectedReply = (id: string) => ({
  ...reply(true),
  account: { audience: { ...reply(true).account.audience, company: Option.some(id) }, companies: [id] },
});
const context = (broadcast: Parameters<typeof accountLifecycle>[4]) => {
  const pending: { lost: () => void; receive: Parameters<Parameters<typeof accountLifecycle>[2]>[0] }[] = [];
  let denied = false;
  let visible = true;
  let cursor = 'second';
  let ticket = 0;
  const lifecycle = accountLifecycle(
    () => {
      visible = false;
    },
    (state, discard, generation) => {
      ({ denied } = state);
      ticket = generation;
      visible = state.account !== null;
      if (discard) {
        cursor = '';
      }
    },
    (receive, lost) => {
      pending.push({ lost, receive });
    },
    selectedReply(company).account.audience,
    broadcast,
  );
  return {
    denied: () => denied,
    generation: () => ticket,
    lifecycle,
    paginate: () => {
      cursor = 'third';
    },
    pending,
    view: () => ({ cursor, visible }),
  };
};
it('implicit loss clears a visible peer before retry and rejects its late proof without echoing', () => {
  const peer = context(() => {
    throw new Error('invalidation echoed');
  });
  const source = context(() => peer.lifecycle.transition());
  peer.lifecycle.read();
  source.lifecycle.read();
  source.pending[0]?.lost();
  expect(source.view().visible).toBe(false);
  expect(peer.view().visible).toBe(false);
  peer.pending[0]?.receive(selectedReply(company));
  expect(peer.view().visible).toBe(false);
  peer.pending[1]?.lost();
  peer.pending[1]?.receive(reply(false));
  expect(peer.view()).toEqual({ cursor: '', visible: true });
  expect(peer.pending).toHaveLength(2);
});
it('restoration keeps a page only for the last proven company, including after a switch', () => {
  const peer = context(constVoid);
  peer.lifecycle.hide();
  peer.lifecycle.restore();
  expect(peer.view().visible).toBe(false);
  peer.pending[0]?.receive(selectedReply(company));
  expect(peer.view().cursor).toBe('second');
  peer.lifecycle.transition({ action: 'company', company: profileId });
  expect(peer.view().visible).toBe(false);
  peer.pending[1]?.receive(selectedReply(profileId));
  expect(peer.view().cursor).toBe('');
  peer.paginate();
  peer.lifecycle.hide();
  peer.lifecycle.restore();
  peer.pending[2]?.receive(selectedReply(profileId));
  expect(peer.view().cursor).toBe('third');
  peer.lifecycle.hide();
  peer.lifecycle.restore();
  peer.pending[3]?.receive(selectedReply(company));
  expect(peer.view().cursor).toBe('');
});

it.effect('expired state refuses the old audience and expires both cookies', () =>
  Effect.gen(function* check() {
    const expired = json(401, {
      _tag: 'StorefrontAuthenticationProblem',
      code: 'CUSTOMER_SESSION_EXPIRED',
      correlationId: 'edge-correlation',
      detail: 'expired',
      messageKey: 'storefront.search',
      severity: 'error',
      status: 401,
      title: 'expired',
      type: 'https://ontos.dev/problems/search',
    });
    const { response } = yield* run(
      request('action=state', `${cookie}; ontos-company=${company}`),
      200,
      undefined,
      'B2B',
      expired,
    );
    expect(response.status).toBe(401);
    expect(response.body).toBeNull();
    const cleared = response.headers.getSetCookie();
    expect(cleared).toHaveLength(2);
    expect(cleared.every((value) => value.includes('Max-Age=0'))).toBe(true);
  }),
);

it('signed suggestion loss clears both views and rejects delayed reads without repeating anonymous refusals', () => {
  for (const reason of ['ACCESS_DENIED', 'SIGN_IN_REQUIRED'] as const) {
    const peer = context(() => {
      throw new Error('peer echoed');
    });
    const source = context((message) => {
      if (message !== 'recheck') {
        peer.lifecycle.transition();
      }
    });
    source.lifecycle.read();
    source.pending[0]?.receive(selectedReply(company));
    peer.lifecycle.read();
    const ticket = source.generation();
    const question = { kind: 'suggestions', language: 'en', query: 'private' } as const;
    const refusal = {
      identity: { audience: selectedReply(company).account.audience, question },
      outcome: 'REFUSED',
      reason,
    } as const;
    source.lifecycle.observe(ticket, refusal);
    expect(source.view().visible).toBe(false);
    expect(peer.view().visible).toBe(false);
    peer.pending[0]?.receive(selectedReply(company));
    expect(peer.view().visible).toBe(false);
    source.pending[1]?.receive(reply(false));
    peer.pending[1]?.receive(reply(false));
    source.lifecycle.observe(ticket, refusal);
    source.lifecycle.observe(source.generation(), {
      ...refusal,
      identity: { audience: reply(false).account.audience, question },
    });
    expect(source.pending).toHaveLength(2);
    expect(peer.pending).toHaveLength(2);
    expect(source.view()).toEqual({ cursor: '', visible: true });
  }
});

it('same-audience signed restoration rechecks peers once and keeps verified pagination', () => {
  const peer = context(() => {
    throw new Error('peer echoed');
  });
  const source = context((message) => {
    expect(message).toBe('recheck');
    peer.lifecycle.recheck();
  });
  peer.lifecycle.read();
  source.lifecycle.hide();
  source.lifecycle.restore();
  source.pending[0]?.receive(selectedReply(company));
  expect(peer.view().visible).toBe(false);
  peer.pending[0]?.receive(selectedReply(company));
  expect(peer.view().visible).toBe(false);
  peer.pending[1]?.receive(selectedReply(company));
  expect(peer.view()).toEqual({ cursor: 'second', visible: true });
  expect(source.view()).toEqual(peer.view());
  expect(peer.pending).toHaveLength(2);
});

it('full and list access loss retire sibling answers and stop a denied query remounting across tabs', () => {
  for (const kind of ['full', 'list'] as const) {
    for (const reason of ['ACCESS_DENIED', 'SIGN_IN_REQUIRED'] as const) {
      const peer = context(() => {
        throw new Error('peer echoed');
      });
      const source = context((message) => {
        if (message !== 'recheck') {
          expect(message).toBe('refused');
          peer.lifecycle.transition(undefined, true);
        }
      });
      const signed = selectedReply(company);
      source.lifecycle.read();
      source.pending[0]?.receive(signed);
      peer.lifecycle.read();
      const ticket = source.generation();
      const question = { filters: {}, kind, language: 'en', query: 'private' } as const;
      const refusal = {
        identity: { audience: signed.account.audience, question },
        outcome: 'REFUSED',
        reason,
      } as const;
      source.lifecycle.observe(ticket, { ...refusal, reason: 'SEARCH_UNAVAILABLE' });
      expect(source.view().visible).toBe(true);
      source.lifecycle.observe(ticket, refusal);
      expect(source.view().visible).toBe(false);
      peer.pending[0]?.receive(signed);
      expect(peer.view().visible).toBe(false);
      source.pending[1]?.receive(signed);
      peer.pending[1]?.receive(signed);
      expect(source.denied()).toBe(true);
      expect(peer.denied()).toBe(true);
      expect(source.view().cursor).toBe('');
      source.lifecycle.observe(ticket, refusal);
      expect(source.pending).toHaveLength(2);
      source.lifecycle.transition();
      source.pending[2]?.receive(reply(false));
      source.lifecycle.observe(source.generation(), {
        ...refusal,
        identity: { audience: reply(false).account.audience, question },
      });
      expect(source.pending).toHaveLength(3);
      expect(peer.pending).toHaveLength(2);
      expect(source.denied()).toBe(false);
    }
  }
});

it('a queued recheck cannot swallow an independent restore after same-company session replacement', () => {
  const messages: string[] = [];
  const a = context(() => {
    messages.push('A');
  });
  const b = context(() => {
    messages.push('B');
  });
  const same = selectedReply(company);
  a.lifecycle.restore();
  a.pending[0]?.receive(same);
  const old = a.generation();
  expect(messages).toEqual(['A']);
  // The HttpOnly session changes before A’s queued message reaches B.
  b.lifecycle.restore();
  b.lifecycle.recheck();
  b.pending[0]?.receive(same);
  expect(b.view().visible).toBe(false);
  expect(messages).toEqual(['A']);
  b.pending[1]?.receive(same);
  expect(messages).toEqual(['A', 'B']);
  a.lifecycle.recheck();
  expect(a.view().visible).toBe(false);
  a.lifecycle.observe(old, {
    identity: { audience: same.account.audience, question: { kind: 'full', language: 'en', query: 'old' } },
    outcome: 'REFUSED',
    reason: 'ACCESS_DENIED',
  });
  a.pending[1]?.receive(same);
  expect(a.view()).toEqual({ cursor: 'second', visible: true });
  expect(b.view()).toEqual(a.view());
  expect(messages).toEqual(['A', 'B']);
});
