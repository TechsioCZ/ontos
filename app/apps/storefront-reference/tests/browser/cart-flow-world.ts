import { randomUUID } from 'node:crypto';

import { CsrfTokens } from '@app/storefront-foundation/bff';
import {
  CallLimits,
  CartRelay,
  D24Reader,
  PortalAuthEndpoint,
  PortalSessionRelay,
  StorefrontTokenProvider,
} from '@app/storefront-foundation/d24';
import { StorefrontConnection, StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { fakeNetwork, json, referenceDeployment } from '@app/storefront-foundation/testing';
import type { ReferenceDeploymentOptions, SeenRequest } from '@app/storefront-foundation/testing';
import { StorefrontSelectorSchema } from '@app/commerce-storefront-api-contracts/retail-address';
import { Effect, Layer, ManagedRuntime, Option, Result, Schema } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientError } from 'effect/http';

import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';
import { b2bApiAnswer } from '../support/b2b-api.ts';

/*
 * The world behind the Cart screens of the browser specs: the application's real backend code (`answerCartBff`, the
 * foundation's relay, token provider and call limits) over a scripted Storefront API. The scripted API is an owner stand-in
 * and nothing more: it holds one Cart, counts revisions, repeats the answer of a key it has seen, and can be told to fail.
 * What the specs prove is what the browser and the backend do with its answers, not that an owner decides well.
 */
export const HOST = 'shop.example.test';
export const ORIGIN = `https://${HOST}`;
export const MARKET = '0198c000-0000-7000-8000-0000000000b1';
export const SELLER = '0198c000-0000-7000-8000-0000000000a1';
export const APP_TOKEN = 'app-token-secret-1';
export const SUBJECT = '0198c000-0000-7000-8000-0000000000a9';
const CART = '0198c000-0000-7000-8000-0000000000d1';
const EXPIRES = '2099-01-01T00:00:00.000Z';
const PRICE_TERMS_CHANGED = 'price terms changed';
const OWNER_CORRELATION = 'owner-correlation-1';

export interface Line {
  amount: string;
  lineId: string;
  productId: string;
  unitId: string;
  variantId: string;
}

interface Replied {
  readonly body: Schema.Json;
  readonly etag: string;
  readonly status: number;
}

/** The portal the scripted account service stands in for: one account, and the sessions it has issued. */
export const PORTAL_BASE = 'https://portal.example.test/commerce-customer-context-api/api/portal-auth';
export interface Portal {
  /** The portal does not answer: every call is 503. */
  down: boolean;
  readonly email: string;
  readonly password: string;
  /** How many sessions the portal revoked on a sign-out. */
  revoked: number;
  /** The sessions the portal has issued and not revoked; the owner takes a session that is not here as an ended one. */
  sessions: Set<string>;
  /** The sign-ins the portal answered, with the credentials as the page sent them. */
  readonly signIns: { readonly email: string; readonly password: string }[];
  /** The next sign-in is refused for rate limiting, for this many seconds. */
  throttleNext: number | null;
}

/** What the scripted API holds and how it is told to behave. */
export interface Owner {
  /** How many changes were really applied, whatever the number of requests. */
  applied: number;
  cartOpened: boolean;
  /** The price the customer has confirmed; a unit price of the owners that differs from it asks for a confirmation. */
  confirmedPrice: number;
  /** How the owners show the Cart's amounts (`NET` for a B2B buyer); none states no mode, as before. */
  displayMode?: 'GROSS' | 'NET' | 'NO_TAX_ADDED';
  guestRef: string | null;
  /** The Voucher identity the Cart holds after a typed code the owner took; the code itself is never kept. */
  heldVoucher: string | null;
  lines: Line[];
  /** The next choice of the transfer (not the first ask the page makes) is applied and its answer is lost. */
  loseNextTransferChoice: boolean;
  /** The next change is applied and its answer is lost on the way back. */
  loseNextWrite: boolean;
  outage: boolean;
  /** The account service. A session the owner is shown that this portal did not issue (or has revoked) is an ended one. */
  portal: Portal;
  /** The unit price the owners verified. */
  price: number;
  rejectAdd: boolean;
  /** The refused addition is the owner's typed refusal of the product (the 422 with its refusal class). */
  rejectAddNotPurchasable: boolean;
  /** Every key a change was applied under, with the answer given. */
  replies: Map<string, Replied>;
  requireSubject: boolean;
  revision: number;
  /**
   * The Guest Cart the visitor held before signing in (#1934), as the owner keeps it: none, or lines of its own. The
   * customer's Cart is `lines`. What the owner did with each ask of the transfer is kept for the spec to read.
   */
  transfer: { asked: { choice: string | null; customerHeld: boolean; guestHeld: boolean }[]; guestLines: Line[] };
}

export const PORTAL_EMAIL = 'jana@example.test';
export const PORTAL_PASSWORD = 'correct horse battery staple';

export const newOwner = (): Owner => ({
  applied: 0,
  cartOpened: false,
  confirmedPrice: 100,
  guestRef: null,
  heldVoucher: null,
  lines: [],
  loseNextTransferChoice: false,
  loseNextWrite: false,
  outage: false,
  portal: {
    down: false,
    email: PORTAL_EMAIL,
    password: PORTAL_PASSWORD,
    revoked: 0,
    sessions: new Set<string>(),
    signIns: [],
    throttleNext: null,
  },
  price: 100,
  rejectAdd: false,
  rejectAddNotPurchasable: false,
  replies: new Map(),
  requireSubject: false,
  revision: 0,
  transfer: { asked: [], guestLines: [] },
});

/** The refusals of the API a spec scripts, as it words them (the relay checks each against its contract). */
const PROBLEMS = {
  readUnavailable: {
    _tag: 'StorefrontUnavailableProblem',
    code: 'CUSTOMER_DATA_UNAVAILABLE',
    correlationId: OWNER_CORRELATION,
    detail: 'Vaše údaje teď nelze načíst. Zkuste to prosím později.',
    messageKey: 'storefront.customer.dataUnavailable',
    retryable: true,
    severity: 'error',
    status: 503,
    title: 'customer data unavailable',
    type: 'https://ontos.dev/problems/commerce-storefront/customer-data-unavailable',
  },
  refused: {
    _tag: 'StorefrontIneligibleProblem',
    code: 'ACTION_INVALID_INPUT',
    correlationId: OWNER_CORRELATION,
    detail: 'Některé zadané údaje nejsou platné. Zkontrolujte je prosím.',
    messageKey: 'storefront.action.invalidInput',
    severity: 'error',
    status: 422,
    title: 'action invalid input',
    type: 'https://ontos.dev/problems/commerce-storefront/action-invalid-input',
  },
  refusedProduct: {
    _tag: 'StorefrontIneligibleProblem',
    code: 'ACTION_INVALID_INPUT',
    correlationId: OWNER_CORRELATION,
    detail: 'Některé zadané údaje nejsou platné. Zkontrolujte je prosím.',
    messageKey: 'storefront.action.invalidInput',
    refusal: 'PRODUCT_NOT_PURCHASABLE',
    severity: 'error',
    status: 422,
    title: 'action invalid input',
    type: 'https://ontos.dev/problems/commerce-storefront/action-invalid-input',
  },
  revision: {
    _tag: 'StorefrontPreconditionFailedProblem',
    code: 'ACTION_REVISION_CONFLICT',
    correlationId: OWNER_CORRELATION,
    detail: 'Údaje se mezitím změnily. Načtěte aktuální verzi a zkuste to znovu.',
    messageKey: 'storefront.action.revisionConflict',
    severity: 'error',
    status: 412,
    title: 'action revision conflict',
    type: 'https://ontos.dev/problems/commerce-storefront/action-revision-conflict',
  },
  selection: {
    _tag: 'StorefrontConflictProblem',
    code: 'SELECTION_REQUIRED',
    correlationId: OWNER_CORRELATION,
    detail: 'Máte více možností. Vyberte prosím, pro kterou chcete pokračovat.',
    messageKey: 'storefront.selection.required',
    parameter: 'subject',
    severity: 'error',
    status: 409,
    title: 'selection required',
    type: 'https://ontos.dev/problems/commerce-storefront/selection-required',
  },
  sessionExpired: {
    _tag: 'StorefrontAuthenticationProblem',
    code: 'CUSTOMER_SESSION_EXPIRED',
    correlationId: OWNER_CORRELATION,
    detail: 'Platnost vašeho přihlášení vypršela. Přihlaste se prosím znovu.',
    messageKey: 'storefront.session.expired',
    severity: 'error',
    status: 401,
    title: 'customer session expired',
    type: 'https://ontos.dev/problems/commerce-storefront/customer-session-expired',
  },
  writeUnavailable: {
    _tag: 'StorefrontUnavailableProblem',
    code: 'ACTION_SERVICE_UNAVAILABLE',
    correlationId: OWNER_CORRELATION,
    detail: 'Změnu teď nelze zpracovat. Zkuste to prosím později.',
    messageKey: 'storefront.action.unavailable',
    retryable: true,
    severity: 'error',
    status: 503,
    title: 'action service unavailable',
    type: 'https://ontos.dev/problems/commerce-storefront/action-service-unavailable',
  },
} satisfies Record<string, Schema.Json & { readonly status: number }>;

const problem = (name: keyof typeof PROBLEMS) => json(PROBLEMS[name].status, PROBLEMS[name]);

/** The one Voucher Code the scripted Promotion identifies, and the identity it states for it. */
export const ACCEPTED_VOUCHER_CODE = 'JARO-2027';
export const SCRIPTED_VOUCHER_ID = '44444444-4444-4444-8444-444444444444';

const termsOf = (owner: Owner) => `terms-${String(owner.price)}`;
const reconfirms = (owner: Owner) => owner.price !== owner.confirmedPrice;

const blockersOf = (owner: Owner) =>
  reconfirms(owner)
    ? owner.lines.map(({ lineId }) => ({
        code: 'PRICE_RECONFIRMATION',
        lineId,
        outcome: 'REJECTED',
        reason: PRICE_TERMS_CHANGED,
      }))
    : [];

/**
 * The amounts of the Cart. With a display mode the scripted Tax owner states the Tax of the goods at 21 %, shown beside
 * the total and never added to it.
 */
const amountsOf = (owner: Owner): Schema.Json => {
  const goods = owner.lines.reduce((sum, { amount }) => sum + Number(amount) * owner.price, 0);
  const amounts = {
    currencyCode: 'CZK',
    lines: owner.lines.map(({ amount, lineId }) => ({ amount: String(Number(amount) * owner.price), lineId })),
    termsRef: termsOf(owner),
    total: String(goods),
  };
  return owner.displayMode === undefined
    ? amounts
    : {
        ...amounts,
        displayMode: owner.displayMode,
        tax: { amount: String(goods * 0.21), currencyCode: 'CZK', kind: 'TAX_AMOUNT' },
      };
};

const cartBody = (owner: Owner): Schema.Json => ({
  amounts: amountsOf(owner),
  cartId: CART,
  lines: owner.lines.map(({ amount, lineId, productId, unitId, variantId }) => ({
    lineId,
    productId,
    quantity: { amount, unitId },
    variantId,
  })),
  readiness: { blockers: blockersOf(owner), state: reconfirms(owner) ? 'NOT_READY' : 'READY' },
  revision: owner.revision,
  state: 'OPEN_CART',
});

const stamped = (owner: Owner, body: Schema.Json) => json(200, body, { etag: `"${String(owner.revision)}"` });

/** What a change states: the JSON of what it adds, changes or confirms. */
const ChangeBody = Schema.Struct({
  additions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        productId: StorefrontSelectorSchema,
        quantity: Schema.Struct({ amount: Schema.String, unitId: StorefrontSelectorSchema }),
        variantId: StorefrontSelectorSchema,
      }),
    ),
  ),
  kind: Schema.optionalKey(Schema.String),
  quantity: Schema.optionalKey(Schema.Struct({ amount: Schema.String })),
  termsRef: Schema.optionalKey(Schema.String),
  voucherCode: Schema.optionalKey(Schema.String),
});
const decodeChange = Schema.decodeUnknownResult(Schema.fromJsonString(ChangeBody));

const pathOf = (seen: SeenRequest) => seen.url.pathname.replace(/^.*\/storefront\/v1/u, '');

const TRANSFER_ADDRESS = '/carts/current/transfer';
const isTransfer = (seen: SeenRequest) => seen.method === 'POST' && pathOf(seen) === TRANSFER_ADDRESS;

const readAnswer = (owner: Owner, seen: SeenRequest): Response => {
  if (owner.outage) {
    return problem('readUnavailable');
  }
  if (owner.requireSubject && seen.url.searchParams.get('subject') === null) {
    return problem('selection');
  }
  if (pathOf(seen) === '/carts/current/checkout-entry') {
    return json(200, {
      blockers: blockersOf(owner),
      cartId: CART,
      entry: reconfirms(owner) ? 'NOT_ALLOWED' : 'ALLOWED',
      revision: Math.max(owner.revision, 1),
    });
  }
  return owner.cartOpened ? stamped(owner, cartBody(owner)) : json(200, { state: 'NO_OPEN_CART' });
};

/** The Guest continuity an addition issues or verifies: the reference the browser never sees. */
const guestOf = (owner: Owner, seen: SeenRequest): Schema.Json | null => {
  const presented = seen.headers['ontos-guest-session'];
  if (presented !== undefined) {
    return { continuity: 'VERIFIED', expiresAt: EXPIRES, guestSessionRef: presented };
  }
  if (seen.headers['ontos-customer-session'] !== undefined) {
    return null;
  }
  owner.guestRef = `ccc:guest-session:${randomUUID()}`;
  return { continuity: 'ISSUED', expiresAt: EXPIRES, guestSessionRef: owner.guestRef };
};

const OutcomeSchema = Schema.Literals(['CONFIRMED', 'CREATED', 'REMOVED', 'UPDATED']);
type Outcome = typeof OutcomeSchema.Type;

const applyAddition = (owner: Owner, body: typeof ChangeBody.Type): Outcome => {
  const outcome = owner.cartOpened ? 'UPDATED' : 'CREATED';
  owner.cartOpened = true;
  for (const addition of body.additions ?? []) {
    owner.lines.push({
      amount: addition.quantity.amount,
      lineId: randomUUID(),
      productId: addition.productId,
      unitId: addition.quantity.unitId,
      variantId: addition.variantId,
    });
  }
  return outcome;
};

const applyChange = (owner: Owner, seen: SeenRequest, body: typeof ChangeBody.Type): Outcome | 'REFUSED' => {
  const path = pathOf(seen);
  const lineId = path.split('/').at(-1);
  if (seen.method === 'DELETE') {
    owner.lines = owner.lines.filter((line) => line.lineId !== lineId);
    return 'REMOVED';
  }
  if (seen.method === 'PATCH') {
    const target = owner.lines.find((line) => line.lineId === lineId);
    if (target === undefined || body.quantity === undefined) {
      return 'REFUSED';
    }
    target.amount = body.quantity.amount;
    return 'UPDATED';
  }
  if (path.endsWith('/choices')) {
    // The one code the scripted Promotion identifies; any other is refused alike, whatever the reason.
    if (body.kind === 'ENTER_VOUCHER_CODE') {
      if (body.voucherCode !== ACCEPTED_VOUCHER_CODE) {
        return 'REFUSED';
      }
      owner.heldVoucher = SCRIPTED_VOUCHER_ID;
    }
    return 'UPDATED';
  }
  if (path.endsWith('/price-confirmation')) {
    if (body.termsRef !== termsOf(owner)) {
      return 'REFUSED';
    }
    owner.confirmedPrice = owner.price;
    return 'CONFIRMED';
  }
  return path.endsWith('/lines') ? applyAddition(owner, body) : 'UPDATED';
};

const repeated = (replay: Replied): Response =>
  replay.status === 204
    ? new Response(null, { headers: { etag: replay.etag, 'idempotent-replayed': 'true' }, status: 204 })
    : json(replay.status, replay.body, { etag: replay.etag, 'idempotent-replayed': 'true' });

const RepeatBody = Schema.Struct({
  orderId: Schema.String.pipe(Schema.brand('OrderId')),
  profileId: StorefrontSelectorSchema,
  replaceOpenCart: Schema.optionalKey(Schema.Struct({ cartId: StorefrontSelectorSchema, revision: Schema.Number })),
});
const decodeRepeat = Schema.decodeUnknownResult(Schema.fromJsonString(RepeatBody));

/** The one Order the scripted owners know: two lines, the second no longer the same product. Any other is not this customer's. */
const REPEATABLE_ORDER = 'order-1';
const REPEAT_PRODUCT = '0198c000-0000-7000-8000-0000000000f1';
const REPEAT_VARIANT = '0198c000-0000-7000-8000-0000000000f2';
const REPEAT_UNIT = '0198c000-0000-7000-8000-0000000000f3';

/**
 * A repeat of an Order as an owner stand-in decides it: another customer's Order is not found; an open Cart is replaced
 * only on the exact Cart and revision named; the first line is added, the second skipped with its reason.
 */
const repeatAnswer = (owner: Owner, seen: SeenRequest): Response => {
  const asked = Result.getOrUndefined(decodeRepeat(seen.body));
  if (asked === undefined || String(asked.orderId) !== REPEATABLE_ORDER) {
    return json(404, {
      _tag: 'StorefrontNotFoundProblem',
      code: 'CUSTOMER_DATA_NOT_FOUND',
      correlationId: OWNER_CORRELATION,
      detail: 'Požadované údaje nebyly nalezeny.',
      messageKey: 'storefront.customer.notFound',
      severity: 'error',
      status: 404,
      title: 'customer data not found',
      type: 'https://ontos.dev/problems/commerce-storefront/customer-data-not-found',
    });
  }
  const confirmed = asked.replaceOpenCart;
  if (owner.cartOpened && (confirmed?.cartId !== CART || confirmed.revision !== owner.revision)) {
    return problem('revision');
  }
  const closedCartId = owner.cartOpened ? CART : undefined;
  owner.cartOpened = true;
  owner.lines = [
    { amount: '2', lineId: randomUUID(), productId: REPEAT_PRODUCT, unitId: REPEAT_UNIT, variantId: REPEAT_VARIANT },
  ];
  owner.revision += 1;
  owner.applied += 1;
  const lineId = owner.lines[0]?.lineId ?? '';
  const stated = {
    cartId: CART,
    lines: [
      { lineId, outcome: 'ADDED', sourceLineId: 'l1' },
      { outcome: 'SKIPPED', reason: 'CONFIGURATION_CHANGED', sourceLineId: 'l2' },
    ],
    outcome: 'CREATED',
    revision: owner.revision,
  } satisfies Schema.Json;
  const answered: Schema.Json = closedCartId === undefined ? stated : { ...stated, closedCartId };
  const etag = `"${String(owner.revision)}"`;
  const key = seen.headers['idempotency-key'];
  if (key !== undefined) {
    owner.replies.set(key, { body: answered, etag, status: 200 });
  }
  return json(200, answered, { etag });
};

const writeAnswer = (owner: Owner, seen: SeenRequest): Response => {
  if (owner.outage) {
    return problem('writeUnavailable');
  }
  const key = seen.headers['idempotency-key'];
  const replay = key === undefined ? undefined : owner.replies.get(key);
  if (replay !== undefined) {
    return repeated(replay);
  }
  if (pathOf(seen).endsWith('/repeat-order')) {
    return repeatAnswer(owner, seen);
  }
  const stale = seen.headers['if-match'] !== undefined && seen.headers['if-match'] !== `"${String(owner.revision)}"`;
  if (stale) {
    return problem('revision');
  }
  if ((owner.rejectAdd || owner.rejectAddNotPurchasable) && pathOf(seen).endsWith('/lines') && seen.method === 'POST') {
    return problem(owner.rejectAddNotPurchasable ? 'refusedProduct' : 'refused');
  }
  const body = Result.getOrElse(decodeChange(seen.body === '' ? '{}' : seen.body), () => ({}));
  const guest = pathOf(seen).endsWith('/lines') && seen.method === 'POST' ? guestOf(owner, seen) : null;
  const outcome = applyChange(owner, seen, body);
  if (outcome === 'REFUSED') {
    return problem('refused');
  }
  owner.revision += 1;
  owner.applied += 1;
  const answered: Schema.Json =
    guest === null
      ? { cartId: CART, outcome, revision: owner.revision }
      : { cartId: CART, guest, outcome, revision: owner.revision };
  const etag = `"${String(owner.revision)}"`;
  if (key !== undefined) {
    owner.replies.set(key, { body: answered, etag, status: seen.method === 'DELETE' ? 204 : 200 });
  }
  return seen.method === 'DELETE'
    ? new Response(null, { headers: { etag }, status: 204 })
    : json(200, answered, { etag });
};

const TransferBody = Schema.Struct({ choice: Schema.optionalKey(Schema.Literals(['KEEP_RETAIL', 'USE_GUEST'])) });
const decodeTransfer = Schema.decodeUnknownResult(Schema.fromJsonString(TransferBody));

/**
 * The transfer of #1934 as the scripted owner answers it: it needs both authorities, moves nothing without a choice when
 * both Carts hold content and never merges; a key it has seen is answered again, not applied again.
 */
const transferAnswer = (owner: Owner, seen: SeenRequest): Response => {
  const key = seen.headers['idempotency-key'];
  const replay = key === undefined ? undefined : owner.replies.get(key);
  if (replay !== undefined) {
    return repeated(replay);
  }
  const choice = Result.getOrUndefined(
    Result.map(decodeTransfer(seen.body === '' ? '{}' : seen.body), (body) => body.choice),
  );
  const { transfer } = owner;
  const guestHeld = transfer.guestLines.length > 0 && seen.headers['ontos-guest-session'] !== undefined;
  const customerHeld = owner.lines.length > 0;
  transfer.asked.push({ choice: choice ?? null, customerHeld, guestHeld });
  if (seen.headers['ontos-customer-session'] === undefined || !guestHeld) {
    return json(200, { outcome: 'NOTHING_TO_TRANSFER' });
  }
  if (customerHeld && choice === undefined) {
    return json(200, { cartId: CART, outcome: 'CHOICE_REQUIRED', revision: owner.revision });
  }
  const moved = choice === 'USE_GUEST' || !customerHeld;
  if (moved) {
    owner.lines = transfer.guestLines;
    owner.cartOpened = true;
    owner.revision += 1;
    owner.applied += 1;
  }
  transfer.guestLines = [];
  const answered: Schema.Json = {
    cartId: CART,
    outcome: moved ? 'TRANSFERRED' : 'KEPT_TARGET',
    revision: owner.revision,
  };
  const etag = `"${String(owner.revision)}"`;
  if (key !== undefined) {
    owner.replies.set(key, { body: answered, etag, status: 200 });
  }
  return json(200, answered, { etag });
};

/** Whether the customer session a request carries is one the portal did not issue, or has revoked: the owner says it ended. */
const endedSession = (owner: Owner, seen: SeenRequest): boolean => {
  const presented = seen.headers['ontos-customer-session'];
  return (
    presented !== undefined &&
    owner.portal.sessions.size + owner.portal.revoked > 0 &&
    !owner.portal.sessions.has(presented)
  );
};

const handle = (owner: Owner, seen: SeenRequest, channel: Channel): Response => {
  if (endedSession(owner, seen)) {
    return problem('sessionExpired');
  }
  if (isTransfer(seen)) {
    return owner.outage ? problem('writeUnavailable') : transferAnswer(owner, seen);
  }
  const b2bRead = b2bApiAnswer(seen);
  if (b2bRead !== undefined) {
    return b2bRead;
  }
  if (pathOf(seen) === '/me') {
    return channel === 'B2B'
      ? json(200, { counterparties: [{ counterpartyId: SUBJECT, permissions: [], profileId: SUBJECT }] })
      : json(200, { retailProfiles: [{ profileId: SUBJECT, state: 'ACTIVE' }] });
  }
  return seen.method === 'GET' ? readAnswer(owner, seen) : writeAnswer(owner, seen);
};

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const isPortal = (seen: SeenRequest) => seen.url.pathname.includes('/api/portal-auth/');

const PORTAL_COOKIE_NAME = 'commerce-portal.session_token';

const portalProblem = (status: number, code: string, retryAfterSeconds?: number) =>
  json(
    status,
    retryAfterSeconds === undefined ? { code, status, title: code } : { code, retryAfterSeconds, status, title: code },
  );

const SignInBody = Schema.Struct({ email: Schema.String, password: Schema.String });
const decodeSignIn = Schema.decodeUnknownResult(Schema.fromJsonString(SignInBody));

/** The account service: it signs the one account in, throttles on request, and revokes the session a sign-out carries. */
const portalAnswer = (owner: Owner, seen: SeenRequest): Response => {
  const { portal } = owner;
  if (portal.down) {
    return portalProblem(503, 'authentication_unavailable');
  }
  if (seen.url.pathname.endsWith('/sign-out')) {
    const held = /session_token=(?<token>[^;\s]+)/u.exec(seen.headers['cookie'] ?? '')?.groups?.['token'];
    const session = held === undefined ? undefined : `${PORTAL_COOKIE_NAME}=${decodeURIComponent(held)}`;
    if (session !== undefined && portal.sessions.delete(session)) {
      portal.revoked += 1;
    }
    return json(200, { outcome: 'SESSION_REVOKED' });
  }
  const sent = Result.getOrThrow(decodeSignIn(seen.body));
  portal.signIns.push({ email: sent.email, password: sent.password });
  if (portal.throttleNext !== null) {
    const seconds = portal.throttleNext;
    portal.throttleNext = null;
    return portalProblem(429, 'rate_limited', seconds);
  }
  if (sent.email !== portal.email || sent.password !== portal.password) {
    return portalProblem(401, 'authentication_failed');
  }
  const token = `${randomUUID()}.signature+part=`;
  portal.sessions.add(`${PORTAL_COOKIE_NAME}=${token}`);
  const headers = new Headers({ 'content-type': 'application/json' });
  headers.append('set-cookie', `${PORTAL_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Max-Age=3600`);
  return Response.json({ outcome: 'SESSION_CREATED', session: { expiresAt: EXPIRES } }, { headers });
};

type Channel = NonNullable<ReferenceDeploymentOptions['channel']>;

/** The application's backend over the scripted API, with what it was asked kept for the spec to read. */
export const cartWorld = (owner: Owner, channel: Channel = 'B2C') => {
  const network = fakeNetwork([
    [isToken, json(200, { access_token: APP_TOKEN, expires_in: 300, token_type: 'Bearer' })],
    [isPortal, (seen) => portalAnswer(owner, seen)],
    [() => true, (seen) => handle(owner, seen, channel)],
  ]);
  // The answer to a change is lost on its way back after the owner applied it: the transport fails.
  const transport = Layer.effect(
    HttpClient.HttpClient,
    HttpClient.HttpClient.pipe(
      Effect.map((inner) =>
        HttpClient.make((request) =>
          inner.execute(request).pipe(
            Effect.flatMap((response) => {
              const transfer = request.url.includes(TRANSFER_ADDRESS);
              const choice = transfer && owner.loseNextTransferChoice && owner.transfer.asked.length > 0;
              if (choice) {
                owner.loseNextTransferChoice = false;
                return Effect.fail(
                  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) }),
                );
              }
              if (
                !transfer &&
                owner.loseNextWrite &&
                request.method !== 'GET' &&
                !request.url.endsWith('/oauth2/token')
              ) {
                owner.loseNextWrite = false;
                return Effect.fail(
                  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) }),
                );
              }
              return Effect.succeed(response);
            }),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provide(network.layer));
  const connection = Layer.effect(StorefrontConnection, StorefrontDeployment).pipe(
    Layer.provide(referenceDeployment({ channel })),
  );
  const layer = D24Reader.connectionLayer.pipe(
    Layer.provideMerge(CartRelay.connectionLayer),
    Layer.provideMerge(PortalSessionRelay.layer),
    Layer.provideMerge(Layer.succeed(PortalAuthEndpoint, { baseUrl: Option.some(PORTAL_BASE) })),
    Layer.provideMerge(CsrfTokens.connectionLayer),
    Layer.provideMerge(StorefrontTokenProvider.connectionLayer),
    Layer.provideMerge(CallLimits.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        transport,
        connection,
        SecureRandom.layerWebCrypto,
        Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
        Kdf.layerWebCrypto,
        Digest.layerWebCrypto,
        Layer.succeed(StorefrontSecurity, {}),
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  return {
    /**
     * What reached the Storefront API for a Cart route, apart from the application's own token request and the ask of the
     * transfer the page makes once when it opens (`transferCalls`): the decisions of a customer are counted here.
     */
    apiCalls: () => network.seen.filter((seen) => !isToken(seen) && !isTransfer(seen) && !isPortal(seen)),
    /** What reached the account service, as it was sent. */
    portalCalls: () => network.seen.filter(isPortal),
    /** The asks of the transfer of #1934 that reached the Storefront API. */
    transferCalls: () => network.seen.filter(isTransfer),
    /** Runs the application's backend: its answer to a request of the browser, or none when it is not its own. */
    runtime,
  };
};
