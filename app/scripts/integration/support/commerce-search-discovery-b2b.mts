import {
  basketRef,
  stableCompanyRevisions,
  completeWithdrawal,
  exactBasketFacets,
} from '../../search-evidence/withdrawal.mts';
import type { WithdrawalObservation } from '../../search-evidence/withdrawal.mts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { CatalogSearchProductIdSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Option, Schema } from 'effect';
import type { Redacted } from 'effect';

import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { discoveryEnglish } from './commerce-search-discovery-expected.mts';
import { verifyBusinessJourney } from './commerce-search-discovery-evidence.mts';
import { askDiscovery, rawDiscovery } from './commerce-search-discovery-answers.mts';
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
import type { Host, Slice } from './commerce-search-discovery-host.spec.mts';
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
  guestOnly: { czech: 'Ratanový koš host', english: 'Rattan basket guest' },
  shared: { czech: 'Ratanový koš přírodní', english: 'Rattan basket natural' },
} as const;
const text = { locale: czech, query: 'Ratanový koš' } as const;
const listing = 'product-searches';
const questions = (
  search: DiscoveryQuestion,
): readonly (readonly [DiscoveryRoute, DiscoveryQuestion & { readonly facets?: boolean }])[] => [
  [listing, { ...search, facets: true, limit: 24 }],
  ['searches', { ...search, limit: 24 }],
  ['search-suggestions', search],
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
      seedDiscoveryCompanyProducts(
        access,
        [titles.shared, titles.beta, titles.gama, titles.delta, titles.guestOnly],
        true,
      ),
      seedDiscoveryCompanyPolicy({ ...access, legalEntityId, storefrontAppId, storefrontRegistrationId }),
      Effect.gen(function* registerCompanies() {
        const a = yield* onboardDiscoveryCompany(companyAccess, people.administrator.principalId);
        const b = yield* onboardDiscoveryCompany(companyAccess, people.administrator.principalId);
        return { a, b };
      }),
    ],
    { concurrency: 3 },
  );
  const [shared, beta, gama, delta, guestOnly] = products;
  if (
    shared === undefined ||
    beta === undefined ||
    gama === undefined ||
    delta === undefined ||
    guestOnly === undefined
  ) {
    return yield* Effect.fail(failure('missing Catalog Products'));
  }
  // Sign in after both appointments, before the first buyer grant. The session endpoint
  // does not read the seller's rules; keep all Assortment writes in their original order.
  const [sessions, denyShared] = yield* Effect.all(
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
        yield* policy.allow(guestOnly, 'B2C');
        const deny = yield* policy.shareUntilDenied(shared);
        yield* policy.allow(beta, 'B2B', companies.b.counterpartyId);
        yield* refusedBindings(policy, { beta, shared }, companies.b);
        return deny;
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
    denyShared,
    guest,
    people,
    policy,
    products: { beta, delta, gama, guestOnly, shared },
    sessions,
    slice: { languageTag: czech, marketId: policy.marketId, storefrontAppId } as const,
  };
});
type BuyerAnswer = DiscoveryAnswer & { readonly route: DiscoveryRoute };
type Prepared = Effect.Success<ReturnType<typeof prepare>>;

/** The three answers a buyer of one company gets, optionally continuing a stored listing cursor. */
const asBuyer = Effect.fnUntraced(function* asBuyer(
  client: DiscoveryStorefrontClient,
  session: Redacted.Redacted,
  company: { readonly counterpartyId: string },
  marketId: string,
  search: DiscoveryQuestion,
) {
  const b2b = { counterpartyId: company.counterpartyId, marketId };
  // Every read has its own correlation ID. Preserve listing-first order, and join all
  // three answers before any policy, grant or Catalog change.
  return yield* Effect.forEach(
    questions(search),
    ([route, question]) =>
      callDiscoveryAsPerson(client, session, { body: { ...question, b2b }, method: 'POST', path: route }).pipe(
        Effect.map((answer) => ({ ...answer, route })),
      ),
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
  return { answer, cursor };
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
  return yield* Effect.forEach(questions(text), ([route, question]) => askDiscovery(guest, route, question), {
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
  const settle = (
    worker: Host['worker'],
    what: string,
    ready: (current: Lanes, sourceEpoch: bigint) => boolean,
    target: Slice = slice,
  ) =>
    Effect.gen(function* reconcileUntil() {
      const targetLanes = observeDiscoveryCompanyLanes(admin, { ...target, tenantId });
      const request = yield* requestSlice(host, 'RECONCILE', target);
      const epoch = BigInt(request.expectedCatalogBasis.sourceEpoch);
      yield* runDiscoveryCycleUntil(
        { ...worker, ...target, ...request, admin, legalEntityId, tenantId },
        targetLanes.pipe(Effect.map((current) => ready(current, epoch))),
        what,
      );
      return yield* targetLanes;
    });
  const client = () => mintDiscoveryGuestClient(prepared.guest);
  const buyer = (
    session: Redacted.Redacted,
    company: { readonly counterpartyId: string },
    search: DiscoveryQuestion = text,
  ) => client().pipe(Effect.flatMap((guest) => asBuyer(guest, session, company, slice.marketId, search)));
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

const strict = { onExcessProperty: 'error' } as const;
const listingOf = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), strict);
const fullOf = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const suggestionsOf = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), strict);
// These baskets have no brand, category assignment or attribute axes. No visible bucket exists.
const listingErrors = (answers: readonly DiscoveryAnswer[], expected: readonly string[]) => {
  const result = Option.getOrUndefined(listingOf(answers[0]?.text ?? ''));
  const errors: string[] = [];
  if (result === undefined) {
    errors.push('listing:decode');
  } else {
    if (result.total !== expected.length) {
      errors.push('listing:total');
    }
    if (result.nextCursor !== undefined) {
      errors.push('listing:cursor');
    }
    if (result.pricing !== undefined) {
      errors.push('listing:pricing');
    }
    if (result.items.some((item) => item.prices !== undefined)) {
      errors.push('listing:prices');
    }
    if (!exactBasketFacets(result.facets)) {
      errors.push('listing:facets');
    }
    if (!sameSet(listedIds(answers), expected)) {
      errors.push('listing:membership');
    }
  }
  return errors;
};
const companyErrors = (
  answers: readonly DiscoveryAnswer[],
  expected: readonly string[],
  foreign: string,
  title: string,
) => {
  const [, full, suggestions] = textsOf(answers);
  const group = Option.getOrUndefined(fullOf(full ?? ''))?.products;
  const suggested = Option.getOrUndefined(suggestionsOf(suggestions ?? ''))?.groups.flatMap((item) =>
    item.group === 'PRODUCTS' ? item.items.map(({ productId }) => productId) : [],
  );
  const errors: string[] = [];
  for (const [index, answer] of answers.entries()) {
    const route = questions(text)[index]?.[0] ?? 'unexpected-route';
    if (answer.status !== 200) {
      errors.push(`${route}:http-${answer.status}`);
    }
    if (mentions([answer.text], foreign, title)) {
      errors.push(`${route}:foreign`);
    }
  }
  errors.push(...listingErrors(answers, expected));
  if (group === undefined) {
    errors.push('full:decode-or-missing-group');
  } else {
    if (group.nextCursor !== undefined) {
      errors.push('full:cursor');
    }
    if (group.total !== undefined && group.total !== expected.length) {
      errors.push('full:total');
    }
    if (
      !sameSet(
        group.items.map(({ productId }) => productId),
        expected,
      )
    ) {
      errors.push('full:membership');
    }
  }
  if (!suggested) {
    errors.push('suggestions:decode');
  } else if (!sameSet(suggested, expected)) {
    errors.push('suggestions:membership');
  }
  return errors;
};
const exactCompany = (...args: Parameters<typeof companyErrors>) => companyErrors(...args).length === 0;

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
  if (
    !exactCompany(aAnswers, [products.shared, alfa], products.beta, titles.beta.czech) ||
    !exactCompany(bAfter, [products.shared, products.beta], alfa, titles.alfa.czech)
  ) {
    return yield* Effect.fail(failure('company membership, counts or suggestions cross the buyer boundary'));
  }
  const lanes = yield* journey.lanes;
  const first = lanes.get(a.counterpartyId);
  const second = lanes.get(b.counterpartyId);
  if (!first || !second) {
    return yield* Effect.fail(failure('missing company serving revision'));
  }
  return { aAnswers, alfa, bAfter, first: first.revision, second: second.revision };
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
  const switched = yield* continueListing(yield* journey.client(), sessions.buyerA, b, slice.marketId, aCursor.cursor);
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
    yield* continueListing(yield* journey.client(), sessions.buyerA, a, slice.marketId, storedCursor.cursor),
  ];
  if (!refusedAs(revoked, 403, 'PROFILE_ACCESS_DENIED') || mentions(textsOf(revoked), alfa, products.delta)) {
    return yield* Effect.fail(failure('a revoked buyer was still served'));
  }
  return yield* Effect.void;
});

/** Scenario 7: a company enrolled later gets its index after an explicit reconcile and sees only its own. */
const lateCompany = Effect.fnUntraced(function* lateCompany(
  journey: Journey,
  alfa: Effect.Success<ReturnType<typeof privateProduct>>['alfa'],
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
  return { c, groups };
});

const changeSubject = Effect.fnUntraced(function* changeSubject(journey: Journey, alfa: string) {
  const { a, products, sessions, slice } = journey.prepared;
  const client = yield* journey.client();
  const page = Option.getOrUndefined(listingOf(yield* rawDiscovery(client, listing, { ...text, limit: 1 })));
  const guest = Option.getOrUndefined(listingOf(yield* rawDiscovery(client, listing, { ...text, limit: 24 })));
  if (
    page?.nextCursor === undefined ||
    page.total !== 2 ||
    !guest ||
    !sameSet(
      guest.items.map((item) => item.productId),
      [products.shared, products.guestOnly],
    )
  ) {
    return yield* Effect.fail(failure('Guest-only Product and cursor missing'));
  }
  const replay = yield* continueListing(client, sessions.buyerA, a, slice.marketId, page.nextCursor);
  const fresh = yield* journey.buyer(sessions.buyerA, a);
  if (
    !refusedAs([replay], 409, 'SEARCH_RESTART_REQUIRED') ||
    mentions([replay.text, ...textsOf(fresh)], products.guestOnly, titles.guestOnly.czech) ||
    !exactCompany(fresh, [products.shared, alfa], products.beta, titles.beta.czech)
  ) {
    return yield* Effect.fail(failure('buyer A reused Guest results or continuation'));
  }
  return replay;
});

/**
 * H2-02/H2-10 for companies: a continuation of company A's listing is A's alone. Buyer B, who holds only B, replays A's
 * cursor under B and under A: each is refused or must restart and never pages on in A's index. As the control, B's own
 * cursor continues B's own listing, and B's fresh answers are those B had before A's private Product existed.
 */
const foreignCursor = Effect.fnUntraced(function* foreignCursor(
  journey: Journey,
  alfa: string,
  bBefore: readonly ReturnType<typeof comparable>[],
) {
  const { a, b, products, sessions, slice } = journey.prepared;
  yield* Effect.logInfo("D26 scenario H2-10: buyer B replays company A's continuation");
  const aCursor = yield* listingCursor(yield* journey.client(), sessions.buyerA, a, slice.marketId);
  const bCursor = yield* listingCursor(yield* journey.client(), sessions.buyerB, b, slice.marketId);
  const own = yield* continueListing(yield* journey.client(), sessions.buyerB, b, slice.marketId, bCursor.cursor);
  const start = Option.getOrUndefined(listingOf(bCursor.answer.text));
  const end = Option.getOrUndefined(listingOf(own.text));
  if (
    own.status !== 200 ||
    start?.total !== 2 ||
    end?.total !== 2 ||
    end.nextCursor !== undefined ||
    start.items.length !== 1 ||
    end.items.length !== 1 ||
    !sameSet(
      [...start.items, ...end.items].map(({ productId }) => productId),
      [products.shared, products.beta],
    )
  ) {
    return yield* Effect.fail(failure("B's own continuation does not page on in B's listing"));
  }
  const replays = [
    yield* continueListing(yield* journey.client(), sessions.buyerB, b, slice.marketId, aCursor.cursor),
    yield* continueListing(yield* journey.client(), sessions.buyerB, a, slice.marketId, aCursor.cursor),
  ];
  const stopped = replays.every(
    (answer) =>
      refusedAs([answer], 409, 'SEARCH_RESTART_REQUIRED') || refusedAs([answer], 403, 'PROFILE_ACCESS_DENIED'),
  );
  if (!stopped || mentions(textsOf(replays), alfa, titles.alfa.czech, titles.alfa.english)) {
    return yield* Effect.fail(failure("buyer B paged on with company A's continuation"));
  }
  const bNow = yield* journey.buyer(sessions.buyerB, b);
  if (!isDeepStrictEqual(bNow.map(comparable), bBefore)) {
    return yield* Effect.fail(failure("A's continuation changed B's own answers"));
  }
  return yield* Effect.void;
});

const observeBatch = Effect.fnUntraced(function* observeBatch(
  batch: readonly BuyerAnswer[],
  search: DiscoveryQuestion,
  control: string,
  buyer: string,
  title: typeof titles.beta | typeof titles.gama,
  denied: boolean,
) {
  const observations: WithdrawalObservation[] = [];
  const page = Option.getOrUndefined(listingOf(batch[0]?.text ?? ''));
  const group = Option.getOrUndefined(fullOf(batch[1]?.text ?? ''))?.products;
  const suggestions = Option.getOrUndefined(suggestionsOf(batch[2]?.text ?? ''));
  if (!page || !group || !suggestions) {
    return yield* Effect.fail(failure('missing buyer result'));
  }
  const decoded = [
    { answerKind: 'listing', items: page.items },
    { answerKind: 'full', items: group.items },
    {
      answerKind: 'suggestions',
      items: suggestions.groups.flatMap((item) => (item.group === 'PRODUCTS' ? [...item.items] : [])),
    },
  ] as const;
  for (const [index, { answerKind, items }] of decoded.entries()) {
    const answer = batch[index];
    const language = (['czech', 'english'] as const).find(
      (key) =>
        items.length > 0 &&
        items.every(({ name, productId }) => name === (productId === control ? title : titles.shared)[key]),
    );
    if (!answer || !language) {
      return yield* Effect.fail(failure('missing or mixed localized buyer observation'));
    }
    const { route } = answer;
    const fixtureRecordRefs = items
      .map(({ productId }) => basketRef(productId === control ? `private-${buyer}` : 'shared'))
      .toSorted();
    const total = [page.total, group.total][index];
    const counts = total === undefined ? {} : { total };
    const measured =
      index === 0 && page.facets?.state === 'ready' ? { ...counts, facetCount: page.facets.items.length } : counts;
    observations.push({
      fields: {
        fixtureRecordRefs,
        httpStatus: answer.status,
        sampleCount: items.length,
        withdrawal: { answerKind, requestRoute: answer.route, titleLocale: language === 'czech' ? 'cs-CZ' : 'en-US' },
        ...measured,
      },
      variant: `d24-withdrawal-${buyer}-${search.locale}-${denied ? 'after' : 'before'}-${route}`,
    });
  }
  return observations;
});
const sharedWithdrawal = Effect.fnUntraced(function* sharedWithdrawal(journey: Journey, c: Company) {
  const { b, denyShared, people, products, sessions, slice } = journey.prepared;
  const { admin, tenantId } = journey.host;
  const english = { locale: discoveryEnglish.languageTag, query: 'Rattan basket' } as const;
  const enSlice = { ...slice, languageTag: english.locale };
  const englishLanes = observeDiscoveryCompanyLanes(admin, { ...enSlice, tenantId });
  if (b.counterpartyId === c.counterpartyId || people.buyerB.principalId === people.buyerC.principalId) {
    return yield* Effect.fail(failure('withdrawal requires distinct buyers and companies'));
  }
  yield* publishSlice(journey.host, 'ENROLL', enSlice);
  yield* journey.settle(
    journey.host.worker,
    'English indexes for B and C',
    (lanes) => lanes.has(b.counterpartyId) && lanes.has(c.counterpartyId),
    enSlice,
  );
  const buyers = [
    [sessions.buyerB, b, products.beta, titles.beta, 'b'],
    [sessions.buyerC, c, products.gama, titles.gama, 'c'],
  ] as const;
  const observe = Effect.fnUntraced(function* observe(denied: boolean) {
    const revisions: string[] = [];
    const observations: WithdrawalObservation[] = [];
    for (const [search, lanes, language] of [
      [text, journey.lanes, 'czech'],
      [english, englishLanes, 'english'],
    ] as const) {
      const current = yield* lanes;
      for (const [session, company, control, title, buyer] of buyers) {
        const revision = current.get(company.counterpartyId)?.revision;
        const batch = yield* journey.buyer(session, company, search);
        const expected = denied ? [control] : [control, products.shared];
        const errors = companyErrors(batch, expected, products.guestOnly, titles.guestOnly[language]);
        if (revision === undefined) {
          errors.push('lane:missing');
        }
        for (const { route, text: body } of batch) {
          if (!body.includes(title[language])) {
            errors.push(`${route}:control-title`);
          }
          if (!denied && !body.includes(titles.shared[language])) {
            errors.push(`${route}:shared-title`);
          }
          if (denied && mentions([body], products.shared, titles.shared.czech, titles.shared.english)) {
            errors.push(`${route}:withdrawn`);
          }
        }
        if (errors.length > 0) {
          return yield* Effect.fail(
            failure(`${search.locale} buyer-${buyer} ${denied ? 'after' : 'before'} denial: ${errors.join(', ')}`),
          );
        }
        revisions.push(`${search.locale}:${revision}`);
        observations.push(...(yield* observeBatch(batch, search, control, buyer, title, denied)));
      }
    }
    return { observations, revisions };
  });
  const before = yield* observe(false);
  yield* denyShared;
  const after = yield* observe(true);
  const final: string[] = [];
  for (const [locale, lanes] of [
    [text.locale, journey.lanes],
    [english.locale, englishLanes],
  ] as const) {
    const current = yield* lanes;
    for (const [, company] of buyers) {
      const revision = current.get(company.counterpartyId)?.revision;
      if (revision !== undefined) {
        final.push(`${locale}:${revision}`);
      }
    }
  }
  if (!stableCompanyRevisions(before.revisions, after.revisions, final)) {
    return yield* Effect.fail(failure('withdrawal did not retain four serving company indexes'));
  }
  const observations = [...before.observations, ...after.observations];
  if (!completeWithdrawal(observations)) {
    return yield* Effect.fail(failure('incomplete withdrawal observations'));
  }
  return { observations, revisions: before.revisions };
});

const runJourney = Effect.fnUntraced(function* runJourney(host: Host) {
  const journey = yield* startJourney(host);
  const before = yield* enrolFirstCompanies(journey);
  const { aAnswers, alfa, bAfter, first, second } = yield* privateProduct(journey, before);
  const replay = yield* changeSubject(journey, alfa);
  yield* foreignCursor(journey, alfa, before.bBefore);
  yield* otherCompany(journey);
  yield* movedPolicy(journey, alfa);
  yield* switchCompany(journey, alfa);
  yield* revokeGrant(journey, before.grantA, alfa);
  const { c, groups } = yield* lateCompany(journey, alfa);
  yield* verifyB2bPublicGroups(journey, groups);
  const withdrawal = yield* sharedWithdrawal(journey, c);
  yield* verifyBusinessJourney(host.composition, first, second, { a: aAnswers, b: bAfter, replay, withdrawal });
});

export const runB2bDiscovery = Effect.gen(function* runB2bDiscovery() {
  const host = yield* startDiscoveryHost(yield* prepareDiscoveryRelease('companies'));
  // Owners answer a refusal with a code; its reason is in their own log, printed here on any failure.
  return yield* runJourney(host).pipe(Effect.tapCause(() => host.logDiagnostics));
});
