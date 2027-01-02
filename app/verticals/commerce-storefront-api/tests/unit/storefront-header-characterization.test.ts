import { Context, Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent, Wire } from './storefront-wire-edge.ts';

/*
 * THESE TESTS PIN FROZEN BEHAVIOUR (srar lane 08, audit T2-4, T2-5). The OpenAPI document now states the request
 * headers and the Bearer security the edge reads and enforces; stating them must not change what the edge does with
 * them. Each case sends one route of every form with one header missing or malformed, through the real runtime, and
 * pins the status, the problem code and the challenge the storefront sees, and the order in which the headers are
 * judged: the declared size first, the token second, then the Channel, the key and the revision, then the customer
 * session. They passed before the document was changed and must pass after it.
 */

const profileId = '99999999-9999-4999-8999-999999999999';
const consentId = 'consent-0123456789abcdef0123456789abcdef01234567';
const noticeId = '12345678-1234-4234-8234-123456789abc';
const counterpartyId = '77777777-7777-4777-8777-777777777777';
const principalId = '66666666-6666-4666-8666-666666666666';
const grantId = '55555555-5555-4555-8555-555555555555';

/** One route of each form of `channelRoutes`: a public read, a customer read, a customer action and a versioned change. */
const forms = ['publicRead', 'customerRead', 'customerAction', 'versionedChange'] as const;
type Form = (typeof forms)[number];

const requests = {
  customerAction: {
    body: { permission: 'counterparty.profile.read', principalId, scope: 'COUNTERPARTY' },
    channel: 'B2B',
    headers: { 'idempotency-key': 'storefront intent #1' },
    method: 'POST',
    path: `/counterparties/${counterpartyId}/access-grants`,
  },
  customerRead: { channel: 'B2C', method: 'GET', path: '/me' },
  publicRead: { channel: 'B2C', method: 'GET', path: '/context' },
  versionedChange: {
    body: { noticeId, state: 'GIVEN' },
    channel: 'B2C',
    headers: { 'idempotency-key': 'storefront intent #1', 'if-match': '"3"' },
    method: 'PUT',
    path: `/retail-profiles/${profileId}/consents/${consentId}`,
  },
} satisfies Readonly<Record<Form, Sent>>;

const owners: Owners = ({ pathname }) => {
  if (pathname.endsWith('/reads/market-bootstrap-resolution')) {
    return json(200, {
      eligibleMarketResponse: { outcome: 'ELIGIBLE_MARKET_TUPLES', tuples: [] },
      marketResolution: { choices: [], outcome: 'MARKET_SELECTION_REQUIRED' },
    });
  }
  if (pathname.endsWith('/reads/portal-access-subjects')) {
    return json(200, { _tag: 'SUBJECTS_AVAILABLE', retailProfiles: [] });
  }
  if (pathname.endsWith('/reads/portal-counterparty-subjects')) {
    return json(200, { _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE', counterparties: [] });
  }
  if (pathname.endsWith('/reads/customer-change-commit')) {
    return json(404, {
      _tag: 'CustomerChangeCommitNotFoundProblem',
      detail: 'refused',
      status: 404,
      title: 'refused',
      type: 'https://ontos.dev/problems/owner',
    });
  }
  if (pathname.endsWith('/actions/grant-counterparty-commerce-access')) {
    return json(200, {
      grant: {
        grantRef: { resourceId: grantId },
        permission: 'counterparty.profile.read',
        recipient: { principalId },
        scope: { kind: 'counterparty' },
        state: 'ACTIVE',
      },
      outcome: 'APPLIED',
    });
  }
  return pathname.endsWith('/privacy/actions/consent-self-service')
    ? json(200, {
        decision: { decision: 'GRANTED', decisionId: 'decision-1', effectiveAt: '2026-12-09T10:00:00.000Z' },
      })
    : undefined;
};

const wireOf = (scripted: Owners) => makeWire(makeCommerceStorefrontApiApiRuntime, scripted);

const decodeProblem = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String, status: Schema.Number })),
);

/** What the storefront sees: the status, the public problem code and the authentication challenge. */
const seen = (wire: Wire) => {
  const challenge = wire.headers['www-authenticate'];
  const problem = wire.status >= 400 ? decodeProblem(wire.text) : undefined;
  expect(problem?.status ?? wire.status).toBe(wire.status);
  return [wire.status, problem?.code, challenge].filter((part) => part !== undefined).join(' ');
};

const withHeaders = (sent: Sent, headers: Readonly<Record<string, string | null>>): Sent => ({
  ...sent,
  headers: { ...sent.headers, ...headers },
});

const bearer = 'STOREFRONT_AUTHENTICATION_FAILED Bearer';
const sessionRequired = 'OntosCustomerSession';
const invalid = '400 REQUEST_INVALID';

interface Case {
  readonly name: string;
  /** The answer of each form, as `<status> <problem code> <WWW-Authenticate>`. */
  readonly seen: Readonly<Record<Form, string>>;
  readonly send: (sent: Sent) => Sent;
}

const everywhere = (answer: string): Case['seen'] => ({
  customerAction: answer,
  customerRead: answer,
  publicRead: answer,
  versionedChange: answer,
});

/** A header only a change reads: a read answers as it does without it. */
const onChanges = (answer: string): Case['seen'] => ({
  customerAction: answer,
  customerRead: '200',
  publicRead: '200',
  versionedChange: answer,
});

const accepted: Case['seen'] = {
  customerAction: '201',
  customerRead: '200',
  publicRead: '200',
  versionedChange: '200',
};

const cases: readonly Case[] = [
  { name: 'a valid request', seen: accepted, send: (sent) => sent },
  // Authorization: Bearer is the only credential, and every route answers its absence or any other form as 401.
  {
    name: 'no Authorization',
    seen: everywhere(`401 ${bearer}`),
    send: (sent) => withHeaders(sent, { authorization: null }),
  },
  {
    name: 'a token that is no token',
    seen: everywhere(`401 ${bearer}`),
    send: (sent) => withHeaders(sent, { authorization: 'Bearer nonsense' }),
  },
  {
    name: 'a Basic Authorization',
    seen: everywhere(`401 ${bearer}`),
    send: (sent) => withHeaders(sent, { authorization: 'Basic YTpi' }),
  },
  // Ontos-Channel is mandatory, exact and, on a route, one of its Channels.
  { name: 'no Ontos-Channel', seen: everywhere(invalid), send: (sent) => ({ ...sent, channel: null }) },
  {
    name: 'an Ontos-Channel that names no Channel',
    seen: everywhere(invalid),
    send: (sent) => withHeaders(sent, { 'ontos-channel': 'B2X' }),
  },
  {
    name: 'an Ontos-Channel in lower case',
    seen: everywhere(invalid),
    send: (sent) => withHeaders(sent, { 'ontos-channel': sent.channel?.toLowerCase() ?? null }),
  },
  {
    name: 'the other Channel',
    seen: {
      // One shop (#2526): a company's buyer changes the company on the B2C Channel too.
      customerAction: '201',
      customerRead: '200',
      publicRead: '200',
      versionedChange: '403 STOREFRONT_CHANNEL_FORBIDDEN',
    },
    send: (sent) => ({ ...sent, channel: sent.channel === 'B2C' ? 'B2B' : 'B2C' }),
  },
  // Ontos-Customer-Session is read by the customer routes only; a public route neither verifies nor refuses it.
  {
    name: 'no Ontos-Customer-Session',
    seen: {
      customerAction: `401 ACTION_AUTHENTICATION_REQUIRED ${sessionRequired}`,
      customerRead: `401 CUSTOMER_SESSION_REQUIRED ${sessionRequired}`,
      publicRead: '200',
      versionedChange: `401 ACTION_AUTHENTICATION_REQUIRED ${sessionRequired}`,
    },
    send: (sent) => withHeaders(sent, { 'ontos-customer-session': null }),
  },
  {
    name: 'an Ontos-Customer-Session that is no session',
    seen: {
      customerAction: `401 CUSTOMER_SESSION_INVALID ${sessionRequired}`,
      customerRead: `401 CUSTOMER_SESSION_INVALID ${sessionRequired}`,
      publicRead: '200',
      versionedChange: `401 CUSTOMER_SESSION_INVALID ${sessionRequired}`,
    },
    send: (sent) => withHeaders(sent, { 'ontos-customer-session': 'garbage' }),
  },
  // Idempotency-Key: a change needs one (428), of 1..200 characters; a read does not look at it.
  {
    name: 'no Idempotency-Key',
    seen: onChanges('428 ACTION_IDEMPOTENCY_KEY_REQUIRED'),
    send: (sent) => withHeaders(sent, { 'idempotency-key': null }),
  },
  {
    name: 'an empty Idempotency-Key',
    seen: onChanges(invalid),
    send: (sent) => withHeaders(sent, { 'idempotency-key': '' }),
  },
  {
    name: 'an Idempotency-Key of 201 characters',
    seen: onChanges(invalid),
    send: (sent) => withHeaders(sent, { 'idempotency-key': 'k'.repeat(201) }),
  },
  {
    name: 'an Idempotency-Key and a malformed If-Match on a read',
    seen: { ...accepted, customerAction: '400 REQUEST_INVALID', versionedChange: '400 REQUEST_INVALID' },
    send: (sent) => withHeaders(sent, { 'idempotency-key': 'storefront intent #1', 'if-match': 'zzz' }),
  },
  // If-Match: only a versioned change requires one (428); any change refuses a tag that is not one strong tag.
  {
    name: 'no If-Match',
    seen: { ...accepted, versionedChange: '428 ACTION_REVISION_REQUIRED' },
    send: (sent) => withHeaders(sent, { 'if-match': null }),
  },
  {
    name: 'a weak If-Match',
    seen: onChanges(invalid),
    send: (sent) => withHeaders(sent, { 'if-match': 'W/"3"' }),
  },
  { name: 'an If-Match of *', seen: onChanges(invalid), send: (sent) => withHeaders(sent, { 'if-match': '*' }) },
  { name: 'an unquoted If-Match', seen: onChanges(invalid), send: (sent) => withHeaders(sent, { 'if-match': '3' }) },
  {
    name: 'a list in If-Match',
    seen: onChanges(invalid),
    send: (sent) => withHeaders(sent, { 'if-match': '"3", "4"' }),
  },
  {
    name: 'an If-Match with spaces around its tag',
    seen: accepted,
    send: (sent) => withHeaders(sent, { 'if-match': ' "3" ' }),
  },
  // Admission order: size, token, Channel, key, revision, then the customer session.
  {
    name: 'a declared body over the limit and no Authorization',
    seen: everywhere('413 REQUEST_TOO_LARGE'),
    send: (sent) => withHeaders(sent, { authorization: null, 'content-length': '999999' }),
  },
  {
    name: 'a content length that is no number',
    seen: everywhere(invalid),
    send: (sent) => withHeaders(sent, { 'content-length': 'x' }),
  },
  {
    name: 'no Authorization and no Ontos-Channel',
    seen: everywhere(`401 ${bearer}`),
    send: (sent) => ({ ...withHeaders(sent, { authorization: null }), channel: null }),
  },
  {
    name: 'no Idempotency-Key and no If-Match',
    seen: onChanges('428 ACTION_IDEMPOTENCY_KEY_REQUIRED'),
    send: (sent) => withHeaders(sent, { 'idempotency-key': null, 'if-match': null }),
  },
  {
    name: 'no Idempotency-Key and no Ontos-Customer-Session',
    seen: {
      customerAction: '428 ACTION_IDEMPOTENCY_KEY_REQUIRED',
      customerRead: `401 CUSTOMER_SESSION_REQUIRED ${sessionRequired}`,
      publicRead: '200',
      versionedChange: '428 ACTION_IDEMPOTENCY_KEY_REQUIRED',
    },
    send: (sent) => withHeaders(sent, { 'idempotency-key': null, 'ontos-customer-session': null }),
  },
  {
    name: 'an unquoted If-Match and no Ontos-Customer-Session',
    seen: {
      customerAction: invalid,
      customerRead: `401 CUSTOMER_SESSION_REQUIRED ${sessionRequired}`,
      publicRead: '200',
      versionedChange: invalid,
    },
    send: (sent) => withHeaders(sent, { 'if-match': '3', 'ontos-customer-session': null }),
  },
  // traceparent and X-Correlation-Id identify a request and authorize nothing: a malformed one is replaced, never refused.
  {
    name: 'a malformed traceparent',
    seen: accepted,
    send: (sent) => withHeaders(sent, { traceparent: 'nonsense' }),
  },
  {
    name: 'a malformed X-Correlation-Id',
    seen: accepted,
    send: (sent) => withHeaders(sent, { 'x-correlation-id': 'bad id!' }),
  },
];

const EdgeWire = Context.Service<Effect.Success<ReturnType<typeof wireOf>>>(
  'StorefrontHeaderCharacterization.EdgeWire',
);
/** One edge runtime for every case of a form: the cases only send, and the owners answer the same whatever was sent. */
const edgeWireLayer = Layer.effect(EdgeWire, wireOf(owners));

for (const form of forms) {
  it.layer(edgeWireLayer, { excludeTestServices: true })(
    `Storefront request headers on a ${form} route (frozen: T2-4, T2-5)`,
    (suite) => {
      for (const { name, seen: expected, send } of cases) {
        suite.effect(`answers ${name} as it does today`, () =>
          Effect.gen(function* answers() {
            const wire = yield* EdgeWire;
            expect(seen(yield* wire.send(send(requests[form])))).toBe(expected[form]);
          }),
        );
      }
    },
  );
}

describe('Storefront request headers (frozen: T2-4, T2-5)', () => {
  it.live.each(forms)('states a valid X-Correlation-Id back and replaces a malformed one on a %s route', (form) =>
    Effect.gen(function* correlation() {
      const wire = yield* wireOf(owners);
      const stated = yield* wire.send(withHeaders(requests[form], { 'x-correlation-id': 'storefront-trace-1' }));
      expect(stated.headers['x-correlation-id']).toBe('storefront-trace-1');
      const malformed = yield* wire.send(withHeaders(requests[form], { 'x-correlation-id': 'bad id!' }));
      expect(malformed.headers['x-correlation-id']).toMatch(/^[\w.:-]{1,128}$/u);
      expect(malformed.headers['x-correlation-id']).not.toBe('bad id!');
    }).pipe(Effect.scoped),
  );

  it.live('answers a refusal as problem+json', () =>
    Effect.gen(function* problemType() {
      const wire = yield* wireOf(owners);
      const refused = yield* wire.send(withHeaders(requests.versionedChange, { 'if-match': null }));
      expect(refused.headers['content-type']).toContain('application/problem+json');
      expect(decodeJson(refused.text)).toMatchObject({ code: 'ACTION_REVISION_REQUIRED', status: 428 });
    }).pipe(Effect.scoped),
  );
});
