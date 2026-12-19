import { Clock, DateTime, Duration, Effect, Option, Redacted, Ref } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import type { ProjectionStatus } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import {
  archiveProfile,
  createProduct,
  grantBuyer,
  onboardCompany,
  publishForCompanies,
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
import { liveProjectionOperator } from './projection.mts';
import type { ProjectionOperator } from './projection.mts';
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

const ANSWERED_BY_NOTICE =
  "company A's own index answering A's listing within the bound, before Search's periodic reconciliation and with " +
  'no reconcile request';

/** What one wait for company A's listing saw after A's enrolment, in epoch milliseconds of the proof's clock. */
interface NoticeWait {
  /** Search's next periodic reconciliation of the seller, read before the grant; none when it could not be read. */
  readonly dueAtMs: Option.Option<number>;
  /** How long A's index may take to answer (`--company-timeout-seconds`). */
  readonly limitMs: number;
  /** When A's own index first answered, received before the wait ended; none when it never did. */
  readonly servedAtMs: Option.Option<number>;
  /** Just before the grant; nothing was asked of Search's projection since. */
  readonly startedAtMs: number;
}

/**
 * NOTICES (b): the enrolment notice served company A when A's own index answered A's listing before Search's periodic
 * reconciliation fell due and within the bound, with no reconcile asked. When that reconciliation fell due first, or
 * no due time ahead of the grant was read, a later answer cannot be told from it: BLOCKED, never PASS.
 */
export const judgeNotice = (wait: NoticeWait): Judgement => {
  const { dueAtMs, limitMs, servedAtMs, startedAtMs } = wait;
  const sinceGrant = (at: Option.Option<number>) =>
    Option.match(at, { onNone: () => null, onSome: (ms) => Math.round(ms - startedAtMs) });
  const fields = { dueInMs: sinceGrant(dueAtMs), limitMs, servedInMs: sinceGrant(servedAtMs) };
  if (Option.isNone(dueAtMs) || dueAtMs.value <= startedAtMs) {
    return {
      expected: "Search's next periodic reconciliation of the seller, read from its projection status and still ahead",
      fields,
      verdict: 'BLOCKED',
    };
  }
  const endsAtMs = Math.min(dueAtMs.value, startedAtMs + limitMs);
  if (Option.exists(servedAtMs, (at) => at < endsAtMs)) {
    return { expected: ANSWERED_BY_NOTICE, fields, verdict: 'PASS' };
  }
  if (dueAtMs.value < startedAtMs + limitMs) {
    return {
      expected: "A answered before Search's periodic reconciliation fell due inside the bound",
      fields,
      verdict: 'BLOCKED',
    };
  }
  return { expected: ANSWERED_BY_NOTICE, fields, verdict: 'FAIL' };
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
  /** The projection integration key's operator; none when `--projection-key` is absent. */
  readonly operator: Option.Option<ProjectionOperator>;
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

const STATUS_INTERVAL = Duration.seconds(2);

const nextDueOf = (status: ProjectionStatus) =>
  Option.fromUndefinedOr(status.nextReconciliationAt).pipe(Option.map(DateTime.toEpochMillis));

/**
 * Search's next periodic reconciliation of the seller, read through the projection operator before A is enrolled. A
 * due time already past is a notice Search has not taken in yet, so it is read again until it lies ahead or the bound
 * passes; none when the status or its due time cannot be read.
 */
const reconciliationDue = (operator: ProjectionOperator, timeout: Duration.Duration) =>
  Effect.gen(function* due() {
    const endsAtMs = (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout);
    for (;;) {
      const dueAtMs = (yield* Effect.option(operator.status)).pipe(Option.flatMap(nextDueOf));
      const now = yield* Clock.currentTimeMillis;
      if (Option.isNone(dueAtMs) || dueAtMs.value > now || now >= endsAtMs) {
        return dueAtMs;
      }
      yield* Effect.sleep(STATUS_INTERVAL);
    }
  });

/**
 * NOTICES (b): company A's listing, asked with no reconcile request, until A's own index answers it as `expected`,
 * until Search's periodic reconciliation falls due or until the bound passes, whichever comes first; judged by
 * `judgeNotice`.
 */
export const awaitNotice = <R,>(
  timeout: Duration.Duration,
  attempt: Effect.Effect<Exchange, never, R>,
  expected: readonly string[],
  opened: Pick<NoticeWait, 'dueAtMs' | 'startedAtMs'>,
) =>
  Effect.gen(function* notice() {
    const { dueAtMs, startedAtMs } = opened;
    const limitMs = Duration.toMillis(timeout);
    const endsAtMs = Option.match(dueAtMs, {
      onNone: () => startedAtMs,
      onSome: (dueAt) => Math.min(dueAt, startedAtMs + limitMs),
    });
    let attempts = 0;
    let servedAtMs = Option.none<number>();
    let now = yield* Clock.currentTimeMillis;
    while (Option.isNone(servedAtMs) && now < endsAtMs) {
      attempts += 1;
      const answer = yield* attempt;
      now = yield* Clock.currentTimeMillis;
      if (judgeExactListing(answer, expected).verdict === 'PASS') {
        servedAtMs = Option.some(now);
      } else {
        yield* Effect.sleep(POLL_INTERVAL);
        now = yield* Clock.currentTimeMillis;
      }
    }
    const judgement = judgeNotice({ dueAtMs, limitMs, servedAtMs, startedAtMs });
    yield* recordVerdict('business: the enrolment notice makes Search serve company A without a request', {
      ...judgement,
      fields: { ...judgement.fields, attempts },
    });
  });

/** The reconcile of the B2B slice, asked with the projection integration key: the only caller Search admits. */
export const requestCompanyReconcile = (operator: Option.Option<ProjectionOperator>) =>
  Effect.gen(function* reconcile() {
    const step = 'business: Search reconciles the B2B slice';
    if (Option.isNone(operator)) {
      yield* record(
        check(PHASE, step, 'BLOCKED', {
          expected: 'the DEV projection integration key (--projection-key): Search admits RECONCILE from it alone',
        }),
      );
      return;
    }
    yield* Effect.matchEffect(operator.value.request('RECONCILE', 'company indexes reconcile'), {
      onFailure: (error) =>
        record(
          check(PHASE, step, 'FAIL', {
            expected: 'the projection integration key admitted and the request queued',
            fields: refusalFields(error),
          }),
        ),
      onSuccess: (requestId) => record(check(PHASE, step, 'PASS', { fields: { requestId } })),
    });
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
    const companies = Option.all({ a, administrator, b, buyerA, buyerB });
    if (Option.isNone(companies)) {
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'every seed step above' }));
      return Option.none();
    }
    const people = companies.value;
    // NOTICES (b): A and B are enrolled before any run Product exists, so of the run's own writes only their enrolment
    // notices can make Search reconcile before its periodic pass. When that pass is next due is read first.
    const dueAtMs = Option.isSome(journey.operator)
      ? yield* reconciliationDue(journey.operator.value, journey.timeout)
      : Option.none<number>();
    const startedAtMs = yield* Clock.currentTimeMillis;
    const grantA = yield* grant(journey, people.administrator, 'A', people.a, b2b.buyerA);
    const grantB = yield* grant(journey, people.administrator, 'B', people.b, b2b.buyerB);
    if (Option.isNone(grantA) || Option.isNone(grantB)) {
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'both grants' }));
      return Option.none();
    }
    // No run Product exists yet: A's own index answers the run word with a complete, empty listing.
    yield* awaitNotice(
      journey.timeout,
      ask(journey, Option.some(people.buyerA), 'listing', words.common, people.a.counterpartyId),
      [],
      { dueAtMs, startedAtMs },
    );
    const shared = yield* seedProduct(journey, 'company shared', words.common, ORDINAL.common);
    const hidden = yield* seedProduct(journey, 'company A private', `${words.common} ${words.hidden}`, ORDINAL.private);
    const products = Option.all({ hidden, shared });
    if (Option.isNone(products)) {
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'both run Products' }));
      return Option.none();
    }
    const seeded = { ...people, ...products.value };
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
    if (Option.isNone(published)) {
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'the publication' }));
      return Option.none();
    }
    // The worker also picks the Products up on its own reconciliation; a refused request is reported, not fatal.
    yield* requestCompanyReconcile(journey.operator);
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
  /** The projection integration key (`--projection-key`): the reconcile is asked and the due time read with it. */
  readonly projectionKey: Option.Option<Redacted.Redacted>;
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
    const session = input.actor.value;
    const { client, languageTag } = b2b.value;
    const operator = input.projectionKey.pipe(
      Option.map((apiKey) =>
        liveProjectionOperator({
          apiKey,
          legalEntityId: client.sellingLegalEntityId,
          runId,
          session,
          tuple: { languageTag, marketId: client.marketId, storefrontAppId: client.storefrontAppId },
        }),
      ),
    );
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
      operator,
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
