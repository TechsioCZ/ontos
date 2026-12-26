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
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { Effect, Layer, ManagedRuntime, Option, Schema } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientError } from 'effect/http';

import { CheckoutRelay } from '../../src/bff/checkout-relay.ts';
import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';
import { APP_TOKEN, PORTAL_BASE } from './cart-flow-world.ts';

/*
 * The world behind the Checkout browser specs: the application's real backend code (`answerCheckoutBff` over the real
 * `CheckoutRelay`, token provider, CSRF tokens and limits) over a scripted Storefront API. The scripted API is an owner
 * stand-in and nothing more: it holds one Cart's review, counts revisions, repeats the answer of a key it has seen, counts
 * submissions, and can be told to change a price, lose an answer or refuse a session. Its amounts are test fixtures, not
 * production data. What the specs prove is what the browser and the backend do with its answers, never that an owner
 * decides well.
 */
export const CART = '0198c000-0000-7000-8000-0000000000d1';
export const LINE = '0198c000-0000-7000-8000-0000000000e1';
export const PRODUCT = '0198c000-0000-7000-8000-0000000000f1';
export const VARIANT = '0198c000-0000-7000-8000-0000000000f2';
export const UNIT = '0198c000-0000-7000-8000-0000000000f3';
const CORRELATION = 'owner-correlation-checkout';

interface Prices {
  goods: string;
  /** The goods before tax, per line: what a line states. */
  line: string;
  shipping: string;
  tax: string;
}

interface Replied {
  readonly body: Schema.Json;
  readonly etag?: string;
  readonly status: number;
}

/** What the scripted Checkout owner holds and how it is told to behave. */
export interface CheckoutOwner {
  /** Prices to move to at the next submission: the submission then answers the fresh review and submits nothing. */
  changeAtSubmit: Prices | null;
  choices: Record<string, Schema.Json>;
  committedWithoutReply: boolean;
  consentRequired: boolean;
  displayMode: 'GROSS' | 'NET' | 'NO_TAX_ADDED';
  /** The session the owner takes as ended: a request carrying it is refused as expired. */
  endedSession: string | null;
  /** The next change is applied and its answer is lost on the way back. */
  loseNextWrite: boolean;
  /** What reading the submission's outcome answers. */
  outcome: { readonly orderNumber?: string; readonly outcome: string };
  previous: Prices | null;
  prices: Prices;
  replies: Map<string, Replied>;
  reviewSeq: number;
  revision: number;
  submissions: number;
}

export const newCheckoutOwner = (): CheckoutOwner => ({
  changeAtSubmit: null,
  choices: {},
  committedWithoutReply: false,
  consentRequired: false,
  displayMode: 'GROSS',
  endedSession: null,
  loseNextWrite: false,
  outcome: { outcome: 'SUBMITTED' },
  previous: null,
  prices: { goods: '1210', line: '1000', shipping: '99', tax: '227.18' },
  replies: new Map(),
  reviewSeq: 1,
  revision: 3,
  submissions: 0,
});

/** Moves the owner's prices, as a price change between two reviews: the old terms become the previous ones. */
export const changePrice = (owner: CheckoutOwner, prices: Prices) => {
  owner.previous = owner.prices;
  owner.prices = prices;
  owner.consentRequired = true;
  owner.reviewSeq += 1;
  owner.revision += 1;
};

export const reviewIdOf = (owner: CheckoutOwner) =>
  `0198c000-0000-7000-8000-0000000002${owner.reviewSeq.toString(16).padStart(2, '0')}`;

const termsOf = (owner: CheckoutOwner, prices: Prices): Schema.Json => ({
  currencyCode: 'CZK',
  displayMode: owner.displayMode,
  goods: prices.goods,
  lines: [{ amount: prices.line, lineId: LINE, quantity: { amount: '2', unitId: UNIT } }],
  payable: String(
    Number(prices.goods) + (owner.choices['deliveryOfferId'] === undefined ? 0 : Number(prices.shipping)),
  ),
  shipping: prices.shipping,
  tax: prices.tax,
});

const problemsOf = (owner: CheckoutOwner): Schema.Json[] =>
  (
    [
      ['contact', 'contact'],
      ['invoice', 'invoice'],
      ['destination', 'destination'],
      ['delivery', 'deliveryOfferId'],
      ['payment', 'paymentMethodId'],
    ] as const
  ).flatMap(([field, key]) => (owner.choices[key] === undefined ? [{ field, reason: 'REQUIRED' }] : []));

export const reviewOf = (owner: CheckoutOwner): Schema.Json => {
  const problems = problemsOf(owner);
  const review = {
    canSubmit: problems.length === 0 && !owner.consentRequired,
    cartId: CART,
    choices: owner.choices,
    deliveryOffers: [
      { amount: owner.prices.shipping, currencyCode: 'CZK', deliveryOfferId: 'courier', label: 'Kurýr' },
    ],
    lines: [{ lineId: LINE, productId: PRODUCT, quantity: { amount: '2', unitId: UNIT }, variantId: VARIANT }],
    paymentMethods: [{ label: 'Bankovní převod', paymentMethodId: 'transfer' }],
    priceConsentRequired: owner.consentRequired,
    problems,
    reviewId: reviewIdOf(owner),
    revision: owner.revision,
    state: 'REVIEW',
    terms: termsOf(owner, owner.prices),
  };
  return owner.consentRequired && owner.previous !== null
    ? { ...review, previousTerms: termsOf(owner, owner.previous) }
    : review;
};

const PROBLEMS = {
  committed: {
    _tag: 'StorefrontActionAlreadyCommittedProblem',
    code: 'ACTION_ALREADY_COMMITTED',
    correlationId: CORRELATION,
    detail: 'Změna již byla provedena. Obnovte si aktuální údaje.',
    invocationId: 'checkout-invocation-1',
    messageKey: 'storefront.action.alreadyCommitted',
    resolution: 'REFRESH_GOVERNED_READS',
    retryCommand: false,
    severity: 'error',
    status: 409,
    title: 'action already committed',
    type: 'https://ontos.dev/problems/commerce-storefront/action-already-committed',
  },
  revision: {
    _tag: 'StorefrontPreconditionFailedProblem',
    code: 'ACTION_REVISION_CONFLICT',
    correlationId: CORRELATION,
    detail: 'Údaje se mezitím změnily. Načtěte aktuální verzi a zkuste to znovu.',
    messageKey: 'storefront.action.revisionConflict',
    severity: 'error',
    status: 412,
    title: 'action revision conflict',
    type: 'https://ontos.dev/problems/commerce-storefront/action-revision-conflict',
  },
  sessionExpired: {
    _tag: 'StorefrontAuthenticationProblem',
    code: 'CUSTOMER_SESSION_EXPIRED',
    correlationId: CORRELATION,
    detail: 'Platnost vašeho přihlášení vypršela. Přihlaste se prosím znovu.',
    messageKey: 'storefront.session.expired',
    severity: 'error',
    status: 401,
    title: 'customer session expired',
    type: 'https://ontos.dev/problems/commerce-storefront/customer-session-expired',
  },
} satisfies Record<string, Schema.Json & { readonly status: number }>;

const problem = (name: keyof typeof PROBLEMS) => json(PROBLEMS[name].status, PROBLEMS[name]);

export const pathOf = (seen: SeenRequest) => seen.url.pathname.replace(/^.*\/storefront\/v1/u, '');

const BodySchema = Schema.Record(Schema.String, Schema.Json);
const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(BodySchema));

const stamped = (owner: CheckoutOwner, body: Schema.Json) => json(200, body, { etag: `"${String(owner.revision)}"` });

const remembered = (owner: CheckoutOwner, key: string, reply: Replied): Response => {
  owner.replies.set(key, reply);
  return json(reply.status, reply.body, reply.etag === undefined ? {} : { etag: reply.etag });
};

const changeAnswer = (owner: CheckoutOwner, seen: SeenRequest): Response => {
  const key = seen.headers['idempotency-key'] ?? '';
  const replay = owner.replies.get(key);
  if (replay !== undefined) {
    const replayed = { 'idempotent-replayed': 'true' };
    return json(replay.status, replay.body, replay.etag === undefined ? replayed : { ...replayed, etag: replay.etag });
  }
  if (seen.headers['if-match'] !== `"${String(owner.revision)}"`) {
    return problem('revision');
  }
  // The recorded call could have been refused. No effect can be inferred from this reply.
  if (owner.committedWithoutReply) {
    return json(409, PROBLEMS.committed, { 'idempotent-replayed': 'true' });
  }
  const body = Option.getOrElse(decodeBody(seen.body), (): Record<string, Schema.Json> => ({}));
  const path = pathOf(seen);
  if (path.endsWith('/choices')) {
    owner.choices = body;
    owner.revision += 1;
    return remembered(owner, key, { body: reviewOf(owner), etag: `"${String(owner.revision)}"`, status: 200 });
  }
  if (path.endsWith('/price-consent')) {
    if (body['reviewId'] === reviewIdOf(owner)) {
      owner.consentRequired = false;
      owner.previous = null;
      owner.revision += 1;
    }
    return remembered(owner, key, { body: reviewOf(owner), etag: `"${String(owner.revision)}"`, status: 200 });
  }
  // A submission revalidates: a changed price answers the fresh review, and nothing is submitted.
  if (owner.changeAtSubmit !== null) {
    changePrice(owner, owner.changeAtSubmit);
    owner.changeAtSubmit = null;
    return remembered(owner, key, { body: reviewOf(owner), etag: `"${String(owner.revision)}"`, status: 200 });
  }
  owner.submissions += 1;
  return remembered(owner, key, {
    body: { cartId: CART, outcome: 'SUBMITTED', revision: owner.revision, submissionId: reviewIdOf(owner) },
    status: 200,
  });
};

const checkoutAnswer = (owner: CheckoutOwner, seen: SeenRequest): Response => {
  const session = seen.headers['ontos-customer-session'];
  if (session !== undefined && session === owner.endedSession) {
    return problem('sessionExpired');
  }
  if (seen.method !== 'GET') {
    return changeAnswer(owner, seen);
  }
  if (pathOf(seen).includes('/submissions/')) {
    return json(200, { cartId: CART, revision: owner.revision, submissionId: reviewIdOf(owner), ...owner.outcome });
  }
  return stamped(owner, reviewOf(owner));
};

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const isCheckout = (seen: SeenRequest) => pathOf(seen).startsWith('/checkouts/');

/** The application's backend over the scripted API, with what it was asked kept for the spec to read. */
export const checkoutWorld = (owner: CheckoutOwner) => {
  const network = fakeNetwork([
    [isToken, json(200, { access_token: APP_TOKEN, expires_in: 300, token_type: 'Bearer' })],
    [isCheckout, (seen) => checkoutAnswer(owner, seen)],
    // The session bar asks whether the browser holds a session; the owner says it does not know this one.
    [() => true, json(404, {})],
  ]);
  // The answer to a change is lost on its way back after the owner applied it: the transport fails.
  const transport = Layer.effect(
    HttpClient.HttpClient,
    HttpClient.HttpClient.pipe(
      Effect.map((inner) =>
        HttpClient.make((request) =>
          inner.execute(request).pipe(
            Effect.flatMap((response) => {
              if (owner.loseNextWrite && request.method !== 'GET' && !request.url.endsWith('/oauth2/token')) {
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
    Layer.provide(referenceDeployment({ channel: 'B2C' })),
  );
  const layer = D24Reader.connectionLayer.pipe(
    Layer.provideMerge(CartRelay.connectionLayer),
    Layer.provideMerge(CheckoutRelay.connectionLayer),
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
  return {
    /** What reached the Storefront API's Checkout routes: the decisions of a customer are counted here. */
    checkoutCalls: () => network.seen.filter(isCheckout),
    runtime: ManagedRuntime.make(layer),
  };
};
