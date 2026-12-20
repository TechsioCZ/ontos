import { prepareBusinessProjection } from './business-projection.mts';
import type { RevokeBuyerA } from './business-access.mts';
import type { VerifyBuyer } from './business-provision.mts';
import { withProvisionedBusiness } from './business-provision.mts';
import { assortmentAuthority } from './business-authority.mts';
import { isDeepStrictEqual } from 'node:util';

import { Clock, Duration, Effect, Option, Redacted, Ref, Schedule, Schema, Scope } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { createProduct, publishForCompanies, retireProduct } from './business-seed.mts';
import type { BusinessProduct, BusinessRun } from './business-seed.mts';
import { isolationPeer, PEER_NEED } from './config.mts';
import { blockBuyerPreview, signedPreview } from './preview.mts';
import { liveConfigurationOwner, withBuyerDraft } from './configuration.mts';
import type { PreviewDraft } from './configuration.mts';
import type { DevProofConfig } from './config.mts';
import { leakedIn } from './disclosure.mts';
import { BUSINESS_CUSTOMERS_NEED, portalEndpoint } from './customers.mts';
import type { BusinessCustomers, StorefrontCustomers } from './customers.mts';
import { httpStatusField, problemOf, statusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { isolatedPair, matchesBinding, matchesMarket } from './business-pair.mts';
import {
  askEdge,
  decodeFull,
  askSearch,
  readSearch,
  sameAnswer,
  signInPerson,
  signOutPerson,
  signedOut,
} from './portal.mts';
import { verifiedSessionExpiry } from './private-session.mts';
import type { EdgeCaller } from './portal.mts';
import { Outcome, classifyAnswer } from './outcomes.mts';
import { liveProjectionOperator } from './projection.mts';
import type { ProjectionOperator } from './projection.mts';
import { judgeRevokedSession, liveControl } from './retail.mts';
import { ProofRecorder, check, needOnDev, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE, ownerStep, refusalFields } from './seed.mts';
import { issueToken, publishOnStorefront } from './storefront.mts';
import type { StorefrontRoute } from './storefront.mts';
import { typedPrefix } from './staff.mts';

const PHASE = 'storefront';
const POLL_INTERVAL = Duration.seconds(1);
const TOKEN_REUSE_MS = 240_000;
const ORDINAL = { common: 20, private: 21 } as const;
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
  const refused =
    answers.length > 0 &&
    answers.every(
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

/** The least time the enrolment notice has had when no answer FAILs it; below Search's 900 s interval. */
const NOTICE_LEAD_MS = 300_000;
/** An answer this close to the periodic reconciliation may be its own, seen on a workstation clock behind DEV's. */
const CLOCK_MARGIN_MS = 30_000;
const ANSWERED_BY_NOTICE =
  "company A's own index answering A's listing, with no reconcile request, at least 30 s before Search's periodic " +
  'reconciliation fell due';
export const NOTICE_KEY_NEED =
  "the DEV projection integration key (--projection-key): without it no due time of Search's periodic reconciliation " +
  'is read';
export const NOTICE_DUE_NEED =
  "Search's next periodic reconciliation of the seller, read from its projection status within " +
  '--company-timeout-seconds and at least 300 s after the grant';

/** What one wait for company A's listing saw after A's enrolment, in epoch milliseconds of the proof's clock. */
interface NoticeWait {
  /** Search's next periodic reconciliation of the seller, read before the grant; none when it could not be read. */
  readonly dueAtMs: Option.Option<number>;
  /** Whether `--projection-key` was given: the due time is read only with it. */
  readonly keyed: boolean;
  /** When A's own index first answered, received before the wait ended; none when it never did. */
  readonly servedAtMs: Option.Option<number>;
  /** Just before the grant; nothing was asked of Search's projection since. */
  readonly startedAtMs: number;
}

/**
 * NOTICES (b): the enrolment notice served company A when A's own index answered A's listing, with no reconcile
 * asked, more than `CLOCK_MARGIN_MS` before Search's periodic reconciliation fell due. No answer by then FAILs when
 * the due time lay at least `NOTICE_LEAD_MS` after the grant, whatever `--company-timeout-seconds` says. Without the
 * key, without a due time, or with no answer and a due time too close to the grant: BLOCKED, never PASS.
 */
export const judgeNotice = (wait: NoticeWait): Judgement => {
  const { dueAtMs, keyed, servedAtMs, startedAtMs } = wait;
  const sinceGrant = (at: Option.Option<number>) =>
    Option.match(at, { onNone: () => null, onSome: (ms) => Math.round(ms - startedAtMs) });
  const fields = { dueInMs: sinceGrant(dueAtMs), servedInMs: sinceGrant(servedAtMs) };
  if (!keyed) {
    return { expected: NOTICE_KEY_NEED, fields, verdict: 'BLOCKED' };
  }
  if (Option.isNone(dueAtMs)) {
    return { expected: NOTICE_DUE_NEED, fields, verdict: 'BLOCKED' };
  }
  const endsAtMs = dueAtMs.value - CLOCK_MARGIN_MS;
  if (Option.exists(servedAtMs, (at) => at < endsAtMs)) {
    return { expected: ANSWERED_BY_NOTICE, fields, verdict: 'PASS' };
  }
  if (dueAtMs.value - startedAtMs < NOTICE_LEAD_MS) {
    return { expected: NOTICE_DUE_NEED, fields, verdict: 'BLOCKED' };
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
    const bound = (token: { readonly access_token: string }) =>
      matchesBinding(token.access_token, b2b.client, config.demoTenant.tenantId) &&
      b2b.client.sellingLegalEntityId === config.demoTenant.legalEntityId;
    yield* record(
      check(PHASE, 'business: B2B storefront client token', Option.exists(first.token, bound) ? 'PASS' : 'FAIL', {
        expected: 'HTTP 200 with a Bearer access token for this Demo seller, client and registered app',
        fields: { clientId: b2b.client.clientId, storefrontAppId: b2b.client.storefrontAppId },
        ...statusField(first.answer),
      }),
    );
    if (Option.isNone(first.token) || !bound(first.token.value)) {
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
      if (Option.isNone(renewed.token) || !bound(renewed.token.value)) {
        return held.bearer;
      }
      const next = { bearer: Redacted.make(renewed.token.value.access_token), issuedAt: now };
      yield* Ref.set(state, next);
      return next.bearer;
    });
    return Option.some(bearer);
  });

interface Held {
  readonly products: readonly BusinessProduct[];
  readonly sessions: readonly Redacted.Redacted[];
}

interface Journey {
  readonly b2b: BusinessCustomers;
  readonly bearer: Effect.Effect<Redacted.Redacted, never, HttpClient.HttpClient>;
  readonly config: DevProofConfig;
  readonly groupQueries: readonly string[];
  readonly held: Ref.Ref<Held>;
  /** The projection integration key's operator; none when `--projection-key` is absent. */
  readonly operator: Option.Option<ProjectionOperator>;
  readonly portal: ReturnType<typeof portalEndpoint>;
  readonly run: BusinessRun;
  readonly timeout: Duration.Duration;
  readonly verifyBuyer: VerifyBuyer | undefined;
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

const buyerPortal = (journey: Journey) =>
  journey.bearer.pipe(
    Effect.map((bearer) => ({
      ...journey.portal,
      bearer,
      channel: 'B2B' as const,
      tenantId: journey.config.demoTenant.tenantId,
    })),
  );

const signIn = (journey: Journey, buyer: 'buyerA' | 'buyerB') =>
  Effect.uninterruptible(
    Effect.gen(function* signInOne() {
      const label = buyer === 'buyerA' ? 'buyer A' : 'buyer B';
      const signedIn = yield* signInPerson(yield* buyerPortal(journey), journey.b2b[buyer]);
      yield* record(
        check(
          PHASE,
          `business: ${label} signs in at the Commerce Portal`,
          Option.isSome(signedIn.session) && Option.isSome(signedIn.subject) ? 'PASS' : 'FAIL',
          {
            expected: 'HTTP 201 SESSION_CREATED and authenticated portal account',
            ...httpStatusField(signedIn.status),
          },
        ),
      );
      if (Option.isSome(signedIn.session)) {
        const session = signedIn.session.value;
        yield* Ref.update(journey.held, (held) => ({ ...held, sessions: [...held.sessions, session] }));
      }
      if (journey.verifyBuyer && !(yield* journey.verifyBuyer(buyer, signedIn))) {
        yield* record(
          check(PHASE, `business: ${label} binding`, 'FAIL', {
            expected: 'original tenant, Core principal and portal subject',
          }),
        );
        return Option.none();
      }
      return Option.all({ session: signedIn.session, subject: signedIn.subject });
    }),
  );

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

/**
 * NOTICES (b): company A's listing, asked with no reconcile request, until A's own index answers it as `expected` or
 * until `CLOCK_MARGIN_MS` before Search's periodic reconciliation falls due, whatever `--company-timeout-seconds`
 * says; not asked at all without a due time. Judged by `judgeNotice`.
 */
export const awaitNotice = <R,>(
  attempt: Effect.Effect<Exchange, never, R>,
  expected: readonly string[],
  opened: Pick<NoticeWait, 'dueAtMs' | 'keyed' | 'startedAtMs'>,
) =>
  Effect.gen(function* notice() {
    const { dueAtMs, keyed, startedAtMs } = opened;
    const endsAtMs = Option.match(dueAtMs, {
      onNone: () => startedAtMs,
      onSome: (dueAt) => dueAt - CLOCK_MARGIN_MS,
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
    const judgement = judgeNotice({ dueAtMs, keyed, servedAtMs, startedAtMs });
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

const holdProduct = (journey: Journey, product: BusinessProduct) =>
  Ref.update(journey.held, (held) => ({ ...held, products: [...held.products, product] }));

/** One Product made ACTIVE by Catalog and held for the cleanup. */
const seedProduct = (journey: Journey, label: string, name: string, ordinal: number) =>
  ownerStep(
    PHASE,
    `business: catalog activates the ${label} Product`,
    createProduct(journey.run, label, name, ordinal, (product) => holdProduct(journey, product)),
    ({ productId }) => ({ productId }),
  );

const verifyPair = (journey: Journey) =>
  Effect.gen(function* verify() {
    const { b2b, words } = journey;
    const { client, companyA, companyB } = b2b;
    const sessions = Option.all({
      buyerA: yield* signIn(journey, 'buyerA'),
      buyerB: yield* signIn(journey, 'buyerB'),
    });
    if (Option.isNone(sessions)) {
      return Option.none();
    }
    const {
      buyerA: { session: buyerA },
      buyerB: { session: buyerB, subject },
    } = sessions.value;
    const buyerBExpiresAt = yield* verifiedSessionExpiry(buyerB, subject, journey.portal.trustedOrigin).pipe(
      Effect.option,
    );
    const caller = yield* callerOf(journey, Option.some(buyerA));
    const query = new URLSearchParams({ marketId: client.marketId, sellingLegalEntityId: client.sellingLegalEntityId });
    const context = yield* askEdge({ ...caller, session: Option.none() }, `/storefront/v1/context?${query.toString()}`);
    const me = '/storefront/v1/me';
    const pair = isolatedPair(
      { answer: yield* askEdge(caller, me), company: companyA, email: b2b.buyerA.email, ...sessions.value.buyerA },
      {
        answer: yield* askEdge({ ...caller, session: Option.some(buyerB) }, me),
        company: companyB,
        email: b2b.buyerB.email,
        ...sessions.value.buyerB,
      },
    );
    const verified = matchesMarket(context, client) && pair;
    yield* record(
      check(PHASE, 'business: isolated B2B sessions', verdictOf(verified), {
        expected:
          'explicit seller and market; each /me lists only its own ACTIVE company with counterparty.profile.read and distinct profile',
      }),
    );
    if (!verified) {
      return Option.none();
    }
    const unknown = (yield* SecureRandom.SecureRandom.use((random) => random.uuidV4())).toLowerCase();
    for (const [label, session, other] of [
      ['A', buyerA, companyB],
      ['B', buyerB, companyA],
    ] as const) {
      const foreign: Exchange[] = [];
      const absent: Exchange[] = [];
      for (const route of ROUTES) {
        foreign.push(yield* ask(journey, Option.some(session), route, words.common, other));
        absent.push(yield* ask(journey, Option.some(session), route, words.common, unknown));
      }
      const judgement = judgeLikeUnknown(foreign, absent, []);
      yield* recordVerdict(`business: buyer ${label} refused the opposite company before publication`, judgement);
      if (judgement.verdict !== 'PASS') {
        return Option.none();
      }
    }
    return Option.some({
      a: { counterpartyId: companyA },
      b: { counterpartyId: companyB },
      buyerA,
      buyerB,
      buyerBExpiresAt,
    });
  });
const seed = (journey: Journey) =>
  Effect.gen(function* seedCompanies() {
    const { run, words } = journey;
    const verified = yield* verifyPair(journey);
    if (Option.isNone(verified)) {
      const expected = 'two isolated signed-in buyers with opposite-company refusals on every route';
      yield* blockBuyerPreview(expected);
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected }));
      return Option.none();
    }
    const issued = yield* assortmentAuthority(run.session, journey.b2b.assortmentKey);
    if (Option.isNone(issued)) {
      yield* record(
        check(PHASE, CHECKS_STEP, 'BLOCKED', {
          expected: 'verified demo-owner Tenant Assortment rule creation and retirement authority',
        }),
      );
      return Option.none();
    }
    const people = verified.value;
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
      publishForCompanies(run, journey.b2b.assortmentKey, issued.value, [
        { label: 'company shared', productId: seeded.shared.productId },
        { counterpartyId: seeded.a.counterpartyId, label: 'company A private', productId: seeded.hidden.productId },
      ]),
      () => ({ marketId: run.client.marketId, storefrontApplicationId: run.client.storefrontApplicationId }),
    );
    if (Option.isNone(published)) {
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'the publication' }));
      return Option.none();
    }
    if (journey.verifyBuyer !== undefined) {
      const { client, languageTag } = journey.b2b;
      if (
        Option.isNone(journey.operator) ||
        !(yield* prepareBusinessProjection({
          operator: journey.operator.value,
          owner: liveConfigurationOwner(run.session, run.runId, client.storefrontAppId, languageTag),
          tenantId: run.session.tenantId,
          timeout: journey.timeout,
          tuple: { languageTag, marketId: client.marketId, storefrontAppId: client.storefrontAppId },
        }))
      ) {
        yield* record(
          check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'authorized B2B enrollment and fresh serving lanes' }),
        );
        return Option.none();
      }
    }
    // The worker also picks the Products up on its own reconciliation; a refused request is reported, not fatal.
    yield* requestCompanyReconcile(journey.operator);
    return Option.some(seeded);
  });

type Seeded = Effect.Success<ReturnType<typeof seed>> extends Option.Option<infer A> ? A : never;

export const judgeStrictBody = (answer: Exchange, hidden: readonly string[]): Judgement => ({
  expected: 'HTTP 400 without products for an extra tenantId',
  fields: {},
  verdict: verdictOf(
    answer.status === 400 && !/"products"\s*:/u.test(answer.body) && leakedIn(answer, hidden).length === 0,
  ),
});

export const judgeCompanyCursor = (answer: Exchange, hidden: readonly string[]): Judgement => ({
  expected: 'A cursor cannot continue under B: restart or profile denied',
  fields: {},
  verdict: verdictOf(
    ((answer.status === 409 && problemOf(answer) === 'SEARCH_RESTART_REQUIRED') ||
      (answer.status === 403 && problemOf(answer) === ACCESS_DENIED)) &&
      leakedIn(answer, hidden).length === 0,
  ),
});

const groupIds = (answer: Exchange, group: 'categories' | 'content') => {
  const page = decodeFull(answer.body);
  if (answer.status !== 200 || Option.isNone(page)) {
    return null;
  }
  const part = page.value[group];
  if (part.state !== 'ready') {
    return 'disabled' as const;
  }
  return part.items.map((item) => ('categoryId' in item ? item.categoryId : item.contentId)).toSorted();
};
export const judgeGroups = (group: 'categories' | 'content', answers: readonly Exchange[]): Judgement => {
  const lists = answers.map((answer) => groupIds(answer, group));
  const [first] = lists;
  const expected = `ready ${group} with the same IDs for A, B and Guest`;
  if (lists.includes(null) || lists.length !== 3) {
    return { expected, fields: {}, verdict: 'FAIL' };
  }
  if (first === undefined || first === null || lists.includes('disabled') || first === 'disabled') {
    return { expected, fields: {}, verdict: 'BLOCKED' };
  }
  const equal = lists.every(
    (ids) => ids !== 'disabled' && ids?.length === first.length && ids.every((id, index) => id === first[index]),
  );
  return {
    expected,
    fields: { count: first.length },
    // Equal empty groups compare nothing: the word must name a Category or Content page.
    verdict: equal && first.length === 0 ? 'BLOCKED' : verdictOf(equal),
  };
};

export const judgePrivateAnswer = (
  route: StorefrontRoute,
  answer: Exchange,
  control: Exchange,
  hidden: readonly string[],
  guest: boolean,
): Judgement => {
  const result = judgeHidden(route, answer, hidden, guest);
  // A Guest may be refused the Channel; then the nonexistent word must be refused the same way.
  const empty =
    Option.exists(readSearch(route, control), (read) => read.productIds.length === 0 && (read.total ?? 0) === 0) ||
    (guest && control.status === 403 && problemOf(control) === 'STOREFRONT_CHANNEL_FORBIDDEN');
  return {
    ...result,
    expected: 'the same answer as a nonexistent word, without private data in body or headers',
    verdict: verdictOf(result.verdict === 'PASS' && empty && sameAnswer(answer, control)),
  };
};

const guestChecks = (journey: Journey, hidden: readonly string[], foreign: boolean) =>
  Effect.gen(function* guestChecksRun() {
    const { config } = journey;
    const step = foreign ? 'business: foreign Tenant Guest isolation' : 'business: B2C Guest isolation';
    const client = foreign ? isolationPeer(config, journey.run.client, 'tenant') : config.storefrontClient;
    if (Option.isNone(client) || client.value.storefrontApplicationId === journey.run.client.storefrontApplicationId) {
      yield* record(
        check(PHASE, step, 'BLOCKED', {
          expected: foreign ? PEER_NEED.tenant : '--storefront-client of a distinct B2C storefront',
        }),
      );
      return;
    }
    const { token } = yield* issueToken(config, client.value);
    if (Option.isNone(token)) {
      yield* record(check(PHASE, step, 'FAIL', { expected: 'issued B2C token' }));
      return;
    }
    const caller: EdgeCaller = {
      bearer: Redacted.make(token.value.access_token),
      channel: 'B2C',
      session: Option.none(),
      storefrontApi: config.storefrontApi,
    };
    for (const route of ROUTES) {
      const query = (word: string) => askSearch(caller, route, businessQuestion(route, word, journey.b2b.languageTag));
      const answer = yield* query(journey.words.hidden);
      const control = yield* query(recordMarker(journey.run.token, 24));
      yield* recordJudgement(`${step} (${route})`, judgePrivateAnswer(route, answer, control, hidden, true), answer);
    }
  });

const boundaries = (journey: Journey, seeded: Seeded, hidden: readonly string[]) =>
  Effect.gen(function* checkBoundaries() {
    const { a, b, buyerA, buyerB } = seeded;
    const asA = Option.some(buyerA);
    const { common } = journey.words;
    yield* guestChecks(journey, hidden, false);
    yield* guestChecks(journey, hidden, true);
    const strict = yield* ask(journey, asA, 'listing', common, a.counterpartyId, {
      tenantId: journey.config.otherTenant.tenantId,
    });
    yield* recordJudgement('business: strict body', judgeStrictBody(strict, hidden), strict);
    for (const word of [common, ...journey.groupQueries]) {
      const answers = [
        yield* ask(journey, asA, 'full', word, a.counterpartyId),
        yield* ask(journey, Option.some(buyerB), 'full', word, b.counterpartyId),
        yield* ask(journey, Option.none(), 'full', word),
      ];
      for (const group of ['categories', 'content'] as const) {
        yield* recordVerdict(`business: public ${group} across buyers`, judgeGroups(group, answers));
      }
    }
  });

export const judgeBuyerReplay = (
  answer: Exchange,
  expiresAt: Option.Option<Redacted.Redacted<number>>,
  control: ProofVerdict,
  protectedValues: readonly string[],
) =>
  liveControl(expiresAt, control).pipe(
    Effect.map((valid) => judgeRevokedSession(answer, valid, leakedIn(answer, protectedValues).length > 0)),
  );

const checkSignOut = (journey: Journey, seeded: Seeded) =>
  Effect.gen(function* afterSignOut() {
    const { b, buyerB, hidden, shared } = seeded;
    const controls: { control: ProofVerdict; route: StorefrontRoute }[] = [];
    for (const route of ROUTES) {
      const answer = yield* ask(journey, Option.some(buyerB), route, journey.words.common, b.counterpartyId);
      controls.push({ control: judgeFinds(route, answer, shared.productId).verdict, route });
    }
    const response = yield* signOutPerson(yield* buyerPortal(journey), buyerB);
    yield* record(
      check('cleanup', 'business: buyer B signs out', verdictOf(signedOut(response)), {
        expected: 'HTTP 204 No Content',
        ...statusField(response),
      }),
    );
    if (!signedOut(response)) {
      return;
    }
    yield* Ref.update(journey.held, (held) => ({
      ...held,
      sessions: held.sessions.filter((session) => session !== buyerB),
    }));
    for (const { control, route } of controls) {
      const answer = yield* ask(journey, Option.some(buyerB), route, journey.words.common, b.counterpartyId);
      yield* recordJudgement(
        `business: signed-out B refused (${route})`,
        yield* judgeBuyerReplay(answer, seeded.buyerBExpiresAt, control, [
          shared.productId,
          hidden.productId,
          journey.words.hidden,
        ]),
        answer,
      );
    }
  });

const previewBuyer = (journey: Journey, seeded: Seeded, draft: PreviewDraft, revoked: boolean) =>
  Effect.gen(function* preview() {
    const { a, b, buyerA, buyerB, hidden } = seeded;
    return yield* signedPreview({
      caller: yield* callerOf(journey, Option.some(buyerA)),
      client: journey.run.client,
      draft: Option.some(draft),
      locale: journey.b2b.languageTag,
      query: journey.words.hidden,
      selection: {
        counterpartyId: a.counterpartyId,
        other: { caller: yield* callerOf(journey, Option.some(buyerB)), counterpartyId: b.counterpartyId },
        privateProduct: hidden.productId,
        revoked,
      },
    });
  });
const compareBuyer = (journey: Journey, seeded: Seeded) =>
  Effect.gen(function* compare() {
    const { client, runId, session } = journey.run;
    const { sellingLegalEntityId, storefrontAppId } = client;
    const read = ask(journey, Option.some(seeded.buyerA), 'full', journey.words.hidden, seeded.a.counterpartyId);
    const before = yield* read;
    if (before.status !== 200) {
      yield* blockBuyerPreview('buyer A signed in with --customers b2b.buyerA and a serving private Product');
      return Option.none<PreviewDraft>();
    }
    return yield* withBuyerDraft(
      {
        owner: liveConfigurationOwner(session, runId, storefrontAppId, journey.b2b.languageTag),
        sellingLegalEntityId,
        storefrontAppId,
        tenantId: session.tenantId,
        timeout: journey.timeout,
      },
      read.pipe(Effect.map((after) => after.status === 200 && after.body === before.body)),
      (draft) => previewBuyer(journey, seeded, draft, false),
    );
  });

const revokedRoutes = 'business: after the revocation buyer A is refused on every route and its stored cursor';
const revokedPreview = 'preview: revoked buyer A refused without Guest fallback';
const prove = (journey: Journey, seeded: Seeded, revoke?: RevokeBuyerA) =>
  Effect.gen(function* proveCompanies() {
    const { common, hidden: hiddenWord } = journey.words;
    const { a, b, buyerA, buyerB, hidden, shared } = seeded;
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
    const draft = yield* compareBuyer(journey, seeded);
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
        judgePrivateAnswer(
          route,
          answerB,
          yield* ask(journey, asB, route, recordMarker(journey.run.token, 24), b.counterpartyId),
          hiddenValues,
          false,
        ),
        answerB,
      );
      const answerGuest = yield* ask(journey, Option.none(), route, hiddenWord);
      yield* recordJudgement(
        `business: a Guest cannot tell A's private Product exists (${route})`,
        judgePrivateAnswer(
          route,
          answerGuest,
          yield* ask(journey, Option.none(), route, recordMarker(journey.run.token, 24)),
          hiddenValues,
          true,
        ),
        answerGuest,
      );
    }
    yield* boundaries(journey, seeded, hiddenValues);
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
    // Keep the original A cursor for replay in the same session after removal.
    const firstPage = yield* ask(journey, asA, 'listing', common, a.counterpartyId, { limit: 1 });
    const cursor = readSearch('listing', firstPage).pipe(Option.flatMap(({ nextCursor }) => nextCursor));
    const replayStep = "business: B cannot reuse A's cursor";
    if (Option.isSome(cursor)) {
      const replay = yield* ask(journey, asB, 'listing', common, b.counterpartyId, { cursor: cursor.value, limit: 1 });
      yield* recordJudgement(replayStep, judgeCompanyCursor(replay, hiddenValues), replay);
    } else {
      yield* recordJudgement(
        replayStep,
        { expected: 'A first page with cursor for two Products', fields: {}, verdict: 'FAIL' },
        firstPage,
      );
    }
    if (revoke) {
      const confirmed = yield* revoke;
      yield* record(
        check(PHASE, 'business: remove only the run grant for A', verdictOf(confirmed), {
          expected: 'confirmed removal of A with B still active',
        }),
      );
      if (confirmed) {
        const answers: Exchange[] = [];
        for (const route of ROUTES) {
          answers.push(yield* ask(journey, asA, route, common, a.counterpartyId));
        }
        if (Option.isSome(cursor)) {
          answers.push(
            yield* ask(journey, asA, 'listing', common, a.counterpartyId, { cursor: cursor.value, limit: 1 }),
          );
        }
        yield* recordVerdict(
          Option.isSome(cursor) ? revokedRoutes : 'business: revoked A refused on every route',
          judgeRefused(answers, [...hiddenValues, shared.productId]),
        );
        const isolated = yield* ask(journey, asB, 'listing', common, b.counterpartyId);
        yield* recordJudgement(
          'business: B still lists only the shared Product after A removal',
          judgeExactListing(isolated, [shared.productId]),
          isolated,
        );
        if (Option.isSome(draft)) {
          yield* previewBuyer(journey, seeded, draft.value, true);
        }
      }
    }
    yield* checkSignOut(journey, seeded);
  });

/** Only run Products and fresh sessions belong to this proof. */
const cleanUp = (journey: Journey) =>
  Effect.gen(function* cleanup() {
    const held = yield* Ref.get(journey.held);
    for (const product of held.products) {
      yield* ownerStep(
        'cleanup',
        `business: catalog retires ${product.productId}`,
        retireProduct(journey.run, product),
        () => ({}),
      );
    }
    for (const session of held.sessions) {
      const answer = yield* signOutPerson(yield* buyerPortal(journey), session);
      yield* record(
        check('cleanup', 'business: portal session signed out', verdictOf(signedOut(answer)), {
          expected: 'HTTP 204 No Content',
          ...statusField(answer),
        }),
      );
    }
  });

export interface BusinessProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: DevProofConfig;
  readonly customers: Option.Option<StorefrontCustomers>;
  readonly groupQueries?: readonly string[];
  /** The projection integration key (`--projection-key`): the reconcile is asked and the due time read with it. */
  readonly projectionKey: Option.Option<Redacted.Redacted>;
  readonly provisionBusiness?: boolean;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

export const previewBuyers = (customers: Option.Option<StorefrontCustomers>) =>
  Effect.gen(function* supplied() {
    const buyers = Option.getOrUndefined(customers)?.b2b;
    if (buyers?.client === undefined || buyers.buyerA === undefined) {
      const missing = [
        buyers?.client === undefined ? 'b2b.client' : '',
        buyers?.buyerA === undefined ? 'b2b.buyerA' : '',
      ].filter(Boolean);
      yield* blockBuyerPreview(`--customers ${missing.join(' and ')}`);
      return Option.none<BusinessCustomers>();
    }
    const { assortmentKey, buyerA, buyerB, client, companyA, companyB, languageTag } = buyers;
    if (
      buyerB === undefined ||
      companyA === undefined ||
      companyB === undefined ||
      assortmentKey === undefined ||
      languageTag === undefined
    ) {
      const missing = Object.entries({ assortmentKey, buyerB, companyA, companyB, languageTag })
        .filter(([, value]) => value === undefined)
        .map(([name]) => `b2b.${name}`);
      yield* blockBuyerPreview(`--customers ${missing.join(' and ')}`);
      return Option.none<BusinessCustomers>();
    }
    return Option.some<BusinessCustomers>({ assortmentKey, buyerA, buyerB, client, companyA, companyB, languageTag });
  });

/** The business-buyer checks; MISSING or BLOCKED, never skipped, when DEV lacks what they need. */
const openBusiness = (input: BusinessProofInput, verifyBuyer?: VerifyBuyer) =>
  Effect.gen(function* businessProof() {
    const step = 'business: company search';
    const b2b = yield* previewBuyers(input.customers);
    if (Option.isNone(input.customers) || Option.isNone(b2b)) {
      yield* record(check(PHASE, step, 'MISSING', { expected: 'provisioned DEV business buyers' }));
      yield* record(check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: BUSINESS_CUSTOMERS_NEED }));
      yield* needOnDev(BUSINESS_CUSTOMERS_NEED);
      return Option.none<Journey>();
    }
    if (Option.isNone(input.actor) || input.actor.value.tenantId !== input.config.demoTenant.tenantId) {
      yield* record(check(PHASE, step, 'BLOCKED', { expected: 'demo-owner signed in to the Demo tenant' }));
      return Option.none<Journey>();
    }
    const { assortmentKey, client: registration } = b2b.value;
    if (
      input.actor.value.principalId !== input.config.accounts.owner.principalId ||
      input.actor.value.principalId === registration.clientId ||
      Redacted.value(assortmentKey) === Redacted.value(registration.secret) ||
      Option.exists(input.projectionKey, (key) => Redacted.value(key) === Redacted.value(assortmentKey))
    ) {
      yield* record(
        check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'separate owner, storefront and projection credentials' }),
      );
      return Option.none<Journey>();
    }
    const bearer = yield* tokenSource(input.config, b2b.value);
    if (Option.isNone(bearer)) {
      yield* blockBuyerPreview('--customers b2b.client with a Storefront Client token');
      return Option.none<Journey>();
    }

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
      groupQueries: input.groupQueries ?? [],
      held: yield* Ref.make<Held>({
        products: [],
        sessions: [],
      }),
      operator,
      portal: portalEndpoint(input.customers.value),
      run: { client: b2b.value.client, runId, session: input.actor.value, token: input.token },
      timeout: input.timeout,
      verifyBuyer,
      words: { common: recordMarker(input.token, ORDINAL.common), hidden: recordMarker(input.token, ORDINAL.private) },
    };
    return Option.some(journey);
  });

/**
 * Buyer A's company listing during G5, judged against its baseline. Any Assortment write, also G5's own ALLOW and DENY
 * of its probe, moves the Tenant's policy past every seal: until the runner reseals buyer A's lane, a correct Search
 * answers buyer A a declared 503 (`unavailable`) or decides the page live with exactly the baseline's Products
 * (`live`). An answer that names a withdrawn Product is `shown`; any other answer is `drift`.
 */
const RaceBuyerAnswerSchema = Schema.Literals(['drift', 'live', 'same', 'shown', 'unavailable']);
export type RaceBuyerAnswer = typeof RaceBuyerAnswerSchema.Type;
const listedSet = (answer: Exchange) =>
  readSearch('listing', answer).pipe(Option.map(({ productIds }) => productIds.toSorted()));
export const judgeRaceBuyer = (baseline: Exchange, answer: Exchange, withdrawn: readonly string[]): RaceBuyerAnswer => {
  if (withdrawn.some((productId) => answer.body.includes(productId))) {
    return 'shown';
  }
  if (sameAnswer(baseline, answer)) {
    return 'same';
  }
  if (classifyAnswer('listing', answer).outcome === Outcome.Unavailable) {
    return 'unavailable';
  }
  const listed = listedSet(answer);
  return Option.isSome(listed) && isDeepStrictEqual(listed, listedSet(baseline)) ? 'live' : 'drift';
};

export const raceLocales = [STOREFRONT_LOCALE, 'en'] as const;
interface Probe {
  readonly productId: string;
  readonly query: string;
}
export const observeProbe = (
  probe: Probe,
  read: (route: StorefrontRoute, locale: string) => Effect.Effect<Exchange, never, HttpClient.HttpClient>,
  visible: boolean,
) =>
  Effect.gen(function* observeEverySurface() {
    let matches = true;
    for (const locale of raceLocales) {
      for (const route of ROUTES) {
        const answer = yield* read(route, locale);
        const expected = visible ? [probe.productId] : [];
        const exact = Option.exists(
          readSearch(route, answer),
          (page) =>
            !page.facetOvercount &&
            Option.isNone(page.nextCursor) &&
            isDeepStrictEqual(page.productIds, expected) &&
            (page.total === expected.length || (page.total === null && (!visible || route !== 'listing'))),
        );
        matches = exact && (visible || !answer.body.includes(probe.productId)) && matches;
      }
    }
    return matches;
  });

export const awaitVisibleProbe = (
  read: Effect.Effect<boolean, never, HttpClient.HttpClient>,
  timeout: Duration.Duration,
) =>
  read.pipe(
    Effect.repeat({ schedule: Schedule.spaced(POLL_INTERVAL), until: Boolean }),
    Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed(false) }),
  );
const buyerProbe = (journey: Journey, seeded: Seeded, probe: Probe, visible: boolean) =>
  Effect.gen(function* observeBuyers() {
    const { a, b, buyerA, buyerB } = seeded;
    let matches = true;
    for (const [company, session] of [
      [a, buyerA],
      [b, buyerB],
    ] as const) {
      const read = (route: StorefrontRoute, locale: string) =>
        ask(journey, Option.some(session), route, probe.query, company.counterpartyId, { locale });
      matches = (yield* observeProbe(probe, read, visible)) && matches;
    }
    return matches;
  });

/** Both buyers must find the same Product as Guest before the race. Keep A's independent basket as a stability control. */
export const openRaceBuyer = (
  input: BusinessProofInput,
  firstApp: string,
  probe: Probe & { readonly publications: Scope.Scope; readonly retired: ReadonlySet<string> },
) =>
  Effect.gen(function* raceBuyer() {
    const buyers = Option.getOrUndefined(input.customers)?.b2b;
    if (!buyers?.client || buyers.client.storefrontAppId === firstApp) {
      return null;
    }
    const opened = yield* openBusiness({ ...input, token: `${input.token}race` });
    if (Option.isNone(opened)) {
      return null;
    }
    const journey = opened.value;
    yield* Effect.addFinalizer(() => cleanUp(journey));
    const seeded = yield* seed(journey);
    if (Option.isNone(seeded)) {
      return null;
    }
    const { run } = journey;
    const rule = (effect: 'ALLOW' | 'DENY') =>
      ownerStep(
        PHASE,
        `G5 B2B ${effect}`,
        publishOnStorefront(run.runId, run.session, journey.b2b.assortmentKey, run.client, probe.productId, {
          channel: 'B2B',
          effect,
          label: `G5 B2B ${effect}`,
          retired: probe.retired,
        }),
        () => ({}),
      ).pipe(Scope.provide(probe.publications), Effect.map(Option.isSome));
    if (!(yield* rule('ALLOW'))) {
      return null;
    }
    const visible = yield* awaitVisibleProbe(buyerProbe(journey, seeded.value, probe, true), input.timeout);
    yield* record(
      check(PHASE, 'G5 B2B withdrawal positive controls', visible ? 'PASS' : 'BLOCKED', {
        expected: 'ENROLL cs and en and serve the probe to both buyers on all three routes',
      }),
    );
    if (!visible) {
      return null;
    }
    const { a, buyerA, hidden, shared } = seeded.value;
    const read = ask(journey, Option.some(buyerA), 'listing', journey.words.common, a.counterpartyId);
    const served = yield* pollUntil(
      'G5 business positive control',
      'buyer A sees shared and private Products',
      read,
      (answer) => judgeExactListing(answer, [shared.productId, hidden.productId]).verdict === 'PASS',
      input.timeout,
    );
    if (!served) {
      return null;
    }
    const baseline = yield* read;
    if (judgeExactListing(baseline, [shared.productId, hidden.productId]).verdict !== 'PASS') {
      return null;
    }
    const resealed = read.pipe(
      Effect.map((answer) => sameAnswer(baseline, answer)),
      Effect.repeat({ schedule: Schedule.spaced(POLL_INTERVAL), until: (same) => same }),
      Effect.timeoutOrElse({ duration: input.timeout, orElse: () => Effect.succeed(false) }),
    );
    return {
      absent: buyerProbe(journey, seeded.value, probe, false),
      deny: rule('DENY'),
      resealed,
      sample: read.pipe(Effect.map((answer) => judgeRaceBuyer(baseline, answer, [probe.productId]))),
    };
  });

const runPair = (input: BusinessProofInput, verifyBuyer?: VerifyBuyer, revoke?: RevokeBuyerA) =>
  Effect.gen(function* runBusiness() {
    const opened = yield* openBusiness(input, verifyBuyer);
    if (Option.isNone(opened)) {
      return;
    }
    const journey = opened.value;
    yield* Effect.gen(function* journeyRun() {
      const seeded = yield* seed(journey);
      if (Option.isSome(seeded)) {
        yield* prove(journey, seeded.value, revoke);
      }
    }).pipe(
      // Everything seeded is cleaned up on every path, also on a failure or interruption; the run's Assortment rules
      // are removed by the proof scope at the end of the run, after these Products retired.
      Effect.ensuring(cleanUp(journey)),
    );
  });

export const runBusinessProof = (input: BusinessProofInput) =>
  Effect.gen(function* business() {
    const expected =
      'a separate disposable grant and authorized lifecycle controller for fresh enrolment and confirmed revocation while A stays signed in; never change the provisioned pair';
    yield* record(
      check(PHASE, 'business: the enrolment notice makes Search serve company A without a request', 'BLOCKED', {
        expected,
      }),
    );
    const missing = Effect.gen(function* missingRevocation() {
      const checks = yield* (yield* ProofRecorder).checks;
      for (const [step, prerequisite] of [
        [revokedRoutes, 'confirmed disposable A removal and a stored A cursor'],
        [revokedPreview, 'confirmed disposable A removal and a validated successful A draft preview'],
      ] as const) {
        if (!checks.some((row) => row.step === step)) {
          yield* record(check(PHASE, step, 'BLOCKED', { expected: prerequisite }));
        }
      }
    });
    if (input.provisionBusiness !== true) {
      yield* missing;
      return yield* runPair(input);
    }
    if (Option.isNone(input.projectionKey)) {
      yield* missing;
      return yield* record(
        check(PHASE, CHECKS_STEP, 'BLOCKED', { expected: 'separate --projection-key for B2B ENROLL and REBUILD' }),
      );
    }
    return yield* withProvisionedBusiness(input, (customers, verifyBuyer, revoke) =>
      runPair({ ...input, customers: Option.some(customers) }, verifyBuyer, revoke),
    ).pipe(
      Effect.ensuring(missing),
      Effect.catch((error) =>
        record(
          check(PHASE, 'business: dedicated provisioning or cleanup', 'FAIL', {
            expected: 'verified dedicated companies and confirmed removal of temporary buyer grants',
            fields: refusalFields(error),
          }),
        ),
      ),
    );
  });
