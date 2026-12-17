import { Effect, Option, Schema } from 'effect';

import { StorefrontRetailProductPriceReadResponseSchema } from '../../../../../../packages/commerce-storefront-api-contracts/src/retail-product-price.ts';
import { productRequests, signIn } from '../../commerce-storefront-world.ts';
import type { RelayedCall } from '../owner-relay.ts';
import { timed } from '../recorder.ts';
import type { Answer } from '../recorder.ts';
import { check } from '../scenario.ts';
import type { Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { recordEdge, tokenOf } from './harness.ts';
import { ask, holdsNone, neverStored, show, statusIs } from './observe.ts';
import { pageAnswer, selectedPurchase } from './page-answer.ts';
import { publishedPage } from './published.ts';

/*
 * E1-15: a public page beside a signed-in customer. The application has no sign-in (#869), so the session is the one the
 * customer realm itself issues, and the requests carry it as a browser or a proxy could: the page must not use it. The
 * customer reads their own Retail price of the Storefront API through their profile, which proves there is something of
 * theirs not to show. A page with a chosen Variant states the public price, to the customer as to a Guest.
 */

const ROW = 'E1-15';
const MULTI = 'dep-multi';
const QUANTITY = '2';
/** Two of the Variant at the unit price the world seeds. */
const AMOUNT = '200';
/** What a call of a page must never reach: a customer's own reads. The price of a Guest has a public route. */
const CUSTOMER_ROUTES = /\/storefront\/v1\/(?:retail-profiles|me)\b/u;
const SESSION_HEADER = 'ontos-customer-session';
const BESIDE = 'the page beside the session';
const CHOSEN = 'the chosen Variant beside the session';
/** Values a page or an answer states anew at every request. */
const PER_REQUEST = [/nonce="[^"]*"/gu, /\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu, /\b1\d{12}\b/gu] as const;

const decodePrice = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontRetailProductPriceReadResponseSchema));

const steady = (text: string) => {
  let kept = text;
  for (const pattern of PER_REQUEST) {
    kept = kept.replaceAll(pattern, '');
  }
  return kept;
};

/** Where two texts first differ, or nothing: what a failed comparison shows. */
const difference = (left: string, right: string): string => {
  const [a, b] = [steady(left), steady(right)];
  if (a === b) {
    return 'identical';
  }
  let at = 0;
  while (at < a.length && a[at] === b[at]) {
    at += 1;
  }
  return `differ at ${at}: ${JSON.stringify(a.slice(at, at + 60))} against ${JSON.stringify(b.slice(at, at + 60))}`;
};

const identical = (label: string, left: string, right: string): Check => {
  const seen = difference(left, right);
  return check(label, seen === 'identical', 'identical', seen);
};

/** The amount a price answer states, its outcome without one, or that it is no price answer. */
const amountOf = ({ text }: Answer): string =>
  Option.match(decodePrice(text), {
    onNone: () => 'no price',
    onSome: ({ price }) => ('amount' in price ? price.amount : price.outcome),
  });

const usedByPage = (calls: readonly RelayedCall[], session: string): readonly string[] =>
  calls
    .filter(
      ({ request }) =>
        CUSTOMER_ROUTES.test(request.path) ||
        Object.entries(request.headers ?? {}).some(
          ([name, value]) => name.toLowerCase() === SESSION_HEADER || value.includes(session),
        ),
    )
    .map(({ request }) => request.path);

const signedInPage: AcceptanceRunner = {
  id: ROW,
  run: Effect.fn('E1.E1-15')(function* protectedPrice(context: RunContext) {
    const { priced, world } = context.acceptance;
    const deployment = yield* deploymentOfRun(context, MULTI);
    const bearer = yield* tokenOf(context, MULTI);
    const session = yield* signIn(world);
    context.recorder.addSecret(session);
    const { host, path } = publishedPage(context, MULTI, { language: 'cs' });
    const signedIn = { cookie: session, [SESSION_HEADER]: session };
    const pricePath = `retail-profiles/${world.customer.profileId}/products/${priced.productId}/variants/${priced.variantId}/price?locale=en&quantity=${QUANTITY}&unitId=${priced.unitId}`;

    const readPrice = Effect.fn('E1.readPrice')(function* readPrice(cookie: string | undefined, note: string) {
      const answer = yield* timed(
        world.storefrontCall(cookie === undefined ? { bearer, path: pricePath } : { bearer, cookie, path: pricePath }),
      );
      const artifact = yield* recordEdge(context, ROW, MULTI, pricePath, note, answer);
      return { answer, artifact };
    });
    // The session is the caller's own, sent on purpose: the leak scan is told so, and the body is checked for it below.
    const visit = (note: string, headers?: Readonly<Record<string, string>>, target: string = path) =>
      ask(context, ROW, deployment, host, { headers, path: target }, note, { statedToCaller: [session] });

    const own = yield* readPrice(session, 'The signed-in customer reads their own price of the Variant');
    const nobody = yield* readPrice(undefined, 'The same route without a session');
    const guest = yield* visit('The Product page of a Guest');
    const chosen = `${path}?variant=${priced.variantId}`;
    const guestChosen = yield* visit('The chosen Variant for a Guest, with its public price', undefined, chosen);
    const mark = context.ownerCalls().length;
    const attached = yield* visit('The same page with the customer session attached', signedIn);
    const attachedChosen = yield* visit('The chosen Variant with the customer session attached', signedIn, chosen);
    const calls = context.ownerCalls().slice(mark);
    const price = selectedPurchase(calls.slice(1), priced.productId, priced.variantId)?.price.price;
    const customerWords = [world.customer.profileId, world.customer.principalId, world.customer.email];
    const words = [...customerWords, 'CZK', 'priceCurrency', '"offers"'];
    const checks: Check[] = [
      check('the signed-in customer reads their price', own.answer.status === 200, '200', String(own.answer.status)),
      check('there is a protected price', amountOf(own.answer) === AMOUNT, AMOUNT, amountOf(own.answer)),
      check('nobody without the session reads it', nobody.answer.status === 401, '401', String(nobody.answer.status)),
      statusIs('the Guest page', 200, guest.response),
      statusIs(BESIDE, 200, attached.response),
      identical('the session changes nothing of the page', guest.response.body, attached.response.body),
      holdsNone('the page of a Guest', guest.response, words),
      holdsNone(BESIDE, attached.response, [...words, session]),
      neverStored(BESIDE, attached.response),
      statusIs('the chosen Variant for a Guest', 200, guestChosen.response),
      statusIs(CHOSEN, 200, attachedChosen.response),
      identical(
        'the session changes nothing of the public price',
        guestChosen.response.body,
        attachedChosen.response.body,
      ),
      holdsNone(CHOSEN, attachedChosen.response, [...customerWords, session]),
      neverStored(CHOSEN, attachedChosen.response),
      check(
        'each visit requests the product once and the chosen variant includes its public price',
        calls.length === 2 &&
          pageAnswer(calls[0])?.page.product?.productId === priced.productId &&
          price?.outcome === 'PRICED' &&
          price.amount === '100' &&
          price.currencyCode === 'CZK',
        'two calls, selected price 100 CZK',
        `${calls.length} calls, ${price?.outcome ?? 'no selected purchase'}`,
      ),
      check(
        'no call of the page uses the session or reads a customer route',
        usedByPage(calls, session).length === 0,
        'none',
        show(usedByPage(calls, session)),
      ),
    ];
    const artifacts = [own, nobody, guest, attached, guestChosen, attachedChosen].map(({ artifact }) => artifact);

    // The public reads of the Storefront API answer a signed-in customer exactly what they answer a Guest (E1-F29).
    const products = productRequests(world, bearer);
    for (const [name, publicPath] of [
      ['list', 'products?locale=en&limit=50'],
      ['detail', `products/${priced.productId}?locale=en`],
    ] as const) {
      const asGuest = yield* timed(
        name === 'list' ? products.list('locale=en&limit=50') : products.detail(priced.productId),
      );
      const asCustomer = yield* timed(world.storefrontCall({ bearer, cookie: session, path: publicPath }));
      artifacts.push(
        yield* recordEdge(context, ROW, MULTI, publicPath, `The public ${name} for a Guest`, asGuest),
        yield* recordEdge(context, ROW, MULTI, publicPath, `The public ${name} beside the session`, asCustomer),
      );
      checks.push(
        check(`the public ${name} answers`, asGuest.status === 200, '200', String(asGuest.status)),
        identical(`the public ${name} has one scope with and without the session`, asGuest.text, asCustomer.text),
      );
    }

    // The customer's Principal is revoked: the protected read stops, the public page is what it was.
    const status = (value: 'active' | 'disabled') =>
      world.sql(`update core.principals set status = '${value}' where principal_id = '${world.customer.principalId}'`);
    const revoked = yield* status('disabled').pipe(
      Effect.andThen(
        Effect.all(
          [
            readPrice(session, 'The price after the Principal of the customer is revoked'),
            visit('The page beside the session of the revoked Principal', signedIn),
          ],
          { concurrency: 1 },
        ),
      ),
      Effect.ensuring(status('active').pipe(Effect.orDie)),
    );
    const [refused, after] = revoked;
    artifacts.push(refused.artifact, after.artifact);
    checks.push(
      check(
        'the revoked Principal reads no price',
        [401, 403].includes(refused.answer.status) && amountOf(refused.answer) === 'no price',
        '401 or 403 without a price',
        `${refused.answer.status} ${amountOf(refused.answer)}`,
      ),
      statusIs('the page beside the revoked session', 200, after.response),
      identical('the revocation changes nothing of the public page', guest.response.body, after.response.body),
      holdsNone('the page beside the revoked session', after.response, [...words, session]),
    );
    return { artifacts, checks };
  }),
};

export const e1SignedInRunners: readonly AcceptanceRunner[] = [signedInPage];
