import { Effect, Option, Redacted, Ref } from 'effect';

import type { DevProofConfig } from './config.mts';
import { RETAIL_CUSTOMER_NEED, portalEndpoint } from './customers.mts';
import { leakedIn } from './disclosure.mts';
import type { PortalEndpoint, RetailCustomer, StorefrontCustomers } from './customers.mts';
import { httpStatusField, problemOf, statusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { askSearch, decodeListing, readSearch, signInPerson, signOutPerson, signedOut } from './portal.mts';
import type { EdgeCaller } from './portal.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { issueToken } from './storefront.mts';

/*
 * Signed-in Retail search on DEV (#1626 B1, #1696 F6, #1705 H2), as the registered B2C storefront asks for its shopper:
 * a listing without the shopper's session is refused rather than answered as a Guest; the signed-in listing with
 * `retail.pricing: "one_unit"` carries one-unit display prices while the Guest's same question carries none; and once
 * the shopper signs out, the next page of a listing they were reading is refused, never continued as a Guest. The
 * run creates nothing: the shopper is provisioned on DEV, and the run's only change, its own session, ends in sign-out.
 */

const PHASE = 'storefront';
const SESSION_REFUSALS: ReadonlySet<string> = new Set(['CUSTOMER_SESSION_EXPIRED', 'CUSTOMER_SESSION_INVALID']);

export interface Judgement {
  readonly expected: string;
  readonly fields: ProofFields;
  readonly verdict: ProofVerdict;
}

const judged = (verdict: ProofVerdict, expected: string, fields: ProofFields = {}): Judgement => ({
  expected,
  fields,
  verdict,
});

/** A Retail question without the shopper's session: refused as CUSTOMER_SESSION_REQUIRED, never answered. */
export const judgeSessionRequired = (answer: Exchange): Judgement => {
  const code = problemOf(answer);
  const refused = answer.status === 401 && code === 'CUSTOMER_SESSION_REQUIRED';
  return judged(refused ? 'PASS' : 'FAIL', 'HTTP 401 CUSTOMER_SESSION_REQUIRED, no Guest answer', { problem: code });
};

/** A question with a revoked session: refused as an invalid or expired session, never answered as a Guest. */
export const judgeRevokedSession = (answer: Exchange): Judgement => {
  const code = problemOf(answer);
  const refused = answer.status === 401 && SESSION_REFUSALS.has(code) && Option.isNone(readSearch('listing', answer));
  return judged(refused ? 'PASS' : 'FAIL', 'HTTP 401 CUSTOMER_SESSION_INVALID or _EXPIRED, no Guest answer', {
    problem: code,
  });
};

/**
 * The signed-in priced listing: every Product carries its one-unit display prices (an empty list when Pricing holds
 * none: unknown, never zero) and at least one Product is priced. A page without a Product, or without any priced
 * Product, cannot show prices on DEV and is BLOCKED, never PASS.
 */
export const judgePricedListing = (answer: Exchange): Judgement => {
  const expected = 'HTTP 200, every Product with its one-unit prices, at least one priced';
  if (answer.status === 400 && problemOf(answer) === 'REQUEST_TOO_LARGE') {
    return judged('BLOCKED', 'a priced question matching at most one page (24 Products)', {
      problem: 'REQUEST_TOO_LARGE',
    });
  }
  const page = answer.status === 200 ? decodeListing(answer.body) : Option.none();
  if (Option.isNone(page)) {
    return judged('FAIL', expected, { problem: problemOf(answer) });
  }
  const { items } = page.value;
  const prices = items.flatMap((item) => item.prices ?? []);
  const fields = {
    currencies: [...new Set(prices.map(({ currencyCode }) => currencyCode))].toSorted().join(',') || 'none',
    items: items.length,
    pricedProducts: items.filter((item) => (item.prices?.length ?? 0) > 0).length,
    prices: prices.length,
  };
  if (items.length === 0) {
    return judged('BLOCKED', 'a priced question that finds a Demo Product', fields);
  }
  const unitPrices = items.every((item) => item.prices !== undefined) && prices.every((p) => p.quantity === '1');
  if (!unitPrices) {
    return judged('FAIL', expected, fields);
  }
  return prices.length === 0
    ? judged('BLOCKED', 'a released one-unit price for a Product of the priced question', fields)
    : judged('PASS', expected, fields);
};

/** The Guest's listing of the same question carries no price at all. */
export const judgeGuestWithoutPrices = (answer: Exchange): Judgement => {
  const page = answer.status === 200 ? decodeListing(answer.body) : Option.none();
  const unpriced = Option.exists(page, ({ items }) => items.every(({ prices }) => prices === undefined));
  return judged(unpriced ? 'PASS' : 'FAIL', 'HTTP 200 and no Product with a price', {
    items: Option.match(page, { onNone: () => null, onSome: ({ items }) => items.length }),
  });
};

const recordJudgement = (step: string, answer: Exchange, judgement: Judgement, extra: ProofFields = {}) =>
  record(
    check(PHASE, step, judgement.verdict, {
      expected: judgement.expected,
      fields: { ...judgement.fields, ...extra },
      ...statusField(answer),
    }),
  );

interface RetailRun {
  readonly bearer: Redacted.Redacted;
  readonly config: DevProofConfig;
  readonly marketId: string;
  readonly portal: PortalEndpoint;
  readonly retail: RetailCustomer;
}

const retailSelector = (run: RetailRun) => ({ marketId: run.marketId, retailProfileId: run.retail.retailProfileId });
/** Only an explicit one-unit pricing request asks for display prices; a cursor never carries it. */
const pricedSelector = (run: RetailRun) => ({ ...retailSelector(run), pricing: 'one_unit' });

const caller = (run: RetailRun, channelSession: Option.Option<Redacted.Redacted>): EdgeCaller => ({
  bearer: run.bearer,
  channel: 'B2C',
  session: channelSession,
  storefrontApi: run.config.storefrontApi,
});

const question = (run: RetailRun, extra: JsonBody): JsonBody => ({
  locale: STOREFRONT_LOCALE,
  query: run.retail.pricedQuery,
  ...extra,
});

/** No answer may echo who the shopper is: not its email, Principal or session. */
const leaks = (run: RetailRun, session: Redacted.Redacted, answers: readonly Exchange[]) => {
  const cookie = Redacted.value(session);
  const values = [run.retail.shopper.email, run.retail.shopper.principalId, cookie.slice(cookie.indexOf('=') + 1)];
  return answers.some((answer) => leakedIn(answer, values).length > 0);
};

const signedInChecks = (run: RetailRun, session: Redacted.Redacted, revoked: Ref.Ref<boolean>) =>
  Effect.gen(function* signedIn() {
    const shopper = caller(run, Option.some(session));
    const priced = yield* askSearch(shopper, 'listing', question(run, { limit: 24, retail: pricedSelector(run) }));
    yield* recordJudgement(
      'retail: the signed-in priced listing shows one-unit prices',
      priced,
      judgePricedListing(priced),
    );
    if (judgePricedListing(priced).verdict === 'BLOCKED') {
      yield* needOnDev(RETAIL_CUSTOMER_NEED);
    }
    const guest = yield* askSearch(caller(run, Option.none()), 'listing', question(run, { limit: 24 }));
    yield* recordJudgement(
      'retail: the Guest listing of the same question shows no price',
      guest,
      judgeGuestWithoutPrices(guest),
    );

    const first = yield* askSearch(shopper, 'listing', question(run, { limit: 1, retail: retailSelector(run) }));
    const cursor = readSearch('listing', first).pipe(Option.flatMap(({ nextCursor }) => nextCursor));
    const continued = Option.isNone(cursor)
      ? Option.none<Exchange>()
      : Option.some(
          yield* askSearch(
            shopper,
            'listing',
            question(run, { cursor: cursor.value, limit: 1, retail: retailSelector(run) }),
          ),
        );
    const pages = Option.match(continued, {
      onNone: (): ProofVerdict => (first.status === 200 ? 'BLOCKED' : 'FAIL'),
      onSome: (next) => (Option.isSome(readSearch('listing', next)) ? 'PASS' : 'FAIL'),
    });
    yield* record(
      check(PHASE, 'retail: the signed-in listing continues to its next page', pages, {
        expected: 'HTTP 200 with a next cursor (a question finding two Products), then HTTP 200 for the next page',
        fields: {
          firstPage: first.status,
          nextPage: Option.match(continued, { onNone: () => null, onSome: ({ status }) => status }),
        },
        ...statusField(Option.getOrElse(continued, () => first)),
      }),
    );
    const disclosed = leaks(run, session, [priced, guest, first, ...Option.toArray(continued)]);
    yield* record(
      check(PHASE, 'retail: no answer names the shopper or carries its session', disclosed ? 'FAIL' : 'PASS', {
        expected: "no answer containing the shopper's email, Principal or session",
      }),
    );

    const signOut = yield* signOutPerson(run.portal, session);
    yield* Ref.set(revoked, signedOut(signOut));
    yield* record(
      check(PHASE, 'retail: the shopper signs out (session revoked)', signedOut(signOut) ? 'PASS' : 'FAIL', {
        expected: 'HTTP 200 SESSION_REVOKED',
        ...statusField(signOut),
      }),
    );
    if (!signedOut(signOut)) {
      return;
    }
    if (Option.isSome(cursor)) {
      const next = yield* askSearch(
        shopper,
        'listing',
        question(run, { cursor: cursor.value, limit: 1, retail: retailSelector(run) }),
      );
      yield* recordJudgement(
        'retail: after sign-out the next page is refused, never answered as a Guest',
        next,
        judgeRevokedSession(next),
      );
    } else {
      yield* record(
        check(PHASE, 'retail: after sign-out the next page is refused, never answered as a Guest', 'BLOCKED', {
          expected: 'a next cursor of the signed-in listing',
        }),
      );
    }
    const pricedAgain = yield* askSearch(shopper, 'listing', question(run, { limit: 24, retail: pricedSelector(run) }));
    yield* recordJudgement(
      'retail: after sign-out a priced listing is refused, never answered as a Guest',
      pricedAgain,
      judgeRevokedSession(pricedAgain),
    );
  });

/** The signed-in Retail checks; MISSING or BLOCKED, never skipped, when DEV lacks what they need. */
export const runRetailProof = (input: {
  readonly config: DevProofConfig;
  readonly customers: Option.Option<StorefrontCustomers>;
}) =>
  Effect.gen(function* retailProof() {
    const step = 'retail: signed-in Retail search';
    const retail = input.customers.pipe(Option.flatMap(({ retail: shopper }) => Option.fromUndefinedOr(shopper)));
    if (Option.isNone(input.customers) || Option.isNone(retail)) {
      yield* record(check(PHASE, step, 'MISSING', { expected: 'a provisioned DEV Retail shopper' }));
      yield* needOnDev(RETAIL_CUSTOMER_NEED);
      return;
    }
    if (Option.isNone(input.config.storefrontClient)) {
      yield* record(check(PHASE, step, 'BLOCKED', { expected: 'the registered B2C Storefront Client' }));
      return;
    }
    const client = input.config.storefrontClient.value;
    const issued = yield* issueToken(input.config, client);
    if (Option.isNone(issued.token)) {
      yield* record(
        check(PHASE, step, 'BLOCKED', {
          expected: 'a Storefront Client token',
          fields: { problem: problemOf(issued.answer) },
          ...statusField(issued.answer),
        }),
      );
      return;
    }
    const run: RetailRun = {
      bearer: Redacted.make(issued.token.value.access_token),
      config: input.config,
      marketId: client.marketId,
      portal: portalEndpoint(input.customers.value),
      retail: retail.value,
    };
    const anonymous = yield* askSearch(
      caller(run, Option.none()),
      'listing',
      question(run, { limit: 24, retail: retailSelector(run) }),
    );
    yield* recordJudgement(
      'retail: a Retail listing without the shopper session is refused, never answered as a Guest',
      anonymous,
      judgeSessionRequired(anonymous),
    );
    const signIn = yield* signInPerson(run.portal, run.retail.shopper);
    yield* record(
      check(
        PHASE,
        'retail: the shopper signs in at the Commerce Portal',
        Option.isSome(signIn.session) ? 'PASS' : 'FAIL',
        {
          expected: 'HTTP 200 SESSION_CREATED with one portal session cookie',
          ...httpStatusField(signIn.status),
        },
      ),
    );
    if (Option.isNone(signIn.session)) {
      return;
    }
    const session = signIn.session.value;
    const revoked = yield* Ref.make(false);
    // The session is the run's only change: it is signed out on every path, also on a failure or interruption.
    yield* signedInChecks(run, session, revoked).pipe(
      Effect.ensuring(
        Effect.gen(function* signOutAlways() {
          if (!(yield* Ref.get(revoked))) {
            const answer = yield* signOutPerson(run.portal, session);
            yield* record(
              check('cleanup', 'retail: shopper session signed out', signedOut(answer) ? 'PASS' : 'FAIL', {
                expected: 'HTTP 200 SESSION_REVOKED',
                ...statusField(answer),
              }),
            );
          }
        }),
      ),
    );
  });
