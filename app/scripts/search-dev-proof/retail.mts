import {
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_API_AUDIENCE,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import { runPolicies } from './retail-policy.mts';
import type { SettingsInput } from './settings.mts';
import { Clock, Effect, Option, Predicate, Redacted, Ref, Schema } from 'effect';

import { StorefrontProblemSchema } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { provePrices } from './retail-prices.mts';
import { signedPreview } from './preview.mts';
import type { PreviewDraft } from './configuration.mts';
import type { DevProofConfig, StorefrontClient } from './config.mts';
import { RETAIL_CUSTOMER_NEED, portalEndpoint } from './customers.mts';
import { leakedIn } from './disclosure.mts';
import type { RetailCustomer, StorefrontCustomers } from './customers.mts';
import { httpStatusField, problemOf, statusField } from './http.mts';
import type { Exchange, JsonBody, JsonValue } from './http.mts';
import { askSearch, decodeFull, decodeListing, readSearch, signInPerson, signOutPerson, signedOut } from './portal.mts';
import { verifiedSessionExpiry } from './private-session.mts';
import type { PortalAccess, EdgeCaller } from './portal.mts';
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

export const matchesRetailClient = (token: string, client: StorefrontClient, tenantId: string) => {
  const parts = token.split('.');
  const claims = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        aud: Schema.Literal(STOREFRONT_API_AUDIENCE),
        principal: Schema.Struct({
          legalEntityId: Schema.Literal(client.sellingLegalEntityId),
          principalId: Schema.Literal(client.clientId),
          tenantId: Schema.Literal(tenantId),
          trustedStorefrontId: Schema.Literal(client.storefrontAppId),
          trustedStorefrontResourceId: Schema.Literal(client.storefrontApplicationId),
        }),
        tokenUse: Schema.Literal(STOREFRONT_ACCESS_TOKEN_USE),
      }),
    ),
  );
  return (
    parts.length === 3 &&
    parts.every(Boolean) &&
    parts[1] !== undefined &&
    Option.isSome(claims(Buffer.from(parts[1], 'base64url').toString('utf-8')))
  );
};
const PHASE = 'storefront';

const decodeProblem = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProblemSchema), {
  onExcessProperty: 'error',
});
const publicProblem = (answer: Exchange) =>
  Option.match(decodeProblem(answer.body), {
    onNone: () => 'invalid problem',
    onSome: (problem) => problem.code,
  });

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

/** Expiration alone cannot demonstrate that sign-out invalidated a previously working session. */
export const judgeRevokedSession = (answer: Exchange, control: ProofVerdict, disclosed: boolean): Judgement => {
  const code = publicProblem(answer);
  const refused = answer.status === 401 && code === 'CUSTOMER_SESSION_INVALID' && !disclosed && control === 'PASS';
  return judged(
    refused ? 'PASS' : 'FAIL',
    'HTTP 401 CUSTOMER_SESSION_INVALID after a successful control, no Guest answer',
    {
      problem: code,
    },
  );
};

/**
 * The signed-in priced listing: every Product carries its one-unit display prices (an empty list when Pricing holds
 * none: unknown, never zero) and at least one Product is priced. A page without a Product, or without any priced
 * Product, cannot show prices on DEV and is BLOCKED, never PASS.
 */
export const judgePricedListing = (answer: Exchange): Judgement => {
  const expected = 'HTTP 200, every Product with its one-unit prices, at least one priced';
  if (answer.status === 413 && problemOf(answer) === 'REQUEST_TOO_LARGE') {
    return judged('BLOCKED', 'a priced question matching at most one page (24 Products)', {
      problem: 'REQUEST_TOO_LARGE',
    });
  }
  const page = answer.status === 200 ? decodeListing(answer.body) : Option.none();
  if (Option.isNone(page)) {
    return judged('FAIL', expected, {
      problem: publicProblem(answer),
    });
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

const listing = (answer: Exchange) => (answer.status === 200 ? decodeListing(answer.body) : Option.none());
const full = (answer: Exchange) => (answer.status === 200 ? decodeFull(answer.body) : Option.none());
export const judgeSameProducts = (priced: Exchange, plain: Exchange): Judgement => {
  const expected = 'same distinct Products in relevance order without pricing';
  const before = listing(plain);
  const after = listing(priced);
  if (Option.isNone(before)) {
    return judged('FAIL', expected);
  }
  const ids = before.value.items.map((item) => item.productId);
  if (before.value.nextCursor !== undefined && priced.status === 413 && problemOf(priced) === 'REQUEST_TOO_LARGE') {
    return judged('BLOCKED', 'pricedQuery fitting one page');
  }
  if (Option.isNone(after)) {
    return judged('FAIL', expected);
  }
  const result = after.value;
  const same =
    before.value.sort === 'RELEVANCE' &&
    result.sort === 'RELEVANCE' &&
    before.value.nextCursor === undefined &&
    before.value.items.every((item) => item.prices === undefined) &&
    new Set(ids).size === ids.length &&
    result.items.length === ids.length &&
    result.items.every((item, i) => item.productId === ids[i]);
  return judged(same ? judgePricedListing(priced).verdict : 'FAIL', expected);
};
export const judgeSameGroups = (guest: Exchange, retail: Exchange, key: 'categories' | 'content'): Judgement => {
  const expected = `same public ${key} identities as Guest`;
  const left = full(guest);
  const right = full(retail);
  if (Option.isNone(left) || Option.isNone(right)) {
    return judged('FAIL', expected);
  }
  const a = left.value[key];
  const b = right.value[key];
  if (a.state !== b.state) {
    return judged('FAIL', expected);
  }
  if (a.state !== 'ready' || b.state !== 'ready') {
    return judged('BLOCKED', `enabled ${key}`);
  }
  const same =
    a.items.length === b.items.length &&
    a.items.every((item, i) => {
      const other = b.items[i];
      if (other === undefined) {
        return false;
      }
      return 'categoryId' in item
        ? 'categoryId' in other && item.categoryId === other.categoryId
        : 'contentId' in other &&
            item.contentId === other.contentId &&
            item.language === other.language &&
            item.useKey === other.useKey;
    });
  if (!same) {
    return judged('FAIL', expected);
  }
  return a.items.length === 0 ? judged('BLOCKED', `pricedQuery finding public ${key}`) : judged('PASS', expected);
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
  readonly config: DevProofConfig;
  readonly draft: Option.Option<PreviewDraft>;
  readonly marketId: string;
  /** The settings owner the policy matrix activates with; none without demo-owner or the storefront reader. */
  readonly policy: SettingsInput | undefined;
  readonly portal: PortalAccess;
  /** `--existing-query` words: one finding more than 24 Products, one the SKU of a dearer pricedQuery Variant. */
  readonly queries: readonly string[];
  readonly retail: RetailCustomer;
}

const retailSelector = (run: RetailRun) => ({ marketId: run.marketId, retailProfileId: run.retail.retailProfileId });
/** Only an explicit one-unit pricing request asks for display prices; a cursor never carries it. */
const pricedSelector = (run: RetailRun) => ({ ...retailSelector(run), pricing: 'one_unit' });

const caller = (run: RetailRun, channelSession: Option.Option<Redacted.Redacted>): EdgeCaller => ({
  bearer: run.portal.bearer,
  channel: 'B2C',
  session: channelSession,
  storefrontApi: run.config.storefrontApi,
});

const question = (run: RetailRun, extra: JsonBody): JsonBody => ({
  locale: STOREFRONT_LOCALE,
  query: run.retail.pricedQuery,
  ...extra,
});

// Neither portal sign-in nor /me gives Retail the shopper Principal. Treat UUIDs outside
// public identifier slots as unexplained, even inside otherwise valid text or debug headers.
const uuid = /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/giu;
const wholeUuid = new RegExp(`^${uuid.source}$`, 'iu');
const publicId =
  /^(?:product|variant|unit|category|content|attribute|attributeValue|package|brand|value|correlation)Id$/u;
const jsonBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const unexplainedIdentity = (answer: Exchange) => {
  const body = jsonBody(answer.body);
  if (Option.isNone(body)) {
    return true;
  }
  const texts = (answer.headers ?? []).flatMap(([name, value]) =>
    name.toLowerCase() === 'x-correlation-id' && wholeUuid.test(value ?? '') ? [] : [name, value ?? ''],
  );
  const collect = (value: JsonValue, key: string): void => {
    if (Predicate.isString(value)) {
      if (!publicId.test(key) || !wholeUuid.test(value)) {
        texts.push(value);
      }
    } else if (!Predicate.isNull(value) && !Predicate.isNumber(value) && !Predicate.isBoolean(value)) {
      for (const [member, child] of Object.entries(value)) {
        collect(child, member);
      }
    }
  };
  collect(body.value, '');
  return texts.some((text) => text.match(uuid) !== null);
};

/** A listing or full search must match its exact public contract, including nested objects. */
const leaks = (
  run: RetailRun,
  session: Redacted.Redacted | undefined,
  answers: readonly Exchange[],
  route: 'listing' | 'full' = 'listing',
) => {
  const cookie = session === undefined ? '' : Redacted.value(session);
  const values = [run.retail.shopper.email, run.retail.retailProfileId, cookie.slice(cookie.indexOf('=') + 1)];
  return answers.some((answer) => {
    if (
      leakedIn(answer, values).length > 0 ||
      unexplainedIdentity(answer) ||
      (answer.headers ?? []).some(([name]) => /principal|customer-session/iu.test(name))
    ) {
      return true;
    }
    if (answer.status !== 200) {
      return !Option.exists(decodeProblem(answer.body), (problem) => problem.status === answer.status);
    }
    return route === 'full' ? Option.isNone(full(answer)) : Option.isNone(listing(answer));
  });
};

/** A Retail question without the shopper's session: refused as CUSTOMER_SESSION_REQUIRED, never answered. */
const judgeSessionRequired = (answer: Exchange, run: RetailRun): Judgement => {
  const code = publicProblem(answer);
  const refused = answer.status === 401 && code === 'CUSTOMER_SESSION_REQUIRED' && !leaks(run, undefined, [answer]);
  return judged(refused ? 'PASS' : 'FAIL', 'HTTP 401 CUSTOMER_SESSION_REQUIRED, no Guest answer', { problem: code });
};

const pricedReader = (run: RetailRun, shopper: EdgeCaller, session: Redacted.Redacted) => {
  let leaked = false;
  const ask = (extra: JsonBody) =>
    askSearch(
      shopper,
      'listing',
      question(run, { facets: true, limit: 24, retail: pricedSelector(run), ...extra }),
    ).pipe(
      Effect.tap((answer) =>
        Effect.sync(() => {
          leaked ||= leaks(run, session, [answer]);
        }),
      ),
    );
  return { ask, disclosedPrices: () => leaked };
};
// Check after each replay: a missing provider session can also mean natural expiration.
export const liveControl = (expiresAt: Option.Option<Redacted.Redacted<number>>, control: ProofVerdict) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now): ProofVerdict =>
      Option.exists(expiresAt, (expiry) => now < Redacted.value(expiry)) ? control : 'FAIL',
    ),
  );

const signedInChecks = (
  run: RetailRun,
  session: Redacted.Redacted,
  expiresAt: Option.Option<Redacted.Redacted<number>>,
  revoked: Ref.Ref<boolean>,
) =>
  Effect.gen(function* signedIn() {
    const shopper = caller(run, Option.some(session));
    if (Option.isSome(run.config.storefrontClient)) {
      yield* signedPreview({
        caller: shopper,
        client: run.config.storefrontClient.value,
        draft: run.draft,
        locale: STOREFRONT_LOCALE,
        query: run.retail.pricedQuery,
        selection: retailSelector(run),
      });
    }
    const { ask, disclosedPrices } = pricedReader(run, shopper, session);
    const priced = yield* ask({});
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

    const plain = yield* askSearch(
      shopper,
      'listing',
      question(run, { facets: true, limit: 24, retail: retailSelector(run) }),
    );
    yield* recordJudgement('retail: pricing preserves Product order', plain, judgeSameProducts(priced, plain));
    const publicGroups = yield* askSearch(caller(run, Option.none()), 'full', question(run, { limit: 24 }));
    const groups = yield* askSearch(shopper, 'full', question(run, { limit: 24, retail: retailSelector(run) }));
    for (const key of ['categories', 'content'] as const) {
      yield* recordJudgement(`retail: same ${key} as Guest`, groups, judgeSameGroups(publicGroups, groups, key));
    }
    const baseline = listing(priced);
    if (Option.isSome(baseline) && judgePricedListing(priced).verdict === 'PASS') {
      yield* provePrices(baseline.value, ask, run.queries, retailSelector(run));
      yield* run.policy
        ? runPolicies({ ask, input: run.policy, marketId: run.marketId, retail: retailSelector(run) })
        : record(check(PHASE, 'retail: policy matrix', 'BLOCKED', { expected: 'demo-owner and storefront reader' }));
    }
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
    const denied: Exchange[] = [];
    const disclosure = () => {
      const disclosed =
        disclosedPrices() ||
        leaks(run, session, [guest, plain, first, ...Option.toArray(continued), ...denied]) ||
        leaks(run, session, [publicGroups, groups], 'full');
      return record(
        check(PHASE, 'retail: no answer names the shopper or carries its session', disclosed ? 'FAIL' : 'PASS', {
          expected: "exact public responses without the shopper's email, profile ID or session",
        }),
      );
    };
    const signOut = yield* signOutPerson(run.portal, session);
    yield* Ref.set(revoked, signedOut(signOut));
    yield* record(
      check(PHASE, 'retail: the shopper signs out (session revoked)', signedOut(signOut) ? 'PASS' : 'FAIL', {
        expected: 'HTTP 204 No Content',
        ...statusField(signOut),
      }),
    );
    if (!signedOut(signOut)) {
      yield* disclosure();
      return;
    }
    if (Option.isSome(cursor)) {
      const next = yield* askSearch(
        shopper,
        'listing',
        question(run, { cursor: cursor.value, limit: 1, retail: retailSelector(run) }),
      );
      denied.push(next);
      yield* recordJudgement(
        'retail: after sign-out the next page is refused, never answered as a Guest',
        next,
        judgeRevokedSession(next, yield* liveControl(expiresAt, pages), leaks(run, session, [next])),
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
      judgeRevokedSession(
        pricedAgain,
        yield* liveControl(expiresAt, judgePricedListing(priced).verdict),
        leaks(run, session, [pricedAgain]),
      ),
    );
    denied.push(pricedAgain);
    yield* disclosure();
  });

const checkShopper = (run: RetailRun) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* shopperSession() {
      const signIn = yield* signInPerson(run.portal, run.retail.shopper);
      yield* record(
        check(
          PHASE,
          'retail: the shopper signs in at the Commerce Portal',
          Option.isSome(signIn.session) && Option.isSome(signIn.subject) ? 'PASS' : 'FAIL',
          {
            expected: 'HTTP 201 SESSION_CREATED and authenticated portal account',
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
      yield* restore(
        Effect.gen(function* authenticated() {
          if (Option.isNone(signIn.subject)) {
            return;
          }
          const expiry = yield* verifiedSessionExpiry(session, signIn.subject.value, run.portal.trustedOrigin).pipe(
            Effect.option,
          );
          yield* signedInChecks(run, session, expiry, revoked);
        }),
      ).pipe(
        Effect.ensuring(
          Effect.gen(function* signOutAlways() {
            if (!(yield* Ref.get(revoked))) {
              const answer = yield* signOutPerson(run.portal, session);
              yield* record(
                check('cleanup', 'retail: shopper session signed out', signedOut(answer) ? 'PASS' : 'FAIL', {
                  expected: 'HTTP 204 No Content',
                  ...statusField(answer),
                }),
              );
            }
          }),
        ),
      );
    }),
  );

/** The signed-in Retail checks; MISSING or BLOCKED, never skipped, when DEV lacks what they need. */
export const runRetailProof = (input: {
  readonly config: DevProofConfig;
  readonly customers: Option.Option<StorefrontCustomers>;
  readonly draft?: Option.Option<PreviewDraft>;
  readonly policy?: SettingsInput | undefined;
  readonly queries?: readonly string[];
}) =>
  Effect.gen(function* retailProof() {
    const step = 'retail: signed-in Retail search';
    const retail = input.customers.pipe(Option.flatMap(({ retail: shopper }) => Option.fromUndefinedOr(shopper)));
    if (Option.isNone(input.customers) || Option.isNone(retail)) {
      yield* record(check(PHASE, step, 'BLOCKED', { expected: '--customers with a provisioned DEV Retail shopper' }));
      yield* needOnDev(RETAIL_CUSTOMER_NEED);
      return;
    }
    if (Option.isNone(input.config.storefrontClient)) {
      yield* record(check(PHASE, step, 'BLOCKED', { expected: 'the registered B2C Storefront Client' }));
      return;
    }
    const client = input.config.storefrontClient.value;
    const issued = yield* issueToken(input.config, client);
    if (
      Option.isNone(issued.token) ||
      client.sellingLegalEntityId !== input.config.demoTenant.legalEntityId ||
      !matchesRetailClient(issued.token.value.access_token, client, input.config.demoTenant.tenantId)
    ) {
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
      config: input.config,
      draft: input.draft ?? Option.none(),
      marketId: client.marketId,
      policy: input.policy,
      portal: {
        ...portalEndpoint(input.customers.value),
        bearer: Redacted.make(issued.token.value.access_token),
        channel: 'B2C',
        tenantId: input.config.demoTenant.tenantId,
      },
      queries: input.queries ?? [],
      retail: retail.value,
    };
    const anonymous = yield* askSearch(
      caller(run, Option.none()),
      'listing',
      question(run, { facets: true, limit: 24, retail: retailSelector(run) }),
    );
    yield* recordJudgement(
      'retail: a Retail listing without the shopper session is refused, never answered as a Guest',
      anonymous,
      judgeSessionRequired(anonymous, run),
    );
    yield* checkShopper(run);
  });
