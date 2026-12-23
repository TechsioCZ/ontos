import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { CatalogSearchProductIdSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Option, Schema } from 'effect';
import type { Redacted } from 'effect';

import { askDiscovery } from './commerce-search-discovery-answers.mts';
import type { DiscoveryQuestion, DiscoveryRoute } from './commerce-search-discovery-answers.mts';
import { publishB2bPublicGroups, verifyB2bPublicGroups } from './commerce-search-discovery-b2b-groups.mts';
import { seedDiscoveryCompanyProducts } from './commerce-search-discovery-catalog.mts';
import {
  callDiscoveryAsPerson,
  grantDiscoveryBuyer,
  observeDiscoveryCompanyLanes,
  onboardDiscoveryCompany,
  revokeDiscoveryBuyer,
  signInDiscoveryPerson,
} from './commerce-search-discovery-companies.mts';
import type { DiscoveryAnswer, DiscoveryStorefrontClient } from './commerce-search-discovery-companies.mts';
import { mintDiscoveryGuestClient } from './commerce-search-discovery-guest.mts';
import {
  initializePopulation,
  prepareDiscoveryRelease,
  publishSlice,
  registerStorefront,
  requestSlice,
  startDiscoveryHost,
} from './commerce-search-discovery-host.spec.mts';
import type { Host } from './commerce-search-discovery-host.spec.mts';
import { seedDiscoveryCompanyPolicy } from './commerce-search-discovery-policy.mts';
import { runDiscoveryCycleUntil } from './commerce-search-discovery-runner-cycle.mts';
import { warmDiscoveryWorker } from './commerce-search-discovery-worker.mts';

/**
 * #1626 B1, #1627 B2 and #1705 H2: business buyers search the real chain, storefront API -> Customer Context ->
 * Commerce Search -> Assortment -> Catalog, on PostgreSQL. One storefront sells to Guests on B2C and to companies on
 * B2B. Company A may see the shared Product and, later, its own private one; company B its own; company C joins
 * late. Every company has its own Search index, built by the real worker from what Customer Context enrols.
 */
const czech = 'cs-CZ';
const titles = {
  alfa: { czech: 'Ratanový koš alfa', english: 'Rattan basket alpha' },
  beta: { czech: 'Ratanový koš beta', english: 'Rattan basket beta' },
  delta: { czech: 'Ratanový koš delta', english: 'Rattan basket delta' },
  gama: { czech: 'Ratanový koš gama', english: 'Rattan basket gamma' },
  shared: { czech: 'Ratanový koš přírodní', english: 'Rattan basket natural' },
} as const;
const text = { locale: czech, query: 'Ratanový koš' } as const;
const listing = 'product-searches';
const questions: readonly (readonly [DiscoveryRoute, DiscoveryQuestion & { readonly facets?: boolean }])[] = [
  [listing, { ...text, facets: true, limit: 24 }],
  ['searches', { ...text, limit: 24 }],
  ['search-suggestions', text],
];
const failure = (reason: string) => new Error(`D26 business buyer: ${reason}`);
const Problem = Schema.fromJsonString(Schema.Struct({ code: Schema.String }));
const problemCode = (answer: DiscoveryAnswer) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Problem)(answer.text))?.code;
// Opaque continuations and per-request correlation differ between equal answers; nothing else may.
const comparable = (answer: DiscoveryAnswer) => ({
  status: answer.status,
  text: answer.text
    .replaceAll(/"nextCursor":"[^"]*"/gu, '"nextCursor":"continues"')
    .replaceAll(/"correlationId":"[^"]*"/gu, '"correlationId":"request"'),
});
const ListingSchema = Schema.fromJsonString(
  Schema.Struct({
    items: Schema.Array(Schema.Struct({ productId: CatalogSearchProductIdSchema })),
    nextCursor: Schema.optionalKey(Schema.String),
  }),
);
const none: DiscoveryAnswer = { status: 0, text: '' };
/** The Products of the first (listing) answer, as a set. */
const listedIds = (answers: readonly DiscoveryAnswer[]) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(ListingSchema)((answers[0] ?? none).text))?.items.map(
    ({ productId }): string => productId,
  );
const sameSet = (left: readonly string[] | undefined, right: readonly string[]) => {
  const listed = new Set(left);
  return left !== undefined && left.length === right.length && right.every((id) => listed.has(id));
};

interface Company {
  readonly counterpartyId: string;
  readonly profileId: string;
}

const refusedBinding =
  /^Discovery fixture create-applicability-binding: HTTP (?:403|503) \(CreateApplicabilityBindingAction(?:Forbidden|Unavailable)Problem/u;

/**
 * #1693: Assortment accepts a company's own Binding only for a Current Counterparty of this seller, and only on B2B.
 * A company Party Registry does not know is denied; a company's Binding on B2C has no proven path and is not accepted.
 */
const refusedBindings = Effect.fnUntraced(function* refusedBindings(
  policy: Effect.Success<ReturnType<typeof seedDiscoveryCompanyPolicy>>,
  products: { readonly beta: string; readonly shared: string },
  company: { readonly counterpartyId: string },
) {
  yield* Effect.logInfo('D26 scenario #1693: Bindings for a stranger and for a company on B2C are refused');
  const stranger = yield* Effect.flip(policy.allow(products.shared, 'B2B', randomUUID()));
  if (!stranger.message.startsWith('Discovery fixture create-applicability-binding: HTTP 403')) {
    return yield* Effect.fail(failure(`a Binding for a company that is no Counterparty answered: ${stranger.message}`));
  }
  const onB2c = yield* Effect.flip(policy.allow(products.beta, 'B2C', company.counterpartyId));
  if (!refusedBinding.test(onB2c.message)) {
    return yield* Effect.fail(failure(`a company's Binding on B2C answered: ${onB2c.message}`));
  }
  return yield* Effect.void;
});

const prepare = Effect.fnUntraced(function* prepare(host: Host) {
  const { compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, tenantId } = host;
  const access = { compositionRevision, ownerBaseUrl, signBuyer, tenantId };
  const storefrontAppId = randomUUID();
  const [{ storefrontRegistrationId }] = yield* Effect.all(
    [registerStorefront(host, storefrontAppId, ['B2C', 'B2B']), initializePopulation(host)],
    { concurrency: 2 },
  );
  const people = yield* host.companyPeople;
  const companyAccess = { compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, tenantId };
  const cccBaseUrl = ownerBaseUrl('commerce-customer-context');
  // Party and Customer Context need the seller, not Catalog or Market. Keep the two
  // onboardings in order: they both appoint the same administrator.
  const [products, policy, companies] = yield* Effect.all(
    [
      seedDiscoveryCompanyProducts(access, [titles.shared, titles.beta, titles.gama, titles.delta], true),
      seedDiscoveryCompanyPolicy({ ...access, legalEntityId, storefrontAppId, storefrontRegistrationId }),
      Effect.gen(function* registerCompanies() {
        const a = yield* onboardDiscoveryCompany(companyAccess, people.administrator.principalId);
        const b = yield* onboardDiscoveryCompany(companyAccess, people.administrator.principalId);
        return { a, b };
      }),
    ],
    { concurrency: 3 },
  );
  const [shared, beta, gama, delta] = products;
  if (shared === undefined || beta === undefined || gama === undefined || delta === undefined) {
    return yield* Effect.fail(failure('missing Catalog Products'));
  }
  // Sign in after both appointments, before the first buyer grant. The session endpoint
  // does not read the seller's rules; keep all Assortment writes in their original order.
  const [sessions] = yield* Effect.all(
    [
      Effect.all(
        {
          administrator: signInDiscoveryPerson(cccBaseUrl, people.administrator),
          buyerA: signInDiscoveryPerson(cccBaseUrl, people.buyerA),
          buyerB: signInDiscoveryPerson(cccBaseUrl, people.buyerB),
          buyerC: signInDiscoveryPerson(cccBaseUrl, people.buyerC),
        },
        { concurrency: 2 },
      ),
      Effect.gen(function* bindProducts() {
        yield* policy.allow(shared, 'B2C');
        yield* policy.allow(shared, 'B2B');
        yield* policy.allow(beta, 'B2B', companies.b.counterpartyId);
        yield* refusedBindings(policy, { beta, shared }, companies.b);
      }),
    ],
    { concurrency: 2 },
  );
  const guest = {
    d24BaseUrl: ownerBaseUrl('commerce-storefront-api'),
    shellBaseUrl: host.environment.ONTOS_SHELL_GATEWAY_BASE_URL,
    storefront: host.storefront,
  };
  return {
    a: companies.a,
    access,
    b: companies.b,
    companyAccess,
    guest,
    people,
    policy,
    products: { beta, delta, gama, shared },
    sessions,
    slice: { languageTag: czech, marketId: policy.marketId, storefrontAppId } as const,
  };
});
type Prepared = Effect.Success<ReturnType<typeof prepare>>;

/** The three answers a buyer of one company gets, optionally continuing a stored listing cursor. */
const asBuyer = Effect.fnUntraced(function* asBuyer(
  client: DiscoveryStorefrontClient,
  session: Redacted.Redacted,
  company: { readonly counterpartyId: string },
  marketId: string,
) {
  const b2b = { counterpartyId: company.counterpartyId, marketId };
  // Every read has its own correlation ID. Preserve listing-first order, and join all
  // three answers before any policy, grant or Catalog change.
  return yield* Effect.forEach(
    questions,
    ([route, question]) =>
      callDiscoveryAsPerson(client, session, { body: { ...question, b2b }, method: 'POST', path: route }),
    { concurrency: 3 },
  );
});

const listingCursor = Effect.fnUntraced(function* listingCursor(
  client: DiscoveryStorefrontClient,
  session: Redacted.Redacted,
  company: { readonly counterpartyId: string },
  marketId: string,
) {
  const answer = yield* callDiscoveryAsPerson(client, session, {
    body: { ...text, b2b: { counterpartyId: company.counterpartyId, marketId }, limit: 1 },
    method: 'POST',
    path: listing,
  });
  const cursor = Option.getOrUndefined(Schema.decodeUnknownOption(ListingSchema)(answer.text))?.nextCursor;
  if (answer.status !== 200 || cursor === undefined) {
    return yield* Effect.fail(failure(`a company listing gave no continuation (HTTP ${answer.status})`));
  }
  return cursor;
});

const continueListing = (
  client: DiscoveryStorefrontClient,
  session: Redacted.Redacted,
  company: { readonly counterpartyId: string },
  marketId: string,
  cursor: string,
) =>
  callDiscoveryAsPerson(client, session, {
    body: { ...text, b2b: { counterpartyId: company.counterpartyId, marketId }, cursor, limit: 1 },
    method: 'POST',
    path: listing,
  });

const asGuest = Effect.fnUntraced(function* asGuest(prepared: Prepared) {
  const guest = yield* mintDiscoveryGuestClient(prepared.guest);
  return yield* Effect.forEach(questions, ([route, question]) => askDiscovery(guest, route, question), {
    concurrency: 3,
  });
});

const succeeded = (answers: readonly DiscoveryAnswer[]) => answers.every(({ status }) => status === 200);
const refusedAs = (answers: readonly DiscoveryAnswer[], status: number, code: string) =>
  answers.every((answer) => answer.status === status && problemCode(answer) === code);
const mentions = (texts: readonly string[], ...values: string[]) =>
  texts.some((answer) => values.some((value) => answer.includes(value)));
const textsOf = (answers: readonly DiscoveryAnswer[]) => answers.map(({ text: answer }) => answer);

type Lanes = Effect.Success<ReturnType<typeof observeDiscoveryCompanyLanes>>;

/** The started host, its prepared seller and the means to settle company indexes and to ask as a buyer or Guest. */
const startJourney = Effect.fnUntraced(function* startJourney(host: Host) {
  const prepared = yield* prepare(host);
  const { slice } = prepared;
  const { admin, legalEntityId, tenantId } = host;
  const lanes = observeDiscoveryCompanyLanes(admin, { ...slice, tenantId });
  /** An explicit reconcile, run until the companies' indexes satisfy `ready` and the runner is idle again. */
  const settle = (worker: Host['worker'], what: string, ready: (current: Lanes, sourceEpoch: bigint) => boolean) =>
    Effect.gen(function* reconcileUntil() {
      const request = yield* requestSlice(host, 'RECONCILE', slice);
      const epoch = BigInt(request.expectedCatalogBasis.sourceEpoch);
      yield* runDiscoveryCycleUntil(
        { ...worker, ...slice, ...request, admin, legalEntityId, tenantId },
        lanes.pipe(Effect.map((current) => ready(current, epoch))),
        what,
      );
      return yield* lanes;
    });
  const client = () => mintDiscoveryGuestClient(prepared.guest);
  const buyer = (session: Redacted.Redacted, company: { readonly counterpartyId: string }) =>
    client().pipe(Effect.flatMap((guest) => asBuyer(guest, session, company, slice.marketId)));
  return { buyer, client, host, lanes, prepared, settle };
});
export type Journey = Effect.Success<ReturnType<typeof startJourney>>;

/** Companies A and B get their indexes; B's buyer and a Guest are recorded before A's private Product exists. */
const enrolFirstCompanies = Effect.fnUntraced(function* enrolFirstCompanies(journey: Journey) {
  const { a, b, people, sessions, slice } = journey.prepared;
  const worker = yield* warmDiscoveryWorker(journey.host.worker);
  const grantA = yield* grantDiscoveryBuyer(
    yield* journey.client(),
    sessions.administrator,
    a.counterpartyId,
    people.buyerA.principalId,
  );
  yield* grantDiscoveryBuyer(
    yield* journey.client(),
    sessions.administrator,
    b.counterpartyId,
    people.buyerB.principalId,
  );
  // ENROLL builds all companies already registered with this seller. Require both serving
  // indexes at that boundary, rather than issuing a repair that could mask a missed enrolment.
  const { expectedCatalogBasis } = yield* publishSlice({ ...journey.host, worker }, 'ENROLL', slice);
  const enrolled = yield* journey.lanes;
  for (const company of [a, b]) {
    const epoch = enrolled.get(company.counterpartyId)?.sourceEpoch;
    if (epoch === undefined || epoch === null || BigInt(epoch) < BigInt(expectedCatalogBasis.sourceEpoch)) {
      return yield* Effect.fail(failure('ENROLL did not serve both companies on the current Catalog'));
    }
  }
  // Read independent identities together, but finish both snapshots before changing the Catalog.
  const [bBefore, guestBefore] = yield* Effect.all([journey.buyer(sessions.buyerB, b), asGuest(journey.prepared)], {
    concurrency: 2,
  });
  if (!succeeded(bBefore)) {
    return yield* Effect.fail(failure("company B's buyer is not served"));
  }
  return { bBefore: bBefore.map(comparable), grantA, guestBefore };
});

/** Scenarios 1 and 2: A finds its private Product on every route; B and a Guest answer exactly as before. */
const privateProduct = Effect.fnUntraced(function* privateProduct(
  journey: Journey,
  before: Effect.Success<ReturnType<typeof enrolFirstCompanies>>,
) {
  const { a, b, policy, products, sessions } = journey.prepared;
  yield* Effect.logInfo('D26 scenario B1/B2-1: company A finds its private Product');
  const worker = yield* warmDiscoveryWorker(journey.host.worker);
  const [alfa] = yield* seedDiscoveryCompanyProducts(journey.prepared.access, [titles.alfa], false);
  if (alfa === undefined) {
    return yield* Effect.fail(failure('missing the private Product'));
  }
  yield* policy.allow(alfa, 'B2B', a.counterpartyId);
  yield* journey.settle(worker, "both companies' indexes on the Catalog with A's private Product", (current, epoch) =>
    [a.counterpartyId, b.counterpartyId].every((id) => {
      const lane = current.get(id);
      return lane !== undefined && lane.sourceEpoch !== null && BigInt(lane.sourceEpoch) >= epoch;
    }),
  );
  const aAnswers = yield* journey.buyer(sessions.buyerA, a);
  if (
    !succeeded(aAnswers) ||
    !aAnswers.every((answer) => answer.text.includes(alfa)) ||
    !sameSet(listedIds(aAnswers), [products.shared, alfa])
  ) {
    return yield* Effect.fail(failure("A's buyer does not find A's private Product on every route"));
  }
  yield* Effect.logInfo('D26 scenario H2-03: B and a Guest cannot tell that the private Product exists');
  const [bAfter, guestAfter] = yield* Effect.all([journey.buyer(sessions.buyerB, b), asGuest(journey.prepared)], {
    concurrency: 2,
  });
  if (
    !isDeepStrictEqual(bAfter.map(comparable), before.bBefore) ||
    !isDeepStrictEqual(guestAfter, before.guestBefore) ||
    mentions([...textsOf(bAfter), ...guestAfter], alfa, titles.alfa.czech)
  ) {
    return yield* Effect.fail(failure("A's private Product changed B's or a Guest's answer"));
  }
  return alfa;
});

/** Scenario 3: naming a company the buyer does not hold is refused exactly as naming one that does not exist. */
const otherCompany = Effect.fnUntraced(function* otherCompany(journey: Journey) {
  const { b, sessions } = journey.prepared;
  yield* Effect.logInfo('D26 scenario B2-F03: naming another company is refused like an unknown one');
  const [other, unknown] = yield* Effect.all(
    [journey.buyer(sessions.buyerA, b), journey.buyer(sessions.buyerA, { counterpartyId: randomUUID() })],
    { concurrency: 2 },
  );
  if (
    !refusedAs(other, 403, 'PROFILE_ACCESS_DENIED') ||
    !isDeepStrictEqual(other.map(comparable), unknown.map(comparable))
  ) {
    return yield* Effect.fail(failure('another company is not refused exactly as an unknown one'));
  }
  return yield* Effect.void;
});

/** Scenario 6: a policy change after A's seal answers unavailable until the rebuild, then the new state. */
const movedPolicy = Effect.fnUntraced(function* movedPolicy(journey: Journey, alfa: string) {
  const { a, policy, products, sessions } = journey.prepared;
  yield* Effect.logInfo('D26 scenario F3-F10: a policy change after the seal is unavailable until the rebuild');
  const worker = yield* warmDiscoveryWorker(journey.host.worker);
  const beforeChange = (yield* journey.lanes).get(a.counterpartyId)?.revision;
  yield* policy.allow(products.delta, 'B2B', a.counterpartyId);
  if (!refusedAs(yield* journey.buyer(sessions.buyerA, a), 503, 'SEARCH_UNAVAILABLE')) {
    return yield* Effect.fail(failure("a moved policy did not make A's answers unavailable"));
  }
  yield* journey.settle(worker, "A's index rebuilt for the new policy", (current) => {
    const revision = current.get(a.counterpartyId)?.revision;
    return revision !== undefined && revision !== beforeChange;
  });
  const rebuilt = yield* journey.buyer(sessions.buyerA, a);
  if (!succeeded(rebuilt) || !sameSet(listedIds(rebuilt), [products.shared, alfa, products.delta])) {
    return yield* Effect.fail(failure('after the rebuild A does not see the new policy'));
  }
  return yield* Effect.void;
});

/** Scenario 5: A's buyer is also granted B; switching restarts A's cursor and shows exactly B's answers. */
const switchCompany = Effect.fnUntraced(function* switchCompany(journey: Journey, alfa: string) {
  const { a, b, people, products, sessions, slice } = journey.prepared;
  yield* Effect.logInfo('D26 scenario B2-G: switching to another held company restarts and shows only it');
  const aCursor = yield* listingCursor(yield* journey.client(), sessions.buyerA, a, slice.marketId);
  yield* grantDiscoveryBuyer(
    yield* journey.client(),
    sessions.administrator,
    b.counterpartyId,
    people.buyerA.principalId,
  );
  const switched = yield* continueListing(yield* journey.client(), sessions.buyerA, b, slice.marketId, aCursor);
  const [asB, bNow] = yield* Effect.all([journey.buyer(sessions.buyerA, b), journey.buyer(sessions.buyerB, b)], {
    concurrency: 2,
  });
  if (
    switched.status !== 409 ||
    problemCode(switched) !== 'SEARCH_RESTART_REQUIRED' ||
    !succeeded(asB) ||
    !isDeepStrictEqual(asB.map(comparable), bNow.map(comparable)) ||
    mentions(textsOf(asB), alfa, products.delta)
  ) {
    return yield* Effect.fail(failure("switching to B carried something of A's over"));
  }
  return yield* Effect.void;
});

/** Scenario 4: once A's grant is revoked, the next request on every route is refused, a stored cursor too. */
const revokeGrant = Effect.fnUntraced(function* revokeGrant(journey: Journey, grantA: string, alfa: string) {
  const { a, products, sessions, slice } = journey.prepared;
  yield* Effect.logInfo('D26 scenario B1-F04: a revoked grant refuses the very next request, cursor included');
  const storedCursor = yield* listingCursor(yield* journey.client(), sessions.buyerA, a, slice.marketId);
  yield* revokeDiscoveryBuyer(yield* journey.client(), sessions.administrator, a.counterpartyId, grantA);
  const revoked = [
    ...(yield* journey.buyer(sessions.buyerA, a)),
    yield* continueListing(yield* journey.client(), sessions.buyerA, a, slice.marketId, storedCursor),
  ];
  if (!refusedAs(revoked, 403, 'PROFILE_ACCESS_DENIED') || mentions(textsOf(revoked), alfa, products.delta)) {
    return yield* Effect.fail(failure('a revoked buyer was still served'));
  }
  return yield* Effect.void;
});

/** Scenario 7: a company enrolled later gets its index after an explicit reconcile and sees only its own. */
const lateCompany = Effect.fnUntraced(function* lateCompany(
  journey: Journey,
  alfa: Effect.Success<ReturnType<typeof privateProduct>>,
) {
  const { companyAccess, people, policy, products, sessions } = journey.prepared;
  yield* Effect.logInfo('D26 scenario enrolment: company C gets its index after an explicit reconcile');
  const c: Company = yield* onboardDiscoveryCompany(companyAccess, people.administrator.principalId);
  yield* grantDiscoveryBuyer(
    yield* journey.client(),
    sessions.administrator,
    c.counterpartyId,
    people.buyerC.principalId,
  );
  yield* policy.allow(products.gama, 'B2B', c.counterpartyId);
  const unbuilt = yield* journey.buyer(sessions.buyerC, c);
  if (succeeded(unbuilt) && mentions(textsOf(unbuilt), products.gama)) {
    return yield* Effect.fail(failure('C was served before its index exists'));
  }
  // Keep the worker stopped through the negative probes. One explicit reconcile must now
  // both admit C and bring the existing B lane up to the new Categories' Catalog epoch.
  const groups = yield* publishB2bPublicGroups(journey, { alfa, c });
  const answers = yield* journey.buyer(sessions.buyerC, c);
  if (
    !succeeded(answers) ||
    !sameSet(listedIds(answers), [products.shared, products.gama]) ||
    mentions(textsOf(answers), alfa, products.beta, products.delta)
  ) {
    return yield* Effect.fail(failure("C's buyer does not find exactly C's Products"));
  }
  return groups;
});

const runJourney = Effect.fnUntraced(function* runJourney(host: Host) {
  const journey = yield* startJourney(host);
  const before = yield* enrolFirstCompanies(journey);
  const alfa = yield* privateProduct(journey, before);
  yield* otherCompany(journey);
  yield* movedPolicy(journey, alfa);
  yield* switchCompany(journey, alfa);
  yield* revokeGrant(journey, before.grantA, alfa);
  const groups = yield* lateCompany(journey, alfa);
  yield* verifyB2bPublicGroups(journey, groups);
});

export const runB2bDiscovery = Effect.gen(function* runB2bDiscovery() {
  const host = yield* startDiscoveryHost(yield* prepareDiscoveryRelease('companies'));
  // Owners answer a refusal with a code; its reason is in their own log, printed here on any failure.
  return yield* runJourney(host).pipe(Effect.tapCause(() => host.logDiagnostics));
});
