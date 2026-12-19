import { Clock, Duration, Effect, Option, Redacted, Ref } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import {
  archiveProfile,
  createProduct,
  grantBuyer,
  onboardCompany,
  publishForCompanies,
  requestReconcile,
  retireProduct,
  revokeBuyer,
} from './business-seed.mts';
import type { BusinessProduct, BusinessRun, SeededCompany } from './business-seed.mts';
import type { DevProofConfig } from './config.mts';
import { leakedIn } from './disclosure.mts';
import { BUSINESS_CUSTOMERS_NEED, portalEndpoint } from './customers.mts';
import type { BusinessCustomers, PortalPerson, StorefrontCustomers } from './customers.mts';
import { httpStatusField, problemOf, statusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { askSearch, readSearch, sameAnswer, signInPerson, signOutPerson, signedOut } from './portal.mts';
import type { EdgeCaller } from './portal.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { idempotencyKey, ownerStep, refusalFields } from './seed.mts';
import { issueToken, withOwnerApiKey } from './storefront.mts';
import type { StorefrontRoute } from './storefront.mts';
import { typedPrefix } from './staff.mts';

/*
 * Business buyers on DEV (#1626 B1, #1645 D2, #1691 F1, #1705 H2): two companies of the B2B storefront's seller,
 * each with an ACTIVE purchasing profile and one buyer granted counterparty.profile.read by their administrator; a
 * shared Product and a private Product of company A. Once A's index serves both, every route proves the disclosure
 * rules: A finds its private Product in the listing, the full search and the suggestions; B and a Guest cannot tell
 * it exists (no hit, no word, an exact complete listing, no facet count above it); A naming B is refused exactly like
 * naming a company that does not exist; and once A's grant is revoked, A's next request on every route, a stored
 * cursor too, is refused and never answered as a Guest. Everything the check seeded is cleaned up on every path.
 */

const PHASE = 'storefront';
const POLL_INTERVAL = Duration.seconds(1);
const TOKEN_REUSE_MS = 240_000;
const ORDINAL = { common: 20, companyA: 22, companyB: 23, private: 21 } as const;
const ROUTES: readonly StorefrontRoute[] = ['listing', 'full', 'suggestions'];
const ACCESS_DENIED = 'PROFILE_ACCESS_DENIED';
const CHECKS_STEP = 'business: company search checks';

export const ROUTE_LIMITS_NEED =
  'Commerce Storefront API route limits on DEV (ONTOS_STOREFRONT_ROUTE_LIMITS) giving search.full and ' +
  'search.suggestions 3 owner attempts: with fewer, a company full search and suggestions answer 503 while the ' +
  'listing serves.';

export interface Judgement {
  readonly expected: string;
  readonly fields: ProofFields;
  readonly verdict: ProofVerdict;
}

const verdictOf = (passes: boolean): ProofVerdict => (passes ? 'PASS' : 'FAIL');

/** The answer of a route that must name this Product. */
export const judgeFinds = (route: StorefrontRoute, answer: Exchange, productId: string): Judgement => {
  const reading = readSearch(route, answer);
  return {
    expected: `HTTP 200 naming ${productId}`,
    fields: {
      found: Option.exists(reading, ({ productIds }) => productIds.includes(productId)),
      products: Option.match(reading, { onNone: () => null, onSome: ({ productIds }) => productIds.length }),
    },
    verdict: verdictOf(Option.exists(reading, ({ productIds }) => productIds.includes(productId))),
  };
};

/**
 * The answer of someone who may not see the hidden Product, asked for its own word: HTTP 200 of the route's shape that
 * never names it, and for a listing a complete one with no facet value above it. A Guest of a storefront that does not
 * sell on B2C may instead be refused its Channel; that refusal must not name it either.
 */
export const judgeHidden = (
  route: StorefrontRoute,
  answer: Exchange,
  hidden: readonly string[],
  guest: boolean,
): Judgement => {
  const reading = readSearch(route, answer);
  const leaked = leakedIn(answer, hidden);
  const channelRefused = guest && answer.status === 403 && problemOf(answer) === 'STOREFRONT_CHANNEL_FORBIDDEN';
  const exact = Option.exists(reading, (read) => route !== 'listing' || (read.complete && !read.facetOvercount));
  return {
    expected: 'HTTP 200 that never names the hidden Product, a listing complete and without a facet count above it',
    fields: {
      complete: Option.match(reading, { onNone: () => null, onSome: ({ complete }) => complete }),
      leaked: leaked.join(',') || 'none',
      problem: answer.status === 200 ? null : problemOf(answer),
    },
    verdict: verdictOf(leaked.length === 0 && (exact || channelRefused)),
  };
};

/** A complete listing of exactly these Products, nothing more. */
export const judgeExactListing = (answer: Exchange, expected: readonly string[]): Judgement => {
  const reading = readSearch('listing', answer);
  const exact = Option.exists(reading, ({ complete, facetOvercount, productIds }) => {
    const listed = new Set(productIds);
    return complete && !facetOvercount && listed.size === expected.length && expected.every((id) => listed.has(id));
  });
  return {
    expected: `a complete listing of exactly ${expected.join(', ')}`,
    fields: {
      items: Option.match(reading, { onNone: () => null, onSome: ({ productIds }) => productIds.length }),
      total: Option.match(reading, { onNone: () => null, onSome: ({ total }) => total }),
    },
    verdict: verdictOf(exact),
  };
};

/** Each answer refused PROFILE_ACCESS_DENIED, never a Search answer, and never naming what was hidden. */
export const judgeRefused = (answers: readonly Exchange[], hidden: readonly string[]): Judgement => {
  const refused = answers.every(
    (answer) =>
      answer.status === 403 && problemOf(answer) === ACCESS_DENIED && Option.isNone(readSearch('listing', answer)),
  );
  const leaked = [...new Set(answers.flatMap((answer) => leakedIn(answer, hidden)))].toSorted();
  return {
    expected: `HTTP 403 ${ACCESS_DENIED} on every request, never a Guest answer`,
    fields: {
      leaked: leaked.join(',') || 'none',
      problems: [...new Set(answers.map((answer) => `${String(answer.status)} ${problemOf(answer)}`))].join(','),
    },
    verdict: verdictOf(refused && leaked.length === 0),
  };
};

/** Naming another company is refused exactly like naming one that does not exist: status, body, every route. */
export const judgeLikeUnknown = (
  other: readonly Exchange[],
  unknown: readonly Exchange[],
  hidden: readonly string[],
): Judgement => {
  const refused = judgeRefused([...other, ...unknown], hidden);
  const same =
    other.length === unknown.length &&
    other.every((answer, index) => {
      const twin = unknown[index];
      return twin !== undefined && sameAnswer(answer, twin);
    });
  return {
    expected: `HTTP 403 ${ACCESS_DENIED} identical to an unknown company's on every route`,
    fields: { ...refused.fields, identical: same },
    verdict: verdictOf(refused.verdict === 'PASS' && same),
  };
};

/** A judgement over several requests: no single HTTP status decided it. */
const recordVerdict = (step: string, judgement: Judgement) =>
  record(check(PHASE, step, judgement.verdict, { expected: judgement.expected, fields: judgement.fields }));

const recordJudgement = (step: string, judgement: Judgement, answer: Exchange) =>
  record(
    check(PHASE, step, judgement.verdict, {
      expected: judgement.expected,
      fields: judgement.fields,
      ...statusField(answer),
    }),
  );

interface Words {
  readonly common: string;
  readonly hidden: string;
}

/** The Storefront Client's token, renewed before it could expire so a long wait never asks with an expired one. */
const tokenSource = (config: DevProofConfig, b2b: BusinessCustomers) =>
  Effect.gen(function* source() {
    const first = yield* issueToken(config, b2b.client);
    yield* record(
      check(PHASE, 'business: B2B storefront client token', Option.isSome(first.token) ? 'PASS' : 'FAIL', {
        expected: 'HTTP 200 with a Bearer access token',
        fields: { clientId: b2b.client.clientId, storefrontAppId: b2b.client.storefrontAppId },
        ...statusField(first.answer),
      }),
    );
    if (Option.isNone(first.token)) {
      return Option.none<Effect.Effect<Redacted.Redacted, never, HttpClient.HttpClient>>();
    }
    const state = yield* Ref.make({
      bearer: Redacted.make(first.token.value.access_token),
      issuedAt: yield* Clock.currentTimeMillis,
    });
    const bearer = Effect.gen(function* current() {
      const now = yield* Clock.currentTimeMillis;
      const held = yield* Ref.get(state);
      if (now - held.issuedAt < TOKEN_REUSE_MS) {
        return held.bearer;
      }
      // A refused renewal keeps the old token: the edge's own refusal is then what the check sees.
      const renewed = yield* issueToken(config, b2b.client);
      if (Option.isNone(renewed.token)) {
        return held.bearer;
      }
      const next = { bearer: Redacted.make(renewed.token.value.access_token), issuedAt: now };
      yield* Ref.set(state, next);
      return next.bearer;
    });
    return Option.some(bearer);
  });

interface Held {
  /** The administrator's session: the cleanup revokes the grants still held with it. */
  readonly administrator: Option.Option<Redacted.Redacted>;
  readonly companies: readonly SeededCompany[];
  readonly grants: readonly { readonly counterpartyId: string; readonly grantId: string; readonly label: string }[];
  readonly products: readonly BusinessProduct[];
  readonly sessions: readonly Redacted.Redacted[];
}

interface Journey {
  readonly b2b: BusinessCustomers;
  readonly bearer: Effect.Effect<Redacted.Redacted, never, HttpClient.HttpClient>;
  readonly config: DevProofConfig;
  readonly held: Ref.Ref<Held>;
  readonly portal: ReturnType<typeof portalEndpoint>;
  readonly run: BusinessRun;
  readonly timeout: Duration.Duration;
  readonly words: Words;
}

const callerOf = (journey: Journey, session: Option.Option<Redacted.Redacted>) =>
  journey.bearer.pipe(
    Effect.map((bearer): EdgeCaller => ({
      bearer,
      channel: Option.isSome(session) ? 'B2B' : 'B2C',
      session,
      storefrontApi: journey.config.storefrontApi,
    })),
  );

/** The question of one route for one word, as a company's buyer (`counterpartyId`) or as a Guest. */
export const businessQuestion = (
  route: StorefrontRoute,
  word: string,
  locale: string,
  company?: { readonly counterpartyId: string; readonly marketId: string },
): JsonBody => {
  const b2b =
    company === undefined ? {} : { b2b: { counterpartyId: company.counterpartyId, marketId: company.marketId } };
  if (route === 'suggestions') {
    return { ...b2b, locale, query: typedPrefix(word) };
  }
  return route === 'listing'
    ? { ...b2b, facets: true, limit: 24, locale, query: word }
    : { ...b2b, limit: 24, locale, query: word };
};

const ask = (
  journey: Journey,
  session: Option.Option<Redacted.Redacted>,
  route: StorefrontRoute,
  word: string,
  counterpartyId?: string,
  page?: JsonBody,
) =>
  Effect.gen(function* askRoute() {
    const caller = yield* callerOf(journey, session);
    const company =
      counterpartyId === undefined ? undefined : { counterpartyId, marketId: journey.run.client.marketId };
    return yield* askSearch(caller, route, {
      ...businessQuestion(route, word, journey.b2b.languageTag, company),
      ...page,
    });
  });

const signIn = (journey: Journey, label: string, person: PortalPerson) =>
  Effect.gen(function* signInOne() {
    const signedIn = yield* signInPerson(journey.portal, person);
    yield* record(
      check(
        PHASE,
        `business: ${label} signs in at the Commerce Portal`,
        Option.isSome(signedIn.session) ? 'PASS' : 'FAIL',
        {
          expected: 'HTTP 200 SESSION_CREATED with one portal session cookie',
          ...httpStatusField(signedIn.status),
        },
      ),
    );
    if (Option.isSome(signedIn.session)) {
      const session = signedIn.session.value;
      yield* Ref.update(journey.held, (held) => ({ ...held, sessions: [...held.sessions, session] }));
    }
    return signedIn.session;
  });

/** The company's buyer granted by the administrator; the grant is held for the cleanup until it is revoked. */
const grant = (
  journey: Journey,
  administrator: Redacted.Redacted,
  label: string,
  company: SeededCompany,
  buyer: PortalPerson,
) =>
  Effect.gen(function* grantOne() {
    const caller = yield* callerOf(journey, Option.some(administrator));
    const granted = yield* grantBuyer(
      caller,
      company.counterpartyId,
      buyer.principalId,
      idempotencyKey(journey.run, `grant ${label}`),
    );
    yield* record(
      check(
        PHASE,
        `business: administrator grants buyer ${label} its company`,
        Option.isSome(granted.grantId) ? 'PASS' : 'FAIL',
        {
          expected: 'HTTP 201 APPLIED with an ACTIVE grant',
          fields: {
            counterpartyId: company.counterpartyId,
            problem: granted.answer.status === 201 ? null : problemOf(granted.answer),
          },
          ...statusField(granted.answer),
        },
      ),
    );
    if (Option.isSome(granted.grantId)) {
      const held = { counterpartyId: company.counterpartyId, grantId: granted.grantId.value, label };
      yield* Ref.update(journey.held, (all) => ({ ...all, grants: [...all.grants, held] }));
    }
    return granted.grantId;
  });

const revoke = (journey: Journey, administrator: Redacted.Redacted, label: string, phase: 'cleanup' | 'storefront') =>
  Effect.gen(function* revokeOne() {
    const held = (yield* Ref.get(journey.held)).grants.find((each) => each.label === label);
    if (held === undefined) {
      return false;
    }
    const caller = yield* callerOf(journey, Option.some(administrator));
    const revoked = yield* revokeBuyer(
      caller,
      held.counterpartyId,
      held.grantId,
      idempotencyKey(journey.run, `revoke ${label}`),
    );
    yield* record(
      check(phase, `business: administrator revokes buyer ${label}'s grant`, verdictOf(revoked.revoked), {
        expected: 'HTTP 204 or 200',
        fields: { counterpartyId: held.counterpartyId },
        ...statusField(revoked.answer),
      }),
    );
    if (revoked.revoked) {
      yield* Ref.update(journey.held, (all) => ({ ...all, grants: all.grants.filter((each) => each.label !== label) }));
    }
    return revoked.revoked;
  });

/** Asks until `done` holds or the bound passes, one second apart; reports attempts, elapsed time and statuses. */
const pollUntil = <R,>(
  step: string,
  expected: string,
  attempt: Effect.Effect<Exchange, never, R>,
  done: (answer: Exchange) => boolean,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* poll() {
    const started = yield* Clock.monotonicTimeNanos;
    const statuses = new Set<string>();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const answer = yield* attempt;
      statuses.add(answer.status === null ? 'none' : String(answer.status));
      const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000;
      const passes = done(answer);
      if (passes || elapsedMs >= Duration.toMillis(timeout)) {
        yield* record(
          check(PHASE, step, verdictOf(passes), {
            expected,
            fields: {
              attempts,
              elapsedMs: Math.round(elapsedMs),
              problem: passes ? null : problemOf(answer),
              statuses: [...statuses].toSorted().join(','),
            },
            ...statusField(answer),
          }),
        );
        return passes;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

const holdCompany = (journey: Journey, company: SeededCompany) =>
  Ref.update(journey.held, (held) => ({ ...held, companies: [...held.companies, company] }));
const holdProduct = (journey: Journey, product: BusinessProduct) =>
  Ref.update(journey.held, (held) => ({ ...held, products: [...held.products, product] }));

/** One company onboarded by staff and held for the cleanup. */
const seedCompany = (journey: Journey, label: string, ordinal: number) =>
  ownerStep(
    PHASE,
    `business: company ${label} onboarded with an ACTIVE purchasing profile`,
    onboardCompany(
      journey.run,
      label,
      recordMarker(journey.run.token, ordinal),
      journey.b2b.administrator.principalId,
    ).pipe(Effect.tap((company) => holdCompany(journey, company))),
    ({ counterpartyId, profileRef }) => ({ counterpartyId, profileId: profileRef.resourceId }),
  );

/** One Product made ACTIVE by Catalog and held for the cleanup. */
const seedProduct = (journey: Journey, label: string, name: string, ordinal: number) =>
  ownerStep(
    PHASE,
    `business: catalog activates the ${label} Product`,
    createProduct(journey.run, label, name, ordinal).pipe(Effect.tap((product) => holdProduct(journey, product))),
    ({ productId }) => ({ productId }),
  );

/** Seeds the companies, grants and Products; none when a step the checks need did not commit. */
const seed = (journey: Journey) =>
  Effect.gen(function* seedCompanies() {
    const { b2b, run, words } = journey;
    const administrator = yield* signIn(journey, 'administrator', b2b.administrator);
    yield* Ref.update(journey.held, (held) => ({ ...held, administrator }));
    const buyerA = yield* signIn(journey, 'buyer A', b2b.buyerA);
    const buyerB = yield* signIn(journey, 'buyer B', b2b.buyerB);
    const a = yield* seedCompany(journey, 'A', ORDINAL.companyA);
    const b = yield* seedCompany(journey, 'B', ORDINAL.companyB);
    const shared = yield* seedProduct(journey, 'company shared', words.common, ORDINAL.common);
    const hidden = yield* seedProduct(journey, 'company A private', `${words.common} ${words.hidden}`, ORDINAL.private);
    const ready = Option.all({ a, administrator, b, buyerA, buyerB, hidden, shared });
    if (Option.isNone(ready)) {
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'every seed step above' }));
      return Option.none();
    }
    const seeded = ready.value;
    const published = yield* ownerStep(
      PHASE,
      `business: assortment publishes the shared Product on B2B and the private one for company A only`,
      withOwnerApiKey(run.runId, run.session, (apiKey) =>
        publishForCompanies(run, apiKey, [
          { label: 'company shared', productId: seeded.shared.productId },
          { counterpartyId: seeded.a.counterpartyId, label: 'company A private', productId: seeded.hidden.productId },
        ]),
      ),
      () => ({ marketId: run.client.marketId, storefrontApplicationId: run.client.storefrontApplicationId }),
    );
    const grantA = yield* grant(journey, seeded.administrator, 'A', seeded.a, b2b.buyerA);
    const grantB = yield* grant(journey, seeded.administrator, 'B', seeded.b, b2b.buyerB);
    if (Option.isNone(published) || Option.isNone(grantA) || Option.isNone(grantB)) {
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'publication and both grants' }));
      return Option.none();
    }
    // The worker also picks companies up on its own reconciliation; a refused request is reported, not fatal.
    yield* Effect.matchEffect(requestReconcile(run, b2b.languageTag), {
      onFailure: (error) =>
        record(
          check(PHASE, 'business: Search reconciles the B2B slice', 'BLOCKED', {
            expected: 'the owner accepts the reconcile request',
            fields: refusalFields(error),
          }),
        ),
      onSuccess: ({ requestId }) =>
        record(check(PHASE, 'business: Search reconciles the B2B slice', 'PASS', { fields: { requestId } })),
    });
    return Option.some(seeded);
  });

type Seeded = Effect.Success<ReturnType<typeof seed>> extends Option.Option<infer A> ? A : never;

const prove = (journey: Journey, seeded: Seeded) =>
  Effect.gen(function* proveCompanies() {
    const { common, hidden: hiddenWord } = journey.words;
    const { a, administrator, b, buyerA, buyerB, hidden, shared } = seeded;
    const hiddenValues = [hidden.productId, hiddenWord];
    const asA = Option.some(buyerA);
    const asB = Option.some(buyerB);
    const served = yield* pollUntil(
      "business: company A's index serves the shared and the private Product",
      `a complete listing of ${shared.productId} and ${hidden.productId} for "${common}"`,
      ask(journey, asA, 'listing', common, a.counterpartyId),
      (answer) => judgeExactListing(answer, [shared.productId, hidden.productId]).verdict === 'PASS',
      journey.timeout,
    );
    if (!served) {
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: "company A's index" }));
      return;
    }
    // #1645 and #1691: A finds its own private Product on every route, by its own word.
    for (const route of ROUTES) {
      const answer = yield* ask(journey, asA, route, hiddenWord, a.counterpartyId);
      yield* recordJudgement(
        `business: company A finds its private Product (${route})`,
        judgeFinds(route, answer, hidden.productId),
        answer,
      );
      if (route !== 'listing' && answer.status === 503) {
        yield* needOnDev(ROUTE_LIMITS_NEED);
      }
    }
    // #1705: B and a Guest cannot tell it exists, on every route and in the listing's counts.
    const bListing = yield* ask(journey, asB, 'listing', common, b.counterpartyId);
    yield* recordJudgement(
      'business: company B lists exactly the shared Product',
      judgeExactListing(bListing, [shared.productId]),
      bListing,
    );
    for (const route of ROUTES) {
      const answerB = yield* ask(journey, asB, route, hiddenWord, b.counterpartyId);
      yield* recordJudgement(
        `business: company B cannot tell A's private Product exists (${route})`,
        judgeHidden(route, answerB, hiddenValues, false),
        answerB,
      );
      const answerGuest = yield* ask(journey, Option.none(), route, hiddenWord);
      yield* recordJudgement(
        `business: a Guest cannot tell A's private Product exists (${route})`,
        judgeHidden(route, answerGuest, hiddenValues, true),
        answerGuest,
      );
    }
    // #1626: a company the buyer does not act for is refused exactly like a company that does not exist.
    const unknown = (yield* SecureRandom.SecureRandom.use((random) => random.uuidV4())).toLowerCase();
    const other: Exchange[] = [];
    const absent: Exchange[] = [];
    for (const route of ROUTES) {
      other.push(yield* ask(journey, asA, route, common, b.counterpartyId));
      absent.push(yield* ask(journey, asA, route, common, unknown));
    }
    yield* recordVerdict(
      'business: buyer A naming company B is refused exactly like an unknown company',
      judgeLikeUnknown(other, absent, [...hiddenValues, shared.productId]),
    );
    // #1626 B1-F06 and #1645: after the revocation the very next request on every route is refused, a cursor too.
    const firstPage = yield* ask(journey, asA, 'listing', common, a.counterpartyId, { limit: 1 });
    const cursor = readSearch('listing', firstPage).pipe(Option.flatMap(({ nextCursor }) => nextCursor));
    const revoked = yield* revoke(journey, administrator, 'A', PHASE);
    if (!revoked) {
      yield* record(
        check(PHASE, 'business: after the revocation buyer A is refused', 'BLOCKED', {
          expected: "the revocation of A's grant",
        }),
      );
      return;
    }
    const afterwards: Exchange[] = [];
    for (const route of ROUTES) {
      afterwards.push(yield* ask(journey, asA, route, common, a.counterpartyId));
    }
    if (Option.isSome(cursor)) {
      afterwards.push(
        yield* ask(journey, asA, 'listing', common, a.counterpartyId, { cursor: cursor.value, limit: 1 }),
      );
    }
    yield* recordVerdict(
      `business: after the revocation buyer A is refused on every route${Option.isSome(cursor) ? ' and its stored cursor' : ''}`,
      judgeRefused(afterwards, [...hiddenValues, shared.productId]),
    );
    if (Option.isNone(cursor)) {
      yield* record(
        check(PHASE, "business: after the revocation A's stored cursor is refused", 'BLOCKED', {
          expected: "a next cursor of A's listing",
        }),
      );
    }
  });

/** Ends every grant still held, retires the Products, archives the profiles and signs everyone out; each reported. */
const cleanUp = (journey: Journey) =>
  Effect.gen(function* cleanup() {
    const held = yield* Ref.get(journey.held);
    if (Option.isSome(held.administrator)) {
      for (const { label } of held.grants) {
        yield* revoke(journey, held.administrator.value, label, 'cleanup');
      }
    }
    for (const product of held.products) {
      yield* ownerStep(
        'cleanup',
        `business: catalog retires ${product.productId}`,
        retireProduct(journey.run, product),
        () => ({}),
      );
    }
    for (const company of held.companies) {
      yield* ownerStep(
        'cleanup',
        `business: purchasing profile of ${company.counterpartyId} archived`,
        archiveProfile(journey.run, company),
        ({ state }) => ({ state }),
      );
    }
    for (const session of held.sessions) {
      const answer = yield* signOutPerson(journey.portal, session);
      yield* record(
        check('cleanup', 'business: portal session signed out', verdictOf(signedOut(answer)), {
          expected: 'HTTP 200 SESSION_REVOKED',
          ...statusField(answer),
        }),
      );
    }
  });

export interface BusinessProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: DevProofConfig;
  readonly customers: Option.Option<StorefrontCustomers>;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

/** The business-buyer checks; MISSING or BLOCKED, never skipped, when DEV lacks what they need. */
export const runBusinessProof = (input: BusinessProofInput) =>
  Effect.gen(function* businessProof() {
    const step = 'business: company search';
    const b2b = input.customers.pipe(Option.flatMap(({ b2b: buyers }) => Option.fromUndefinedOr(buyers)));
    if (Option.isNone(input.customers) || Option.isNone(b2b)) {
      yield* record(check(PHASE, step, 'MISSING', { expected: 'provisioned DEV business buyers' }));
      yield* needOnDev(BUSINESS_CUSTOMERS_NEED);
      return;
    }
    if (Option.isNone(input.actor)) {
      yield* record(check(PHASE, step, 'BLOCKED', { expected: 'demo-owner signed in' }));
      return;
    }
    const bearer = yield* tokenSource(input.config, b2b.value);
    if (Option.isNone(bearer)) {
      return;
    }
    // The check's own run id: its idempotency keys and its owner API key never collide with the storefront proof's.
    const runId = (yield* SecureRandom.SecureRandom.use((random) => random.uuidV4())).toLowerCase();
    const journey: Journey = {
      b2b: b2b.value,
      bearer: bearer.value,
      config: input.config,
      held: yield* Ref.make<Held>({
        administrator: Option.none(),
        companies: [],
        grants: [],
        products: [],
        sessions: [],
      }),
      portal: portalEndpoint(input.customers.value),
      run: { client: b2b.value.client, runId, session: input.actor.value, token: input.token },
      timeout: input.timeout,
      words: { common: recordMarker(input.token, ORDINAL.common), hidden: recordMarker(input.token, ORDINAL.private) },
    };
    yield* Effect.gen(function* journeyRun() {
      const seeded = yield* seed(journey);
      if (Option.isSome(seeded)) {
        yield* prove(journey, seeded.value);
      }
    }).pipe(
      // Everything seeded is cleaned up on every path, also on a failure or interruption.
      Effect.ensuring(cleanUp(journey)),
    );
  });
