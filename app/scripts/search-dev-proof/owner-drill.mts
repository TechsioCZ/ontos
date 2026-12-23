import type { DevProofConfig } from './config.mts';
import type { StorefrontCustomers } from './customers.mts';
import { portalEndpoint } from './customers.mts';
import { issueToken, openGuestReader } from './storefront.mts';
import type { StorefrontProofResult } from './storefront.mts';
import { Clock, Console, Duration, FileSystem, Redacted, Effect, Option, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { StorefrontSearchSuggestionsSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { disclosedMembers } from './disclosure.mts';
import { probeAnswerOf } from './drill.mts';
import { httpStatusField, problemOf } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { GUEST_ROUTES, Outcome, classifyAnswer } from './outcomes.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { askSearch, signInPerson, signOutPerson, signedOut, decodeListing, readSearch } from './portal.mts';
import { check, record } from './report.mts';
import type { ProofCheck } from './report.mts';
import { judgePricedListing } from './retail.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { typedPrefix } from './staff.mts';

const CONTENT = 'Content';
const ASSORTMENT = 'Assortment';
const AVAILABILITY = 'Availability';
const PRICING = 'Pricing';
const owners = Schema.Literals([CONTENT, ASSORTMENT, AVAILABILITY, PRICING]);
type Owner = typeof owners.Type;
const suggestions = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), {
  onExcessProperty: 'error',
});
const problem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ code: Schema.String, retryable: Schema.Literal(true), status: Schema.Literal(503) }),
  ),
);
const declared = (answer: Exchange, codes: readonly string[]) =>
  answer.status === 503 &&
  !disclosedMembers(answer).length &&
  Option.exists(problem(answer.body), (p) => codes.includes(p.code));
interface Probe {
  readonly baseline: (a: Exchange) => readonly string[];
  readonly body: JsonBody;
  readonly during: (a: Exchange, ids: readonly string[]) => boolean;
  readonly label: string;
  readonly route: GuestRoute;
  /** A further check judged on the same answer the window sampled, `undefined` when it sampled none. */
  readonly row?: (a: Exchange | undefined) => ProofCheck;
  /** An answer that shows the outage never reached Search: the check is BLOCKED, never PASS. */
  readonly unobserved?: (a: Exchange, ids: readonly string[]) => boolean;
}
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
const articleIds = (route: GuestRoute, a: Exchange) => {
  if (a.status !== 200) {
    return [];
  }
  if (route === 'full') {
    return Option.getOrUndefined(probeAnswerOf(a))?.contentIds ?? [];
  }
  return (
    Option.getOrUndefined(suggestions(a.body))?.groups.flatMap((g) =>
      g.group === 'CONTENT' ? g.items.map((i) => i.contentId) : [],
    ) ?? []
  );
};
const listing = (a: Exchange) => (a.status === 200 ? Option.getOrUndefined(decodeListing(a.body)) : undefined);
const idsOf = (a: Exchange) => listing(a)?.items.map((i) => i.productId) ?? [];
const healthyPrices = (a: Exchange) => (judgePricedListing(a).verdict === 'PASS' ? idsOf(a) : []);
const unavailable = 'unavailable';
const searchUnavailable = 'SEARCH_UNAVAILABLE';
const listingRoute = 'listing';
interface Target {
  readonly marketId: string;
  readonly productId: string;
  readonly query: string;
}
interface Retail {
  readonly query: string;
  readonly selector: JsonBody;
}
const question = (route: GuestRoute, query: string) =>
  route === 'suggestions'
    ? { locale: STOREFRONT_LOCALE, query: typedPrefix(query) }
    : { limit: 24, locale: STOREFRONT_LOCALE, query };
export const contentUnavailableStep = (route: GuestRoute) =>
  `${route}: unavailable Content owner never looks ready-empty`;
const CONTENT_ROW_EXPECTED =
  '--drill-window with Content ready, down and restored signals and --article-query for an article both routes answer before the outage; inside it a declared retryable 503/504 Content or Search outage or owner timeout without results, never ready and empty';
/**
 * Row 1769#6 on the answer the Content window sampled: a Content group whose owner is down is answered as unavailable
 * (a declared retryable 503/504 Content or Search outage, or owner timeout, without results), never as ready and empty;
 * any other answer fails. No sample inside the window (no `--drill-window`, no signal, no healthy article before) is
 * BLOCKED. The healthy answers before and after are the drill's own baseline and restored checks.
 */
const contentRow = (route: GuestRoute) => (answer: Exchange | undefined) => {
  const step = contentUnavailableStep(route);
  if (answer === undefined) {
    return check('storefront', step, 'BLOCKED', { expected: CONTENT_ROW_EXPECTED });
  }
  const unavailableOwner =
    classifyAnswer(route, answer).outcome === Outcome.Unavailable &&
    (answer.status === 503 || answer.status === 504) &&
    ['CONTENT_UNAVAILABLE', searchUnavailable, 'OWNER_SERVICE_TIMEOUT'].includes(problemOf(answer)) &&
    disclosedMembers(answer).length === 0;
  return check('storefront', step, unavailableOwner ? 'PASS' : 'FAIL', {
    expected: CONTENT_ROW_EXPECTED,
    ...httpStatusField(answer.status),
  });
};
const contentProbe = (route: GuestRoute, word: string): Probe => ({
  baseline: (a) => articleIds(route, a),
  body: question(route, word),
  during: (a) => declared(a, ['CONTENT_UNAVAILABLE', searchUnavailable]),
  label: `${route} declares 503, never drops the article`,
  route,
  row: contentRow(route),
  // Search releases an article only when Content confirms it, so an unchanged answer means Content never went down.
  unobserved: (a, ids) => same(ids, articleIds(route, a)),
});
const assortmentProbe = (route: GuestRoute, target: Target): Probe => ({
  baseline: (a) => {
    const ids = Option.getOrUndefined(readSearch(route, a))?.productIds ?? [];
    return ids.includes(target.productId) ? ids : [];
  },
  body: question(route, target.query),
  during: (a) => declared(a, ['ASSORTMENT_VERIFICATION_UNAVAILABLE', searchUnavailable]),
  label: `${route} declares 503`,
  route,
});
const stockProbe = (target: Target): Probe => ({
  baseline: (a) =>
    listing(a)?.items.some(
      (i) => i.productId === target.productId && i.stock !== undefined && i.stock.state !== 'UNKNOWN',
    ) === true
      ? idsOf(a)
      : [],
  body: { ...question(listingRoute, target.query), stock: { marketId: target.marketId } },
  during: (a, ids) => listing(a)?.stock?.state === unavailable && same(ids, idsOf(a)),
  label: 'stock unavailable without losing Products',
  route: listingRoute,
});
const pricingProbes = ({ query, selector }: Retail): Probe[] => {
  const body = { ...question(listingRoute, query), retail: selector };
  return [
    {
      baseline: healthyPrices,
      body,
      during: (a, ids) => listing(a)?.pricing?.state === unavailable && same(ids, idsOf(a)),
      label: 'one-unit prices unavailable without losing Products',
      route: listingRoute,
    },
    {
      baseline: (a) => (listing(a)?.sort === 'PRICE_ASC' ? healthyPrices(a) : []),
      body: { ...body, sort: 'PRICE_ASC' },
      during: (a) => declared(a, ['CUSTOMER_DATA_UNAVAILABLE']),
      label: 'PRICE_ASC declares 503',
      route: listingRoute,
    },
  ];
};
export interface OperatorWindow<R> {
  readonly confirmed: (name: string) => Effect.Effect<boolean, never, R>;
  readonly wait: (name: string) => Effect.Effect<boolean, never, R>;
}
interface OwnerInput<R> {
  readonly article?: string | undefined;
  readonly owner: Owner;
  readonly read?: GuestRead | undefined;
  readonly retail?: Retail | undefined;
  readonly target?: Target | undefined;
  readonly window: OperatorWindow<R>;
}
const casesFor = <R,>(input: OwnerInput<R>) => {
  const target = input.target ?? { marketId: '', productId: '', query: '' };

  if (input.owner === CONTENT) {
    return {
      need: '--article-query with a ready article on both routes',
      probes: [contentProbe('full', input.article ?? ''), contentProbe('suggestions', input.article ?? '')],
      ready: Boolean(input.article),
    };
  }
  if (input.owner === ASSORTMENT) {
    return {
      need: 'served run Product on all three Guest routes',
      probes: GUEST_ROUTES.map((route) => assortmentProbe(route, target)),
      ready: !!input.target,
    };
  }
  if (input.owner === AVAILABILITY) {
    return { need: 'known stock on the served run Product', probes: [stockProbe(target)], ready: !!input.target };
  }

  return {
    need: 'signed-in --customers Retail shopper with a priced query and PRICE_ASC',
    probes: pricingProbes(input.retail ?? { query: '', selector: {} }),
    ready: !!input.retail,
  };
};
const verdict = (seen: boolean, ok = false) => {
  if (!seen) {
    return 'BLOCKED';
  }
  return ok ? 'PASS' : 'FAIL';
};
const ask = (read: GuestRead | undefined, p: Probe): Effect.Effect<Exchange, never, HttpClient.HttpClient> =>
  read ? read(p.route, p.body) : Effect.die('Missing reader');
/** The check of one probe asked while the owner was down; no answer while the window held leaves it BLOCKED. */
const duringCheck = (
  owner: Owner,
  p: Probe,
  ids: readonly string[],
  answer: Exchange | undefined,
  expected: string,
) => {
  const step = `H4 ${owner}: ${p.label}`;
  if (answer === undefined) {
    return check('storefront', step, 'BLOCKED', { expected });
  }
  if (p.unobserved?.(answer, ids) === true) {
    return check('storefront', step, 'BLOCKED', {
      expected: `the ${owner} outage reaching Search; it answered as before`,
    });
  }
  return check('storefront', step, !disclosedMembers(answer).length && p.during(answer, ids) ? 'PASS' : 'FAIL', {
    expected,
  });
};
export const runOwnerWindow = <R,>(input: OwnerInput<R>) =>
  Effect.gen(function* observe() {
    const { owner, read, window } = input;
    const { need, probes, ready } = casesFor(input);
    const expected = `Supply --drill-window with ${owner} down and restored signals, a working reader and ${need}`;
    const started = ready && !!read && (yield* window.wait(`${owner} ready`));
    const before: (readonly string[])[] = [];
    for (const p of probes) {
      before.push(started ? p.baseline(yield* ask(read, p)) : []);
    }
    const down = started && before.some((ids) => ids.length > 0) && (yield* window.wait(`${owner} down`));
    for (const [i, p] of probes.entries()) {
      const ids = before[i] ?? [];
      const answer = down && ids.length ? yield* ask(read, p) : undefined;
      const observed = answer !== undefined && (yield* window.confirmed(`${owner} down`));
      const sampled = observed ? answer : undefined;
      yield* record(duringCheck(owner, p, ids, sampled, expected));
      if (p.row) {
        yield* record(p.row(sampled));
      }
    }
    const restored = down && (yield* window.wait(`${owner} restored`));
    for (const [i, p] of probes.entries()) {
      const ids = before[i] ?? [];
      const after = restored && ids.length ? p.baseline(yield* ask(read, p)) : undefined;
      yield* record(
        check('storefront', `H4 ${owner} restored: ${p.label}`, verdict(!!after, after && same(ids, after)), {
          expected,
        }),
      );
    }
  });

export const operatorWindow = (
  file: Option.Option<string>,
  timeout: Duration.Duration,
): OperatorWindow<FileSystem.FileSystem> => {
  const confirmed = (name: string) =>
    Effect.gen(function* signal() {
      if (Option.isNone(file)) {
        return false;
      }
      const fs = yield* FileSystem.FileSystem;
      const value = yield* Effect.option(fs.readFileString(file.value));
      return Option.exists(value, (v) => v.trim() === name);
    });
  const wait = (name: string) =>
    Effect.gen(function* awaitOperator() {
      if (Option.isNone(file)) {
        return false;
      }
      yield* Console.log(`DEV proof waiting for --drill-window: ${name}`);
      const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout);
      while ((yield* Clock.currentTimeMillis) < deadline) {
        if (yield* confirmed(name)) {
          return true;
        }
        yield* Effect.sleep('1 second');
      }
      return false;
    });
  return { confirmed, wait };
};
interface LiveOwners {
  readonly article: string | undefined;
  readonly config: DevProofConfig;
  readonly customers: Option.Option<StorefrontCustomers>;
  readonly enabled: boolean;
  readonly storefront: Option.Option<StorefrontProofResult>;
  readonly window: OperatorWindow<FileSystem.FileSystem>;
}
const pricingWindow = ({ config, customers, enabled, window }: LiveOwners) =>
  Effect.gen(function* shopper() {
    const blocked = runOwnerWindow({ owner: PRICING, window });
    const client = Option.getOrUndefined(config.storefrontClient);
    const accounts = Option.getOrUndefined(customers);
    if (!enabled || !client || !accounts?.retail) {
      yield* blocked;
      return;
    }
    const { retail } = accounts;
    const portal = portalEndpoint(accounts);
    const token = Option.getOrUndefined((yield* issueToken(config, client)).token);
    if (!token) {
      yield* blocked;
      return;
    }
    const { session } = yield* signInPerson(portal, retail.shopper);
    if (Option.isNone(session)) {
      yield* blocked;
      return;
    }
    const caller = {
      bearer: Redacted.make(token.access_token),
      channel: 'B2C',
      session,
      storefrontApi: config.storefrontApi,
    } as const;
    const selector = { marketId: client.marketId, pricing: 'one_unit', retailProfileId: retail.retailProfileId };
    const cleanup = Effect.gen(function* signOut() {
      const answer = yield* signOutPerson(portal, session.value);
      yield* record(check('cleanup', 'H4 Pricing: shopper session revoked', signedOut(answer) ? 'PASS' : 'FAIL'));
    });
    yield* runOwnerWindow({
      owner: PRICING,
      read: (route, body) => askSearch(caller, route, body),
      retail: { query: retail.pricedQuery, selector },
      window,
    }).pipe(Effect.ensuring(cleanup));
  });
export const runOwners = (input: LiveOwners) =>
  Effect.gen(function* ownersOnDev() {
    const { article, config, storefront, window } = input;
    const client = Option.getOrUndefined(config.storefrontClient);
    const read = input.enabled && client ? Option.getOrUndefined(yield* openGuestReader(config, client)) : undefined;
    const target = Option.getOrUndefined(
      storefront.pipe(Option.map((s) => ({ marketId: s.client.marketId, productId: s.productId, query: s.query }))),
    );
    for (const owner of [CONTENT, ASSORTMENT, AVAILABILITY] as const) {
      yield* runOwnerWindow({ article, owner, read, target, window });
    }
    yield* pricingWindow(input);
  });
